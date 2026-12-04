import assert from "node:assert/strict";
import test from "node:test";
import { applyGroupPricing, getGroupPricing, groupPricingErrorResponse, listGroupPricingRevisions, rollbackGroupPricing } from "./group-pricing.js";
import { groupPricingFixture } from "./test-support/group-pricing-fixture.js";
import { createReconciliationModule } from "./reconciliation.js";
import { canonicalBillingKey } from "../lib/reconciliation-scope-policy.js";

const actor = { actor: "tester" };
const applyInput = (baseHash) => ({ channelGroup: "gold", baseHash, publicChange: { action: "set", ratio: 2 },
  overrideChanges: [{ userGroup: "alice", action: "set", ratio: 1.8 }], note: "活动调价" });

test("页面、写回与历史共用冻结的折算和字段，旧预览并发提交只写一次", async (t) => {
  const { rt, calls } = groupPricingFixture(t);
  const original = await getGroupPricing(rt);
  assert.deepEqual([original.own.sellRate, original.own.sellRateConfigured], [1, false]);
  assert.deepEqual(original.userGroups.find(group => group.name === "alice"), { name: "alice", activeUsers: 1, totalUsers: 2, sampleUsers: ["a", "b"] });
  assert.deepEqual(original.aliasKeysPresent, ["group_ratio_setting.group_ratio"]);
  assert.equal(original.channelGroups.find(group => group.name === "silver").publicRatio, 1);
  const input = applyInput(original.baseHash);
  const a = applyGroupPricing(rt, input, actor), b = applyGroupPricing(rt, input, actor);
  const [{ status, revision, data }] = await Promise.all([a, assert.rejects(b, { code: "PRICING_STALE" })]);
  assert.equal(status, "applied");
  assert.deepEqual(revision.changes.map(change => change.applied), [true, true]);
  assert.equal(revision.sellRate, 1);
  assert.equal(revision.sellRateConfigured, false);
  assert.match(revision.summary, /活动调价/);
  assert.equal(data.channelGroups.find(group => group.name === "gold").publicPriceCny, 2);
  assert.equal(calls.filter(([method]) => method === "PUT").length, 2);
  assert.ok(calls.every(([, path]) => ["/api/user/self", "/api/option/", "/api/channel/"].includes(path)));
  assert.equal(rt._userGroups.ratios, undefined);
  assert.ok(rt._userGroups.entries.has("usage"));
  const history = await listGroupPricingRevisions(rt, {});
  assert.deepEqual(history, { revisions: [revision], hasMore: false });
  assert.doesNotMatch(JSON.stringify({ data, history }), /fixture-secret|never-share|groupGroupRatio/);
});

test("第二次写回失败时记录实际叶子，预览及回滚只恢复确认写入的条目", async (t) => {
  const fixture = groupPricingFixture(t);
  const { rt } = fixture, original = await getGroupPricing(rt);
  const keys = [];
  fixture.put = (key, replace) => {
    keys.push(key);
    if (key === "GroupRatio") throw new Error("connection dropped");
    replace();
    return Response.json({ success: true });
  };
  let revision;
  await assert.rejects(applyGroupPricing(rt, applyInput(original.baseHash), actor), error => {
    assert.equal(error.code, "OWN_OPTION_PARTIAL_WRITE");
    revision = error.revision;
    assert.deepEqual(revision.changes.map(change => change.applied), [false, true]);
    return true;
  });
  assert.deepEqual(keys, ["GroupGroupRatio", "GroupRatio"]);
  fixture.overrides.bob.other = 0.25;
  const current = await getGroupPricing(rt);
  const request = { revisionId: revision.id, baseHash: current.baseHash };
  const { preview } = await rollbackGroupPricing(rt, { ...request, dryRun: true }, actor);
  assert.deepEqual(preview.changes.map(change => [change.userGroup, change.afterRatio]), [["alice", 1.4]]);
  const reverted = await rollbackGroupPricing(rt, request, actor);
  assert.equal(reverted.revision.sourceRevisionId, revision.id);
  assert.equal(reverted.revision.kind, "rollback");
  assert.equal(fixture.overrides.bob.other, 0.25);
  assert.equal(fixture.overrides.alice.gold, 1.4);
  assert.equal(fixture.base.gold, 1.6);
});

test("崩溃遗留记录和回读失败可核定，无法确认时挂起新的写入", async (t) => {
  const fixture = groupPricingFixture(t);
  const { rt } = fixture, original = await getGroupPricing(rt);
  let record;
  fixture.put = (_key, replace) => {
    replace();
    fixture.read = () => Response.json({ success: false }, { status: 503 });
    throw new Error("reply timed out");
  };
  await assert.rejects(applyGroupPricing(rt, applyInput(original.baseHash), actor), error => {
    assert.equal(error.code, "OWN_OPTION_UNVERIFIED");
    record = error.revision;
    return true;
  });
  assert.equal(record.status, "unverified");
  await assert.rejects(applyGroupPricing(rt, applyInput(original.baseHash), actor), error => {
    assert.equal(error.code, "PRICING_UNRESOLVED_PENDING");
    assert.equal(error.pendingRevision.id, record.id);
    return true;
  });
  const revisionStore = rt._groupPricingStore;
  const row = await revisionStore.getRevision(record.id);
  await revisionStore.updateRevision(row.id, { ...row, status: "pending" });
  fixture.read = null;
  assert.equal((await listGroupPricingRevisions(rt, {})).revisions[0].status, "partial");
  await revisionStore.updateRevision(row.id, { ...row, status: "pending" });
  const recovered = await getGroupPricing(rt);
  assert.equal(recovered.pendingRevision, null);
  assert.equal((await revisionStore.getRevision(record.id)).status, "partial");
});

test("改售价系数或账号会使预览失效，跨来源历史和回滚不可见", async (t) => {
  const fixture = groupPricingFixture(t), { rt, station } = fixture;
  const original = await getGroupPricing(rt);
  station.cnyPerUsd = 1;
  await assert.rejects(applyGroupPricing(rt, applyInput(original.baseHash), actor), { code: "PRICING_STALE" });
  const updated = await getGroupPricing(rt);
  const { revision } = await applyGroupPricing(rt, applyInput(updated.baseHash), actor);
  ++fixture.accountId;
  const another = await getGroupPricing(rt);
  assert.notEqual(another.own.namespaceKey, original.own.namespaceKey);
  assert.deepEqual(await listGroupPricingRevisions(rt, {}), { revisions: [], hasMore: false });
  await assert.rejects(rollbackGroupPricing(rt, { revisionId: revision.id, baseHash: another.baseHash }, actor), { code: "PRICING_INVALID_INPUT" });
});

test("成本只读当前对账缓存，区分按量、固定采购、未绑定和过期", async (t) => {
  const fixture = groupPricingFixture(t);
  const { rt } = fixture, original = await getGroupPricing(rt);
  const usage = { id: "usage", name: "按量", type: "sub2api", baseUrl: "https://upstream.example", cnyPerUsd: 2, accessToken: "up" };
  const fixed = { ...usage, id: "fixed", fixedPurchases: [{ amount: 10 }] };
  const metadata = { platform: "sub2api", accountId: "20", tokens: [{ id: 5, status: 1, group: "8" }], keyGroupRatios: { 8: 0.75 }, readAt: Date.now() };
  rt.store.data.stations.push(usage, fixed);
  rt.onboardingSource = { inspectSource: () => ({ status: "confirmed" }) };
  const rules = [usage, fixed].map((station, i) => ({ ownStationId: "own", ownSource: original.own, enabled: true,
    upstreamStationId: station.id, tokenId: 5, timezone: "Asia/Shanghai", canonicalKey: canonicalBillingKey(station, metadata, 5), channels: [{ channelId: i + 1 }] }));
  rt.reconciliation = createReconciliationModule(rt, { repository: { listRules: async () => rules } });
  // 先模拟对账轮询已持有的缓存，不给定价页任何访问上游的机会。
  const { stationBusinessVersion } = await import("../db/store.js");
  const { createHash } = await import("node:crypto");
  const credential = createHash("sha256").update(JSON.stringify([usage.baseUrl, usage.accessToken, "", stationBusinessVersion(usage),
    usage.type, "", null, "", "", ""])).digest("hex");
  const entry = { credential, at: Date.now(), value: metadata };
  rt._reconciliationMetadataCache.set(`${usage.id}:Asia/Shanghai`, entry);
  const view = await getGroupPricing(rt);
  const { cost, belowCostCount } = view.channelGroups.find(group => group.name === "gold");
  assert.deepEqual([cost.minCny, cost.maxCny, cost.knownChannels, cost.fixedChannels, cost.missingChannels, belowCostCount], [1.5, 1.5, 1, 1, 1, 2]);
  assert.deepEqual(cost.sources.map(source => source.kind), ["usage", "fixed", "unknown"]);
  entry.at -= 6 * 60000;
  const old = (await getGroupPricing(rt)).channelGroups.find(group => group.name === "gold").cost;
  assert.deepEqual([old.minCny, old.missingChannels], [null, 2]);
});

test("主站写权限和令牌失败按业务码处理，不转成控制台登录错误", async (t) => {
  const fixture = groupPricingFixture(t), { rt } = fixture;
  const view = await getGroupPricing(rt), input = applyInput(view.baseHash);
  fixture.put = () => Response.json({ success: false, code: "ACCESS_TOKEN_SCOPE_DENIED", message: "The token lacks permission: option:write" }, { status: 403 });
  await assert.rejects(applyGroupPricing(rt, input, actor), error => {
    assert.deepEqual(groupPricingErrorResponse(error), { status: 403, body: { error: "没有权限修改主站价格", code: "OWN_OPTION_WRITE_DENIED", reason: "scope", scope: "option:write" } });
    return true;
  });
  fixture.put = () => Response.json({ success: false }, { status: 401 });
  await assert.rejects(applyGroupPricing(rt, input, actor), error => {
    const { status, body } = groupPricingErrorResponse(error);
    assert.equal(status, 502);
    assert.equal(body.code, "OWN_OPTION_WRITE_FAILED");
    assert.equal(body.revision.status, "unchanged");
    return true;
  });
});

test("过滤客户用户组占位并透出 UserUsableGroups 分组描述，不漏有启用渠道或有专属价的隐藏分组", async (t) => {
  const fixture = groupPricingFixture(t);
  fixture.base = {
    gold: 1.6,
    alice: 10,
    zhangzhou: 10,
    orphan_client: 10,
    standby: 2.2,
    hidden_active: 1.5,
    hidden_override: 2.8,
  };
  fixture.overrides = {
    alice: { gold: 1.4, hidden_override: 2.4 },
    zhangzhou: { gold: 1.5 },
  };
  fixture.channels = [
    { id: 1, name: "渠道甲", status: 1, group: "gold,hidden_active" },
  ];
  fixture.usable = {
    gold: "主力黄金渠道",
    standby: "备用渠道，暂未开通道",
    zhangzhou: "",
  };
  const view = await getGroupPricing(fixture.rt);
  const names = view.channelGroups.map(g => g.name);
  assert.deepEqual(names, ["gold", "hidden_active", "hidden_override", "standby"]);
  assert.equal(view.channelGroups.find(g => g.name === "gold").description, "主力黄金渠道");
  assert.equal(view.channelGroups.find(g => g.name === "standby").description, "备用渠道，暂未开通道");
  assert.equal(view.channelGroups.find(g => g.name === "hidden_active").description, null);
});

test("客户批次只写一次，校验当前用户组与每个渠道，允许恢复仅该客户存在的专属价", async (t) => {
  const fixture = groupPricingFixture(t);
  const { rt } = fixture;
  fixture.overrides.alice.archived = 2;
  rt._userOpsDirectory.users.push({ group: "directory-only", username: "d", status: 1, role: 1 });
  const { baseHash } = await getGroupPricing(rt);
  const input = { baseHash, userGroup: "alice", changes: [{ channelGroup: "silver", action: "set", ratio: 1.7 },
    { channelGroup: "archived", action: "remove" }], note: "客户沟通调整" };
  for (const invalid of [{ ...input, channelGroup: "gold" }, { ...input, userGroup: "new" }, { baseHash },
    { ...input, changes: [{ channelGroup: "other", action: "remove" }] }, { ...input, changes: [] }]) {
    await assert.rejects(async () => applyGroupPricing(rt, invalid, actor), { code: "PRICING_INVALID_INPUT" });
  }
  const keys = [];
  fixture.put = (key, replace) => { keys.push(key); replace(); return Response.json({ success: true }); };
  const { revision, data } = await applyGroupPricing(rt, input, actor);
  assert.deepEqual(keys, ["GroupGroupRatio"]);
  assert.deepEqual(fixture.base, { gold: 1.6, legacy: 0 });
  assert.deepEqual(fixture.overrides.alice, { gold: 1.4, silver: 1.7 });
  assert.deepEqual(fixture.overrides.bob, { other: 0 });
  assert.equal(revision.channelGroup, null);
  assert.equal(revision.summary, "修改「alice」的 2 项专属价。客户沟通调整");
  assert.deepEqual(revision.changes.map(c => [c.channelGroup, c.applied]), [["silver", true], ["archived", true]]);
  await assert.rejects(applyGroupPricing(rt, input, actor), { code: "PRICING_STALE" });
  const added = await applyGroupPricing(rt, { ...input, baseHash: data.baseHash, userGroup: "directory-only", changes: [input.changes[0]] }, actor);
  assert.equal(added.revision.changes[0].userGroup, "directory-only");
});

test("客户批次部分回读后只回滚已确认的一项，回退记录保留跨组表头", async (t) => {
  const fixture = groupPricingFixture(t);
  const { rt } = fixture;
  const { baseHash } = await getGroupPricing(rt);
  fixture.put = () => {
    fixture.overrides.alice.silver = 1.7;
    return Response.json({ success: true });
  };
  const changes = [{ channelGroup: "silver", action: "set", ratio: 1.7 }, { channelGroup: "gold", action: "remove" }];
  let revision;
  await assert.rejects(applyGroupPricing(rt, { baseHash, userGroup: "alice", changes }, actor), error => {
    assert.equal(error.code, "OWN_OPTION_PARTIAL_WRITE");
    revision = error.revision;
    assert.deepEqual(revision.changes.map(change => change.applied), [true, false]);
    return true;
  });
  fixture.put = null;
  fixture.overrides.alice.gold = 1.42;
  const current = await getGroupPricing(rt), input = { revisionId: revision.id, baseHash: current.baseHash };
  const { preview } = await rollbackGroupPricing(rt, { ...input, dryRun: true }, actor);
  assert.equal(preview.channelGroup, null);
  assert.deepEqual(preview.changes.map(c => [c.channelGroup, c.afterRatio]), [["silver", null]]);
  const result = await rollbackGroupPricing(rt, input, actor);
  assert.equal(result.revision.channelGroup, null);
  assert.equal(result.revision.sourceRevisionId, revision.id);
  assert.deepEqual(fixture.overrides.alice, { gold: 1.42 });
});
