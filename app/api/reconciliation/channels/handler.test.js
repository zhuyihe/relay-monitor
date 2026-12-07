import assert from "node:assert/strict";
import test from "node:test";
import { handleChannelProfitRequest } from "./handler.js";

// 模块和接入向导都假装已经起好（rt 上有），只测请求格式、参数传递和错误码
function runtime(overrides = {}) {
  const calls = [];
  const rt = { store: { get: () => ({ id: "own", baseUrl: "https://own.test", accessToken: "secret-pat" }) }, reconciliation: {}, channelOnboarding: {},
    channelProfit: {
      options: async (id) => { calls.push(["options", id]); return { ok: true, channels: [], upstreams: [] }; },
      selectKey: async (input) => { calls.push(["select-key", input]); return { changed: true }; },
      stop: async (input) => { calls.push(["stop", input]); return { stopped: [], optedOut: [] }; },
      ...overrides } };
  return { rt, calls };
}
const post = (body) => new Request("https://console.test/api/reconciliation/channels/stop", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });

test("显式轮换与历史更正保留原规则 ID，仅轮换附带时间", async () => {
  const { rt, calls } = runtime();
  for (const action of [{ changeMode: "rotate", effectiveAtMs: 1700000000000 }, { changeMode: "correct" }]) {
    const body = { ownStationId: "own", channelId: 2, upstreamStationId: "other", tokenId: 7, expectedRuleId: "old", ...action };
    const result = await handleChannelProfitRequest(post(body), rt, "select-key");
    assert.equal(result.status, 200);
    assert.deepEqual(calls.at(-1), ["select-key", body]);
  }
});

test("结束停算确认沿用原规则 ID，无需选 Key 或填写切换时间", async () => {
  const { rt, calls } = runtime();
  const body = { ownStationId: "own", channelId: 2, changeMode: "release", expectedRuleId: "old" };
  const result = await handleChannelProfitRequest(post(body), rt, "select-key");
  assert.equal(result.status, 200);
  assert.deepEqual(calls.at(-1), ["select-key", { ...body, upstreamStationId: null, tokenId: undefined }]);
});

test("channels 接口：options 读 ?ownStationId=；select-key / stop 读 body，参数原样交给模块", async () => {
  const { rt, calls } = runtime();
  const options = await handleChannelProfitRequest(new Request("https://console.test/api/reconciliation/channels/options?ownStationId=own"), rt, "options");
  assert.deepEqual([options.status, (await options.json()).ok], [200, true]);
  await handleChannelProfitRequest(post({ ownStationId: "own", channelId: 1, upstreamStationId: "up", tokenId: 7 }), rt, "select-key");
  await handleChannelProfitRequest(post({ ownStationId: "own", channelIds: [3] }), rt, "stop");
  assert.deepEqual(calls, [["options", "own"], ["select-key", { ownStationId: "own", channelId: 1, upstreamStationId: "up", tokenId: 7 }], ["stop", { ownStationId: "own", channelIds: [3] }]]);
});

test("channels 接口：请求不对给 400 和码；模块抛的带码的错原样给码，原文里的令牌被脱敏", async () => {
  const { rt } = runtime({ stop: async () => { throw Object.assign(new Error("读取失败 Bearer secret-pat"), { code: "KEY_AGENT_NOT_CONFIGURED" }); } });
  const badJson = await handleChannelProfitRequest(post("{not json"), rt, "stop");
  assert.deepEqual([badJson.status, (await badJson.json()).code], [400, "INVALID_REQUEST"]);
  const array = await handleChannelProfitRequest(post([1]), rt, "stop");
  assert.equal(array.status, 400);
  const noOwn = await handleChannelProfitRequest(post({ channelIds: [1] }), rt, "stop");
  assert.deepEqual([noOwn.status, (await noOwn.json()).code], [400, "OWN_STATION_UNSET"]);
  const failed = await handleChannelProfitRequest(post({ ownStationId: "own", channelIds: [1] }), rt, "stop");
  const body = await failed.json();
  assert.deepEqual([failed.status, body.code], [400, "KEY_AGENT_NOT_CONFIGURED"]);
  assert.doesNotMatch(body.error, /secret-pat/, "原文里的令牌不能原样给出去");
});

test("选 Key 报错会脱敏目录上游和显式目标站的登录凭据", async () => {
  const passwords = ["fixture-punctuation!pwd", "fixture-second!pwd"];
  const email = "fixture-account@up.test";
  const tokens = ["fixture.header.signature", "fixture-refresh!value"];
  const { rt } = runtime({ selectKey: async () => {
    throw new Error(`读取失败 ${[...passwords, email, ...tokens].join("、")}`);
  } });
  const own = rt.store.get();
  rt.store.get = (id) => id === "own" ? own : { id, password: passwords[1] };
  rt.store.list = (options) => {
    if (!options) return [own];
    assert.equal(options.includeUnmonitored, true);
    return [{ id: "catalogue-upstream", email, password: passwords[0], s2Tokens: { accessToken: tokens[0], refreshToken: tokens[1] } }];
  };
  const response = await handleChannelProfitRequest(post({ ownStationId: "own", channelId: 1, upstreamStationId: "target", tokenId: 7 }), rt, "select-key");
  const body = await response.json();
  assert.equal(response.status, 400);
  assert.equal(body.error, `读取失败 ${new Array(5).fill("[已隐藏]").join("、")}`);
});

test("channels options：只有 force=true 跳过倍率目录缓存", async () => {
  const calls = [];
  const { rt } = runtime({ options: async (id, options) => { calls.push({ id, ...options }); return { ok: true, channels: [] }; } });
  for (const query of ["", "&force=true", "&force=false"]) await handleChannelProfitRequest(new Request("https://console.test/api/reconciliation/channels/options?ownStationId=own" + query), rt, "options");
  assert.deepEqual(calls, [{ id: "own", force: false }, { id: "own", force: true }, { id: "own", force: false }]);
});

test("channels 接口：key-usage 是只读的 GET，读 ?ownStationId=&channelId=&upstreamStationId=&tokenId=，原样交给对账模块；没有自营站点是 400", async () => {
  const calls = [];
  const rt = { store: { get: () => ({ id: "own" }) }, channelOnboarding: {}, channelProfit: {}, reconciliation: { checkKeyUsage: async (input) => { calls.push(input); return { checked: true, idle: true }; } } };
  const ok = await handleChannelProfitRequest(new Request("https://console.test/api/reconciliation/channels/key-usage?ownStationId=own&channelId=3&upstreamStationId=up&tokenId=9"), rt, "key-usage");
  assert.deepEqual([ok.status, await ok.json()], [200, { checked: true, idle: true }]);
  assert.deepEqual(calls, [{ ownStationId: "own", channelId: "3", upstreamStationId: "up", tokenId: "9" }]);
  const unset = await handleChannelProfitRequest(new Request("https://console.test/api/reconciliation/channels/key-usage?channelId=3"), rt, "key-usage");
  assert.deepEqual([unset.status, (await unset.json()).code], [400, "OWN_STATION_UNSET"]);
});

test("key-usage 对归档主站丢弃已确认的缓存，也不补读", async (t) => {
  const { createReconciliationModule } = await import("../../../../server/reconciliation.js");
  const own = { id: "own", type: "newapi", isOwn: true }, upstream = { id: "up", type: "newapi" };
  const getCursor = t.mock.fn(async () => ({ coveredFromMs: 0, coveredToMs: Date.now() }));
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("本用例不应发 HTTP 请求"));
  const rt = { store: { list: () => [own, upstream], get: (id) => id === "own" ? own : upstream, settings: { expectedCost: true } } };
  rt.reconciliation = createReconciliationModule(rt, { ownLogStore: { getCursor, listBuckets: async () => [] } });
  const request = new Request("https://local.test/api/reconciliation/channels/key-usage?ownStationId=own&channelId=3&upstreamStationId=up&tokenId=9");
  const call = async () => (await handleChannelProfitRequest(request, rt, "key-usage")).json();
  assert.deepEqual(await call(), { checked: true, idle: false });
  assert.deepEqual(await call(), { checked: true, idle: false });
  own.archivedAt = new Date().toISOString();
  assert.deepEqual(await call(), { checked: false, idle: false });
  assert.equal(getCursor.mock.callCount(), 1);
  assert.equal(fetch.mock.callCount(), 0);
});
