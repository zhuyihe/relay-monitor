import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { purgeStation } from "./purge.js";
import { registerHooks } from "node:module";
import { Store, stationBusinessVersion } from "../../../../db/store.js";
import { isCiphertext, openText, secretKeyOf, secretValue } from "../../../../db/secrets.js";
import { fakePool } from "../../../../db/test-support/fake-pool.js";
import { businessTimeZone } from "../../../../lib/business-time.js";
import { createUserOps } from "../../../../server/user-ops.js";
import { createOwnLogIngest, ERROR_KIND } from "../../../../server/own-log-ingest.js";
import { ERROR_SPEC } from "../../../../server/own-log-store.js";
import { MemoryUserOpsStore } from "../../../../server/test-support/user-ops-memory-store.js";
import { MemoryOwnLogStore } from "../../../../server/test-support/own-log-memory-store.js";
import { MemoryGroupPricingStore } from "../../../../server/group-pricing-store.js";
import { channelHealthSourceId } from "../../../../server/channel-health-store.js";
import { memoryChannelHealthStore } from "../../../../server/test-support/channel-health-fixture.js";
import { withChannelHealthActionLock } from "../../../../server/channel-health-actions.js";

async function stationRoute() {
  // Replace only the Next/runtime authentication adapter; execute the actual PUT handler and Store.
  const hook = registerHooks({ load(url, context, nextLoad) {
    if (url.endsWith("/lib/api.js")) return { format: "module", shortCircuit: true,
      source: "export const withAuth = handler => handler; export const json = (value, status = 200) => Response.json(value, {status});" };
    return nextLoad(url, context);
  } });
  try {
    const { PUT, DELETE } = await import("./route.js");
    const { POST } = await import("../route.js");
    const { POST: testRead } = await import("../test/route.js");
    const { GET: audit } = await import("../../own/audit/route.js");
    return { PUT, DELETE, POST, testRead, audit };
  } finally { hook.deregister(); }
}

test("编辑地址、授权、类型及彻底删除时使价目缓存失效", async (t) => {
  const { PUT, DELETE } = await stationRoute();
  const store = new Store(fakePool());
  const station = await store.add({ type: "newapi", baseUrl: "https://old.test", monitorEnabled: false, accessToken: "old-token" });
  const invalidate = t.mock.fn();
  const rt = { store, _upstreamPricing: { invalidate },
    history: { purge: async () => {}, predict: () => null, sparkline: () => [],
      dailySpendView: () => ({ state: "pending", days: [] }) } };
  const request = (method, body) => new Request(`https://local.test/api/stations/${station.id}?purge=true`, { method, body: JSON.stringify(body) });
  const edit = (body) => PUT(request("PUT", body), rt, { id: station.id });
  assert.equal((await edit({ name: "只改名" })).status, 200);
  assert.equal(invalidate.mock.callCount(), 0);
  for (const [index, patch] of [
    { baseUrl: "https://new.test", accessToken: "new-token" }, { accessToken: "rotated-token" }, { type: "fixed" },
  ].entries()) {
    assert.equal((await edit(patch)).status, 200);
    assert.equal(invalidate.mock.callCount(), index + 1);
  }
  const response = await DELETE(request("DELETE", { confirm: "DELETE" }), rt, { id: station.id });
  assert.equal((await response.json()).purged, true);
  assert.deepEqual(invalidate.mock.calls.map(({ arguments: args }) => args), Array.from({ length: 4 }, () => [station.id]));
});

test("日志精算按站、地址、授权、汇率和业务日缓存，换站后丢弃在途结果", async (t) => {
  const { audit } = await stationRoute();
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-01T03:00:00+08:00") });
  const first = { id: "first", type: "newapi", isOwn: true, name: "甲", baseUrl: "https://audit-a.test", accessToken: "fixture-a", authVersion: 1, cnyPerUsd: 5 };
  const second = { ...first, id: "second", name: "乙", baseUrl: "https://audit-b.test", accessToken: "fixture-b", cnyPerUsd: 7 };
  let own = first;
  const rt = { store: { list: () => [own] } };
  const logs = [], started = Promise.withResolvers(), gate = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    if (url.pathname === "/api/status") return Response.json({ data: { quota_per_unit: 500000 } });
    assert.equal(url.pathname, "/api/log/");
    logs.push(url.host);
    if (url.searchParams.get("username") === "pending") {
      started.resolve();
      await gate.promise;
    }
    return Response.json({ success: true, data: { total: 1, items: [{ username: url.host, quota: 500000 }] } });
  });
  const read = (query = "") => audit(new Request(`https://console.test/api/own/audit?range=today${query}`), rt);
  let payload = await (await read()).json();
  assert.deepEqual([payload.station.id, payload.byUser[0].user], ["first", "audit-a.test"]);
  await read();
  assert.equal(logs.length, 1);
  const stale = read("&user=pending");
  await started.promise;
  own = second;
  try {
    payload = await (await read()).json();
    assert.deepEqual([payload.station.id, payload.byUser[0].user], ["second", "audit-b.test"]);
    second.baseUrl = "https://audit-c.test";
    assert.equal((await (await read()).json()).byUser[0].user, "audit-c.test");
    second.cnyPerUsd = 8;
    assert.equal((await (await read()).json()).station.cnyPerUsd, 8);
    second.authVersion += 1;
    await read();
    assert.deepEqual(logs, ["audit-a.test", "audit-a.test", "audit-b.test", "audit-c.test", "audit-c.test", "audit-c.test"]);
  } finally {
    gate.resolve();
  }
  const rejected = await stale;
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json()).code, "RESOURCE_CHANGED");
  // 跨午夜不到五分钟，两个「今天」也必须分别读取。
  t.mock.timers.setTime(Date.parse("2026-11-01T23:59:00+08:00"));
  const before = await (await read()).json();
  t.mock.timers.tick(120000);
  const after = await (await read()).json();
  assert.notEqual(before.startMs, after.startMs);
  assert.equal(logs.length, 8);
});

test("新增和编辑的可选续期令牌加密保存，缺失或过期的 exp 触发立即续期", async (t) => {
  const { POST, PUT } = await stationRoute();
  const pool = fakePool(), connection = await pool.getConnection();
  const key = secretKeyOf(Buffer.alloc(32, 7).toString("base64"));
  const store = new Store(pool, { secretKey: key });
  let written;
  t.mock.method(connection, "query", async (sql, params) => {
    if (sql.startsWith("INSERT INTO stations")) written = JSON.parse(params[0][0][2]);
    return [[]];
  });
  const rt = { store, history: { predict: () => null, sparkline: () => [], usedSince: () => 0, dailySpendView: () => ({ state: "pending", days: [] }) } };
  const req = (method, body) => new Request("https://local.test/api/stations", { method, body: JSON.stringify(body) });
  const access = (payload) => `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const original = access({ exp });
  const read = async (response, refreshToken) => {
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.station.hasRefreshToken, true);
    assert.doesNotMatch(JSON.stringify(payload), /fixture-refresh|s2Tokens|accessToken/);
    assert.equal(isCiphertext(written.s2Tokens), true);
    assert.equal(isCiphertext(written.accessToken), true);
    const saved = secretValue(openText(key, written.s2Tokens, `station:${written.id}:s2Tokens`));
    assert.equal(saved.refreshToken, refreshToken);
    return saved;
  };
  assert.deepEqual(await read(await POST(req("POST", {
    type: "sub2api", baseUrl: "https://session.test", monitorEnabled: false, accessToken: original, refreshToken: " fixture-refresh ",
  }), rt), "fixture-refresh"), { site: "https://session.test:443", accessToken: original, refreshToken: "fixture-refresh", expiresAt: exp * 1000 });
  const { id } = written;
  const edit = (body) => PUT(req("PUT", body), rt, { id });
  assert.equal((await read(await edit({ accessToken: "", refreshToken: "fixture-refresh-added" }), "fixture-refresh-added")).accessToken, original);
  const session = store.get(id).s2Tokens;
  assert.equal((await edit({ name: "改名", accessToken: "", refreshToken: "" })).status, 200);
  assert.equal(store.get(id).s2Tokens, session);
  for (const payload of [{}, { exp: exp - 7200 }, { exp: "12345" }]) {
    const token = access(payload);
    assert.equal((await read(await edit({ accessToken: token, refreshToken: "fixture-refresh-next" }), "fixture-refresh-next")).expiresAt, 1);
  }
  const cleared = await edit({ accessToken: "replacement-only" });
  assert.equal((await cleared.json()).station.hasRefreshToken, false);
  assert.equal(store.get(id).s2Tokens, null);
});

test("测试读取轮换会话交给同一编辑站点一次，过期、换站和复用均被拒绝", async (t) => {
  const { PUT, POST, testRead } = await stationRoute();
  const pool = fakePool(), connection = await pool.getConnection(), store = new Store(pool);
  const input = { type: "sub2api", baseUrl: "https://session.test", monitorEnabled: false };
  const station = await store.add({ ...input, accessToken: "old-access", refreshToken: "old-refresh" });
  const other = await store.add({ ...input, accessToken: "other-access" });
  const rt = { store, history: { predict: () => null, sparkline: () => [], usedSince: () => 0, dailySpendView: () => ({ state: "pending", days: [] }) } };
  const writes = t.mock.method(connection, "query");
  const original = station.s2Tokens;
  const old = `header.${Buffer.from(JSON.stringify({ exp: 1 })).toString("base64url")}.signature`;
  const req = (method, body) => new Request("https://local.test/api/stations", { method, body: JSON.stringify(body) });
  let refreshes = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/auth/refresh")) {
      assert.equal(JSON.parse(init.body).refresh_token, "new-expiring-refresh");
      assert.equal(init.headers.Authorization, `Bearer ${old}`);
      refreshes++;
      return Response.json({ code: 0, data: { access_token: "rotated-access", refresh_token: "rotated-refresh", expires_in: 3600 } });
    }
    assert.equal(init.headers.Authorization, "Bearer rotated-access");
    return Response.json({ code: 0, data: { username: "fixture", balance: 7 } });
  });
  const testInput = { ...input, accessToken: old, refreshToken: "new-expiring-refresh" };
  const result = await (await testRead(req("POST", { ...testInput, stationId: station.id }), rt)).json();
  assert.ok(result.ok && result.testedSessionId);
  assert.doesNotMatch(JSON.stringify(result), /rotated-access|rotated-refresh|new-expiring-refresh/);
  assert.equal(station.s2Tokens, original);
  assert.equal(writes.mock.callCount(), 0);

  const patch = { testedSessionId: result.testedSessionId };
  const put = (id, body = patch) => PUT(req("PUT", body), rt, { id });
  const invalid = async (response) => {
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, "INVALID_SUB2_SESSION");
  };
  await invalid(await put(other.id));
  await invalid(await put(station.id, { ...patch, baseUrl: "https://other.test" }));
  await invalid(await POST(req("POST", { ...input, ...patch, stationId: station.id }), rt));
  const saved = await put(station.id);
  assert.equal(saved.status, 200);
  assert.equal(station.accessToken, "rotated-access");
  assert.equal(station.s2Tokens.refreshToken, "rotated-refresh");
  assert.doesNotMatch(JSON.stringify(await saved.json()), /rotated-access|rotated-refresh/);
  await invalid(await put(station.id));
  assert.equal(refreshes, 1);

  const fresh = await (await testRead(req("POST", testInput), rt)).json();
  const stale = await (await testRead(req("POST", testInput), rt)).json();
  rt._testedSub2Sessions.get(stale.testedSessionId).validUntil = 0;
  await invalid(await POST(req("POST", { ...input, testedSessionId: stale.testedSessionId }), rt));
  const added = await POST(req("POST", { ...input, testedSessionId: fresh.testedSessionId }), rt);
  assert.equal(added.status, 200);
  const data = await added.json();
  assert.equal(data.station.hasRefreshToken, true);
  assert.equal(store.get(data.station.id).s2Tokens.refreshToken, "rotated-refresh");
  assert.doesNotMatch(JSON.stringify(data), /rotated-access|rotated-refresh/);
});

test("PUT 导入人工登录授权：缓存可续期但响应不回传任何令牌，非法授权报400", async () => {
  const { PUT } = await stationRoute();
  const pool = { getConnection: async () => ({ beginTransaction: async () => {}, query: async () => [[]],
    commit: async () => {}, rollback: async () => {}, release() {} }) };
  const store = new Store(pool);
  const station = await store.add({ type: "sub2api", baseUrl: "https://session.test", accessToken: "old-jwt", monitorEnabled: false });
  const rt = { store, history: { predict: () => null, sparkline: () => [], usedSince: () => 0, dailySpendView: () => ({ state: "pending", days: [] }) } };
  const send = (session) => PUT(new Request("https://local.test/api/stations/one", { method: "PUT", body: JSON.stringify({ session }) }), rt, { id: station.id });
  const response = await send({ accessToken: "imported-access", refreshToken: "imported-refresh", expiresAt: 12345 });
  assert.equal(response.status, 200);
  assert.equal(station.s2Tokens.refreshToken, "imported-refresh");
  assert.doesNotMatch(JSON.stringify(await response.json()), /imported-access|imported-refresh|s2Tokens/);
  const invalid = await send({ accessToken: "incomplete" });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).code, "INVALID_SUB2_SESSION");
});

test("公共PUT明确映射CAS，忽略伪造identity/markers/guard，restore保留用途设置", async () => {
  const { PUT } = await stationRoute();
  const pool = { getConnection: async () => ({ beginTransaction: async () => {}, query: async () => [[]],
    commit: async () => {}, rollback: async () => {}, release() {} }) };
  const store = new Store(pool);
  const station = await store.add({ type: "sub2api-password", baseUrl: "https://put.test", email: "a@example", password: "saved-password",
    monitorEnabled: false, lowBalanceUsd: 23, cnyPerUsd: 0.5, noRenewal: true });
  station.onboardingOrigin = { requestId: "server-origin" };
  station.authorizationUpdateRef = { requestId: "server-rotation" };
  station.alertState = { errorCount: 3 };
  const rt = { store, history: { predict: () => null, sparkline: () => [], usedSince: () => 0, dailySpendView: () => ({ state: "pending", days: [] }), setDailySpend() {} } };
  const send = (body) => PUT(new Request("https://local.test/api/stations/one", { method: "PUT", body: JSON.stringify(body) }), rt, { id: station.id });
  const response = await send({ name: "Renamed", expectedAuthVersion: 1, expectedResourceVersion: stationBusinessVersion(station),
    verifiedIdentity: { provider: "sub2api", baseUrl: station.baseUrl, accountId: "forged" },
    onboardingOrigin: { requestId: "forged" }, authorizationUpdateRef: { requestId: "forged" }, guard: { bypass: true } });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(station.verifiedIdentity, null);
  assert.equal(station.onboardingOrigin.requestId, "server-origin");
  assert.equal(station.authorizationUpdateRef.requestId, "server-rotation");
  assert.equal("onboardingOrigin" in result.station, false);
  assert.equal("authorizationUpdateRef" in result.station, false);
  assert.equal("verifiedIdentity" in result.station && result.station.verifiedIdentity != null, false);
  const oldVersion = stationBusinessVersion(station);
  await store.archive(station.id);
  const stale = await send({ archived: false, expectedAuthVersion: 1, expectedResourceVersion: oldVersion });
  assert.equal(stale.status, 400);
  assert.equal((await stale.json()).code, "RESOURCE_CHANGED");
  assert.ok(station.archivedAt, "a rejected restore must not publish before its CAS check");
  const restored = await send({ archived: false, expectedAuthVersion: 1, expectedResourceVersion: stationBusinessVersion(station) });
  assert.equal(restored.status, 200);
  assert.equal(station.archivedAt, null);
  assert.equal(station.monitorEnabled, false); assert.equal(station.isOwn, false); assert.equal(station.includeInProfit, false);
  assert.equal(station.lowBalanceUsd, 23); assert.equal(station.cnyPerUsd, 0.5); assert.equal(station.noRenewal, true);
  assert.deepEqual(station.alertState, { errorCount: 3 });
  const staleAuth = await send({ name: "Ignored", expectedAuthVersion: 99 });
  assert.equal(staleAuth.status, 400);
  assert.equal((await staleAuth.json()).code, "AUTHORIZATION_CHANGED");
  assert.equal(station.name, "Renamed");
});

test("自营站点换了地址：整站日志的进度和桶清掉（forgetOwnLog）；只改名字、地址只是大小写或末尾斜杠不同不清（审核 #123 第二轮中-2）", async () => {
  const { PUT } = await stationRoute();
  const pool = { getConnection: async () => ({ beginTransaction: async () => {}, query: async () => [[]], commit: async () => {}, rollback: async () => {}, release() {} }) };
  const store = new Store(pool);
  const station = await store.add({ type: "newapi", isOwn: true, baseUrl: "https://own.test", accessToken: "token-a", monitorEnabled: true }); // 自营站点要开着监控才算 isOwn
  const forgotten = [], userOpsForgotten = [];
  const rt = { pool, store, history: { predict: () => null, sparkline: () => [], usedSince: () => 0, dailySpendView: () => ({ state: "pending", days: [] }), setDailySpend() {} }, _ownLogStore: { deleteStation: async (id) => forgotten.push(id) },
    _userOpsStore: { deleteStation: async (id) => userOpsForgotten.push(id) } };
  const send = (body) => PUT(new Request("https://local.test/api/stations/one", { method: "PUT", body: JSON.stringify(body) }), rt, { id: station.id });
  assert.equal((await send({ name: "改名" })).status, 200);
  assert.equal((await send({ baseUrl: "https://OWN.test/" })).status, 200);
  assert.deepEqual(forgotten, [], "改名、地址只是写法不同：不清");
  assert.equal((await send({ baseUrl: "https://other.test", accessToken: "token-b" })).status, 200);
  assert.deepEqual(forgotten, [station.id], "真换了地址：清掉旧站的进度和桶");
  assert.deepEqual(userOpsForgotten, [station.id], "用户运营的快照、用量、进度、提醒状态也跟着清（改名、写法不同不清，上面已经断言过没清）");
});

test("上游（不是自营站点）换了地址：旧站每天的花费和读取状态清掉重读；只改名字、地址只是写法不同不清", async () => {
  const { PUT } = await stationRoute();
  const pool = { getConnection: async () => ({ beginTransaction: async () => {}, query: async () => [[]], commit: async () => {}, rollback: async () => {}, release() {} }) };
  const store = new Store(pool);
  const station = await store.add({ type: "newapi", baseUrl: "https://up.test", accessToken: "token-a", userId: "1", monitorEnabled: true });
  const cleared = [];
  const rt = { pool, store, history: { predict: () => null, sparkline: () => [], usedSince: () => 0, dailySpendView: () => ({ state: "pending", days: [] }), setDailySpend: (id) => cleared.push(["history", id]) },
    _upstreamSpendStore: { deleteStation: async (id) => cleared.push(["store", id]) } };
  const send = (body) => PUT(new Request("https://local.test/api/stations/one", { method: "PUT", body: JSON.stringify(body) }), rt, { id: station.id });
  assert.equal((await send({ name: "改名" })).status, 200);
  assert.equal((await send({ baseUrl: "https://UP.test/" })).status, 200);
  assert.deepEqual(cleared, [], "改名、地址只是写法不同：不清");
  assert.equal((await send({ baseUrl: "https://other.test", accessToken: "token-b" })).status, 200);
  assert.deepEqual(cleared, [["store", station.id], ["history", station.id]], "真换了地址：库里的天数和预测里的都清掉");
});

test("PUT 找不到上游和上游类型不对时带码，界面按码说（lib/error-copy.js）", async () => {
  const { PUT } = await stationRoute();
  const pool = { getConnection: async () => ({ beginTransaction: async () => {}, query: async () => [[]],
    commit: async () => {}, rollback: async () => {}, release() {} }) };
  const rt = { store: new Store(pool), history: { predict: () => null, sparkline: () => [], usedSince: () => 0, dailySpendView: () => ({ state: "pending", days: [] }), setDailySpend() {} } };
  const send = (id, body) => PUT(new Request(`https://local.test/api/stations/${id}`, { method: "PUT", body: JSON.stringify(body) }), rt, { id });
  const missing = await send("no-such-station", { name: "x" });
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: "找不到这个上游", code: "UPSTREAM_NOT_FOUND" });
  const badType = await send("no-such-station", { type: "not-a-type" });
  assert.equal(badType.status, 400);
  assert.deepEqual(await badType.json(), { error: "请选上游类型", code: "UNSUPPORTED_UPSTREAM_TYPE" });
});

test("U04 actual authenticated GET显式includeUnmonitored可重载暂停和专用授权完整编辑数据，默认/非法值不开放全量", async (t) => {
  const pool = { getConnection: async () => ({ beginTransaction: async () => {}, query: async () => [[]],
    commit: async () => {}, rollback: async () => {}, release() {} }) };
  const store = new Store(pool);
  const own = await store.add({ type: "newapi", baseUrl: "https://own.test", accessToken: "own-secret", isOwn: true });
  const paused = await store.add({ type: "newapi", baseUrl: "https://up.test", accessToken: "monitor-secret", userId: "41",
    costAliases: ["old-alias"], lowBalanceUsd: 17, cnyPerUsd: 0.7, noRenewal: true, fixedPurchases: [{ amount: 200, days: 30, startDate: "2026-10-01" }] });
  const dedicated = await store.add({ type: "sub2api-password", baseUrl: "https://billing.test", email: "billing@example.test", password: "billing-password", monitorEnabled: false,
    costAliases: ["billing-alias"], lowBalanceUsd: 29, cnyPerUsd: 0.6, noRenewal: true });
  const archived = await store.add({ type: "newapi", baseUrl: "https://archived.test", accessToken: "archived-secret" }); await store.archive(archived.id);
  paused.onboardingOrigin = { requestId: "internal-origin" }; paused.authorizationUpdateRef = { requestId: "internal-update" };
  dedicated.s2Tokens = { accessToken: "generated-access", refreshToken: "generated-refresh" };
  store.data.auth = { username: "admin", isDefault: false };
  const rt = { store, history: { predict: () => null, sparkline: () => [], usedSince: () => 0, dailySpendView: () => ({ state: "pending", days: [] }), setDailySpend() {} },
    sessions: { verify: (token) => token === "valid" ? { v: 1 } : null, sessionVersion: () => 1 } };
  const { PUT } = await stationRoute();
  const pausedResponse = await PUT(new Request("http://localhost/api/stations/one", { method: "PUT", body: JSON.stringify({ monitorEnabled: false,
    expectedAuthVersion: paused.authVersion, expectedResourceVersion: stationBusinessVersion(paused) }) }), rt, { id: paused.id });
  assert.equal(pausedResponse.status, 200); assert.equal(paused.monitorEnabled, false); assert.equal(own.isOwn, true);
  const before = structuredClone(store.data);
  t.mock.method(globalThis, "fetch", async () => { assert.fail("GET must not fetch upstream"); });
  t.mock.method(store, "_writeNow", async () => { assert.fail("GET must not write"); });
  globalThis.__u04StationsRuntime = rt;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "next/server") return { url: "test:u04-stations-next", shortCircuit: true };
      // Isolate the actual authentication adapter from the older PUT handler-only fixture.
      if (specifier === "../../../lib/api.js" && context.parentURL?.includes("/app/api/stations/route.js")) {
        return { url: new URL("../../../../lib/api.js?u04-stations-get", import.meta.url).href, shortCircuit: true };
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url === "test:u04-stations-next") return { format: "module", shortCircuit: true, source: "export const NextResponse = {json:(value,init)=>Response.json(value,init)};" };
      if (url.endsWith("/lib/runtime.js")) return { format: "module", shortCircuit: true, source: "export const getRuntime = async () => globalThis.__u04StationsRuntime;" };
      return next(url, context);
    },
  });
  try {
    const { GET } = await import("../route.js?u04-auth");
    const get = (query = "", authenticated = true) => GET(new Request(`http://localhost/api/stations${query}`, { headers: authenticated ? { cookie: "rm_session=valid" } : {} }));
    assert.equal((await get("?includeUnmonitored=true", false)).status, 401);
    for (const query of ["", "?includeUnmonitored=false", "?includeUnmonitored=1", "?includeUnmonitored=TRUE", "?includeUnmonitored=invalid"]) {
      assert.deepEqual((await (await get(query)).json()).stations.map((station) => station.id), [own.id]);
    }
    const full = await (await get("?includeUnmonitored=true")).json();
    assert.equal(full.tz, businessTimeZone());
    assert.deepEqual(full.stations.map((station) => station.id), [own.id, paused.id, dedicated.id]);
    const monitor = full.stations.find((station) => station.id === paused.id), billing = full.stations.find((station) => station.id === dedicated.id);
    for (const field of ["id", "userId", "costAliases", "lowBalanceUsd", "cnyPerUsd", "noRenewal", "fixedPurchases", "monitorEnabled", "includeInProfit"]) assert.deepEqual(monitor[field], paused[field]);
    for (const field of ["id", "email", "costAliases", "lowBalanceUsd", "cnyPerUsd", "noRenewal", "monitorEnabled", "includeInProfit"]) assert.deepEqual(billing[field], dedicated[field]);
    assert.doesNotMatch(JSON.stringify(full), /own-secret|monitor-secret|billing-password|generated-access|generated-refresh|internal-origin|internal-update|authorizationUpdateRef|onboardingOrigin|s2Tokens/);
    assert.equal(monitor.hasAccessToken, true); assert.equal(billing.hasPassword, true);
    assert.deepEqual((await (await get("?includeArchived=true")).json()).stations.map((station) => station.id), [own.id, archived.id]);
    assert.deepEqual((await (await get("?includeArchived=true&includeUnmonitored=true")).json()).stations.map((station) => station.id), [own.id, paused.id, dedicated.id, archived.id]);
    assert.deepEqual(store.data, before);
  } finally { hooks.deregister(); delete globalThis.__u04StationsRuntime; }
});

test("authenticated PUT暂停、SQL重载和启用保留原成本设置，CAS及失败提交不发布", async (t) => {
  let documents = [], metas = [], draft, draftMetas, failCommit = false, requests = 0;
  const conn = { beginTransaction: async () => { draft = structuredClone(documents); draftMetas = structuredClone(metas); },
    query: async (sql, params) => {
      if (sql.startsWith("INSERT INTO stations")) draft = params[0].map((row) => JSON.parse(row[2]));
      if (sql.startsWith("INSERT INTO meta")) draftMetas = params[0].map(([k, v]) => ({ k, v }));
      return [[]];
    }, commit: async () => { if (failCommit) throw new Error("synthetic offline"); documents = draft; metas = draftMetas; },
    rollback: async () => {}, release() {} };
  const pool = { getConnection: async () => conn, query: async (sql) => [sql.startsWith("SELECT id, doc FROM stations")
    ? documents.map((doc) => ({ id: doc.id, doc: JSON.stringify(doc) })) : structuredClone(metas)] };
  const store = new Store(pool);
  store.data.auth = { username: "admin", isDefault: false };
  const resources = [];
  for (const includeInProfit of [true, false]) resources.push(await store.add({ type: "newapi", baseUrl: "https://synthetic-monitor.test",
    accessToken: "synthetic-monitor-token", userId: "41", includeInProfit, cnyPerUsd: 0.7, lowBalanceUsd: 17 }));
  const dedicated = await store.add({ type: "newapi", monitorEnabled: false, includeInProfit: true });
  assert.equal(dedicated.includeInProfit, false);
  const rt = { store, history: { append() {}, predict: () => null, sparkline: () => [], usedSince: () => 0, dailySpendView: () => ({ state: "pending", days: [] }), setDailySpend() {} },
    sessions: { verify: (token) => token === "synthetic-valid" ? { v: 1 } : null, sessionVersion: () => 1 } };
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async (url) => {
    requests += 1;
    if (new URL(url).pathname === "/api/status") return Response.json({ success: true, data: { quota_per_unit: 500000 } });
    assert.equal(new URL(url).pathname, "/api/user/self");
    return Response.json({ success: true, data: { id: 41, quota: 500000, used_quota: 0 } });
  });
  globalThis.__s1StationsRuntime = rt;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "next/server") return { url: "test:s1-stations-next", shortCircuit: true };
      if (specifier === "../../../../lib/api.js" && context.parentURL?.endsWith("/route.js?s1-auth")) {
        return { url: new URL("../../../../lib/api.js?s1-auth", import.meta.url).href, shortCircuit: true };
      }
      if (specifier === "./runtime.js" && context.parentURL?.endsWith("/lib/api.js?s1-auth")) return { url: "test:s1-stations-runtime", shortCircuit: true };
      return next(specifier, context);
    }, load(url, context, next) {
      if (url === "test:s1-stations-next") return { format: "module", shortCircuit: true, source: "export const NextResponse = {json:(value,init)=>Response.json(value,init)};" };
      if (url === "test:s1-stations-runtime") return { format: "module", shortCircuit: true, source: "export const getRuntime = async () => globalThis.__s1StationsRuntime;" };
      return next(url, context);
    },
  });
  try {
    const { PUT } = await import("./route.js?s1-auth");
    for (const [index, resource] of resources.entries()) await t.test(String(resource.includeInProfit), async () => {
      const includeInProfit = index === 0;
      let station = rt.store.get(resource.id);
      const send = (body, authenticated = true) => PUT(new Request(`https://local.test/api/stations/${station.id}`, { method: "PUT",
        headers: authenticated ? { cookie: "rm_session=synthetic-valid" } : {}, body: JSON.stringify(body) }), { params: Promise.resolve({ id: station.id }) });
      const version = stationBusinessVersion(station), options = { expectedAuthVersion: station.authVersion, expectedResourceVersion: version };
      assert.equal((await send({ monitorEnabled: false, ...options }, false)).status, 401);
      const saved = structuredClone(documents), beforeRequests = requests;
      failCommit = true;
      const failed = await send({ monitorEnabled: false, ...options });
      assert.equal(failed.status, 500); assert.deepEqual(await failed.json(), { error: "保存失败，请稍后重试", code: "SAVE_FAILED" });
      assert.equal(station.monitorEnabled, true); assert.equal(station.includeInProfit, includeInProfit);
      assert.deepEqual(documents, saved);
      failCommit = false;
      const paused = await send({ monitorEnabled: false, ...options });
      assert.equal(paused.status, 200); assert.equal((await paused.json()).station.includeInProfit, includeInProfit);
      assert.equal(requests, beforeRequests, "pause must not query the upstream");
      assert.equal(documents.find((doc) => doc.id === station.id).includeInProfit, includeInProfit);
      const stale = await send({ monitorEnabled: true, ...options });
      assert.equal(stale.status, 400); assert.equal((await stale.json()).code, "RESOURCE_CHANGED");
      assert.equal(station.monitorEnabled, false);
      rt.store = await new Store(pool).load(); station = rt.store.get(resource.id);
      assert.equal(station.includeInProfit, includeInProfit); assert.equal(station.monitorEnabled, false);
      const resumed = await send({ monitorEnabled: true, expectedAuthVersion: station.authVersion, expectedResourceVersion: stationBusinessVersion(station) });
      assert.equal(resumed.status, 200);
      const result = (await resumed.json()).station;
      assert.equal(result.includeInProfit, includeInProfit); assert.equal(result.cnyPerUsd, 0.7); assert.equal(result.lowBalanceUsd, 17);
      await rt._inflightRefresh?.get(station.id);
      assert.ok(requests > beforeRequests, "the actual Provider refresh runs only after resume");
      const persisted = documents.find((doc) => doc.id === station.id);
      assert.equal(persisted.includeInProfit, includeInProfit); assert.equal(persisted.monitorEnabled, true); assert.equal(persisted.cnyPerUsd, 0.7);
      assert.equal(rt.store.get(dedicated.id).includeInProfit, false);
    });
  } finally { hooks.deregister(); delete globalThis.__s1StationsRuntime; }
});

test("彻底删除先清除历史；历史清除失败后保留资源以便重试", async () => {
  let purgeAttempts = 0;
  let removeCalls = 0;
  const station = { id: "station-1" };
  const rt = {
    store: {
      get: () => station,
      remove: async () => { removeCalls += 1; return true; },
    },
    history: {
      purge: async () => {
        purgeAttempts += 1;
        if (purgeAttempts === 1) throw new Error("history database unavailable");
      },
    },
  };

  await assert.rejects(purgeStation(rt, station.id), /history database unavailable/);
  assert.equal(removeCalls, 0);

  assert.deepEqual(await purgeStation(rt, station.id), { ok: true, alreadyPurged: false });
  assert.equal(removeCalls, 1);
});

test("彻底删除清完采集表到移除站点之间，用户运营和整站日志不能重新写回", async (t) => {
  const pool = fakePool();
  const store = await new Store(pool).load();
  const station = await store.add({ type: "newapi", name: "自营", isOwn: true, baseUrl: "https://purge-own.test", accessToken: "test", userId: "1" });
  const stationId = station.id, now = Date.now(), hourMs = Math.floor(now / 3600000) * 3600000;
  const users = new MemoryUserOpsStore(), logs = new MemoryOwnLogStore(), errors = new MemoryOwnLogStore(ERROR_SPEC);
  const pricing = new MemoryGroupPricingStore();
  const firstPrice = await pricing.createRevision({ stationId, namespaceKey: "original", channelGroup: "default" });
  const secondPrice = await pricing.createRevision({ stationId, namespaceKey: "replaced", channelGroup: "default" });
  for (const namespaceKey of ["original", "replaced"]) {
    await pricing.createAssignment({ stationId, namespaceKey, userId: 1, username: "alice", actor: "tester",
      fromGroup: "default", toGroup: "customer", createdAtMs: now });
  }
  const rt = { pool, store, history: { purge: async () => {}, setDailySpend() {} }, _userOpsStore: users, _ownLogStore: logs, _ownErrorStore: errors,
    _upstreamSpendStore: { deleteStation: async () => {} }, _groupPricingStore: pricing };
  const ops = createUserOps(rt), ingest = createOwnLogIngest(rt, { store: logs }), errorIngest = createOwnLogIngest(rt, { store: errors, kind: ERROR_KIND });
  await users.saveDirectory(stationId, [{ id: 1, username: "alice", role: 1 }], now);
  await users.upsertUsageHours(stationId, [{ username: "alice", quota: 100, hourMs }]);
  await users.saveProgress(stationId, { usageSyncedMs: now });
  await logs.startCursor(stationId, now);
  await errors.startCursor(stationId, now);

  const removing = Promise.withResolvers(), finish = Promise.withResolvers();
  const remove = store.remove.bind(store);
  t.mock.method(store, "remove", async (id) => { removing.resolve(); await finish.promise; return remove(id); });
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    return Response.json({ success: true, data: { total: 0, items: [] } });
  });
  const purge = purgeStation(rt, stationId);
  try {
    await Promise.race([removing.promise, purge.then(() => assert.fail("删除没有进入移除站点阶段"))]);
    assert.ok(store.get(stationId));
    assert.equal(await pricing.getRevision(firstPrice.id), null);
    assert.equal(await pricing.getRevision(secondPrice.id), null);
    for (const namespaceKey of ["original", "replaced"]) {
      assert.deepEqual(await pricing.listAssignments({ stationId, namespaceKey }), []);
    }
    assert.equal((await ops.refreshLive()).skipped, "no-own");
    assert.equal((await ops.runOnce({ force: true })).skipped, "no-own");
    assert.equal((await ingest.ingestOnce(station)).skipped, "station-removed");
    assert.equal((await errorIngest.ingestOnce(station)).skipped, "station-removed");
    assert.equal(fetch.mock.callCount(), 0);
  } finally {
    finish.resolve();
    assert.deepEqual(await purge, { ok: true, alreadyPurged: false });
  }
  assert.equal(await users.getDirectory(stationId), null);
  assert.equal(await users.getProgress(stationId), null);
  assert.deepEqual(await users.listUsageHours(stationId, 0), []);
  assert.equal(await logs.getCursor(stationId), null);
  assert.equal(await errors.getCursor(stationId), null);
});

test("清站等待在途渠道操作，并物理删除该站所有命名空间的操作记录", async () => {
  const store = await new Store(fakePool()).load();
  const station = await store.add({ type: "newapi", name: "自营", isOwn: true, baseUrl: "https://purge-own.test", accessToken: "test", userId: "1" });
  const healthStore = memoryChannelHealthStore();
  const rt = { store, history: { purge: async () => {} }, channelHealth: { store: healthStore } };
  const seed = async (stationId, ownNamespaceKey) => {
    const sourceId = channelHealthSourceId(stationId, ownNamespaceKey);
    await healthStore.createAction({ id: randomUUID(), stationId, sourceId, ownNamespaceKey, action: "drain", actor: "管理员",
      sourceActionId: null, status: "confirmed", items: [], createdAtMs: 100, updatedAtMs: 101 });
    return sourceId;
  };
  const first = await seed(station.id, "1".repeat(64));
  const untouched = await seed("other-station", "1".repeat(64));
  const writing = Promise.withResolvers(), release = Promise.withResolvers();
  const active = withChannelHealthActionLock(rt, station.id, async () => {
    writing.resolve();
    await release.promise;
    return seed(station.id, "2".repeat(64));
  });
  await writing.promise;
  const purge = purgeStation(rt, station.id);
  try {
    assert.ok(store.get(station.id));
    assert.equal((await healthStore.listActions(first)).length, 1);
  } finally {
    release.resolve();
  }
  const late = await active;
  assert.deepEqual(await purge, { ok: true, alreadyPurged: false });
  assert.deepEqual(await healthStore.listActions(first), []);
  assert.deepEqual(await healthStore.listActions(late), []);
  assert.equal((await healthStore.listActions(untouched)).length, 1);
});

test("内存清站在移除站点失败后保留操作历史", async () => {
  const stationId = "own", ownNamespaceKey = "1".repeat(64);
  const sourceId = channelHealthSourceId(stationId, ownNamespaceKey);
  const healthStore = memoryChannelHealthStore();
  const id = randomUUID();
  await healthStore.createAction({ id, stationId, sourceId, ownNamespaceKey, action: "drain", actor: "管理员",
    sourceActionId: null, status: "confirmed", items: [], createdAtMs: 100, updatedAtMs: 101 });
  const rt = { store: { get: () => ({ id: stationId, isOwn: true }), async remove() {
    throw Object.assign(new Error("save failed"), { code: "SAVE_FAILED" });
  } }, history: { purge: async () => {} }, channelHealth: { store: healthStore } };
  await assert.rejects(purgeStation(rt, stationId), { code: "SAVE_FAILED" });
  assert.equal((await healthStore.getAction(sourceId, id)).status, "confirmed");
});

test("删站和渠道操作历史共用 SQL 连接，提交失败一起回滚", async (t) => {
  const pool = fakePool();
  const store = await new Store(pool).load();
  const { id } = await store.add({ type: "newapi", isOwn: true, baseUrl: "https://purge-own.test", accessToken: "test", userId: "1" });
  const conn = await pool.getConnection(), events = [];
  let hasActions = true, deleteActions = false, rejectCommit = true;
  t.mock.method(conn, "query", async (sql, params) => {
    if (sql.startsWith("DELETE FROM stations")) events.push("station");
    if (sql.startsWith("DELETE FROM channel_health_actions")) {
      assert.deepEqual(params, [id]);
      events.push("actions");
      deleteActions = true;
    }
    return [[]];
  });
  t.mock.method(conn, "commit", async () => {
    if (!deleteActions) return;
    events.push("commit");
    if (rejectCommit) throw new Error("commit failed");
    hasActions = false;
  });
  t.mock.method(conn, "rollback", async () => {
    events.push("rollback");
    deleteActions = false;
  });
  const poolQuery = pool.query;
  t.mock.method(pool, "query", async (sql, params) => {
    assert.ok(!sql.startsWith("DELETE FROM channel_health_actions"), "动作记录必须通过事务连接删除");
    return poolQuery(sql, params);
  });
  const rt = { store, pool, history: { purge: async () => {}, setDailySpend() {} } };
  await assert.rejects(purgeStation(rt, id), { code: "SAVE_FAILED" });
  assert.ok(store.get(id));
  assert.equal(hasActions, true);
  assert.deepEqual(events.splice(0), ["station", "actions", "commit", "rollback"]);
  rejectCommit = false;
  assert.deepEqual(await purgeStation(rt, id), { ok: true, alreadyPurged: false });
  assert.equal(store.get(id), undefined);
  assert.equal(hasActions, false);
  assert.deepEqual(events, ["station", "actions", "commit"]);
});

test("PUT 渠道 Key 读取服务配置（K2a）：令牌太弱报 400，响应里不回传令牌、只回 hasKeyAgentSecret 和地址", async () => {
  const { PUT } = await stationRoute();
  const pool = { getConnection: async () => ({ beginTransaction: async () => {}, query: async () => [[]],
    commit: async () => {}, rollback: async () => {}, release() {} }) };
  const store = new Store(pool);
  const station = await store.add({ type: "newapi", baseUrl: "https://own.test", isOwn: true, accessToken: "pat" });
  const rt = { store, history: { predict: () => null, sparkline: () => [], usedSince: () => 0, dailySpendView: () => ({ state: "pending", days: [] }), setDailySpend() {} } };
  const send = (body) => PUT(new Request("https://local.test/api/stations/one", { method: "PUT", body: JSON.stringify(body) }), rt, { id: station.id });
  const weak = await send({ keyAgentUrl: "https://own.test/key-agent", keyAgentSecret: "too-short" });
  assert.equal(weak.status, 400);
  assert.equal((await weak.json()).code, "SECRET_TOO_SHORT");
  assert.equal(station.keyAgentSecret, "", "没有写进去");
  const strong = "K7m2-xP9q" + "R4t".repeat(10);
  const ok = await send({ keyAgentUrl: "https://own.test/key-agent", keyAgentSecret: strong });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.station.keyAgentUrl, "https://own.test/key-agent");
  assert.equal(body.station.hasKeyAgentSecret, true);
  assert.equal("keyAgentSecret" in body.station, false, "令牌不回传");
  assert.equal(station.keyAgentSecret, strong, "库里是明文（加密在 Store 落库那一层）");
});
