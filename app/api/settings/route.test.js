import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { hashPassword } from "../../../lib/auth.js";
import { FEATURES } from "../../../lib/features.js";

// 系统设置接口：GET 多给 ownLog（自营站点的收费记录读到哪儿了、落后多少、哪几天没读全；应付成本 V1-a）；PUT 收 expectedCost（只有明确 false 才关）
let route;
async function settingsRoute() {
  if (route) return route;
  const hook = registerHooks({ load(url, context, nextLoad) {
    if (url.endsWith("/lib/api.js")) return { format: "module", shortCircuit: true,
      source: "export const withAuth = handler => handler; export const json = (value, status = 200) => Response.json(value, {status});" };
    if (url.endsWith("/server/refresh.js")) return { format: "module", shortCircuit: true, source: "export const restartPolling = () => {}; export const refreshAll = async () => {};" };
    return nextLoad(url, context);
  } });
  try { route = await import("./route.js"); return route; }
  finally { hook.deregister(); }
}

const NOW = Date.parse("2026-10-26T06:30:00Z"); // 上海 10-26 14:30
function runtime({ own = true, cursor = { coveredFromMs: Date.parse("2026-10-23T16:00:00Z"), coveredToMs: Date.parse("2026-10-26T05:10:00Z") } } = {}) {
  const settings = { refreshIntervalSec: 60 };
  return {
    pool: {},
    store: { settings, secretsEncrypted: true, list: () => (own ? [{ id: "own", isOwn: true, type: "newapi" }] : []),
      updateSettings: async (patch) => Object.assign(settings, patch) },
    history: { getSummary: async () => ({}) },
    _ownLogStore: { getCursor: async () => cursor },
  };
}

test("GET /api/settings 带 ownLog：进度两头、落后多少、哪几天没读全；没有自营站点或没有进度时 null", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const { GET } = await settingsRoute();
  const read = async (rt) => (await (await GET(new Request("http://x/api/settings"), rt)).json()).ownLog;
  assert.deepEqual(await read(runtime()), { coveredFromMs: Date.parse("2026-10-23T16:00:00Z"), coveredToMs: Date.parse("2026-10-26T05:10:00Z"), behindMs: 80 * 60000, incompleteDays: [] }, "读到今天 13:10：落后 80 分钟，过去的日子都全");
  assert.deepEqual((await read(runtime({ cursor: { coveredFromMs: 0, coveredToMs: Date.parse("2026-10-24T03:00:00Z") } }))).incompleteDays, ["2026-10-24", "2026-10-25"], "读到 10-24 11:00：24、25 两天没读全");
  assert.deepEqual((await read(runtime({ cursor: { coveredFromMs: 0, coveredToMs: Date.parse("2026-10-24T16:00:00Z") } }))).incompleteDays, ["2026-10-25"], "正好读到 24 日结束：24 日是全的");
  assert.equal(await read(runtime({ own: false })), null);
  assert.equal(await read(runtime({ cursor: null })), null);
});

test("GET /api/settings 带 errorLogQuiet：连续 24 小时一条错误都没读到才是 true；开关关着、没有自营站点、没有进度、有近 24 小时的数都是 false（模块打开时；隐藏时一律 false 且不查库）", async (t) => {
  FEATURES.modelsModule = true; t.after(() => { FEATURES.modelsModule = false; });
  t.mock.method(Date, "now", () => NOW);
  const { GET } = await settingsRoute();
  const H = 3600000;
  const read = async ({ own = true, off = false, cursor = { coveredFromMs: NOW - 30 * H, coveredToMs: NOW - 5 * 60000 }, latest = null } = {}) => {
    const rt = runtime({ own });
    rt._ownErrorStore = { getCursor: async () => cursor, latestSlot: async () => latest };
    if (off) rt.store.settings.ownErrorLog = false;
    return (await (await GET(new Request("http://x/api/settings"), rt)).json()).errorLogQuiet;
  };
  assert.equal(await read(), true, "读了 30 小时、一个有数的小时都没有");
  assert.equal(await read({ cursor: { coveredFromMs: NOW - 20 * H, coveredToMs: NOW - 5 * 60000 } }), false, "才读了 20 小时：还不到 24 小时");
  assert.equal(await read({ latest: NOW - 3 * H }), false, "3 小时前还有数");
  assert.equal(await read({ latest: NOW - 40 * H }), true, "最近一个有数的小时是 40 小时前");
  assert.equal(await read({ own: false }), false);
  assert.equal(await read({ off: true }), false, "开关关着不提示");
  assert.equal(await read({ cursor: null }), false);
});

test("PUT /api/settings 只带 expectedCost：只认真正的 true / false，别的值一律当关；不带就不动", async () => {
  const { PUT } = await settingsRoute();
  const rt = runtime();
  const put = (body) => PUT(new Request("http://x/api/settings", { method: "PUT", body: JSON.stringify(body) }), rt);
  assert.equal((await (await put({ expectedCost: false })).json()).settings.expectedCost, false);
  assert.equal((await (await put({ expectedCost: true })).json()).settings.expectedCost, true);
  assert.equal((await (await put({ expectedCost: "yes" })).json()).settings.expectedCost, false, "字符串不算开");
  await put({ expectedCost: false });
  assert.equal((await (await put({ refreshIntervalSec: 90 })).json()).settings.expectedCost, false, "不带 expectedCost 就不动");
});

test("PUT /api/settings 带 ownErrorLog（「读取错误日志」，模型供需）：只有明确 false 才关，别的值当开；不带就不动", async () => {
  const { PUT } = await settingsRoute();
  const rt = runtime();
  const put = (body) => PUT(new Request("http://x/api/settings", { method: "PUT", body: JSON.stringify(body) }), rt);
  assert.equal((await (await put({ ownErrorLog: false })).json()).settings.ownErrorLog, false);
  assert.equal((await (await put({ refreshIntervalSec: 90 })).json()).settings.ownErrorLog, false, "不带就不动");
  assert.equal((await (await put({ ownErrorLog: "no" })).json()).settings.ownErrorLog, true, "只认真正的 false 才关");
  assert.equal((await (await put({ ownErrorLog: true })).json()).settings.ownErrorLog, true);
});

test("渠道健康设置校验和探测令牌写入只返回是否已配置", async () => {
  const { GET, PUT } = await settingsRoute();
  const rt = runtime();
  const update = rt.store.updateSettings;
  rt.store.updateSettings = async ({ channelHealthProbeToken, ...patch }) => {
    if (channelHealthProbeToken !== undefined) rt.store.channelHealthProbeToken = channelHealthProbeToken;
    return update(patch);
  };
  const put = (body) => PUT(new Request("http://x/api/settings", { method: "PUT", body: JSON.stringify(body) }), rt);
  assert.equal((await put({ channelHealthIntervalMinutes: 1 })).status, 400);
  assert.equal((await put({ channelHealthEnabled: "true" })).status, 400);
  assert.equal((await put({ channelHealthProbeUserId: "abc" })).status, 400);
  rt.store.secretsEncrypted = false;
  assert.equal((await put({ channelHealthProbeToken: "private-probe-value" })).status, 400);
  rt.store.secretsEncrypted = true;
  const response = await put({ channelHealthEnabled: true, channelHealthIntervalMinutes: 45, channelHealthProbeToken: "private-probe-value", channelHealthProbeUserId: "42" });
  const raw = await response.text();
  assert.doesNotMatch(raw, /private-probe-value|channelHealthProbeToken"/);
  const result = JSON.parse(raw);
  assert.equal(result.settings.channelHealthIntervalMinutes, 45);
  assert.equal(result.settings.channelHealthProbeUserId, "42");
  assert.equal(result.channelHealthHasProbeToken, true);
  const get = await GET(new Request("http://x/api/settings"), rt);
  const snapshot = await get.text();
  assert.equal(JSON.parse(snapshot).channelHealthHasProbeToken, true);
  assert.doesNotMatch(snapshot, /private-probe-value|channelHealthProbeToken"/);
  assert.equal((await (await put({ channelHealthProbeToken: null })).json()).channelHealthHasProbeToken, false);
});

test("PUT /api/settings 开启高危用户切组开关要求二次验证控制台密码，关闭一键放行", async () => {
  const { PUT } = await settingsRoute();
  const rt = runtime();
  rt.store.auth = { username: "admin", ...(await hashPassword("secret-pass")) };
  const put = (body) => PUT(new Request("http://x/api/settings", { method: "PUT", body: JSON.stringify(body) }), rt);
  assert.equal((await put({ groupPricingUserAssignEnabled: "yes" })).status, 400);
  const missingPw = await put({ groupPricingUserAssignEnabled: true });
  assert.equal(missingPw.status, 400);
  assert.equal((await missingPw.json()).code, "WRONG_PASSWORD");
  assert.notEqual(rt.store.settings.groupPricingUserAssignEnabled, true);
  const wrongPw = await put({ groupPricingUserAssignEnabled: true, confirmPassword: "wrong" });
  assert.equal(wrongPw.status, 400);
  assert.equal((await wrongPw.json()).code, "WRONG_PASSWORD");
  const opened = await put({ groupPricingUserAssignEnabled: true, confirmPassword: "secret-pass" });
  assert.equal(opened.status, 200);
  assert.equal((await opened.json()).settings.groupPricingUserAssignEnabled, true);
  const closed = await put({ groupPricingUserAssignEnabled: false });
  assert.equal(closed.status, 200);
  assert.equal((await closed.json()).settings.groupPricingUserAssignEnabled, false);
});
