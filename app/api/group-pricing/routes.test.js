import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { COOKIE_NAME } from "../../../lib/auth.js";
import { errorText } from "../../../lib/error-copy.js";
import { groupPricingFixture, userAssignmentEnv } from "../../../server/test-support/group-pricing-fixture.js";

const hook = registerHooks({
  resolve(specifier, context, next) { return next(specifier === "next/server" ? "next/server.js" : specifier, context); },
  load(url, context, next) {
    if (url.endsWith("/lib/runtime.js")) return { format: "module", shortCircuit: true, source: "export const getRuntime = async () => globalThis.__pricingRuntime;" };
    return next(url, context);
  },
});
let get, apply, revisions, rollback, customers, createCustomerGroup, previewAssignment, assign, assignments, createChannelGroup, visibility, deleteChannelGroup;
try {
  ({ GET: get } = await import("./route.js"));
  ({ POST: apply } = await import("./apply/route.js"));
  ({ GET: revisions } = await import("./revisions/route.js"));
  ({ POST: rollback } = await import("./rollback/route.js"));
  ({ GET: customers } = await import("./customers/route.js"));
  ({ POST: createCustomerGroup } = await import("./customer-group/route.js"));
  ({ POST: previewAssignment } = await import("./assign-user/preview/route.js"));
  ({ POST: assign } = await import("./assign-user/route.js"));
  ({ GET: assignments } = await import("./assignments/route.js"));
  ({ POST: createChannelGroup } = await import("./channel-groups/route.js"));
  ({ PATCH: visibility } = await import("./channel-groups/visibility/route.js"));
  ({ POST: deleteChannelGroup } = await import("./channel-groups/delete/route.js"));
} finally { hook.deregister(); }

const request = (path = "", { body, login = true, raw, method = body || raw ? "POST" : "GET" } = {}) => new Request(`https://console.test/api/group-pricing${path}`, {
  method, body: raw ?? (body ? JSON.stringify(body) : undefined),
  headers: { ...(login ? { cookie: `${COOKIE_NAME}=valid` } : {}), ...(body || raw ? { "Content-Type": "application/json" } : {}) },
});
const read = async (promise, status = 200) => {
  const response = await promise;
  assert.equal(response.status, status);
  return response.json();
};

test("遗留双活时定价读取和改价返回冲突，不选第一站", async (t) => {
  const f = groupPricingFixture(t);
  globalThis.__pricingRuntime = f.rt;
  const page = await read(get(request()));
  const second = { ...f.station, id: "own-second" };
  f.rt.store.list = () => [f.station, second];
  const calls = f.calls.length;
  const code = "OWN_STATION_ALREADY_EXISTS";
  const expected = { code, error: errorText({ code }), stationIds: [f.station.id, second.id] };
  assert.deepEqual(await read(get(request()), 409), expected);
  assert.deepEqual(await read(customers(request("/customers")), 409), expected);
  const body = { mode: "keep_gap", channelGroup: "default", baseHash: page.baseHash, publicPriceCny: 3, confirmed: true };
  assert.deepEqual(await read(apply(request("/apply", { body })), 409), expected);
  assert.equal(f.calls.length, calls);
});

test("定价路由都要求会话，无主站、坏结构及主站读权限返回冻结业务码", async (t) => {
  const fixture = groupPricingFixture(t);
  globalThis.__pricingRuntime = fixture.rt;
  for (const [route, path, body, method] of [[get, ""], [revisions, "/revisions"], [apply, "/apply", {}], [rollback, "/rollback", {}], [customers, "/customers"],
    [createCustomerGroup, "/customer-group", {}], [previewAssignment, "/assign-user/preview", {}], [assign, "/assign-user", {}], [assignments, "/assignments"],
    [createChannelGroup, "/channel-groups", {}], [visibility, "/channel-groups/visibility", {}, "PATCH"], [deleteChannelGroup, "/channel-groups/delete", {}]]) {
    assert.equal((await read(route(request(path, { body, login: false, method })), 401)).code, "UNAUTHORIZED");
  }
  fixture.station.isOwn = false;
  assert.equal((await read(get(request()), 404)).code, "OWN_STATION_UNSET");
  fixture.station.isOwn = true;
  fixture.read = () => Response.json({ success: false, code: "ACCESS_TOKEN_SCOPE_DENIED", message: "Missing permission option:read" }, { status: 403 });
  const denied = await read(get(request()), 403);
  assert.deepEqual([denied.code, denied.reason, denied.scope], ["OWN_OPTION_READ_DENIED", "scope", "option:read"]);
  fixture.read = () => Response.json({ success: true, data: [] });
  assert.equal((await read(get(request()), 422)).code, "GROUP_RATIO_MALFORMED");
  fixture.read = () => Response.json({ success: false }, { status: 401 });
  assert.equal((await read(get(request()), 502)).code, "UPSTREAM_UNAVAILABLE");
  assert.equal((await read(apply(request("/apply", { raw: "{" })), 400)).code, "PRICING_INVALID_INPUT");
});

const createChannel = (body, status = 200) => read(createChannelGroup(request("/channel-groups", { body })), status);
const editVisibility = (body, status = 200) => read(visibility(request("/channel-groups/visibility", { method: "PATCH", body })), status);
const revertPricing = (body, status = 200) => read(rollback(request("/rollback", { body })), status);
const deleteChannel = (body, status = 200) => read(deleteChannelGroup(request("/channel-groups/delete", { body })), status);

test("删除预检只读并返回完整字段，签名绑定名称、操作者和现场价格", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const fixture = groupPricingFixture(t, { sellRate: 2 }), { rt } = fixture;
  globalThis.__pricingRuntime = rt;
  fixture.base = { ...fixture.base, Reserve: 2, Other: 3 };
  fixture.usable = { Reserve: " 原始说明 " };
  const { baseHash, own } = await read(get(request()));
  const store = rt._groupPricingStore;
  const audit = t.mock.method(store, "createRevision");
  const update = t.mock.method(store, "updateRevision");
  const removeMeta = t.mock.method(store, "deleteChannelGroupMeta");
  const input = { name: "Reserve", baseHash, dryRun: true };
  const callsBefore = fixture.calls.length;
  const result = await deleteChannel(input);
  const { preview, preview: { previewToken, checkedAtMs, expiresAtMs } } = result;
  assert.ok(previewToken);
  assert.deepEqual(result, { ok: true, preview: { name: "Reserve", mode: "upstream", baseHash, checkedAtMs: Date.now(),
    canDelete: true, blockers: [], warnings: [
      { code: "empty_usable_groups", message: "删除后主站将没有默认可用分组。" },
      { code: "unverified_tokens_and_runtime", message: "主站接口无法排查全站用户的旧 Token、历史订阅实例与未结异步任务；仅建议删除刚建错或确认未对外发过 Token 的空分组。" },
    ], removal: { inGroupRatio: true, publicRatio: 2, publicPriceCny: 4, inUserUsableGroups: true,
      upstreamDescription: "原始说明", hasLocalMeta: false, savedDescription: null }, previewToken, expiresAtMs: checkedAtMs + 600_000 } });
  assert.deepEqual(fixture.calls.slice(callsBefore).filter(([, path]) => ["/api/option/", "/api/channel/", "/api/user/", "/api/subscription/admin/plans"].includes(path))
    .map(([method, path]) => `${method} ${path}`).sort(), ["GET /api/channel/", "GET /api/option/", "GET /api/subscription/admin/plans", "GET /api/user/"]);

  const exec = { name: preview.name, confirmName: preview.name, confirmed: true, baseHash, previewToken };
  for (const fields of [{ confirmName: "reserve" }, { confirmed: false }, { note: "字".repeat(129) }, { previewToken: "" }]) {
    assert.equal((await deleteChannel({ ...exec, ...fields }, 400)).code, "PRICING_INVALID_INPUT");
  }
  for (const fields of [{ name: " " }, { name: "x,y" }, { name: "x\u0000y" }, { name: "组".repeat(65) }, { baseHash: "bad" }, { dryRun: "true" }]) {
    assert.equal((await deleteChannel({ ...input, ...fields }, 400)).code, "PRICING_INVALID_INPUT");
  }
  assert.equal((await deleteChannel({ ...input, name: "absent" }, 400)).error, "找不到要删除的渠道分组");
  const tampered = previewToken.slice(0, -1) + (previewToken.endsWith("0") ? "1" : "0");
  for (const fields of [{ previewToken: tampered }, { previewToken: `${previewToken}\n` }, { name: "Other", confirmName: "Other" }]) {
    assert.equal((await deleteChannel({ ...exec, ...fields }, 409)).code, "PRICING_STALE");
  }
  const verify = rt.sessions.verify;
  rt.sessions.verify = () => ({ v: 1, u: "another-operator" });
  assert.equal((await deleteChannel(exec, 409)).code, "PRICING_STALE");
  rt.sessions.verify = verify;
  t.mock.timers.setTime(expiresAtMs);
  assert.equal((await deleteChannel(exec, 409)).code, "PRICING_STALE");
  t.mock.timers.setTime(checkedAtMs);
  fixture.base.Other++;
  assert.equal((await deleteChannel(exec, 409)).code, "PRICING_STALE");
  fixture.base.Other--;
  fixture.station.authVersion = 2;
  const changedPage = await read(get(request()));
  assert.equal((await deleteChannel({ ...exec, baseHash: changedPage.baseHash }, 409)).code, "PRICING_STALE");
  assert.deepEqual([audit.mock.callCount(), update.mock.callCount(), removeMeta.mock.callCount()], [0, 0, 0]);
  assert.equal((await store.listRevisions({ stationId: own.id, namespaceKey: own.namespaceKey })).length, 0);
  assert.ok(fixture.calls.every(([method]) => method === "GET"));
});

const options = (fixture, key, value) => { fixture.extraOptions.push({ key, value: JSON.stringify(value) }); };
const catalogueError = status => Response.json({ success: false }, { status });
for (const [code, name, setUp, count] of [
  ["reserved_group", "DeFaUlT", f => { f.base.DeFaUlT = 1; }],
  ["reserved_group", "AUTO", f => { f.base.AUTO = 1; }],
  ["last_group_ratio", "Reserve", f => { f.base = { Reserve: 2 }; }],
  ["alias_conflict", "Reserve", f => { f.ratioAlias = { ...f.base }; }],
  ["alias_conflict", "svip", f => { f.base.svip = 1; }],
  ["alias_conflict", "vip", f => { f.base.vip = 1; }],
  ["has_channels", "Reserve", f => { f.channels = [1, 2, 3].map(status => ({ id: status, status, group: "rEsErVe,RESERVE" })); }, 3],
  ["has_customer_overrides", "Reserve", f => { f.overrides = { Reserve: {}, vip: { Reserve: 0 } }; }, 2],
  ["has_users", "Reserve", f => { f.users = [1, 10, 100].map(role => ({ id: role, username: String(role), role, group: "RESERVE",
    ...(role === 10 ? { deleted_at: "2026-01-01T00:00:00Z" } : {}) })); }, 3],
  ["in_auto_groups", "Reserve", f => { options(f, "AutoGroups", ["Reserve"]); }],
  ["in_special_usable_groups", "Reserve", f => { options(f, "group_ratio_setting.group_special_usable_group", { Reserve: {} }); }],
  ["in_special_usable_groups", "Reserve", f => { options(f, "group_ratio_setting.group_special_usable_group", { vip: { "-:Reserve": "" } }); }],
  ["in_topup_group_ratio", "Reserve", f => { options(f, "TopupGroupRatio", { Reserve: 0 }); }],
  ["in_rate_limit_groups", "Reserve", f => { options(f, "ModelRequestRateLimitGroup", { Reserve: [10, 20] }); }],
  ["in_request_plugins", "Reserve", f => { options(f, "request_plugin_setting", { instances: [
    { enabled: true, groups: ["Reserve"] }, { enabled: false, groups: ["Reserve"], config: { secret: "never-return" } },
  ] }); }, 2],
  ["in_request_plugins", "Reserve", f => { options(f, "request_plugin_setting", { Instances: [{ enabled: false, Groups: ["Reserve"] }] }); }, 1],
  ["in_subscription_plans", "Reserve", f => { f.readPlans = () => Response.json({ success: true, data: [
    { plan: { enabled: false, upgrade_group: "Reserve" } }, { enabled: true, downgrade_group: "Reserve" },
  ] }); }, 2],
  ["subscription_plans_unverified", "Reserve", f => { f.readPlans = () => catalogueError(403); }],
  ["subscription_plans_unverified", "Reserve", f => { f.readPlans = () => catalogueError(404); }],
  ["subscription_plans_unverified", "Reserve", f => {
    f.readPlans = () => Response.json({ success: true, data: { items: [{ upgrade_group: "Other" }], total: 2 } });
  }],
]) {
  test(`删除预检逐项阻止 ${code}（${name}）且零写入`, async (t) => {
    const fixture = groupPricingFixture(t);
    globalThis.__pricingRuntime = fixture.rt;
    fixture.base.Reserve = 2;
    setUp(fixture);
    const page = await read(get(request()));
    const { preview } = await deleteChannel({ name, baseHash: page.baseHash, dryRun: true });
    assert.deepEqual([preview.mode, preview.canDelete, preview.previewToken, preview.expiresAtMs], ["upstream", false, null, null]);
    assert.deepEqual(preview.blockers, [{ code, message: preview.blockers[0].message, ...(count === undefined ? {} : { count }) }]);
    assert.ok(preview.blockers[0].message);
    assert.doesNotMatch(JSON.stringify(preview), /never-return/);
    assert.ok(fixture.calls.every(([method]) => method === "GET"));
    assert.equal((await read(revisions(request("/revisions")))).revisions.length, 0);
  });
}

test("执行前重新读全量引用，返回结构化阻断或目录错误，保持零写入", async (t) => {
  const fixture = groupPricingFixture(t);
  globalThis.__pricingRuntime = fixture.rt;
  fixture.base.Reserve = 2;
  const { baseHash } = await read(get(request()));
  const { preview: { previewToken } } = await deleteChannel({ name: "Reserve", baseHash, dryRun: true });
  const input = { name: "Reserve", confirmName: "Reserve", baseHash, confirmed: true, previewToken };
  fixture.channels.push({ id: 198, status: 3, group: "RESERVE" });
  fixture.users.push({ id: 50, status: 2, role: 100, username: "super", group: "Reserve" });
  options(fixture, "TopupGroupRatio", { Reserve: 1 });
  fixture.readPlans = () => catalogueError(503);
  const blocked = await deleteChannel(input, 409);
  assert.equal(blocked.code, "PRICING_CHANNEL_GROUP_DELETE_BLOCKED");
  assert.deepEqual(Object.keys(blocked).sort(), ["blockers", "code", "error"]);
  assert.deepEqual(blocked.blockers.map(({ code, count }) => [code, count]), [
    ["has_channels", 1], ["has_users", 1], ["in_topup_group_ratio", undefined], ["subscription_plans_unverified", undefined],
  ]);
  fixture.readChannels = () => catalogueError(503);
  assert.equal((await deleteChannel(input, 502)).code, "PRICING_CATALOGUE_UNAVAILABLE");
  fixture.readChannels = null;
  fixture.readUsers = () => catalogueError(503);
  assert.equal((await deleteChannel(input, 502)).code, "PRICING_CATALOGUE_UNAVAILABLE");
  assert.ok(fixture.calls.every(([method]) => method === "GET"));
  assert.equal((await read(revisions(request("/revisions")))).revisions.length, 0);
});

test("套餐接口指出访问令牌少了权限时，预检返回明确提示", async (t) => {
  const fixture = groupPricingFixture(t);
  globalThis.__pricingRuntime = fixture.rt;
  fixture.base.Reserve = 2;
  const { baseHash } = await read(get(request()));
  const { preview } = await deleteChannel({ name: "Reserve", baseHash, dryRun: true });
  fixture.readPlans = () => Response.json({ success: false, code: "ACCESS_TOKEN_SCOPE_DENIED", scope: "billing:read" }, { status: 403 });
  const { preview: blocked } = await deleteChannel({ name: "Reserve", baseHash, dryRun: true });
  const blockers = [{ code: "subscription_plans_unverified", message: "主站访问令牌缺少读取订阅套餐的权限，请补齐令牌权限后再检查删除。" }];
  assert.deepEqual(blocked.blockers, blockers);
  assert.equal(blocked.previewToken, null);
  const result = await deleteChannel({ name: "Reserve", confirmName: "Reserve", baseHash, confirmed: true, previewToken: preview.previewToken }, 409);
  assert.deepEqual(result.blockers, blockers);
  assert.deepEqual(fixture.optionWrites, []);
});

for (const [field, changeWhileReading] of [
  ["说明", fixture => { fixture.usable.gold = " 主站新说明 "; }],
  ["公开倍率", fixture => { fixture.base.gold = 9; }],
  ["充值倍率", fixture => { options(fixture, "TopupGroupRatio", { Reserve: 1 }); }],
  ["分组别名", fixture => { fixture.ratioAlias = { ...fixture.base }; }],
]) {
  test(`首次整表写入前发现刷新目录期间的${field}变化，返回过期且零写入`, async (t) => {
    const fixture = groupPricingFixture(t), name = "Reserve";
    globalThis.__pricingRuntime = fixture.rt;
    fixture.base[name] = 2;
    fixture.usable = { gold: " 主力 ", [name]: "备用" };
    const { baseHash } = await read(get(request()));
    const { preview } = await deleteChannel({ name, baseHash, dryRun: true });
    fixture.readPlans = () => {
      changeWhileReading(fixture);
      return Response.json({ success: true, data: [] });
    };
    const result = await deleteChannel({ name, confirmName: name, confirmed: true, baseHash, previewToken: preview.previewToken }, 409);
    assert.equal(result.code, "PRICING_STALE");
    assert.deepEqual(fixture.optionWrites, []);
    assert.equal(fixture.usable[name], "备用");
    assert.equal((await read(revisions(request("/revisions")))).revisions.length, 0);
  });
}

for (const [variant, hasRatio, hasVisibility, expectedSteps] of [
  ["both", true, true, ["UserUsableGroups", "GroupRatio"]],
  ["ratio", true, false, ["GroupRatio"]],
  ["visibility", false, true, ["UserUsableGroups"]],
  ["local_only", false, false, []],
]) {
  test(`删除渠道分组的成功响应和写入顺序（${variant}）`, async (t) => {
    const fixture = groupPricingFixture(t), { rt } = fixture, name = "Reserve";
    globalThis.__pricingRuntime = rt;
    if (hasRatio) fixture.base[name] = 0;
    fixture.usable = { gold: " 保留原样 ", ...(hasVisibility ? { [name]: " 备用说明 " } : {}) };
    if (variant === "local_only") fixture.channels.push({ id: 30, group: name, status: 2 });
    const store = rt._groupPricingStore, namespaceKey = rt._ownUsersCache.namespaceKey;
    await store.upsertChannelGroupMeta({ stationId: "own", namespaceKey, groupName: name, savedDescription: "本地说明", createdByConsole: true, updatedAtMs: 1 });
    const initial = await read(get(request()));
    assert.equal(initial.channelGroups.some(group => group.name === name), true);
    if (variant === "local_only") fixture.channels.pop();
    const { baseHash } = initial;
    const { preview } = await deleteChannel({ name, baseHash, dryRun: true });
    const localOnly = variant === "local_only";
    assert.deepEqual([preview.mode, preview.canDelete, preview.blockers, preview.warnings.map(warning => warning.code)],
      [localOnly ? "local_only" : "upstream", true, [], localOnly ? [] : ["unverified_tokens_and_runtime"]]);
    assert.deepEqual(preview.removal, { inGroupRatio: hasRatio, publicRatio: hasRatio ? 0 : null, publicPriceCny: hasRatio ? 0 : null,
      inUserUsableGroups: hasVisibility, upstreamDescription: hasVisibility ? "备用说明" : null, hasLocalMeta: true, savedDescription: "本地说明" });
    const result = await deleteChannel({ name, confirmName: name, confirmed: true, baseHash, previewToken: preview.previewToken, note: " 删除空组 " });
    assert.deepEqual(Object.keys(result).sort(), ["data", "localOnly", "ok", "revision", "status"]);
    assert.deepEqual([result.ok, result.status, result.localOnly, result.revision.status, result.revision.kind, result.revision.channelGroup],
      [true, "applied", localOnly, "applied", "delete_channel_group", name]);
    assert.match(result.revision.summary, /删除空组$/);
    assert.equal(Object.hasOwn(result.revision, "before"), false);
    assert.equal(Object.hasOwn(result.revision, "target"), false);
    assert.equal(Object.hasOwn(result.revision, "after"), false);
    const expectedTargets = { UserUsableGroups: "channel_group_delete_visibility", GroupRatio: "channel_group_delete_ratio" };
    assert.deepEqual(result.revision.changes.map(change => [change.target, change.applied]),
      localOnly ? [["channel_group_delete_meta", true]] : expectedSteps.map(key => [expectedTargets[key], true]));
    if (localOnly) assert.deepEqual(result.revision.changes, [{ target: "channel_group_delete_meta", channelGroup: name, userGroup: null,
      action: "remove", beforeDescription: "本地说明", afterDescription: null, applied: true }]);
    assert.deepEqual(fixture.optionWrites.map(write => write.key), expectedSteps);
    assert.deepEqual(fixture.usable, { gold: " 保留原样 " });
    assert.deepEqual(fixture.base, { gold: 1.6, legacy: 0 });
    assert.equal(await store.getChannelGroupMeta("own", namespaceKey, name), null);
    assert.equal(result.data.channelGroups.some(group => group.name === name), false);
    assert.notEqual(result.data.baseHash, baseHash);
    assert.equal((await read(get(request()))).baseHash, result.data.baseHash);
    assert.equal(Object.hasOwn(rt._userGroups, "ratios"), localOnly);
  });
}

test("仅本地说明的分组仍有渠道使用时，预检和执行都不写删除记录", async (t) => {
  const fixture = groupPricingFixture(t), { rt } = fixture, name = "Reserve";
  globalThis.__pricingRuntime = rt;
  const store = rt._groupPricingStore, namespaceKey = rt._ownUsersCache.namespaceKey;
  const original = await store.upsertChannelGroupMeta({ stationId: "own", namespaceKey, groupName: name, savedDescription: "备用", updatedAtMs: 1 });
  const channel = { id: 30, group: "RESERVE", status: 1 };
  fixture.channels.push(channel);
  const { baseHash } = await read(get(request()));
  const input = { name, baseHash, dryRun: true };
  const { preview: blocked } = await deleteChannel(input);
  assert.equal(blocked.mode, "local_only");
  assert.equal(blocked.canDelete, false);
  assert.deepEqual(blocked.blockers.map(({ code, count }) => [code, count]), [["has_channels", 1]]);
  fixture.channels.pop();
  const { preview } = await deleteChannel(input);
  assert.equal(preview.canDelete, true);
  fixture.channels.push(channel);
  const result = await deleteChannel({ name, confirmName: name, confirmed: true, baseHash, previewToken: preview.previewToken }, 409);
  assert.equal(result.code, "PRICING_CHANNEL_GROUP_DELETE_BLOCKED");
  assert.deepEqual(result.blockers, blocked.blockers);
  assert.deepEqual(await store.getChannelGroupMeta("own", namespaceKey, name), original);
  assert.equal(await store.latestGroupRevisionId("own", namespaceKey, name), null);
  assert.deepEqual(fixture.optionWrites, []);
});

test("仅由渠道或专属价引用的分组返回阻止删除的原因", async (t) => {
  const fixture = groupPricingFixture(t);
  globalThis.__pricingRuntime = fixture.rt;
  const { baseHash, channelGroups } = await read(get(request()));
  for (const [name, reason] of [["silver", "has_channels"], ["other", "has_customer_overrides"]]) {
    assert.ok(channelGroups.some(group => group.name === name && !group.inGroupRatio));
    const { preview } = await deleteChannel({ name, baseHash, dryRun: true });
    assert.deepEqual([preview.canDelete, preview.previewToken, preview.expiresAtMs], [false, null, null]);
    assert.deepEqual(preview.blockers.map(({ code, count }) => [code, count]), [[reason, 1]]);
    assert.deepEqual([preview.removal.inGroupRatio, preview.removal.inUserUsableGroups, preview.removal.hasLocalMeta], [false, false, false]);
  }
  const unknown = await deleteChannel({ name: "missing", baseHash, dryRun: true }, 400);
  assert.deepEqual([unknown.code, unknown.error], ["PRICING_INVALID_INPUT", "找不到要删除的渠道分组"]);
  assert.deepEqual(fixture.optionWrites, []);
  assert.deepEqual((await read(revisions(request("/revisions")))).revisions, []);
});

test("分组删除后按原参数重建，指纹相同也不能重放旧删除令牌", async (t) => {
  const fixture = groupPricingFixture(t), name = "Reserve";
  globalThis.__pricingRuntime = fixture.rt;
  const initial = await read(get(request()));
  const create = { name, defaultUsable: true, confirmed: true, publicRatio: 2, description: "备用" };
  const added = await createChannel({ ...create, baseHash: initial.baseHash });
  const { baseHash } = added.data;
  const { preview } = await deleteChannel({ name, baseHash, dryRun: true });
  const execute = { name, confirmName: name, confirmed: true, baseHash, previewToken: preview.previewToken };
  const deleted = await deleteChannel(execute);
  const recreated = await createChannel({ ...create, baseHash: deleted.data.baseHash });
  assert.equal(recreated.data.baseHash, baseHash);
  const writes = fixture.optionWrites.length;
  assert.equal((await deleteChannel(execute, 409)).code, "PRICING_STALE");
  assert.equal(fixture.optionWrites.length, writes);
  assert.equal(fixture.usable[name], create.description);
  assert.equal(fixture.base[name], create.publicRatio);
  const { preview: renewed } = await deleteChannel({ name, baseHash, dryRun: true });
  assert.notEqual(renewed.previewToken, preview.previewToken);
  assert.equal((await deleteChannel({ ...execute, previewToken: renewed.previewToken })).status, "applied");
});

test("主站外删后定价页留下系统删除记录，旧专属价恢复被阻止", async (t) => {
  const fixture = groupPricingFixture(t), { rt } = fixture, name = "Reserve";
  globalThis.__pricingRuntime = rt;
  fixture.base[name] = 2;
  fixture.usable[name] = "备用";
  fixture.overrides.alice[name] = 0.5;
  const store = rt._groupPricingStore, namespaceKey = rt._ownUsersCache.namespaceKey;
  await store.upsertChannelGroupMeta({ stationId: "own", namespaceKey, groupName: name, savedDescription: "本地说明", updatedAtMs: 1 });
  const initial = await read(get(request()));
  const removedPrice = await read(apply(request("/apply", { body: { channelGroup: name, baseHash: initial.baseHash,
    overrideChanges: [{ userGroup: "alice", action: "remove" }] } })));
  assert.equal(Object.hasOwn(fixture.overrides.alice, name), false);
  delete fixture.base[name];
  delete fixture.usable[name];
  const after = await read(get(request()));
  assert.equal(await store.getChannelGroupMeta("own", namespaceKey, name), null);
  const history = (await read(revisions(request("/revisions")))).revisions;
  const [cleanup] = history;
  assert.deepEqual([cleanup.channelGroup, cleanup.kind, cleanup.actor, cleanup.status], [name, "delete_channel_group", "system", "applied"]);
  assert.deepEqual(cleanup.changes, [{ target: "channel_group_delete_meta", channelGroup: name, userGroup: null, action: "remove",
    beforeDescription: "本地说明", afterDescription: null, applied: true }]);
  assert.equal((await store.latestConfirmedDeleteRevisionIds("own", namespaceKey)).get(name), cleanup.id);
  const input = { revisionId: removedPrice.revision.id, baseHash: after.baseHash };
  const { preview } = await revertPricing({ ...input, dryRun: true });
  assert.deepEqual(preview.conflicts, [{ target: "override", channelGroup: name, userGroup: "alice", reason: "group_deleted" }]);
  assert.deepEqual((await revertPricing(input, 409)).conflicts, preview.conflicts);
  assert.deepEqual(fixture.optionWrites.map(write => write.key), ["GroupGroupRatio"]);
});

test("删除审计禁止直接恢复，同名重建后仍阻止早于删除的隐藏和调价记录", async (t) => {
  const fixture = groupPricingFixture(t), name = "Reserve";
  globalThis.__pricingRuntime = fixture.rt;
  fixture.base[name] = 1;
  fixture.usable = { gold: "", [name]: "备用" };
  const page = await read(get(request()));
  const priced = await read(apply(request("/apply", { body: { channelGroup: name, baseHash: page.baseHash, publicChange: { action: "set", ratio: 2 } } })));
  const hidden = await editVisibility({ name, baseHash: priced.data.baseHash, defaultUsable: false, confirmed: true });
  const { preview } = await deleteChannel({ name, baseHash: hidden.data.baseHash, dryRun: true });
  const deletion = await deleteChannel({ name, confirmName: name, confirmed: true, baseHash: preview.baseHash, previewToken: preview.previewToken });
  for (const dryRun of [true, false]) {
    const result = await revertPricing({ revisionId: deletion.revision.id, baseHash: deletion.data.baseHash, dryRun }, 400);
    assert.deepEqual(result, { code: "PRICING_INVALID_INPUT", error: "删除分组的记录不能直接恢复，如需使用请重新新建渠道分组" });
  }
  const recreated = await createChannel({ name, baseHash: deletion.data.baseHash, defaultUsable: false, confirmed: true, publicRatio: 2 });
  const writes = fixture.optionWrites.length;
  for (const [revision, target] of [[priced.revision, "public"], [hidden.revision, "channel_group_visibility"]]) {
    const input = { revisionId: revision.id, baseHash: recreated.data.baseHash };
    const { preview: undo } = await revertPricing({ ...input, dryRun: true });
    assert.deepEqual(undo.changes, []);
    assert.deepEqual(undo.conflicts, [{ target, channelGroup: name, userGroup: null, reason: "group_deleted" }]);
    const blocked = await revertPricing(input, 409);
    assert.equal(blocked.code, "PRICING_ROLLBACK_CONFLICT");
    assert.deepEqual(blocked.conflicts, undo.conflicts);
  }
  assert.equal(fixture.optionWrites.length, writes);
});

test("主站外部删倍率后，旧隐藏记录无法重新加入默认可用组", async (t) => {
  const fixture = groupPricingFixture(t), name = "Reserve";
  globalThis.__pricingRuntime = fixture.rt;
  fixture.base[name] = 1;
  fixture.usable = { gold: "", [name]: "备用" };
  fixture.channels.push({ id: 30, group: name, status: 2 });
  const initial = await read(get(request()));
  const hidden = await editVisibility({ name, baseHash: initial.baseHash, defaultUsable: false, confirmed: true });
  delete fixture.base[name];
  const page = await read(get(request()));
  const input = { revisionId: hidden.revision.id, baseHash: page.baseHash };
  const { preview } = await revertPricing({ ...input, dryRun: true });
  assert.deepEqual(preview.changes, []);
  assert.deepEqual(preview.conflicts, [{ target: "channel_group_visibility", channelGroup: name, userGroup: null, reason: "missing_group_ratio" }]);
  const result = await revertPricing(input, 409);
  assert.equal(result.code, "PRICING_ROLLBACK_CONFLICT");
  assert.deepEqual(result.conflicts, preview.conflicts);
  assert.equal(fixture.optionWrites.length, 1);
});

test("渠道组路由返回冻结字段，说明能开关、修改和在隐藏时本地保存", async (t) => {
  const fixture = groupPricingFixture(t);
  globalThis.__pricingRuntime = fixture.rt;
  fixture.usable = { gold: "  主力组  " };
  const { baseHash } = await read(get(request()));
  const input = { name: "Reserve", baseHash, description: "首版说明", confirmed: true, publicRatio: 2, defaultUsable: false };
  const created = await createChannel(input);
  assert.deepEqual(Object.keys(created).sort(), ["data", "ok", "revision", "status"]);
  assert.equal(created.revision.kind, "create_channel_group");
  const group = created.data.channelGroups.find(group => group.name === "Reserve");
  assert.deepEqual(Object.keys(group).sort(), ["name", "description", "defaultUsable", "upstreamDescription", "savedDescription",
    "disabledChannelCount", "managedByConsole", "inAutoGroups", "specialUsableRuleCount", "inGroupRatio", "publicRatio", "publicPriceCny",
    "overrideCount", "belowCostCount", "channelCount", "cost", "overrides"].sort());
  const visibilityInput = { name: "Reserve", baseHash: created.data.baseHash, description: "仅后台说明", defaultUsable: false, confirmed: true };
  const local = await editVisibility(visibilityInput);
  assert.deepEqual(Object.keys(local).sort(), ["data", "localOnly", "ok", "revision", "status"]);
  assert.equal(local.revision, null);
  assert.equal(local.localOnly, true);
  assert.equal(local.data.channelGroups.find(group => group.name === "Reserve").description, "仅后台说明");
  assert.equal(fixture.optionWrites.length, 1);
  assert.notEqual(local.data.baseHash, visibilityInput.baseHash);
  assert.equal((await read(get(request()))).baseHash, local.data.baseHash);
  assert.equal((await editVisibility({ ...visibilityInput, description: "旧页面的另一份说明" }, 409)).code, "PRICING_STALE");
  const latestInput = { ...visibilityInput, baseHash: local.data.baseHash };
  assert.equal((await editVisibility(latestInput, 400)).code, "PRICING_INVALID_INPUT");
  const open = await editVisibility({ ...latestInput, defaultUsable: true, description: "打开说明" });
  assert.equal(open.revision.kind, "channel_visibility");
  assert.equal(open.data.channelGroups.find(group => group.name === "Reserve").upstreamDescription, "打开说明");
  assert.equal((await editVisibility(visibilityInput, 409)).code, "PRICING_STALE");
  const edit = await editVisibility({ ...visibilityInput, baseHash: open.data.baseHash, defaultUsable: true, description: "更新说明" });
  const close = await editVisibility({ ...visibilityInput, baseHash: edit.data.baseHash, description: "" });
  const hidden = close.data.channelGroups.find(group => group.name === "Reserve");
  assert.deepEqual([hidden.defaultUsable, hidden.upstreamDescription, hidden.savedDescription, hidden.description, hidden.managedByConsole],
    [false, null, "更新说明", "更新说明", true]);
  assert.deepEqual(fixture.usable, { gold: "  主力组  " });
  const history = await read(revisions(request("/revisions?channelGroup=Reserve")));
  assert.deepEqual(history.revisions.map(row => row.kind), ["channel_visibility", "channel_visibility", "channel_visibility", "create_channel_group"]);
});

test("回滚旧的首次公开价记录会保留后来由控制台同名创建的倍率键", async (t) => {
  const fixture = groupPricingFixture(t);
  globalThis.__pricingRuntime = fixture.rt;
  const { baseHash } = await read(get(request()));
  const old = await read(apply(request("/apply", { body: { baseHash, channelGroup: "silver",
    publicChange: { action: "set", ratio: 2 } } })));
  assert.equal(old.revision.changes[0].beforeRatio, null);
  const original = await fixture.rt._groupPricingStore.getRevision(old.revision.id);
  assert.equal(Object.hasOwn(original.target, "userUsableGroupsRaw"), false);

  delete fixture.base.silver;
  fixture.channels[0].group = "gold";
  const current = await read(get(request()));
  const created = await createChannel({ name: "silver", baseHash: current.baseHash, publicRatio: 2, defaultUsable: false, confirmed: true });
  const undo = { revisionId: old.revision.id, baseHash: created.data.baseHash };
  const { preview } = await revertPricing({ ...undo, dryRun: true });
  assert.deepEqual([preview.retainedChannelGroups, preview.changes, preview.conflicts], [["silver"], [], []]);
  const writes = fixture.optionWrites.length;
  const result = await revertPricing(undo);
  assert.deepEqual([result.retainedChannelGroups, result.revision, fixture.base.silver], [["silver"], null, 2]);
  assert.equal(fixture.optionWrites.length, writes);
});

test("历史可用性回滚与之后本地保存的说明冲突，预览和执行都保留后来编辑", async (t) => {
  const fixture = groupPricingFixture(t);
  globalThis.__pricingRuntime = fixture.rt;
  fixture.usable.gold = "原主站说明";
  const { baseHash } = await read(get(request()));
  const input = { name: "gold", baseHash, defaultUsable: false, confirmed: true, description: "历史说明" };
  const hidden = await editVisibility(input);
  const local = await editVisibility({ ...input, baseHash: hidden.data.baseHash, description: "后来保存的说明" });
  const undo = { revisionId: hidden.revision.id, baseHash: local.data.baseHash };
  const { preview } = await revertPricing({ ...undo, dryRun: true });
  assert.deepEqual(preview.changes, []);
  assert.deepEqual(preview.conflicts, [{ target: "channel_group_visibility", channelGroup: "gold", userGroup: null,
    expectedDescription: "历史说明", currentDescription: "后来保存的说明", expectedDefaultUsable: false, currentDefaultUsable: false }]);
  const error = await revertPricing(undo, 409);
  assert.equal(error.code, "PRICING_ROLLBACK_CONFLICT");
  assert.deepEqual(error.conflicts, preview.conflicts);
  const group = (await read(get(request()))).channelGroups.find(group => group.name === "gold");
  assert.deepEqual([group.defaultUsable, group.savedDescription, fixture.optionWrites.length], [false, "后来保存的说明", 1]);
});

test("已有空组可隐藏并保留长说明，超出存储上限则在写主站之前拒绝", async (t) => {
  const fixture = groupPricingFixture(t);
  globalThis.__pricingRuntime = fixture.rt;
  fixture.base.Standalone = 2;
  const supported = "字".repeat(20000);
  fixture.usable = { Standalone: supported, gold: "要保留" };
  const { baseHash } = await read(get(request()));
  const input = { name: "Standalone", baseHash, defaultUsable: false, confirmed: true };
  const hidden = await editVisibility(input);
  assert.equal(hidden.revision.status, "applied");
  const page = await read(get(request()));
  const group = page.channelGroups.find(group => group.name === "Standalone");
  assert.deepEqual([group.defaultUsable, group.managedByConsole, group.savedDescription, group.channelCount], [false, false, supported, 0]);
  const local = await editVisibility({ ...input, baseHash: page.baseHash, description: "改过的说明" });
  assert.equal(local.data.channelGroups.find(group => group.name === "Standalone").savedDescription, "改过的说明");
  fixture.usable.Standalone = `${supported}字`;
  const latest = await read(get(request()));
  const rejected = await editVisibility({ ...input, baseHash: latest.baseHash }, 400);
  assert.equal(rejected.code, "PRICING_INVALID_INPUT");
  assert.equal(fixture.usable.Standalone, `${supported}字`);
  assert.equal(fixture.optionWrites.length, 1);
  assert.deepEqual((await read(revisions(request("/revisions?channelGroup=Standalone")))).revisions.map(row => row.status), ["applied"]);
});

test("没有公开价的渠道组先保存倍率，之后才可加入默认可用组", async (t) => {
  const fixture = groupPricingFixture(t);
  globalThis.__pricingRuntime = fixture.rt;
  const { baseHash, channelGroups } = await read(get(request()));
  assert.equal(channelGroups.find(group => group.name === "silver").inGroupRatio, false);
  const input = { name: "silver", baseHash, defaultUsable: true, confirmed: true };
  const rejected = await editVisibility(input, 400);
  assert.deepEqual([rejected.code, rejected.error], ["PRICING_INVALID_INPUT", "请先为该渠道分组保存公开价，再加入默认可用组"]);
  assert.deepEqual(fixture.optionWrites, []);
  const saved = await read(apply(request("/apply", { body: { baseHash, channelGroup: "silver",
    publicChange: { action: "set", ratio: 2 } } })));
  const opened = await editVisibility({ ...input, baseHash: saved.data.baseHash });
  assert.equal(opened.data.channelGroups.find(group => group.name === "silver").defaultUsable, true);
});

test("仅在主站默认可用组里的分组可保存首次公开价", async (t) => {
  const fixture = groupPricingFixture(t), name = "VisibilityOnly";
  globalThis.__pricingRuntime = fixture.rt;
  fixture.usable = { [name]: "" };
  const { baseHash, channelGroups } = await read(get(request()));
  const group = channelGroups.find(group => group.name === name);
  assert.deepEqual([group.inGroupRatio, group.defaultUsable, group.channelCount], [false, true, 0]);
  const saved = await read(apply(request("/apply", { body: { baseHash, channelGroup: name, publicChange: { action: "set", ratio: 1 } } })));
  assert.deepEqual([saved.revision.changes[0].beforeRatio, saved.revision.changes[0].afterRatio], [null, 1]);
  assert.equal(saved.data.channelGroups.find(group => group.name === name).inGroupRatio, true);
  assert.deepEqual(fixture.optionWrites.map(({ key }) => key), ["GroupRatio"]);
  assert.deepEqual(fixture.usable, { [name]: "" });
});

test("渠道可用性回滚使用最新的其他说明，冲突时不写入，恢复建组不会删除公开价", async (t) => {
  const fixture = groupPricingFixture(t);
  globalThis.__pricingRuntime = fixture.rt;
  const initial = await read(get(request()));
  const created = await createChannel({ name: "Reserve", baseHash: initial.baseHash, publicRatio: 2,
    description: "上游说明", defaultUsable: true, confirmed: true });
  const close = await editVisibility({ name: "Reserve", baseHash: created.data.baseHash,
    description: "后台说明", defaultUsable: false, confirmed: true });
  fixture.usable.gold = " 别处改的内容 ";
  const latest = await read(get(request()));
  const reopened = await revertPricing({ revisionId: close.revision.id, baseHash: latest.baseHash });
  assert.equal(reopened.revision.kind, "rollback");
  assert.deepEqual(fixture.usable, { gold: " 别处改的内容 ", Reserve: "上游说明" });
  assert.equal(reopened.data.channelGroups.find(group => group.name === "Reserve").savedDescription, "上游说明");
  fixture.usable.Reserve = " 上游另改 ";
  const changed = await read(get(request()));
  const undo = { revisionId: created.revision.id, baseHash: changed.baseHash };
  const writes = fixture.optionWrites.length;
  const conflict = await revertPricing(undo, 409);
  assert.equal(conflict.code, "PRICING_ROLLBACK_CONFLICT");
  assert.deepEqual(conflict.conflicts, [{ target: "channel_group_visibility", channelGroup: "Reserve", userGroup: null,
    expectedDefaultUsable: true, currentDefaultUsable: true, expectedDescription: "上游说明", currentDescription: " 上游另改 " }]);
  assert.equal(fixture.optionWrites.length, writes);
  fixture.usable.Reserve = "上游说明";
  const restored = { ...undo, baseHash: (await read(get(request()))).baseHash };
  const { preview } = await revertPricing({ ...restored, dryRun: true });
  assert.deepEqual(preview.retainedChannelGroups, ["Reserve"]);
  assert.deepEqual(preview.changes.map(change => change.target), ["channel_group_visibility"]);
  const result = await revertPricing(restored);
  assert.deepEqual(result.retainedChannelGroups, ["Reserve"]);
  assert.equal(fixture.base.Reserve, 2);
  assert.deepEqual(fixture.usable, { gold: " 别处改的内容 " });
});

test("渠道组写入校验、纯客户占位保护及主站读写权限错误", async (t) => {
  const fixture = groupPricingFixture(t);
  globalThis.__pricingRuntime = fixture.rt;
  fixture.base.customer = 3;
  fixture.overrides.customer = { gold: 2 };
  const initial = await read(get(request()));
  const input = { name: "Reserve", baseHash: initial.baseHash, publicRatio: 2, description: "说明", defaultUsable: true, confirmed: true };
  for (const edit of [{ name: " " }, { name: "auto" }, { name: "Auto" }, { name: "default" }, { name: "DEFAULT" }, { name: "a,b" }, { name: "a\tb" }, { name: "组".repeat(65) },
    { publicRatio: 0 }, { publicRatio: "2" }, { publicRatio: 1001 }, { publicRatio: 1e-8 }, { description: 1 }, { description: "a\nb" },
    { description: "字".repeat(201) }, { defaultUsable: 1 }, { confirmed: false }, { baseHash: "bad" }, { note: "字".repeat(129) }]) {
    assert.equal((await createChannel({ ...input, ...edit }, 400)).code, "PRICING_INVALID_INPUT");
  }
  const editing = { ...input, name: "gold" };
  for (const name of ["customer", "missing", "auto"]) {
    assert.equal((await editVisibility({ ...editing, name }, 400)).code, "PRICING_INVALID_INPUT");
  }
  assert.equal(fixture.optionWrites.length, 0);
  fixture.read = () => Response.json({ success: false, code: "ACCESS_TOKEN_SCOPE_DENIED", message: "Missing permission option:read" }, { status: 403 });
  const deniedRead = await editVisibility(editing, 403);
  assert.deepEqual([deniedRead.code, deniedRead.reason, deniedRead.scope], ["OWN_OPTION_WRITE_DENIED", "scope", "option:read"]);
  fixture.read = null;
  fixture.put = () => Response.json({ success: false, code: "ACCESS_TOKEN_SCOPE_DENIED", message: "Missing permission option:write" }, { status: 403 });
  const deniedWrite = await editVisibility(editing, 403);
  assert.deepEqual([deniedWrite.code, deniedWrite.reason, deniedWrite.scope, deniedWrite.revision.status],
    ["OWN_OPTION_WRITE_DENIED", "scope", "option:write", "unchanged"]);
  assert.doesNotMatch(deniedWrite.error, /生效|核对|核验|快照|覆盖|口径|不可用|归属|消耗|读取失败|查询失败|兜底|降级|凭据|凭证|版本号|待办|待处理/);
});

test("客户搜索只读记忆或数据库中的当前目录，筛选普通用户并限制返回字段", async (t) => {
  const { rt, station, calls } = groupPricingFixture(t);
  globalThis.__pricingRuntime = rt;
  const alice = { id: 11, username: "alice", displayName: "爱丽丝", group: "gold", status: 1 };
  const zoe = { id: 12, username: "zoe", displayName: "Legacy Name", group: "vip-A", status: 2 };
  const { displayName, ...legacy } = zoe;
  const directory = { stationId: station.id, at: 1796365837188, users: [
    { ...legacy, role: 1, display_name: displayName, quotaUsd: 15 }, { ...alice, role: 1, remark: "private" },
    { id: 1, username: "admin", group: "gold", status: 1, role: 10 },
  ] };
  rt._userOpsDirectory = directory;
  const search = (query = "", status = 200) => read(customers(request(`/customers${query}`)), status);
  assert.deepEqual(await search("?q=&limit=1"), { customers: [alice], directoryAt: directory.at, truncated: true });
  for (const q of [" ALI ", "爱丽丝", "GOLD"]) {
    assert.deepEqual(await search(`?q=${encodeURIComponent(q)}`), { customers: [alice], directoryAt: directory.at, truncated: false });
  }
  assert.deepEqual((await search("?q=LEGACY")).customers, [zoe]);
  assert.deepEqual((await search()).customers, [alice, zoe]);
  for (const query of ["?limit=0", "?limit=51", "?limit=1.5", "?limit=", "?limit=2e1", `?q=${"a".repeat(129)}`]) {
    assert.equal((await search(query, 400)).code, "PRICING_INVALID_INPUT");
  }
  rt._userOpsDirectory = { ...directory, stationId: "other" };
  assert.deepEqual(await search(), { customers: [], directoryAt: null, truncated: false });
  rt._userOpsStore = { getDirectory: async (id) => { assert.equal(id, station.id); return directory; } };
  assert.deepEqual((await search("?q=VIP-a")).customers, [zoe]);
  station.isOwn = false;
  assert.equal((await search("", 404)).code, "OWN_STATION_UNSET");
  assert.deepEqual(calls, []);
});

test("冻结的写回、分页历史、回滚预览和冲突结构", async (t) => {
  const fixture = groupPricingFixture(t);
  globalThis.__pricingRuntime = fixture.rt;
  const page = await read(get(request()));
  assert.deepEqual(Object.keys(page).sort(), ["aliasKeysPresent", "asOf", "assignableUserGroups", "baseHash", "channelGroups", "own", "pendingRevision", "summary", "tz", "userGroups"]);
  const submit = { baseHash: page.baseHash, channelGroup: "gold", publicChange: { action: "set", ratio: 2 }, overrideChanges: [] };
  const success = await read(apply(request("/apply", { body: submit })));
  assert.deepEqual(Object.keys(success).sort(), ["data", "ok", "revision", "status"]);
  const { revision, data } = success;
  assert.deepEqual(Object.keys(revision).sort(), ["actor", "changes", "channelGroup", "createdAtMs", "errorMessage", "floorCny", "id", "kind",
    "sellRate", "sellRateConfigured", "sourceRevisionId", "stationId", "status", "summary", "updatedAtMs"].sort());
  assert.equal(revision.actor, "operator");
  const history = await read(revisions(request("/revisions?limit=1&channelGroup=gold")));
  assert.deepEqual(history, { revisions: [revision], hasMore: false });
  assert.deepEqual(await read(revisions(request(`/revisions?beforeId=${revision.id}`))), { revisions: [], hasMore: false });
  const undo = { revisionId: revision.id, baseHash: data.baseHash };
  const dry = await read(rollback(request("/rollback", { body: { ...undo, dryRun: true } })));
  assert.deepEqual(Object.keys(dry.preview).sort(), ["changes", "channelGroup", "conflicts", "retainedUserGroups", "revisionId"]);
  assert.equal(dry.preview.changes[0].afterRatio, 1.6);
  fixture.base.gold = 3;
  assert.equal((await read(rollback(request("/rollback", { body: undo })), 409)).code, "PRICING_STALE");
  undo.baseHash = (await read(get(request()))).baseHash;
  const expected = [{ target: "public", channelGroup: "gold", userGroup: null, expectedRatio: 2, currentRatio: 3 }];
  const conflictPreview = await read(rollback(request("/rollback", { body: { ...undo, dryRun: true } })));
  assert.deepEqual(conflictPreview.preview.conflicts, expected);
  const conflict = await read(rollback(request("/rollback", { body: undo })), 409);
  assert.deepEqual([conflict.code, conflict.conflicts], ["PRICING_ROLLBACK_CONFLICT", expected]);
});

test("换组关闭时零上游请求，开启后只接受实时报出的精确版本", async (t) => {
  userAssignmentEnv(t, "0");
  const fixture = groupPricingFixture(t);
  globalThis.__pricingRuntime = fixture.rt;
  const path = "/assign-user/preview", body = { userId: 11, toGroup: "gold" };
  const preview = (status = 200) => read(previewAssignment(request(path, { body })), status);
  const wrongVersion = (result) => assert.deepEqual([result.code, result.reason], ["USER_ASSIGN_DISABLED", "unsupported_version"]);
  const disabled = await preview(403);
  assert.deepEqual([disabled.code, disabled.reason, fixture.calls.length], ["USER_ASSIGN_DISABLED", "disabled", 0]);
  // 系统设置里开启后同样即时放行（无需重启容器）
  fixture.rt.store.data.settings.groupPricingUserAssignEnabled = true;
  assert.equal((await preview()).ok, true);
  fixture.rt.store.data.settings.groupPricingUserAssignEnabled = false;
  fixture.calls.length = 0;
  const execute = { ...body, expectedGroup: "default", userPreviewHash: "a".repeat(64), previewExpiresAtMs: Date.now() + 60000,
    acknowledgeRoutingRisk: true };
  assert.equal((await read(assign(request("/assign-user", { body: execute })), 403)).reason, "disabled");
  const disabledHistory = await read(assignments(request("/assignments")), 403);
  assert.deepEqual([disabledHistory.code, disabledHistory.reason], ["USER_ASSIGN_DISABLED", "disabled"]);
  assert.equal(fixture.calls.length, 0);
  process.env.GROUP_PRICING_USER_ASSIGN_ENABLED = "1";
  for (const version of ["v0.11.0", "v0.11.2", "v1.0.0-rc.52", "v1.0.0-rc.51-dev", "vv1.0.0-rc.51", "1.0.0", "", null]) {
    fixture.version = version;
    wrongVersion(await preview(403));
    wrongVersion(await read(assign(request("/assign-user", { body: execute })), 403));
  }
  assert.ok(fixture.calls.every(([method, pathname]) => method === "GET" && pathname === "/api/status"));
  fixture.readStatus = () => Response.json({ success: false }, { status: 503 });
  assert.equal((await preview(502)).code, "UPSTREAM_UNAVAILABLE");
  fixture.readStatus = null;
  fixture.version = " v1.0.0-rc.51 ";
  assert.equal((await preview()).targetHasEnabledChannel, null);
  fixture.user.role = 10;
  const denied = await preview(403);
  assert.deepEqual([denied.code, denied.reason, Object.hasOwn(denied, "scope")], ["OWN_USER_ACCESS_DENIED", "target_role", false]);
  assert.equal((await read(previewAssignment(request(path, { body: { ...body, userId: 999 } })), 404)).code, "USER_ASSIGN_USER_NOT_FOUND");
  assert.equal(fixture.userWrites.length, 0);
});

test("独立建组路由与换组执行、历史使用冻结响应，上游令牌错误不透传为控制台 401", async (t) => {
  userAssignmentEnv(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const fixture = groupPricingFixture(t);
  globalThis.__pricingRuntime = fixture.rt;
  const { baseHash } = await read(get(request()));
  const body = { baseHash, userGroup: "customer", registerRatio: 10, confirmed: true, changes: [{ channelGroup: "gold", action: "set", ratio: 2 }] };
  assert.equal((await read(apply(request("/apply", { body: { ...body, createUserGroup: true } })), 400)).code, "PRICING_INVALID_INPUT");
  const created = await read(createCustomerGroup(request("/customer-group", { body })));
  assert.equal(created.revision.changes[1].target, "user_group_register");
  const input = { userId: 11, toGroup: body.userGroup, pricingRevisionId: created.revision.id };
  const preview = () => previewAssignment(request("/assign-user/preview", { body: input }));
  const invalidToken = () => Response.json({ success: false, message: "fixture-secret" }, { status: 401 });
  fixture.readSelf = invalidToken;
  assert.equal((await read(preview(), 502)).code, "OWN_USER_TOKEN_INVALID");
  fixture.readSelf = null;
  fixture.readUser = invalidToken;
  assert.equal((await read(preview(), 502)).code, "OWN_USER_TOKEN_INVALID");
  fixture.readUser = null;
  fixture.read = invalidToken;
  assert.equal((await read(preview(), 502)).code, "OWN_USER_TOKEN_INVALID");
  fixture.read = null;
  const { user, userPreviewHash, previewExpiresAtMs } = await read(preview());
  const post = { ...input, expectedGroup: user.currentGroup, userPreviewHash, previewExpiresAtMs, acknowledgeRoutingRisk: true };
  fixture.putUser = invalidToken;
  const failure = await read(assign(request("/assign-user", { body: post })), 502);
  assert.deepEqual([failure.code, failure.assignment.status, failure.assignment.resultCode], ["OWN_USER_TOKEN_INVALID", "unchanged", "OWN_USER_TOKEN_INVALID"]);
  assert.doesNotMatch(JSON.stringify(failure), /fixture-secret|namespaceKey|quota/);
  fixture.putUser = null;
  const replay = await read(assign(request("/assign-user", { body: post })), 409);
  assert.deepEqual([replay.code, fixture.userWrites.length], ["USER_ASSIGN_STALE", 1]);
  now++;
  const next = await read(preview());
  post.userPreviewHash = next.userPreviewHash;
  post.previewExpiresAtMs = next.previewExpiresAtMs;
  const { status, assignment } = await read(assign(request("/assign-user", { body: post })));
  assert.equal(status, "applied");
  assert.deepEqual(Object.keys(assignment).sort(), ["id", "stationId", "userId", "username", "actor", "fromGroup", "toGroup", "observedGroup",
    "pricingRevisionId", "note", "status", "resultCode", "createdAtMs", "updatedAtMs"].sort());
  fixture.calls.length = 0;
  assert.deepEqual(await read(assignments(request("/assignments?limit=1"))), { assignments: [assignment], hasMore: true });
  assert.deepEqual(await read(assignments(request(`/assignments?beforeId=${assignment.id}`))), { assignments: [failure.assignment], hasMore: false });
  assert.deepEqual(fixture.calls, [["GET", "/api/user/self"], ["GET", "/api/user/self"]]);
});

test("定价页从公开倍率键导出可切换分组，冲突别名使页面返回 422", async (t) => {
  const fixture = groupPricingFixture(t);
  globalThis.__pricingRuntime = fixture.rt;
  fixture.base = { auto: 1, zeta: 1, default: 1, gold: 2 };
  const page = await read(get(request()));
  assert.deepEqual(page.assignableUserGroups, ["default", "gold", "zeta"]);
  assert.deepEqual(fixture.calls.map(([, path]) => path), ["/api/user/self", "/api/option/", "/api/channel/"]);
  fixture.read = () => Response.json({ success: true, data: [
    { key: "GroupRatio", value: fixture.base }, { key: "GroupGroupRatio", value: {} },
    { key: "group_ratio_setting.group_ratio", value: { ...fixture.base, gold: 3 } },
  ] });
  assert.equal((await read(get(request()), 422)).code, "GROUP_RATIO_MALFORMED");
});

test("未结审计在目标用户读取失败时保留 409 和已校验原因，正常预览不回传备注", async (t) => {
  userAssignmentEnv(t);
  const fixture = groupPricingFixture(t), { rt } = fixture;
  globalThis.__pricingRuntime = rt;
  const store = rt._groupPricingStore;
  const pending = await store.createAssignment({ stationId: fixture.station.id, namespaceKey: rt._ownUsersCache.namespaceKey,
    userId: 11, username: "a", actor: "operator", fromGroup: "default", toGroup: "gold", previewHash: "f".repeat(64), createdAtMs: Date.now() });
  const preview = (status) => read(previewAssignment(request("/assign-user/preview", { body: { userId: 11, toGroup: "gold" } })), status);
  for (const [status, extra, reason, scope] of [
    [401, {}, "token_invalid"], [403, {}, "role"], [404, {}, "user_not_found"], [502, {}, "upstream_unavailable"],
    [403, { scope: { secret: "never-return" }, error: { code: "ACCESS_TOKEN_SCOPE_DENIED" } }, "scope"],
    [403, { error: { code: "ACCESS_TOKEN_SCOPE_DENIED", scope: { secret: "never-return" } } }, "scope"],
    [403, { error: { code: "ACCESS_TOKEN_SCOPE_DENIED", scope: "user:read" } }, "scope", "user:read"],
  ]) {
    fixture.readUser = () => Response.json({ success: false, ...extra }, { status });
    const error = await preview(409);
    assert.deepEqual([error.code, error.reason, error.scope, error.assignment.id, error.assignment.status],
      ["USER_ASSIGN_UNRESOLVED_PENDING", reason, scope, pending.id, "pending"]);
    assert.doesNotMatch(JSON.stringify(error), /previewHash|never-return|namespaceKey/);
  }
  fixture.readUser = null;
  fixture.user.remark = "never-return";
  const ok = await preview(200);
  assert.deepEqual(Object.keys(ok.user).sort(), ["currentGroup", "displayName", "id", "status", "username"]);
  assert.equal(ok.sellRate, 1);
  assert.doesNotMatch(JSON.stringify(ok), /never-return|remark/);
});

test("跨渠道客户批次复用 V1 响应，历史按表头筛选，回滚冲突指向实际渠道", async (t) => {
  const fixture = groupPricingFixture(t);
  globalThis.__pricingRuntime = fixture.rt;
  const { baseHash } = await read(get(request()));
  const body = { baseHash, userGroup: "alice", changes: [{ channelGroup: "silver", action: "set", ratio: 2 },
    { channelGroup: "gold", action: "remove" }] };
  assert.equal((await read(apply(request("/apply", { body: { ...body, channelGroup: "gold" } })), 400)).code, "PRICING_INVALID_INPUT");
  const success = await read(apply(request("/apply", { body })));
  assert.deepEqual(Object.keys(success).sort(), ["data", "ok", "revision", "status"]);
  const { revision, data } = success;
  assert.equal(revision.channelGroup, null);
  assert.deepEqual(revision.changes.map(c => [c.channelGroup, c.applied]), [["silver", true], ["gold", true]]);
  assert.deepEqual((await read(revisions(request("/revisions")))).revisions, [revision]);
  assert.deepEqual((await read(revisions(request("/revisions?channelGroup=gold")))).revisions, []);
  const undo = { revisionId: revision.id, baseHash: data.baseHash };
  const { preview } = await read(rollback(request("/rollback", { body: { ...undo, dryRun: true } })));
  assert.equal(preview.channelGroup, null);
  assert.deepEqual(preview.changes.map(c => [c.channelGroup, c.afterRatio]), [["silver", null], ["gold", 1.4]]);
  fixture.overrides.alice.silver = 3;
  undo.baseHash = (await read(get(request()))).baseHash;
  const conflict = await read(rollback(request("/rollback", { body: undo })), 409);
  assert.equal(conflict.code, "PRICING_ROLLBACK_CONFLICT");
  assert.deepEqual(conflict.conflicts, [{ target: "override", channelGroup: "silver", userGroup: "alice", expectedRatio: 2, currentRatio: 3 }]);
});
