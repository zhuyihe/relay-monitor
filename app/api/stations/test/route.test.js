// 测试读取：编辑既有上游时留空的令牌沿用已保存的，但换了地址的站点就不沿用（lib/endpoint.js），不把它发到新地址
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { errorText } from "../../../../lib/error-copy.js";

async function route() {
  globalThis.__stationTestCalls = [];
  const hook = registerHooks({ load(url, context, nextLoad) {
    if (url.endsWith("/lib/api.js")) return { format: "module", shortCircuit: true,
      source: "export const withAuth = (handler) => handler; export const json = (value, status = 200) => Response.json(value, { status });" };
    if (url.endsWith("/server/key-agent.js")) return { format: "module", shortCircuit: true,
      source: "export const readKeyAgent = async (config) => { globalThis.__agentDestinationTest.push(config); return { ok: true }; }" };
    if (url.endsWith("/server/channel-onboarding.js")) return { format: "module", shortCircuit: true,
      source: "export const startChannelOnboarding = async (rt) => rt.startOnboarding();" };
    if (url.endsWith("/lib/providers.js")) return { format: "module", shortCircuit: true, source: [
      "export const STATION_TYPES = [{ value: \"newapi\" }, { value: \"newapi-key\" }, { value: \"fixed\" }];",
      "export async function queryStation(station) { globalThis.__stationTestCalls.push(station); return { result: { ok: true, latencyMs: 1, remaining: 1 } }; }",
    ].join("\n") };
    return nextLoad(url, context);
  } });
  try { return await import("./route.js"); } finally { hook.deregister(); }
}

const saved = { id: "s1", type: "newapi", baseUrl: "https://a.example", accessToken: "tok-saved", userId: "7" };
const rt = { store: { list: () => [saved] } };
const post = (body) => new Request("https://local.test/api/stations/test", { method: "POST", body: JSON.stringify(body) });

test("测试读取：同一站点（含只改路径、没带地址）留空的令牌用已保存的；换了站点就不发出去，带 ENDPOINT_CHANGED_SECRET_REQUIRED", async (t) => {
  t.after(() => { delete globalThis.__stationTestCalls; });
  const { POST } = await route();
  const calls = globalThis.__stationTestCalls;
  const ask = async (body) => { const res = await POST(post({ stationId: "s1", type: "newapi", userId: "7", ...body }), rt); return res.json(); };

  assert.equal((await ask({ baseUrl: "https://a.example/v1", accessToken: "" })).ok, true);
  assert.equal(calls.at(-1).accessToken, "tok-saved");
  assert.equal((await ask({})).ok, true);
  assert.deepEqual([calls.at(-1).baseUrl, calls.at(-1).accessToken], ["https://a.example", "tok-saved"]);

  const before = calls.length;
  for (const baseUrl of ["https://evil.example", "http://a.example", "https://a.example:8443"]) {
    const result = await ask({ baseUrl, accessToken: "" });
    assert.deepEqual([result.ok, result.code, result.message], [false, "ENDPOINT_CHANGED_SECRET_REQUIRED", errorText({ code: "ENDPOINT_CHANGED_SECRET_REQUIRED" })]);
  }
  assert.equal(calls.length, before);

  // 请求里干脆不带令牌字段、或者给 null，也算没重填
  for (const extra of [{}, { accessToken: null }]) {
    assert.equal((await ask({ baseUrl: "https://evil.example", ...extra })).code, "ENDPOINT_CHANGED_SECRET_REQUIRED");
  }
  assert.equal(calls.length, before);

  // 重新填了令牌就照常测
  assert.equal((await ask({ baseUrl: "https://evil.example", accessToken: "tok-new" })).ok, true);
  assert.equal(calls.at(-1).accessToken, "tok-new");
});

test("测试读取：老数据里残留的、这种类型用不到的密钥，换了站点时不发出去，也不因此卡住", async (t) => {
  t.after(() => { delete globalThis.__stationTestCalls; });
  const { POST } = await route();
  const calls = globalThis.__stationTestCalls;
  const legacy = { ...saved, apiKey: "sk-leftover", password: "pw-leftover" };
  const res = await POST(post({ stationId: "s1", type: "newapi", userId: "7", baseUrl: "https://b.example", accessToken: "tok-new" }), { store: { list: () => [legacy] } });
  assert.equal((await res.json()).ok, true);
  assert.deepEqual([calls.at(-1).accessToken, calls.at(-1).apiKey, calls.at(-1).password], ["tok-new", "", ""]);
  assert.doesNotMatch(JSON.stringify(calls), /leftover/);
});

test("测试读取服务仅对原来的地址沿用令牌", async (t) => {
  const { POST } = await route();
  globalThis.__agentDestinationTest = [];
  t.after(() => { delete globalThis.__agentDestinationTest; delete globalThis.__stationTestCalls; });
  const station = { ...saved, keyAgentUrl: "https://agent.test/old", keyAgentSecret: "fixture-old" };
  const runtime = { store: { list: () => [station] }, channelOnboarding: { testOwnStation: async () => {} } };
  const ask = async (keyAgentUrl, keyAgentSecret) => (await (await POST(post({ stationId: station.id, isOwn: true, keyAgentUrl, keyAgentSecret }), runtime)).json()).keyAgent;
  assert.equal((await ask("https://other.test", " ")).code, "ENDPOINT_CHANGED_SECRET_REQUIRED");
  assert.equal(globalThis.__agentDestinationTest.length, 0);
  assert.equal((await ask("https://agent.test:443/new", "")).ok, true);
  assert.equal((await ask("https://other.test", "fixture-new")).ok, true);
  assert.deepEqual(globalThis.__agentDestinationTest.map((config) => config.keyAgentSecret), ["fixture-old", "fixture-new"]);
});

test("测试自营时按需启动接入向导，启动失败返回 503", async () => {
  const { POST } = await route();
  const input = { ...saved, isOwn: true, stationId: saved.id };
  const onboarding = { testOwnStation: async () => ({ userId: "8" }) };
  const start = test.mock.fn(async () => onboarding);
  const runtime = { store: rt.store, startOnboarding: start };
  const ok = await POST(post(input), runtime);
  assert.deepEqual([ok.status, (await ok.json()).ok, start.mock.callCount()], [200, true, 1]);
  assert.equal(globalThis.__stationTestCalls.at(-1).userId, "8");
  runtime.startOnboarding = async () => { throw new Error("directory unavailable"); };
  const failed = await POST(post(input), runtime);
  assert.deepEqual([failed.status, (await failed.json()).code], [503, "NOT_READY"]);
});
