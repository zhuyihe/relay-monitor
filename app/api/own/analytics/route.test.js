import test from "node:test";
import assert from "node:assert/strict";
import { financialSummaryFixture } from "../../../../server/test-support/financial-summary-fixture.js";
import { registerHooks } from "node:module";
import { errorText } from "../../../../lib/error-copy.js";

const NOW = Date.parse("2026-10-20T04:00:00Z"); // 上海 12:00
const START = Date.parse("2026-10-13T16:00:00Z"); // 近 7 天的 10-14 零点
let route;
async function ownAnalyticsRoute() {
  if (route) return route;
  const hook = registerHooks({ load(url, context, nextLoad) {
    if (url.endsWith("/lib/api.js")) return { format: "module", shortCircuit: true,
      source: "export const withAuth = handler => handler; export const json = (value, status = 200) => Response.json(value, {status});" };
    return nextLoad(url, context);
  } });
  try {
    const analytics = await import("./route.js"), audit = await import("../audit/route.js");
    const adminKeys = await import("../admin-keys/route.js"), consumeLog = await import("../consume-log/route.js");
    route = { ...analytics, audit, adminKeys, consumeLog };
    return route;
  }
  finally { hook.deregister(); }
}

function fixture(t, { failUsers = false, userCount = 2, resold = false, failResold = false } = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const own = { id: "own", name: "自营", type: "newapi", isOwn: true, baseUrl: "https://own.test", accessToken: "test", cnyPerUsd: 7,
    resoldAdminKeys: resold ? [{ username: "root", tokenName: "sale" }] : [] };
  const users = [...Array.from({ length: userCount - 1 }, (_, i) => ({ id: i + 2, username: i === 0 ? "customer" : `user-${i}`, role: 1 })), { id: 1, username: "root", role: 100 }];
  const rows = [
    { username: "root", model_name: "m", created_at: (START + 5 * 86400000 + 3600000) / 1000, quota: 100 * 500000, token_used: 10, count: 1 },
    { username: "customer", model_name: "m", created_at: (START + 6 * 86400000 + 3600000) / 1000, quota: 10 * 500000, token_used: 10, count: 1 },
  ];
  const calls = [], controls = { onChannels: null };
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input); calls.push(url);
    if (url.pathname === "/api/status") return Response.json({ success: true, data: { quota_per_unit: 500000 } });
    let data;
    if (url.pathname === "/api/user/") {
      if (failUsers) return Response.json({ success: false, message: "temporarily unavailable" }, { status: 503 });
      const p = Math.max(1, Number(url.searchParams.get("p")));
      data = { items: users.slice((p - 1) * 100, p * 100), total: users.length };
    } else if (url.pathname === "/api/data/" || url.pathname === "/api/data/users") {
      const start = Number(url.searchParams.get("start_timestamp")), end = Number(url.searchParams.get("end_timestamp"));
      data = rows.filter((r) => r.created_at >= start && r.created_at <= end);
    } else if (url.pathname === "/api/channel/") {
      await controls.onChannels?.();
      data = { items: [], total: 0 };
    }
    else if (url.pathname === "/api/data/flow") data = [];
    else if (url.pathname === "/api/log/stat") {
      if (failResold) return Response.json({ success: false, message: "stat unavailable" }, { status: 503 });
      const start = Number(url.searchParams.get("start_timestamp"));
      data = { quota: start === (START + 5 * 86400000) / 1000 ? 20 * 500000 : 0 };
    } else throw new Error(`unexpected path ${url.pathname}`);
    return Response.json({ success: true, data });
  });
  const finance = financialSummaryFixture({ incomeCny: 123, upstreamCostCny: 41, fixedCostCny: 5, incomeDaily: [{ date: "2026-10-20", incomeCny: 123 }] });
  const financialReads = [], rt = { store: { list: () => [own] }, history: { usedBetween: () => { throw new Error("不能估算财务成本"); } },
    reconciliation: { profitPage: async (...args) => { financialReads.push(args); await controls.onChannels?.(); return { financialSummary: structuredClone(finance) }; } } };
  return { own, calls, controls, rt, finance, financialReads };
}

test("遗留双活时自营分析、日志和转售接口返回同一冲突，不读写任一站点", async (t) => {
  const f = fixture(t);
  f.rt.store.list = () => [f.own, { ...f.own, id: "second" }, { ...f.own, id: "archived", archivedAt: new Date().toISOString() }];
  f.rt.store.update = () => assert.fail("不应修改任一站点");
  const { GET, POST, audit, adminKeys, consumeLog } = await ownAnalyticsRoute();
  const code = "OWN_STATION_ALREADY_EXISTS";
  for (const [handler, method, path] of [
    [GET, "GET", "analytics"], [POST, "POST", "analytics"], [audit.GET, "GET", "audit"],
    [adminKeys.GET, "GET", "admin-keys"], [adminKeys.PUT, "PUT", "admin-keys"],
    [consumeLog.GET, "GET", "consume-log"], [consumeLog.POST, "POST", "consume-log"],
  ]) {
    const response = await handler(new Request(`https://local.test/api/own/${path}`, { method }), f.rt);
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { code, error: errorText({ code }), stationIds: ["own", "second"] });
  }
  assert.deepEqual([f.calls, f.financialReads], [[], []]);
});

test("自营业务手动刷新穿透结果和原始行缓存，只重读今天的动态部分", async (t) => {
  const f = fixture(t);
  const { GET, POST } = await ownAnalyticsRoute();
  const url = "https://local.test/api/own/analytics?range=7d";
  await GET(new Request(url), f.rt);
  const count = f.calls.length;
  await GET(new Request(url), f.rt);
  assert.equal(f.calls.length, count);
  t.mock.timers.setTime(NOW + 1000);
  const response = await POST(new Request(url, { method: "POST" }), f.rt);
  assert.equal(response.status, 200);
  const reads = f.calls.slice(count).filter((url) => ["/api/data/users", "/api/data/"].includes(url.pathname));
  assert.equal(reads.length, 2);
  assert.ok(reads.every((url) => Number(url.searchParams.get("start_timestamp")) === Date.parse("2026-10-20T00:00:00+08:00") / 1000));
});

test("分析消费和统一核算金额不同时，收入、分日金额和净利只用统一结果", async (t) => {
  const f = fixture(t);
  const { GET } = await ownAnalyticsRoute();
  const body = await (await GET(new Request("https://local.test/api/own/analytics?range=7d"), f.rt)).json();
  assert.deepEqual(body.profit, f.finance);
  assert.deepEqual(body.incomeDaily, f.finance.incomeDaily);
  assert.equal(body.profit.profitCny, 77);
  assert.equal(f.financialReads.length, 1);
  assert.equal(f.calls.some((u) => u.pathname === "/api/data/self"), false);
});

test("自营业务把今日、昨日和滚动范围直接交给同一个利润入口", async (t) => {
  const f = fixture(t), { GET } = await ownAnalyticsRoute();
  for (const range of ["today", "yesterday", "7d", "30d"]) {
    const body = await (await GET(new Request(`https://local.test/api/own/analytics?range=${range}`), f.rt)).json();
    assert.equal(body.range, range);
    if (range === "yesterday") {
      assert.equal(body.endMs, Date.parse("2026-10-20T00:00:00+08:00"));
      assert.equal(body.startMs, Date.parse("2026-10-19T00:00:00+08:00"));
      assert.deepEqual(body.byUser.map(({ user }) => user), ["root"]);
    }
    assert.deepEqual(f.financialReads.at(-1), [{ preset: range }, { cacheOnly: true, refreshToday: false, ownStationId: "own", nowMs: NOW }]);
  }
});

test("自营业务缓存未到一分钟，跨业务零点也重新计算窗口", async (t) => {
  const f = fixture(t), { GET } = await ownAnalyticsRoute();
  const midnight = Date.parse("2026-10-21T00:00:00+08:00");
  const read = async () => (await GET(new Request("https://local.test/api/own/analytics?range=today"), f.rt)).json();
  t.mock.timers.setTime(midnight - 1000);
  const before = await read();
  assert.equal(before.startMs, midnight - 86400000);
  assert.equal((await read()).startMs, before.startMs);
  assert.equal(f.financialReads.length, 1, "同日命中缓存");
  t.mock.timers.setTime(midnight + 1000);
  assert.equal((await read()).startMs, midnight);
  assert.equal(f.financialReads.length, 2);
});

test("用户目录读不到时，已核实的财务账不被用户分析改写", async (t) => {
  const f = fixture(t, { failUsers: true });
  const { GET } = await ownAnalyticsRoute();
  const body = await (await GET(new Request("https://local.test/api/own/analytics?range=7d"), f.rt)).json();
  assert.deepEqual(body.profit, f.finance);
  assert.equal(body.userBalances, null);
  assert.ok(body.usersUnavailable.error);
  assert.ok(body.byModel.length > 0);
});

test("统一核算等待账单时保持未知，不用客户消费或转售消费补金额，也不缓存", async (t) => {
  const f = fixture(t, { resold: true });
  Object.assign(f.finance, { incomeCny: null, upstreamCostCny: null, profitCny: null, incomeDaily: [], incomeUnconfirmed: { errorCode: "WAITING_FOR_BILL" } });
  const { GET } = await ownAnalyticsRoute();
  const body = await (await GET(new Request("https://local.test/api/own/analytics?range=7d"), f.rt)).json();
  assert.deepEqual(body.profit, f.finance);
  assert.deepEqual(body.incomeDaily, []);
  assert.equal(f.rt._ownCache.size, 0);
});

test("重绑清缓存或核算代次变化后，自营分析重新读取同一核心结果", async (t) => {
  const f = fixture(t), { GET } = await ownAnalyticsRoute();
  const request = () => new Request("https://local.test/api/own/analytics?range=7d");
  await GET(request(), f.rt); await GET(request(), f.rt);
  assert.equal(f.financialReads.length, 1);
  f.rt._reconciliationBillingGeneration = 1;
  f.finance.incomeCny = 234;
  const body = await (await GET(request(), f.rt)).json();
  assert.equal(body.profit.incomeCny, 234);
  assert.equal(f.financialReads.length, 2);
});

test("核算期间再次重绑，旧请求不能把失效的财务结果写回缓存", async (t) => {
  const f = fixture(t), { GET } = await ownAnalyticsRoute();
  f.controls.onChannels = () => { f.rt._reconciliationBillingGeneration = 2; f.rt._ownCache.clear(); };
  await GET(new Request("https://local.test/api/own/analytics?range=7d"), f.rt);
  assert.equal(f.rt._ownCache.size, 0);
});

test("保存转售密钥时在站点锁内发现归档或轮换，拒绝写入旧站", async (t) => {
  const { adminKeys: { PUT } } = await ownAnalyticsRoute();
  const own = { id: "own1", type: "newapi", isOwn: true };
  const newer = { ...own, id: "own2" };
  for (const [replacement, status, code] of [[null, 400, "OWN_STATION_UNSET"], [newer, 409, "RESOURCE_CHANGED"]]) {
    let active = own;
    const updateLocked = t.mock.fn();
    const rt = { store: { list: () => active ? [active] : [], updateLocked, withStationLocks: async (ids, write) => {
      assert.deepEqual(ids, [own.id]);
      active = replacement;
      return write();
    } } };
    const request = new Request("https://local.test/api/own/admin-keys", { method: "PUT", body: JSON.stringify({ keys: [] }) });
    const response = await PUT(request, rt);
    assert.deepEqual([response.status, (await response.json()).code], [status, code]);
    assert.equal(updateLocked.mock.callCount(), 0);
  }
});
