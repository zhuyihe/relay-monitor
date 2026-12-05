import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { COOKIE_NAME } from "../../../lib/auth.js";
import { groupPricingFixture, userAssignmentEnv } from "../../../server/test-support/group-pricing-fixture.js";

const hook = registerHooks({
  resolve(specifier, context, next) { return next(specifier === "next/server" ? "next/server.js" : specifier, context); },
  load(url, context, next) {
    if (url.endsWith("/lib/runtime.js")) return { format: "module", shortCircuit: true, source: "export const getRuntime = async () => globalThis.__pricingRuntime;" };
    return next(url, context);
  },
});
let get, apply, revisions, rollback, customers, createCustomerGroup, previewAssignment, assign, assignments, createChannelGroup, visibility;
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

test("定价路由都要求会话，无主站、坏结构及主站读权限返回冻结业务码", async (t) => {
  const fixture = groupPricingFixture(t);
  globalThis.__pricingRuntime = fixture.rt;
  for (const [route, path, body, method] of [[get, ""], [revisions, "/revisions"], [apply, "/apply", {}], [rollback, "/rollback", {}], [customers, "/customers"],
    [createCustomerGroup, "/customer-group", {}], [previewAssignment, "/assign-user/preview", {}], [assign, "/assign-user", {}], [assignments, "/assignments"],
    [createChannelGroup, "/channel-groups", {}], [visibility, "/channel-groups/visibility", {}, "PATCH"]]) {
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
