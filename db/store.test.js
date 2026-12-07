import test from "node:test";
import assert from "node:assert/strict";
import { Store, stationBusinessVersion } from "./store.js";
import { refreshStation } from "../server/refresh.js";
import { selectCostUpstreams } from "../server/own-helpers.js";
import { evaluateStation } from "../lib/alerts.js";

import { INITIAL_PASSWORD, hashPassword, verifyPassword } from "../lib/auth.js";
import { fakePool } from "./test-support/fake-pool.js";

test("转售名单的分类变更时间随站点保存，重排和等价 Key 名不重新标记", async (t) => {
  let now = 10000;
  t.mock.method(Date, "now", () => now);
  const pool = fakePool(), conn = await pool.getConnection(), store = new Store(pool);
  const station = await store.add({ type: "newapi", baseUrl: "https://own.test" });
  let doc;
  t.mock.method(conn, "query", async (sql, params) => {
    if (sql.includes("INSERT INTO stations")) doc = JSON.parse(params[0][0][2]);
    return [[]];
  });
  const keys = [{ username: "root", tokenName: "Sale" }, { username: "root", tokenName: "Other" }];
  await store.update(station.id, { resoldAdminKeys: keys });
  assert.equal(station.resoldAdminKeysChangedAtMs, now);
  assert.equal(doc.resoldAdminKeysChangedAtMs, now);
  now += 10000;
  await store.update(station.id, { resoldAdminKeys: [keys[1], { username: "root", tokenName: "sale" }] });
  assert.equal(station.resoldAdminKeysChangedAtMs, 10000);
  await store.update(station.id, { resoldAdminKeys: [] });
  assert.equal(doc.resoldAdminKeysChangedAtMs, now);
});

test("导入 Sub2API 人工登录授权后，改名保留续期、更新授权替换缓存、换站点不沿用授权", async () => {
  const store = new Store(fakePool());
  const session = { accessToken: "authorized-jwt", refreshToken: "authorized-refresh", expiresAt: 12345 };
  const station = await store.add({ type: "sub2api", baseUrl: "https://session.test", session });
  assert.equal(station.accessToken, session.accessToken);
  assert.deepEqual(station.s2Tokens, { ...session, site: "https://session.test:443" });
  await store.update(station.id, { name: "CCrouter" });
  assert.equal(station.s2Tokens.refreshToken, session.refreshToken);
  await store.update(station.id, { session: { ...session, accessToken: "new-jwt", refreshToken: "new-refresh" } });
  assert.equal(station.authVersion, 2);
  assert.equal(station.s2Tokens.refreshToken, "new-refresh");
  await assert.rejects(store.update(station.id, { baseUrl: "https://other.test" }), { code: "ENDPOINT_CHANGED_SECRET_REQUIRED" });
  await store.update(station.id, { baseUrl: "https://other.test", accessToken: "other-jwt" });
  assert.equal(station.s2Tokens, null);
  await assert.rejects(store.add({ type: "sub2api", session: { accessToken: "incomplete" } }), { code: "INVALID_SUB2_SESSION" });
});

test("旧站点数据升级时默认保持续费", async () => {
  const store = await new Store(fakePool([{ id: "old", name: "旧站点", fixedPurchases: [] }])).load();
  assert.equal(store.get("old").noRenewal, false);
  assert.equal(store.get("old").monitorEnabled, true);
  assert.equal(store.get("old").authVersion, 1);
});

test("密码模式可导入人工验证后的会话，保留账密供续期失效后重新登录", async () => {
  const store = new Store(fakePool());
  const station = await store.add({ type: "sub2api", baseUrl: "https://session.test", accessToken: "old-jwt" });
  const session = { accessToken: "authorized-jwt", refreshToken: "authorized-refresh", expiresAt: Date.now() + 3600000 };
  await store.update(station.id, { type: "sub2api-password", email: "a@example.test", password: "secret", session });
  assert.equal(station.email, "a@example.test");
  assert.equal(station.password, "secret");
  assert.equal(station.s2Tokens.refreshToken, session.refreshToken);
  assert.equal(station.accessToken, "");
  await store.update(station.id, { name: "CCrouter" });
  assert.equal(station.s2Tokens.accessToken, session.accessToken);
});

test("暂停和恢复保留原成本设置、费率及实际持久化值", async (t) => {
  for (const includeInProfit of [true, false]) await t.test(String(includeInProfit), async (t) => {
    const pool = fakePool(), conn = await pool.getConnection(), store = new Store(pool);
    let documents = [], draft;
    t.mock.method(conn, "query", async (sql, params) => {
      if (sql.startsWith("INSERT INTO stations")) draft = params[0].map((row) => JSON.parse(row[2]));
      return [[]];
    });
    t.mock.method(conn, "commit", async () => { documents = draft; });
    const station = await store.add({ type: "newapi", includeInProfit, cnyPerUsd: 0.7, lowBalanceUsd: 17 });
    await store.update(station.id, { monitorEnabled: false }, { expectedResourceVersion: stationBusinessVersion(station) });
    assert.equal(station.includeInProfit, includeInProfit);
    assert.equal(documents[0].includeInProfit, includeInProfit);
    assert.equal(documents[0].monitorEnabled, false);
    assert.deepEqual(store.list(), []);
    assert.deepEqual(selectCostUpstreams(store.list({ includeUnmonitored: true }), "own"), { included: [], excluded: [] });
    assert.equal(await evaluateStation({ ...station, balance: { ok: true, remaining: 0 } }, null, {}, [], 5), null);
    const forbidden = () => assert.fail("paused monitoring must not fetch or write history");
    t.mock.method(globalThis, "fetch", forbidden);
    assert.equal(await refreshStation({ store, history: { append: forbidden, predict: forbidden } }, station), null);
    await store.update(station.id, { monitorEnabled: true }, { expectedResourceVersion: stationBusinessVersion(station) });
    assert.equal(station.includeInProfit, includeInProfit);
    assert.equal(station.cnyPerUsd, 0.7); assert.equal(station.lowBalanceUsd, 17);
    assert.equal(documents[0].includeInProfit, includeInProfit);
    assert.equal(documents[0].monitorEnabled, true);
    assert.equal(documents[0].cnyPerUsd, 0.7);
    const costs = selectCostUpstreams(store.list(), "own");
    assert.deepEqual(costs.included.map((s) => s.id), includeInProfit ? [station.id] : []);
    assert.deepEqual(costs.excluded.map((s) => s.id), includeInProfit ? [] : [station.id]);
  });
});

test("加载暂停资源后启用仍保留原true或false成本设置", async (t) => {
  for (const includeInProfit of [true, false]) await t.test(String(includeInProfit), async () => {
    const station = { id: "paused", type: "newapi", monitorEnabled: false, includeInProfit, cnyPerUsd: 0.7,
      lowBalanceUsd: 17, fixedPurchases: [] };
    const store = await new Store(fakePool([structuredClone(station)])).load();
    assert.equal(store.get(station.id).includeInProfit, includeInProfit);
    assert.deepEqual(store.list(), []);
    await store.update(station.id, { monitorEnabled: true });
    assert.equal(store.get(station.id).includeInProfit, includeInProfit);
    assert.equal(store.get(station.id).cnyPerUsd, 0.7);
    assert.equal(store.get(station.id).lowBalanceUsd, 17);
  });
});

test("账单专用授权全量保存且不进入监控或整体成本", async (t) => {
  const pool = fakePool();
  const conn = await pool.getConnection();
  let documents = [];
  t.mock.method(conn, "query", async (sql, params) => {
    if (sql.startsWith("INSERT INTO stations")) documents = params[0].map((row) => JSON.parse(row[2]));
    return [[]];
  });
  const store = new Store(pool);
  const normal = await store.add({ type: "newapi", name: "现有监控" });
  const grant = await store.add({
    type: "newapi", name: "账单授权", monitorEnabled: false, includeInProfit: true, isOwn: true,
  });
  assert.deepEqual(store.list().map((s) => s.id), [normal.id]);
  assert.deepEqual(store.list({ includeUnmonitored: true }).map((s) => s.id), [normal.id, grant.id]);
  assert.equal(store.get(grant.id).includeInProfit, false);
  assert.equal(store.get(grant.id).isOwn, false);
  assert.equal(documents.length, 2);
  const restarted = await new Store(fakePool(documents)).load();
  assert.equal(restarted.list().length, 1);
  assert.equal(restarted.get(grant.id).monitorEnabled, false);
  await restarted.update(grant.id, { includeInProfit: true, isOwn: true });
  assert.equal(restarted.get(grant.id).includeInProfit, true);
  assert.equal(restarted.get(grant.id).isOwn, false);
  assert.equal(selectCostUpstreams([restarted.get(grant.id)], "own").included.length, 0);
});

test("身份只能由服务端验证参数保存，真实授权变更作废身份和令牌", async () => {
  const store = new Store(fakePool());
  const identity = { provider: "sub2api", baseUrl: "https://supplier.example/", accountId: "81" };
  const station = await store.add({
    type: "sub2api-password", baseUrl: "https://supplier.example", email: "a@example", password: "secret",
    verifiedIdentity: identity, authVersion: 99,
  });
  assert.equal(station.verifiedIdentity, null);
  assert.equal(station.authVersion, 1);
  await store.update(station.id, { verifiedIdentity: identity, authVersion: 99 });
  assert.equal(station.verifiedIdentity, null);
  await store.update(station.id, {}, { verifiedIdentity: identity });
  assert.equal(station.verifiedIdentity.accountId, "81");
  assert.equal(station.verifiedIdentity.baseUrl, "https://supplier.example");
  station.s2Tokens = { accessToken: "rotated" };
  await store.save();
  assert.equal(station.authVersion, 1, "automatic JWT rotation is not an account change");
  await store.update(station.id, { name: "新名字", password: "secret" });
  assert.equal(station.authVersion, 1);
  assert.equal(station.verifiedIdentity.accountId, "81");
  await store.update(station.id, { email: "b@example" });
  assert.equal(station.authVersion, 2);
  assert.equal(station.verifiedIdentity, null);
  assert.equal(station.s2Tokens, null);
  await store.update(station.id, { password: "new" }, { verifiedIdentity: { ...identity, accountId: "82" } });
  assert.equal(station.authVersion, 3);
  assert.equal(station.verifiedIdentity.accountId, "82");
});

test("服务端验证结果不能覆盖已经编辑的新授权版本", async () => {
  const store = new Store(fakePool());
  const station = await store.add({ type: "newapi", baseUrl: "https://supplier.example", accessToken: "old" });
  await store.update(station.id, { accessToken: "new" });
  await assert.rejects(store.update(station.id, {}, {
    expectedAuthVersion: 1, verifiedIdentity: { provider: "newapi", baseUrl: "https://supplier.example", accountId: "old-account" },
  }), (error) => error.code === "AUTHORIZATION_CHANGED");
  assert.equal(station.accessToken, "new");
  assert.equal(station.authVersion, 2);
  assert.equal(station.verifiedIdentity, null);
});

test("资源业务版本包含用途/身份/归档，自动令牌刷新和名称不改变版本", async () => {
  const store = new Store(fakePool());
  const station = await store.add({ type: "sub2api", baseUrl: "https://supplier.example/", accessToken: "jwt" });
  const before = stationBusinessVersion(station);
  station.s2Tokens = { accessToken: "renewed", refreshToken: "renewed-refresh" };
  await store.update(station.id, { name: "Renamed" });
  assert.equal(stationBusinessVersion(station), before);
  await store.update(station.id, { monitorEnabled: false });
  assert.notEqual(stationBusinessVersion(station), before);
  await assert.rejects(store.update(station.id, { name: "Stale edit" }, { expectedResourceVersion: before }),
    (error) => error.code === "RESOURCE_CHANGED");
  assert.equal(station.name, "Renamed");
  const paused = stationBusinessVersion(station);
  await store.update(station.id, {}, { verifiedIdentity: { provider: "sub2api", baseUrl: station.baseUrl, accountId: "7" } });
  assert.notEqual(stationBusinessVersion(station), paused);
  const verified = stationBusinessVersion(station);
  await store.archive(station.id);
  assert.notEqual(stationBusinessVersion(station), verified);
});

test("updateLocked不递归加锁，guard/CAS与marker在同次提交后发布，失败保留旧配置", async (t) => {
  const pool = fakePool(), conn = await pool.getConnection(), store = new Store(pool);
  const station = await store.add({ type: "sub2api", baseUrl: "https://supplier.example", accessToken: "old-jwt",
    onboardingOrigin: { requestId: "forged" }, authorizationUpdateRef: { requestId: "forged" } });
  assert.equal(station.onboardingOrigin, undefined);
  assert.equal(station.authorizationUpdateRef, undefined);
  let documents;
  t.mock.method(conn, "query", async (sql, params) => {
    if (sql.startsWith("INSERT INTO stations")) documents = params[0].map((row) => JSON.parse(row[2]));
    return [[]];
  });
  const options = { expectedAuthVersion: 1, expectedResourceVersion: stationBusinessVersion(station),
    verifiedIdentity: { provider: "sub2api", baseUrl: station.baseUrl, accountId: "7" },
    authorizationUpdateRef: { requestId: "rotation", accountKey: "account", authVersion: 99, secret: "forged-secret" },
    guard: (current) => { assert.equal(current, station); assert.equal(current.type, "sub2api"); } };
  let entered, release;
  const reached = new Promise((resolve) => { entered = resolve; });
  t.mock.method(conn, "commit", async () => { entered(); await new Promise((resolve) => { release = resolve; }); throw new Error("offline"); });
  const change = { type: "sub2api-password", email: "a@example", password: "new-password" };
  const pending = store.withStationLocks([station.id], () => store.updateLocked(station.id, change, options));
  const rejection = assert.rejects(pending, /保存失败/);
  await reached;
  assert.equal(station.accessToken, "old-jwt");
  assert.equal(station.authorizationUpdateRef, undefined);
  assert.equal(documents[0].accessToken, "");
  assert.equal(documents[0].authorizationUpdateRef.authVersion, 2);
  assert.equal(documents[0].authorizationUpdateRef.secret, undefined);
  release();
  await rejection;
  assert.equal(station.type, "sub2api");
  assert.equal(station.verifiedIdentity, null);
  t.mock.method(conn, "commit", async () => {});
  await store.withStationLocks([station.id], () => store.updateLocked(station.id, change, options));
  assert.equal(station.type, "sub2api-password");
  assert.equal(station.accessToken, "");
  assert.equal(station.authVersion, 2);
  assert.deepEqual(station.authorizationUpdateRef, { requestId: "rotation", accountKey: "account", authVersion: 2, authorizationType: "sub2api-password" });
  await assert.rejects(store.update(station.id, {}, { guard: () => { throw new Error("basis changed"); } }), /basis changed/);
  const count = store.list({ includeUnmonitored: true }).length;
  await assert.rejects(store.add({ type: "newapi" }, { guard: () => { throw new Error("basis changed"); } }), /basis changed/);
  assert.equal(store.list({ includeUnmonitored: true }).length, count);
  const origin = await store.add({ type: "newapi-key", apiKey: "call-key", password: "ignored-password" }, {
    onboardingOrigin: { requestId: "batch", selectionId: "key", accountKey: null, type: "newapi-key", purpose: "monitor", secret: "ignored-secret" },
    guard: (current) => assert.equal(current, null),
  });
  assert.deepEqual(origin.onboardingOrigin, { requestId: "batch", selectionId: "key", accountKey: null, type: "newapi-key", purpose: "monitor" });
  assert.equal(origin.password, "");
  await store.update(station.id, { type: "sub2api", accessToken: "replacement-jwt" });
  assert.equal(station.email, ""); assert.equal(station.password, "");
  assert.equal(station.authorizationUpdateRef, null);
});

test("U04 Store add/update guard在实际SQL后commit前复核，失效rollback不发布配置、身份或marker", async (t) => {
  for (const operation of ["add", "update"]) await t.test(operation, async () => {
    let persisted = [], draft, valid = true, invalidate = false, commits = 0, rollbacks = 0, validations = 0;
    const conn = { beginTransaction: async () => { draft = structuredClone(persisted); },
      query: async (sql, params) => {
        if (sql.startsWith("INSERT INTO stations")) draft = params[0].map((row) => JSON.parse(row[2]));
        if (sql.startsWith("INSERT INTO meta") && invalidate) valid = false;
        return [[]];
      }, commit: async () => { persisted = draft; commits += 1; }, rollback: async () => { rollbacks += 1; }, release() {} };
    const store = new Store({ getConnection: async () => conn });
    const identity = { provider: "sub2api", baseUrl: "https://transaction.test", accountId: "7" };
    const original = await store.add({ type: "sub2api", baseUrl: identity.baseUrl, accessToken: "old-JWT" }, { verifiedIdentity: identity });
    const before = structuredClone(store.data), savedBefore = structuredClone(persisted), commitsBefore = commits;
    const guard = () => { validations += 1; if (!valid) throw Object.assign(new Error("participating resource changed"), { code: "RESOURCE_CHANGED" }); };
    const execute = () => operation === "add"
      ? store.add({ type: "newapi-key", baseUrl: identity.baseUrl, apiKey: "new-Key" }, { guard,
        onboardingOrigin: { requestId: "add", selectionId: "key", accountKey: null, type: "newapi-key", purpose: "monitor" } })
      : store.withStationLocks([original.id], () => store.updateLocked(original.id,
        { type: "sub2api-password", email: "a@example.test", password: "new-password" }, { guard, verifiedIdentity: identity,
          authorizationUpdateRef: { requestId: "rotate", accountKey: "account" } }));
    invalidate = true;
    await assert.rejects(execute(), { code: "RESOURCE_CHANGED" });
    assert.equal(validations, 2); assert.equal(rollbacks, 1); assert.equal(commits, commitsBefore);
    assert.deepEqual(store.data, before); assert.deepEqual(persisted, savedBefore);
    if (operation === "update") {
      assert.equal(draft[0].password, "new-password"); assert.equal(draft[0].authorizationUpdateRef.authVersion, 2);
      assert.equal(original.accessToken, "old-JWT"); assert.equal(original.authorizationUpdateRef, undefined);
    } else { assert.equal(draft.length, 2); assert.equal(draft[1].onboardingOrigin.requestId, "add"); }
    valid = true; invalidate = false; validations = 0;
    await execute(); assert.equal(validations, 2); assert.equal(commits, commitsBefore + 1);
  });
});

test("用途与身份在提交前保持旧值，失败不发布并可重试", async (t) => {
  const pool = fakePool();
  const conn = await pool.getConnection();
  const store = new Store(pool);
  const station = await store.add({ type: "newapi", baseUrl: "https://supplier.example", accessToken: "old" });
  let entered, release;
  const reached = new Promise((resolve) => { entered = resolve; });
  t.mock.method(conn, "commit", async () => { entered(); await new Promise((resolve) => { release = resolve; }); });
  const pending = store.update(station.id, { monitorEnabled: false }, {
    verifiedIdentity: { provider: "newapi", baseUrl: "https://supplier.example", accountId: "1" },
  });
  await reached;
  assert.equal(store.list().length, 1);
  assert.equal(station.verifiedIdentity, null);
  release();
  await pending;
  assert.equal(store.list().length, 0);
  assert.equal(station.verifiedIdentity.accountId, "1");
  t.mock.method(conn, "commit", async () => { throw new Error("offline"); });
  await assert.rejects(store.update(station.id, { monitorEnabled: true, accessToken: "new" }), /保存失败/);
  assert.equal(station.monitorEnabled, false);
  assert.equal(station.authVersion, 1);
  assert.equal(station.verifiedIdentity.accountId, "1");
  t.mock.method(conn, "commit", async () => {});
  await store.update(station.id, { monitorEnabled: true, accessToken: "new" });
  assert.equal(station.monitorEnabled, true);
  assert.equal(station.authVersion, 2);
  assert.equal(station.verifiedIdentity, null);
});

test("按 ID 刷新账单授权不请求上游或写历史告警", async (t) => {
  const store = new Store(fakePool());
  const grant = await store.add({ type: "newapi", monitorEnabled: false });
  const forbidden = () => { throw new Error("must not monitor a billing-only grant"); };
  t.mock.method(globalThis, "fetch", forbidden);
  assert.equal(await refreshStation({ store, history: { append: forbidden, predict: forbidden } }, grant), null);
  assert.equal(await refreshStation({ store, history: { append: forbidden, predict: forbidden } },
    { ...grant, monitorEnabled: true }), null, "a stale caller cannot bypass persisted purpose");
  assert.equal(grant.balance, null);
  assert.equal(grant.alertState, null);
});

test("在途余额查询期间关闭监控后丢弃历史和告警", async (t) => {
  const store = new Store(fakePool());
  const station = await store.add({ type: "newapi", baseUrl: "https://supplier.example", accessToken: "test" });
  let entered, release;
  const reached = new Promise((resolve) => { entered = resolve; });
  t.mock.method(globalThis, "fetch", async (input) => {
    if (new URL(input).pathname === "/api/status") return Response.json({ data: { quota_per_unit: 500000 } });
    entered();
    await new Promise((resolve) => { release = resolve; });
    return new Response(JSON.stringify({ success: true, data: { quota: 500000, used_quota: 0 } }));
  });
  const forbidden = () => { throw new Error("disabled station must not write history or evaluate alerts"); };
  const pending = refreshStation({ store, history: { append: forbidden, predict: forbidden } }, station);
  await reached;
  await store.update(station.id, { monitorEnabled: false });
  release();
  assert.equal((await pending).ok, true);
  assert.equal(station.balance, null);
  assert.equal(station.alertState, null);
});

test("重新标记不再续费会重置单次提醒资格", async () => {
  const store = new Store(fakePool());
  store.data.stations = [{
    id: "station-1",
    noRenewal: true,
    alertState: { state: "warn", notifiedAt: 10, noRenewalLowNotifiedAt: 20, pendingDelivery: { kind: "noRenewalLow", attempts: 1 },
      incidents: { noRenewalLow: { kind: "noRenewalLow", attempts: 1 }, eta: { kind: "eta", attempts: 2 } } },
  }];

  await store.update("station-1", { noRenewal: false });
  assert.equal(store.get("station-1").alertState.noRenewalLowNotifiedAt, undefined);
  assert.equal(store.get("station-1").alertState.pendingDelivery, undefined);
  // 单次提醒那件事的记录清掉，别的留着
  assert.deepEqual(store.get("station-1").alertState.incidents, { eta: { kind: "eta", attempts: 2 } });
  assert.equal(store.get("station-1").alertState.notifiedAt, 10);
  await store.update("station-1", { noRenewal: true });
  assert.equal(store.get("station-1").noRenewal, true);

  await store.update("station-1", { type: "fixed", noRenewal: true });
  assert.equal(store.get("station-1").noRenewal, false);
});

test("成本渠道匹配别名会清理空值并去重", async () => {
  const store = new Store(fakePool());
  const added = await store.add({
    name: "上游",
    type: "newapi",
    baseUrl: "https://public.example.com",
    costAliases: [" internal-host ", "", "internal-host", "10.0.0.8:8080"],
  });
  assert.deepEqual(added.costAliases, ["internal-host", "10.0.0.8:8080"]);

  await store.update(added.id, { costAliases: "alias-a, alias-b\nalias-a" });
  assert.deepEqual(store.get(added.id).costAliases, ["alias-a", "alias-b"]);
});

test("监控上游默认计入利润成本并可显式排除", async () => {
  const store = new Store(fakePool());
  const included = await store.add({ name: "负载均衡后的上游", type: "newapi", baseUrl: "https://a.example.com" });
  const excluded = await store.add({
    name: "重复汇总节点", type: "sub2api-password", baseUrl: "https://b.example.com", includeInProfit: false,
  });
  assert.equal(store.get(included.id).includeInProfit, true);
  assert.equal(store.get(excluded.id).includeInProfit, false);

  await store.update(excluded.id, { includeInProfit: true });
  assert.equal(store.get(excluded.id).includeInProfit, true);
});

test("渠道绑定：只接受存在的渠道 id，字段级合并", async () => {
  const store = new Store(fakePool());
  store.data.notifications.channels = [
    { id: "ch-1", name: "A", type: "webhook", enabled: true },
    { id: "ch-2", name: "B", type: "webhook", enabled: true },
  ];
  const r1 = await store.updateRules({ channelsFor: { low: ["ch-1", "bogus"], eta: ["ch-2"] } });
  assert.deepEqual(r1.channelsFor.low, ["ch-1"]);
  assert.deepEqual(r1.channelsFor.eta, ["ch-2"]);
  assert.deepEqual(r1.channelsFor.exhaust, []);
  // 只更新载荷里出现的键，其余绑定保持
  const r2 = await store.updateRules({ channelsFor: { exhaust: ["ch-2"] } });
  assert.deepEqual(r2.channelsFor.low, ["ch-1"]);
  assert.deepEqual(r2.channelsFor.exhaust, ["ch-2"]);
});

test("删除渠道时清理告警绑定与日报渠道里的死 id", async () => {
  const store = new Store(fakePool());
  store.data.notifications.channels = [
    { id: "ch-1", name: "A", type: "webhook", enabled: true },
    { id: "ch-2", name: "B", type: "webhook", enabled: true },
  ];
  await store.updateRules({ channelsFor: { low: ["ch-1", "ch-2"], error: ["ch-1"] } });
  store.data.settings.dailyReport = { enabled: true, time: "09:00", channelIds: ["ch-1", "ch-2"], lastSent: null };

  await store.removeChannel("ch-1");
  assert.deepEqual(store.rules.channelsFor.low, ["ch-2"]);
  assert.deepEqual(store.rules.channelsFor.error, []);
  assert.deepEqual(store.settings.dailyReport.channelIds, ["ch-2"]);
});

test("加载旧规则时补齐渠道绑定字段且不共享默认对象", async () => {
  const a = await new Store(fakePool()).load();
  const b = await new Store(fakePool()).load();
  assert.deepEqual(a.rules.channelsFor, { low: [], exhaust: [], error: [], recover: [], eta: [], userExhaust: [], userEta: [],
    channelAutoDisabled: [], channelProbeFailed: [], channelRecovered: [] });
  a.rules.channelsFor.low.push("x");
  assert.deepEqual(b.rules.channelsFor.low, []);
});

test("历史默认永久保留，归档资源不进入默认列表但仍可显式查询", async () => {
  const store = new Store(fakePool());
  const station = await store.add({ name: "历史资源", type: "newapi", baseUrl: "https://a.example.com" });
  assert.equal(store.settings.historyRetentionDays, null);

  await store.archive(station.id);
  assert.equal(store.list().length, 0);
  assert.equal(store.list({ includeArchived: true }).length, 1);
  assert.ok(store.get(station.id).archivedAt);
});

test("站点编辑等待同一站点的观察提交边界", async () => {
  const store = new Store(fakePool());
  const station = await store.add({ name: "来源", type: "newapi", baseUrl: "https://old.example", accessToken: "old" });
  let release;
  let entered;
  const reached = new Promise((resolve) => { entered = resolve; });
  const observation = store.withStationLocks([station.id], async () => {
    entered();
    await new Promise((resolve) => { release = resolve; });
  });
  await reached;
  const update = store.update(station.id, { accessToken: "new" });
  await Promise.resolve();
  assert.equal(store.get(station.id).accessToken, "old", "edit must not mutate memory before observation commits");
  release();
  await Promise.all([observation, update]);
  assert.equal(store.get(station.id).accessToken, "new");
});

test("写库失败向调用方报错，后续串行保存仍能成功", async () => {
  const pool = fakePool();
  const connection = await pool.getConnection();
  const failure = new Error("simulated database failure");
  let attempts = 0;
  pool.getConnection = async () => {
    if (++attempts === 1) throw failure;
    return connection;
  };
  const store = new Store(pool);
  const failed = assert.rejects(store.save(), /保存失败/);
  const recovered = store.save();
  await Promise.all([failed, recovered]);
  assert.equal(attempts, 2);
});

test("「算应付成本」开关 settings.expectedCost：默认开（V1-b 带设置页界面）；保存只认真正的 true / false，别的值一律当关", async () => {
  const store = await new Store(fakePool([])).load();
  assert.equal(store.settings.expectedCost, true);
  await store.updateSettings({ expectedCost: false });
  assert.equal(store.settings.expectedCost, false);
  await store.updateSettings({ expectedCost: true });
  assert.equal(store.settings.expectedCost, true);
  await store.updateSettings({ expectedCost: "yes" });
  assert.equal(store.settings.expectedCost, false, "字符串不算开");
});

test("老库里没有标记、存着 expectedCost:false：升级后一次性改成开，写上标记；界面上关掉的带标记，再跑一次迁移还是关；新装的默认开（决定 1，总指挥 10-26 定）", async () => {
  // ① 老库：V1-a 没有界面开关，存着的 false 不可能是用户自己选的——没有标记，改成开
  const migrated = await new Store(fakePool([], [], { expectedCost: false })).load();
  assert.deepEqual([migrated.settings.expectedCost, migrated.settings.expectedCostMigratedV1b], [true, true]);
  // ② 界面上关掉的带标记：再跑一次迁移（比如重启）还是关，不会被当成「没人动过」又扳回去
  const keptOff = await new Store(fakePool([], [], { expectedCost: false, expectedCostMigratedV1b: true })).load();
  assert.equal(keptOff.settings.expectedCost, false, "带标记的不动");
  // ③ 新装：库里没有这个键，直接走默认开，迁移也顺手打上标记（以后不用再判一次）
  const fresh = await new Store(fakePool([])).load();
  assert.deepEqual([fresh.settings.expectedCost, fresh.settings.expectedCostMigratedV1b], [true, true]);
});

test("重点用户快用完的提醒线默认改成半天：库里存着旧默认（3 天、单位天）又没有标记的，一次性改成 12 小时并写上标记；站长自己设的、带标记的都不动；新装直接是半天", async () => {
  const rulesOf = async (rules) => (await new Store(fakePool([], [], {}, rules)).load()).rules;
  const old = await rulesOf({ userEtaDays: 3, userEtaUnit: "days" });
  assert.deepEqual([old.userEtaDays, old.userEtaUnit, old.userEtaHalfDayV1], [0.5, "hours", true], "旧默认：改成 12 小时");
  const oldNoUnit = await rulesOf({ userEtaDays: 3 });
  assert.deepEqual([oldNoUnit.userEtaDays, oldNoUnit.userEtaUnit], [0.5, "hours"]);
  const mine = await rulesOf({ userEtaDays: 5, userEtaUnit: "days" });
  assert.deepEqual([mine.userEtaDays, mine.userEtaUnit, mine.userEtaHalfDayV1], [5, "days", true], "站长设的 5 天不动，只写上标记");
  const hours3 = await rulesOf({ userEtaDays: 3 / 24, userEtaUnit: "hours" });
  assert.equal(hours3.userEtaDays, 3 / 24, "3 小时是站长自己设的，不动");
  const chosen = await rulesOf({ userEtaDays: 3, userEtaUnit: "days", userEtaHalfDayV1: true });
  assert.deepEqual([chosen.userEtaDays, chosen.userEtaUnit], [3, "days"], "带标记的：站长改回 3 天，重启不再被改");
  const fresh = await rulesOf({});
  assert.deepEqual([fresh.userEtaDays, fresh.userEtaUnit, fresh.userEtaHalfDayV1], [0.5, "hours", true], "新装：默认半天");
});

test("配置写库失败不会发布账号、设置、通知或站点变更", async () => {
  const changes = [
    (store) => store.updateSettings({ refreshIntervalSec: 90 }),
    (store) => store.setPassword("new-admin", "new-password"),
    (store) => store.add({ name: "new", type: "newapi" }),
    (store) => store.update("station", { name: "new", password: "new-password", noRenewal: true }),
    (store) => store.remove("station"),
    (store) => store.archive("station"),
    (store) => store.restore("archived"),
    (store) => store.addChannel({ name: "new", type: "webhook" }),
    (store) => store.updateChannel("channel", { name: "new", config: { url: "new" } }),
    (store) => store.removeChannel("channel"),
    (store) => store.updateRules({ onLow: false, channelsFor: { low: [] } }),
  ];
  for (const change of changes) {
    const pool = fakePool();
    pool.getConnection = async () => { throw new Error("database offline"); };
    const store = new Store(pool);
    store.data = structuredClone(store.data);
    store.data.auth = { username: "admin", salt: "old", hash: "old", isDefault: false };
    store.data.stations = [
      { id: "station", name: "old", type: "newapi", archivedAt: null, alertState: { state: "warn" } },
      { id: "archived", name: "archived", archivedAt: "2026-10-01T00:00:00.000Z" },
    ];
    store.data.notifications.channels = [{ id: "channel", name: "old", config: { url: "old" } }];
    store.data.notifications.rules.channelsFor = { low: ["channel"] };
    store.data.settings.dailyReport.channelIds = ["channel"];
    const previous = structuredClone(store.data);
    await assert.rejects(change(store), /保存失败/);
    assert.deepEqual(store.data, previous);
  }
});

test("配置提交前读到旧值，并发配置保存不会相互覆盖", async () => {
  const pool = fakePool();
  const connection = await pool.getConnection();
  let entered;
  let release;
  const reached = new Promise((resolve) => { entered = resolve; });
  connection.commit = async () => {
    entered();
    await new Promise((resolve) => { release = resolve; });
    connection.commit = async () => {};
  };
  const store = new Store(pool);
  const first = store.updateSettings({ refreshIntervalSec: 90 });
  await reached;
  assert.equal(store.settings.refreshIntervalSec, 60);
  const second = store.updateSettings({ lowBalanceUsd: 8 });
  release();
  await Promise.all([first, second]);
  assert.equal(store.settings.refreshIntervalSec, 90);
  assert.equal(store.settings.lowBalanceUsd, 8);
});

test("站点配置提交保留对象身份及提交期间更新的余额和令牌", async () => {
  const pool = fakePool();
  const connection = await pool.getConnection();
  const store = new Store(pool);
  const station = await store.add({ name: "old", type: "sub2api-password" });
  let entered;
  let release;
  const reached = new Promise((resolve) => { entered = resolve; });
  connection.commit = async () => {
    entered();
    await new Promise((resolve) => { release = resolve; });
  };
  const update = store.update(station.id, { name: "new" });
  await reached;
  assert.equal(station.name, "old");
  station.balance = { ok: true, remaining: 20 };
  station.s2Tokens = { accessToken: "refreshed" };
  release();
  assert.equal(await update, station);
  assert.equal(store.get(station.id), station);
  assert.equal(station.name, "new");
  assert.deepEqual(station.balance, { ok: true, remaining: 20 });
  assert.equal(station.s2Tokens.accessToken, "refreshed");
});

test("凭证修改提交时作废后台刚取得的旧凭证令牌", async (t) => {
  const pool = fakePool();
  const connection = await pool.getConnection();
  const store = new Store(pool);
  const station = await store.add({ name: "old", type: "sub2api-password", password: "old-password" });
  let entered;
  let release;
  const reached = new Promise((resolve) => { entered = resolve; });
  connection.commit = async () => {
    entered();
    await new Promise((resolve) => { release = resolve; });
  };
  t.after(() => release?.());
  const update = store.update(station.id, { password: "new-password" });
  await reached;
  station.s2Tokens = { accessToken: "old-credentials-token" };
  release();
  await update;
  assert.equal(station.password, "new-password");
  assert.equal(station.s2Tokens, null);
});

for (const initialAlertState of [{ state: "unknown", errorCount: 0, noRenewalLowNotifiedAt: 20 }, null]) {
  test(`续费计划提交保留后台更新的告警状态（${initialAlertState ? "已有状态" : "初始为空"}）`, async (t) => {
    const pool = fakePool();
    const connection = await pool.getConnection();
    const store = new Store(pool);
    const station = await store.add({ name: "source", type: "newapi", baseUrl: "https://source.example", noRenewal: true });
    station.alertState = structuredClone(initialAlertState);
    store.data.notifications.rules = { ...store.rules, errorThreshold: 3, errorRetrySec: 0 };
    t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 503 }));
    const writes = [];
    pool.query = async (sql, [doc]) => { if (sql.startsWith("UPDATE stations SET doc")) writes.push(JSON.parse(doc)); return [[]]; };
    connection.query = async (sql, [values] = []) => {
      if (sql.startsWith("INSERT INTO stations")) writes.push(JSON.parse(values[0][2]));
      return [[]];
    };
    let entered;
    let release;
    let commits = 0;
    const reached = new Promise((resolve) => { entered = resolve; });
    connection.commit = async () => {
      if (++commits === 1) {
        entered();
        await new Promise((resolve) => { release = resolve; });
      }
    };
    const update = store.update(station.id, { noRenewal: false });
    t.after(() => release?.());
    await reached;
    let refreshed;
    const refreshReached = new Promise((resolve) => { refreshed = resolve; });
    const save = store.save.bind(store);
    t.mock.method(store, "save", (id) => { refreshed(); return save(id); });
    const refresh = refreshStation({ store, history: { predict: () => null } }, station);
    await refreshReached;
    assert.equal(station.alertState.errorCount, 1);
    const latest = { ...station.alertState, notifiedAt: 30, etaNotifiedAt: 40, noRenewalLowNotifiedAt: 50 };
    station.alertState = latest;
    release();
    await Promise.all([update, refresh]);
    const expected = { ...latest };
    delete expected.noRenewalLowNotifiedAt;
    assert.equal(station.noRenewal, false);
    assert.deepEqual(station.alertState, expected);
    assert.deepEqual(writes.at(-1).alertState, expected);
  });
}

test("ordinary pure-Key credential changes invalidate onboarding recovery marker in the committed configuration", async () => {
  const store = new Store(fakePool());
  const origin = { requestId: "request", selectionId: "key", accountKey: null, type: "newapi-key", purpose: "monitor" };
  const station = await store.add({ type: "newapi-key", baseUrl: "https://up.test", apiKey: "original" }, { onboardingOrigin: origin });
  await store.update(station.id, { name: "renamed" });
  assert.deepEqual(station.onboardingOrigin, origin);
  await store.update(station.id, { apiKey: "replacement", onboardingOrigin: origin });
  assert.equal(station.onboardingOrigin, null, "HTTP-shaped marker cannot preserve the old recovery intent");
  await store.update(station.id, { apiKey: "verified-new" }, { onboardingOrigin: { ...origin, requestId: "new-request" } });
  assert.equal(station.onboardingOrigin.requestId, "new-request");
});

test("换了上游地址的站点（协议、主机、端口）：已保存的令牌不沿用，没重新填就不让保存；只改路径照常", async () => {
  const store = await new Store(fakePool()).load();
  const station = await store.add({ type: "newapi", name: "甲", baseUrl: "https://a.example", accessToken: "tok-a", userId: "7" });
  await assert.rejects(store.update(station.id, { baseUrl: "https://evil.example" }), (err) => err.code === "ENDPOINT_CHANGED_SECRET_REQUIRED");
  // 换协议也算换站点（前端留空的密钥不提交）
  await assert.rejects(store.update(station.id, { baseUrl: "http://a.example" }), (err) => err.code === "ENDPOINT_CHANGED_SECRET_REQUIRED");
  assert.equal(store.get(station.id).baseUrl, "https://a.example");
  assert.equal(store.get(station.id).accessToken, "tok-a");
  await store.update(station.id, { baseUrl: "https://a.example/v1/" });
  assert.equal(store.get(station.id).accessToken, "tok-a");
  await store.update(station.id, { baseUrl: "https://b.example", accessToken: "tok-b" });
  assert.equal(store.get(station.id).baseUrl, "https://b.example");
  assert.equal(store.get(station.id).accessToken, "tok-b");
  // 显式清空令牌再换地址：旧令牌已经清掉，不会带过去，照常保存
  await store.update(station.id, { baseUrl: "https://c.example", accessToken: "" });
  assert.equal(store.get(station.id).accessToken, "");
});

test("换了上游地址又改了类型：新类型还要用的旧令牌不沿用；用不到的旧凭证本来就清掉，填齐新类型要的就能保存", async () => {
  const store = await new Store(fakePool()).load();
  const station = await store.add({ type: "newapi", name: "甲", baseUrl: "https://a.example", accessToken: "tok-a", userId: "7" });
  // New API 账号 → Sub2API 登录令牌：两种都用 accessToken，换了站点就要重填
  await assert.rejects(store.update(station.id, { type: "sub2api", baseUrl: "https://b.example" }), (err) => err.code === "ENDPOINT_CHANGED_SECRET_REQUIRED");
  assert.deepEqual([store.get(station.id).type, store.get(station.id).accessToken], ["newapi", "tok-a"]);
  // → Sub2API 邮箱密码：旧令牌随类型清掉，填了邮箱密码就行
  await store.update(station.id, { type: "sub2api-password", baseUrl: "https://b.example", email: "a@b.c", password: "pw" });
  assert.deepEqual([store.get(station.id).accessToken, store.get(station.id).password], ["", "pw"]);
});

test("通知方式编辑：密钥留空沿用，其他字段留空就清空，不认识的字段不收；换了地址又没重填密钥就不保存", async () => {
  const store = await new Store(fakePool()).load();
  const ch = await store.addChannel({ type: "smtp", name: "邮件", config: { host: "smtp.qq.com", username: "me", password: "app-pass", from: "a", to: "b", junk: "x" } });
  assert.equal("junk" in store.channels[0].config, false);
  await store.updateChannel(ch.id, { config: { host: "smtp.qq.com", username: "", password: "", from: "a", to: "b" } });
  assert.equal(store.channels[0].config.username, "");
  assert.equal(store.channels[0].config.password, "app-pass");
  await assert.rejects(store.updateChannel(ch.id, { config: { host: "smtp.evil.example", password: "" } }), (err) => err.code === "ENDPOINT_CHANGED_SECRET_REQUIRED");
  assert.equal(store.channels[0].config.host, "smtp.qq.com");
  // 只改名字、开关时不带 config，配置不动
  await store.updateChannel(ch.id, { name: "新名字", enabled: false });
  assert.equal(store.channels[0].config.password, "app-pass");
});


test("读库时去掉 #42 给通知方式记的投递版本（补发改成按 id 认以后没用了），接口也就不回传", async () => {
  const store = await new Store(fakePool([], [{ id: "ch-1", type: "webhook", name: "运维群", enabled: true, deliveryVersion: 3, config: { url: "https://hooks.example.com/x" } }])).load();
  assert.equal("deliveryVersion" in store.channels[0], false);
  assert.equal(store.channels[0].config.url, "https://hooks.example.com/x");
  const added = await store.addChannel({ type: "webhook", name: "新的", config: { url: "https://hooks.example.com/y" } });
  assert.equal("deliveryVersion" in added, false);
});

test("渠道 Key 读取服务配置（K2a）：url 直接存，secret 太短或太弱不让存，够强才存；留空保留已保存的", async () => {
  const store = await new Store(fakePool()).load();
  const station = await store.add({ name: "自营站", type: "newapi", baseUrl: "https://own.example.com", isOwn: true, accessToken: "pat" });
  assert.deepEqual([station.keyAgentUrl, station.keyAgentSecret], ["", ""]);
  await assert.rejects(store.update(station.id, { keyAgentSecret: "too-short" }), (error) => error.code === "SECRET_TOO_SHORT");
  await assert.rejects(store.update(station.id, { keyAgentSecret: "a".repeat(40) }), (error) => error.code === "SECRET_TOO_WEAK");
  const strong = "K7m2-xP9q" + "R4t".repeat(10);
  await store.update(station.id, { keyAgentUrl: "https://own.example.com/key-agent", keyAgentSecret: strong });
  assert.deepEqual([store.get(station.id).keyAgentUrl, store.get(station.id).keyAgentSecret], ["https://own.example.com/key-agent", strong]);
  // 留空：地址可以单独改，令牌不填就沿用已保存的
  await store.update(station.id, { keyAgentUrl: "https://own.example.com/agent2", keyAgentSecret: "" });
  assert.deepEqual([store.get(station.id).keyAgentUrl, store.get(station.id).keyAgentSecret], ["https://own.example.com/agent2", strong]);
  // 建站点时也一样挡弱令牌
  await assert.rejects(store.update(station.id, { keyAgentUrl: "https://new.example/key-agent", keyAgentSecret: " " }),
    { code: "ENDPOINT_CHANGED_SECRET_REQUIRED" });
  assert.equal(store.get(station.id).keyAgentUrl, "https://own.example.com/agent2");
  await store.update(station.id, { keyAgentUrl: "https://new.example/key-agent", keyAgentSecret: strong });
  assert.equal(store.get(station.id).keyAgentUrl, "https://new.example/key-agent");
  await assert.rejects(store.add({ name: "x", type: "newapi", baseUrl: "https://x.test", keyAgentSecret: "short" }), (error) => error.code === "SECRET_TOO_SHORT");
});

test("setKeyAgentLastSuccessAt（K2b）：持久化读取服务上一次读成功的时刻，只往前挪，不回退——晚的覆盖早的，早的不能覆盖晚的", async () => {
  const store = await new Store(fakePool()).load();
  const station = await store.add({ name: "自营站", type: "newapi", isOwn: true });
  assert.equal(station.keyAgentLastSuccessAtMs, null);
  await store.setKeyAgentLastSuccessAt(station.id, 1000);
  assert.equal(store.get(station.id).keyAgentLastSuccessAtMs, 1000);
  await store.setKeyAgentLastSuccessAt(station.id, 2000);
  assert.equal(store.get(station.id).keyAgentLastSuccessAtMs, 2000, "更晚的覆盖");
  await store.setKeyAgentLastSuccessAt(station.id, 500);
  assert.equal(store.get(station.id).keyAgentLastSuccessAtMs, 2000, "更早的不覆盖，不会退回去");
  await store.archive(station.id);
  await store.setKeyAgentLastSuccessAt(station.id, 3000);
  assert.equal(store.get(station.id).keyAgentLastSuccessAtMs, 2000, "归档后不写回");
});

test("accountUse（K2c）：上游账号是不是只给自营站点的渠道用——三个取值之外一律当没回答（null）；新建、更新都认；没带就保持原值", async () => {
  const store = await new Store(fakePool()).load();
  const fresh = await store.add({ name: "上游", type: "newapi", baseUrl: "https://up.test" });
  assert.equal(fresh.accountUse, null, "升级前已有的上游、新建没答的：还没回答");
  const mine = await store.add({ name: "上游2", type: "newapi", baseUrl: "https://up2.test", accountUse: "only_mine" });
  assert.equal(mine.accountUse, "only_mine");
  for (const value of ["elsewhere", "unsure", "only_mine"]) { await store.update(fresh.id, { accountUse: value }); assert.equal(store.get(fresh.id).accountUse, value); }
  await store.update(fresh.id, { name: "改个名" });
  assert.equal(store.get(fresh.id).accountUse, "only_mine", "没带 accountUse 就保持原值");
  await store.update(fresh.id, { accountUse: "whatever" });
  assert.equal(store.get(fresh.id).accountUse, null, "不认识的值当没回答，不抛错");
});

test("「读取错误日志」总开关 settings.ownErrorLog（模型供需）：默认开；只有明确关（false）才关，别的值当开；「上一次关着」的内部标记默认 false", async () => {
  const store = await new Store(fakePool([])).load();
  assert.deepEqual([store.settings.ownErrorLog, store.settings.ownErrorLogWasOff], [true, false]);
  await store.updateSettings({ ownErrorLog: false });
  assert.equal(store.settings.ownErrorLog, false);
  await store.updateSettings({ ownErrorLog: "no" });
  assert.equal(store.settings.ownErrorLog, true, "只认真正的 false 才关，别的值当开");
  await store.updateSettings({ ownErrorLogWasOff: true });
  assert.equal(store.settings.ownErrorLogWasOff, true);
  assert.equal(store.settings.groupPricingUserAssignEnabled, false);
  await store.updateSettings({ groupPricingUserAssignEnabled: "yes" });
  assert.equal(store.settings.groupPricingUserAssignEnabled, false, "切组开关只认真正的 true");
  await store.updateSettings({ groupPricingUserAssignEnabled: true });
  assert.equal(store.settings.groupPricingUserAssignEnabled, true);
  await store.updateSettings({ groupPricingUserAssignEnabled: false });
  assert.equal(store.settings.groupPricingUserAssignEnabled, false);
});

test("「用户运营数据采集」总开关 settings.userOpsEnabled：默认开；只有明确关（false）才关；规则「重点用户余额用完」「重点用户快用完」默认开，通知方式只接受存在的 id，删通知方式时一起清掉", async () => {
  const store = await new Store(fakePool([])).load();
  assert.equal(store.settings.userOpsEnabled, true);
  await store.updateSettings({ userOpsEnabled: false });
  assert.equal(store.settings.userOpsEnabled, false);
  await store.updateSettings({ userOpsEnabled: "no" });
  assert.equal(store.settings.userOpsEnabled, true, "只认真正的 false 才关，别的值当开");
  assert.deepEqual([store.rules.onUserExhaust, store.rules.onUserEta, store.rules.channelsFor.userExhaust, store.rules.channelsFor.userEta], [true, true, [], []], "两条规则默认开（告警中心「用户」一组），各自的「发到」默认空");
  store.data.notifications.channels = [{ id: "ch-1", name: "A", type: "webhook", enabled: true }, { id: "ch-2", name: "B", type: "webhook", enabled: true }];
  const rules = await store.updateRules({ onUserExhaust: false, onUserEta: true, channelsFor: { userExhaust: ["ch-1", "ch-2", "bogus", "ch-1"], userEta: ["ch-2"] } });
  assert.deepEqual([rules.onUserExhaust, rules.onUserEta, rules.channelsFor.userExhaust, rules.channelsFor.userEta], [false, true, ["ch-1", "ch-2"], ["ch-2"]]);
  assert.deepEqual([store.rules.userEtaDays, store.rules.userEtaUnit, store.rules.etaDays], [0.5, "hours", 3], "重点用户的提醒线默认半天（12 小时），和上游的（3 天）各存各的");
  await store.updateRules({ userEtaDays: 12, userEtaUnit: "hours" });
  assert.deepEqual([store.rules.userEtaDays, store.rules.userEtaUnit, store.rules.etaDays, store.rules.etaUnit], [12, "hours", 3, "days"], "改一个不牵动另一个");
  await store.updateRules({ userEtaDays: -1 });
  await store.updateRules({ userEtaDays: "x" });
  assert.equal(store.rules.userEtaDays, 12, "非法输入保留原值");
  await store.updateRules({ userEtaDays: 0.001 });
  assert.equal(store.rules.userEtaDays, 1 / 24, "下限 1 小时");
  await store.updateRules({ onUserEta: "yes" });
  assert.equal(store.rules.onUserEta, false, "只认真正的 true 才开");
  await store.removeChannel("ch-2");
  assert.deepEqual([store.rules.channelsFor.userExhaust, store.rules.channelsFor.userEta], [["ch-1"], []]);
});

test("升级恢复已改名但仍使用初始密码的限制，保留自定义密码和已修复账号", async () => {
  const load = async (auth) => {
    const pool = fakePool();
    const query = pool.query.bind(pool);
    pool.query = async (sql, ...args) => {
      const result = await query(sql, ...args);
      if (sql.includes("FROM meta")) result[0].find((row) => row.k === "auth").v = auth;
      return result;
    };
    return (await new Store(pool).load()).auth;
  };
  const old = { username: "renamed", ...await hashPassword(INITIAL_PASSWORD), isDefault: false };
  const migrated = await load(old);
  assert.equal(migrated.username, old.username);
  assert.equal(migrated.isDefault, true);
  assert.notEqual(migrated.hash, old.hash);
  assert.ok(await verifyPassword(INITIAL_PASSWORD, migrated.salt, migrated.hash));
  assert.deepEqual(await load(migrated), migrated);
  const custom = { ...old, ...await hashPassword("custom-test-password") };
  assert.deepEqual(await load(custom), custom);
});

test("利润参与开关只在布尔值变更时记录时间及原值", async () => {
  const store = new Store(fakePool());
  const station = await store.add({ type: "newapi", baseUrl: "https://fixture.test" });
  await store.update(station.id, { includeInProfit: false });
  await store.update(station.id, { includeInProfit: false });
  await store.update(station.id, { includeInProfit: true });
  const changes = store.get(station.id).profitInclusionChanges;
  assert.deepEqual(changes.map((c) => [c.previousIncluded, c.included]), [[undefined, true], [undefined, false], [undefined, true]]);
  assert.ok(changes[0].effectiveAtMs <= changes[1].effectiveAtMs);
});

test("50 个上游一轮只写各自的文档，保留加密凭证和站点顺序", async (t) => {
  const { refreshAll } = await import("../server/refresh.js");
  const { isCiphertext, openText, secretKeyOf } = await import("./secrets.js");
  const key = secretKeyOf(Buffer.alloc(32, 19).toString("base64"));
  const pool = fakePool();
  const store = new Store(pool, { secretKey: key });
  store.data.stations = Array.from({ length: 50 }, (_, i) => ({
    id: String(i), type: "newapi", baseUrl: "https://many.test", accessToken: "pat-" + i, userId: String(i),
  }));
  const writes = [];
  t.mock.method(pool, "query", async (sql, [doc, id]) => {
    assert.equal(sql, "UPDATE stations SET doc = ? WHERE id = ?");
    writes.push([id, JSON.parse(doc)]);
    return [{ affectedRows: 1 }];
  });
  t.mock.method(pool, "getConnection", () => assert.fail("轮询不写全站配置"));
  t.mock.method(globalThis, "fetch", async input => Response.json({ data: new URL(input).pathname === "/api/status" ? { quota_per_unit: 1000000 } : { quota: 7000000, used_quota: 2000000 } }));
  const results = await refreshAll({ store, history: { append() {}, predict: () => null } });
  assert.ok(results.every(result => result.ok));
  assert.deepEqual(writes.map(([id]) => id), store.data.stations.map(station => station.id));
  for (const [id, doc] of writes) {
    assert.equal(doc.id, id);
    assert.equal(doc.balance.remaining, 7);
    assert.ok(isCiphertext(doc.accessToken));
    assert.equal(JSON.parse(openText(key, doc.accessToken, `station:${id}:accessToken`)), "pat-" + id);
  }
});
