import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { setImmediate } from "node:timers/promises";
import { COOKIE_NAME } from "../../../lib/auth.js";
import { api } from "../../../lib/client.ts";
import { NAV_GROUPS, navItemFor } from "../../../lib/nav.js";
import { createChannelHealth } from "../../../server/channel-health.js";
import { createChannelOnboardingModule } from "../../../server/channel-onboarding.js";
import { CHANNEL_HEALTH_DAY_MS as DAY, CHANNEL_HEALTH_MAX_MODELS, CHANNEL_HEALTH_MODEL_MAX, HEARTBEAT_STEP_MS as STEP } from "../../../lib/channel-health.js";
import { HEALTH_NOW as NOW, MODEL, OK, channel, healthFixture } from "../../../server/test-support/channel-health-fixture.js";

const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    return specifier === "next/server" ? { url: "health-test:next-server", shortCircuit: true } : nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    return url === "health-test:next-server" ? { format: "module", shortCircuit: true,
      source: "export const NextResponse = { json: (value, init) => Response.json(value, init) };" } : nextLoad(url, context);
  },
});
const [list, detail, probe, config, settings, sync, candidates, selection] = await Promise.all([
  import("./route.js"), import("./[id]/route.js"), import("./[id]/probe/route.js"), import("./[id]/config/route.js"),
  import("../settings/route.js"), import("../channel-onboarding/sync/route.js"),
  import("./candidates/route.js"), import("./selection/route.js"),
]);
hook.deregister();

function session(t, fixture, options = {}) {
  const { rt } = fixture;
  rt.store.auth = { isDefault: false };
  rt.sessions = {
    verify: (token) => token === "valid" ? { v: 1 } : token === "expired" ? { v: 0 } : null,
    sessionVersion: () => 1,
  };
  rt.channelHealth = createChannelHealth(rt, { ...fixture, now: () => NOW, probe: async () => OK, ...options });
  globalThis.__RELAY_RT = Promise.resolve(rt);
  t.after(() => { delete globalThis.__RELAY_RT; });
  return rt.channelHealth.context("own").sourceId;
}

function request(method = "GET", { id, query = "ownStationId=own", token = "valid", body } = {}) {
  return [
    new Request(`https://panel.test/api/channel-health${id ? `/${id}` : ""}?${query}`, {
      method, headers: { cookie: `${COOKIE_NAME}=${token}` }, body: body === undefined ? undefined : JSON.stringify(body),
    }),
    { params: Promise.resolve(id ? { id: String(id) } : {}) },
  ];
}

const attempt = (slotMs, attrs) => ({
  channelId: 1, triggerKind: 0, slotMs, attemptNo: 1, observedAtMs: slotMs + 1, model: MODEL, latencyMs: 300, reasonCode: null, outcome: 1, ...attrs,
});

test("全部路由使用真实会话验证，拒绝冒用上游、缺少目录核验或跨渠道访问", async (t) => {
  const f = healthFixture([channel(1), channel(2, { missing: true })]);
  session(t, f);
  for (const [route, method] of [[list, "GET"], [detail, "GET"], [probe, "GET"], [probe, "POST"], [config, "PATCH"], [candidates, "GET"], [selection, "PUT"]]) {
    assert.equal((await route[method](...request(method, { id: 1, token: "none" }))).status, 401);
    assert.equal((await route[method](...request(method, { id: 1, token: "expired" }))).status, 401);
    assert.equal((await route[method](...request(method, { id: 1, query: "ownStationId=up" }))).status, 404);
    assert.equal((await route[method](...request(method, { id: 1, query: "" }))).status, 400);
  }
  assert.equal((await detail.GET(...request("GET", { id: "1.1" }))).status, 400);
  assert.equal((await detail.GET(...request("GET", { id: 2 }))).status, 404);
  f.catalogue.verified = false;
  assert.equal((await list.GET(...request())).status, 409);
});

test("列表分页、筛选、聚合提示、48 格编码和压缩前大小", async (t) => {
  const name = "\u{20000}".repeat(160);
  const model = "模".repeat(128);
  const models = [model, MODEL, "gpt-5.4", "claude-opus-4.6", "gemini-2.5-pro"];
  const f = healthFixture(Array.from({ length: 41 }, (_, i) => channel(i + 1, {
    name: `${i + 1} ${name}`, models, autoBan: true, statusTime: NOW - DAY,
  })));
  f.stations.get("up").name = name;
  const source = session(t, f);
  for (let id = 1; id <= 41; id++) {
    await f.store.updateConfig(source, id, { testModels: models });
    await f.store.record(source, attempt(NOW - STEP * 3, { channelId: id }), () => ({}));
    await f.store.record(source, attempt(NOW - STEP * 2, { channelId: id, outcome: 2 }), () => ({}));
    await f.store.record(source, attempt(NOW, { channelId: id, model, outcome: 3, attemptNo: 2, reasonCode: "NO_USABLE_KEY" }),
      () => ({ fault: true, reasonCode: "NO_USABLE_KEY", reasonDetail: "脱敏摘要".repeat(40) }));
    await f.store.record(source, attempt(NOW, { channelId: id }), () => ({ determined: "healthy", latencyMs: 300 }));
    await f.store.record(source, attempt(NOW - STEP, { channelId: id, triggerKind: 1 }), (state) => state);
  }
  const response = await list.GET(...request());
  assert.equal(response.status, 200);
  const raw = await response.text(), bytes = Buffer.byteLength(raw);
  t.diagnostic(`32 渠道压缩前 ${bytes} 字节`);
  assert.ok(bytes < 256 * 1024, String(bytes));
  const data = JSON.parse(raw);
  assert.equal(data.asOf, NOW);
  assert.equal(data.catalogueSyncedAt, f.catalogue.syncedAt);
  assert.equal(data.heartbeatStartMs, NOW - 47 * STEP);
  assert.equal(data.heartbeatStepMs, STEP);
  assert.equal(data.summary.failing, 41);
  assert.equal(data.incidents[0].channelCount, 41);
  assert.equal(data.incidents[0].level, "upstream");
  assert.equal(data.items.length, 32);
  const item = data.items[0];
  assert.deepEqual(Object.keys(item).sort(), [
    "channelId", "name", "channelStatus", "statusTime", "autoBan", "healthState", "reasonCode", "models", "effectiveModel", "modelSource", "autoEnabled",
    "customTestModels", "effectiveModels", "failedModels", "modelCount", "failedModelCount",
    "latencyMs", "observedAtMs", "availability24h", "heartbeat", "upstream", "runway", "attribution",
  ].sort());
  assert.deepEqual(item.effectiveModels, models);
  assert.deepEqual(item.failedModels, [model]);
  assert.equal(item.modelCount, 5);
  assert.equal(item.failedModelCount, 1);
  assert.equal(item.latencyMs, 300);
  assert.equal(item.heartbeat, "0".repeat(44) + "1213");
  assert.equal(item.availability24h, 3 / 4);
  const later = await list.GET(...request("GET", { query: `ownStationId=own&state=failing&upstreamId=up&cursor=${data.nextCursor}` }));
  assert.deepEqual((await later.json()).items.map((item) => item.channelId), [33, 34, 35, 36, 37, 38, 39, 40, 41]);
  const searched = await list.GET(...request("GET", { query: "ownStationId=own&q=41" }));
  assert.deepEqual((await searched.json()).items.map((item) => item.channelId), [41]);
});

test("严重度优先且同级按渠道编号分页，attention 只筛出四种待处理状态", async (t) => {
  const healthy = Array.from({ length: 33 }, (_, i) => channel(i + 4));
  const f = healthFixture([
    channel(1), channel(2), channel(3, { status: 2 }), ...healthy,
    channel(37, { models: [] }), channel(38), channel(39), channel(40), channel(41, { status: 3 }),
  ].reverse());
  const source = session(t, f);
  await f.store.updateConfig(source, 2, { autoEnabled: false });
  for (const { id } of healthy) {
    await f.store.record(source, attempt(NOW, { channelId: id }), () => ({ determined: "healthy" }));
  }
  await f.store.record(source, attempt(NOW, { channelId: 38, outcome: 2 }), () => ({ determined: "slow" }));
  for (const id of [39, 40]) {
    await f.store.record(source, attempt(NOW, { channelId: id, outcome: 3 }), () => ({ fault: true }));
  }
  const read = (filters = {}) => list.GET(...request("GET", {
    query: new URLSearchParams({ ownStationId: "own", ...filters }),
  }));
  const ids = (page) => page.items.map(({ channelId }) => channelId);
  const first = await (await read()).json();
  const attentionIds = [41, 39, 40, 38, 37];
  assert.deepEqual(ids(first), [...attentionIds, ...healthy.slice(0, 27).map(({ id }) => id)]);
  assert.equal(first.nextCursor, "4:30");
  const next = await (await read({ cursor: first.nextCursor })).json();
  assert.deepEqual(ids(next), [...healthy.slice(27).map(({ id }) => id), 1, 2, 3]);
  assert.equal(next.nextCursor, null);
  assert.deepEqual(ids(await (await read({ state: "attention" })).json()), attentionIds);
  assert.deepEqual(ids(await (await read({ state: "incidents" })).json()), [41, 39, 40]);
  assert.deepEqual(ids(await (await read({ state: "degraded" })).json()), [38, 37]);
  assert.deepEqual(ids(await (await read({ state: "inactive" })).json()), [1, 2, 3]);
  assert.deepEqual(ids(await (await read({ state: "slow" })).json()), [38]);
  for (const cursor of ["30", "8:30", "4:0", "4:2147483648"]) {
    assert.equal((await read({ cursor })).status, 400);
  }
});

test("搜索区分名称字段并忽略大小写，匹配有效测试模型和关联上游名", async (t) => {
  const f = healthFixture([channel(1, { models: [MODEL, "Gamma-Mini"] }), channel(2)]);
  f.stations.get("up").name = "Edge Gateway";
  const links = f.rt.channelOnboarding.getMonitorLinks();
  f.rt.channelOnboarding.getMonitorLinks = () => links.slice(1);
  const source = session(t, f);
  await f.store.updateConfig(source, 1, { testModels: [MODEL, "Gamma-Mini"] });
  for (const [q, id] of [["GAMMA-mini", 1], ["edge GATE", 2]]) {
    const result = await list.GET(...request("GET", { query: new URLSearchParams({ ownStationId: "own", q }) }));
    assert.deepEqual((await result.json()).items.map(({ channelId }) => channelId), [id]);
  }
});

test("详情按 24h/7d 查询时段，同格定时优先，明细按游标分两页", async (t) => {
  const f = healthFixture(), source = session(t, f);
  for (const [slotMs, result] of [[NOW - 2 * DAY, 1], [NOW - STEP, 3], [NOW, 2]]) {
    await f.store.record(source, attempt(slotMs, { outcome: result }), () => ({}));
  }
  for (let i = 1; i <= 33; i++) await f.store.record(source, attempt(NOW - i * 1000, { triggerKind: 1 }), () => ({}));
  const read = async (query) => (await detail.GET(...request("GET", { id: 1, query: `ownStationId=own&${query}` }))).json();
  const day = await read("range=24h"), week = await read("range=7d");
  assert.deepEqual([day.observedSlots, day.successfulSlots, day.availability], [2, 1, 0.5]);
  assert.deepEqual([week.observedSlots, week.successfulSlots, week.availability], [3, 2, 2 / 3]);
  assert.equal(day.series.length, 2);
  assert.equal(day.records.length, 32);
  const next = await read(`range=24h&cursor=${day.nextCursor}`);
  assert.equal(next.records.length, 3);
  assert.equal(next.nextCursor, null);
  assert.equal(new Set([...day.records, ...next.records].map((row) => row.slotMs)).size, 35);
  assert.equal((await detail.GET(...request("GET", { id: 1, query: "ownStationId=own&range=30d" }))).status, 400);
});

test("详情提供合法的模型覆盖选项，最多 256 项，目录缺字段时返回空数组", async (t) => {
  const models = Array.from({ length: 300 }, (_, i) => `model-${i}`);
  const f = healthFixture([
    channel(1, { models: ["m".repeat(CHANNEL_HEALTH_MODEL_MAX + 1), ...models] }),
    channel(2, { models: undefined }),
  ]);
  session(t, f);
  const read = async (id) => (await detail.GET(...request("GET", { id }))).json();
  assert.deepEqual((await read(1)).supportedModels, models.slice(0, 256));
  assert.deepEqual((await read(2)).supportedModels, []);
  assert.equal((await read(1)).maxModels, 5);
  const write = await config.PATCH(...request("PATCH", { id: 1, body: { testModels: [models[0]] } }));
  assert.equal(write.status, 200);
});

test("详情综合同槽位模型结果，支持按模型筛选时序、探测记录，并分别汇总可用率", async (t) => {
  const second = "旗舰+斜杠/mini";
  const f = healthFixture([channel(1, { models: [MODEL, second] })]), source = session(t, f);
  await f.store.updateConfig(source, 1, { testModels: [MODEL, second] });
  await f.store.record(source, attempt(NOW - STEP), () => ({ determined: "healthy", latencyMs: 300, observedAtMs: NOW - STEP }));
  await f.store.record(source, attempt(NOW - STEP, { model: second, outcome: 3, reasonCode: "NO_USABLE_KEY", attemptNo: 2, latencyMs: null }),
    () => ({ fault: true, faultReason: "NO_USABLE_KEY", observedAtMs: NOW - STEP }));
  for (let i = 1; i <= 31; i++) await f.store.record(source, attempt(NOW - i * 1000, { triggerKind: 1 }), (state) => state);
  const read = async (filters = {}) => (await detail.GET(...request("GET", { id: 1,
    query: new URLSearchParams({ ownStationId: "own", ...filters }),
  }))).json();
  const combined = await read(), filtered = await read({ model: MODEL });
  assert.deepEqual(combined.series.map(({ outcome }) => outcome), [3]);
  assert.equal(combined.availability, 0);
  assert.deepEqual(filtered.series.map(({ outcome }) => outcome), [1]);
  assert.equal(filtered.availability, 1);
  assert.ok(filtered.records.every((record) => record.model === MODEL));
  assert.deepEqual(combined.modelSummaries, [
    { model: MODEL, healthState: "healthy", reasonCode: null, reasonDetail: null, latencyMs: 300, observedAtMs: NOW - STEP, availability: 1 },
    { model: second, healthState: "failing", reasonCode: "NO_USABLE_KEY", reasonDetail: null, latencyMs: null, observedAtMs: NOW - STEP, availability: 0 },
  ]);
  assert.deepEqual(filtered.modelSummaries, combined.modelSummaries);
  const next = await read({ cursor: combined.nextCursor });
  assert.deepEqual(next.records.map(({ model }) => model), [MODEL], "同一时间、同一触发类型的不同模型能跨页读取");
  assert.equal(next.nextCursor, null);
});

test("配置去重后限制五个模型，空数组恢复默认，旧单数字段统一改用数组", async (t) => {
  const models = [MODEL, "flagship", "m3", "m4", "m5", "m6"];
  const f = healthFixture([channel(1, { models })]);
  const source = session(t, f);
  const write = (body) => config.PATCH(...request("PATCH", { id: 1, body }));
  assert.equal((await write({ testModels: models })).status, 400);
  assert.equal((await write({ testModels: [MODEL, null] })).status, 400);
  assert.equal((await write({ testModel: MODEL })).status, 400);
  const selection = models.slice(0, CHANNEL_HEALTH_MAX_MODELS);
  const settings = await write({ testModels: [MODEL, ...selection] });
  assert.deepEqual((await settings.json()).customTestModels, selection);
  assert.deepEqual((await (await write({ testModels: [] })).json()).customTestModels, []);
  assert.equal((await f.store.states(source, 1)).get(1).testModels, null);
  const detailResult = await (await detail.GET(...request("GET", { id: 1 }))).json();
  assert.deepEqual(detailResult.summary.effectiveModels, [MODEL]);
});

test("手动测活按模型复用，批量按序执行，任务查询准确区分同槽位各模型", async (t) => {
  const second = "flagship", adHoc = "unselected";
  const f = healthFixture([channel(1, { models: [MODEL, second, adHoc] })]), calls = [];
  const source = session(t, f, { probe: (_, __, { model }) => {
    const { promise, resolve } = Promise.withResolvers();
    calls.push({ model, resolve });
    return promise;
  } });
  await f.store.updateConfig(source, 1, { testModels: [MODEL, second] });
  const submit = (body) => probe.POST(...request("POST", { id: 1, body }));
  assert.equal((await submit({ model: "not-supported" })).status, 400);
  const response = await submit();
  assert.equal(response.status, 202);
  const batch = await response.json(), [first, later] = batch.jobs;
  assert.deepEqual(batch.jobs.map(({ model, state }) => [model, state]), [[MODEL, "running"], [second, "queued"]]);
  assert.equal(batch.jobId, first.jobId);
  assert.notEqual(first.jobId, later.jobId);
  const repeat = await (await submit({ model: second })).json();
  assert.deepEqual(repeat, { ...later, jobs: [later] });
  const single = await (await submit({ model: adHoc })).json();
  assert.equal(single.model, adHoc, "可以单测渠道支持但未配置轮询的模型");
  assert.deepEqual(calls.map(({ model }) => model), [MODEL]);
  const readJob = async (jobId) => (await probe.GET(...request("GET", { id: 1, query: `ownStationId=own&jobId=${jobId}` }))).json();
  assert.equal((await readJob(later.jobId)).state, "queued");
  calls[0].resolve(OK);
  await setImmediate();
  calls[1].resolve({ ...OK, latencyMs: 170 });
  await setImmediate();
  calls[2].resolve({ ...OK, latencyMs: 500 });
  await setImmediate();
  assert.deepEqual(calls.map(({ model }) => model), [MODEL, second, adHoc]);
  for (const [job, latency] of [[first, 250], [later, 170], [single, 500]]) {
    const result = await readJob(job.jobId);
    assert.deepEqual([result.state, result.model, result.result.latencyMs], ["complete", job.model, latency]);
  }
});

test("手动接受、任务查询、冷却、归属与换源隔离，配置字段独立更新", async (t) => {
  const f = healthFixture([channel(1, { status: 3 }), channel(2, { status: 2 })]);
  session(t, f);
  const write = (body) => config.PATCH(...request("PATCH", { id: 1, body }));
  assert.equal((await write({ testModels: ["o3"] })).status, 400);
  assert.equal((await write({ autoEnabled: "false" })).status, 400);
  assert.deepEqual(await (await write({ autoEnabled: false, testModels: [MODEL, MODEL] })).json(),
    { channelId: 1, autoEnabled: false, customTestModels: [MODEL], monitored: true });
  assert.deepEqual(await (await write({ testModels: null })).json(), { channelId: 1, autoEnabled: false, customTestModels: [], monitored: true });
  const response = await probe.POST(...request("POST", { id: 1 }));
  assert.equal(response.status, 202);
  const { jobId } = await response.json();
  await setImmediate();
  const query = `ownStationId=own&jobId=${jobId}`;
  const job = await probe.GET(...request("GET", { id: 1, query }));
  assert.equal((await job.json()).result.latencyMs, 250);
  assert.equal((await probe.GET(...request("GET", { id: 2, query }))).status, 404);
  const restricted = await probe.POST(...request("POST", { id: 1 }));
  assert.equal(restricted.status, 429);
  assert.deepEqual(await restricted.json(), { code: "PROBE_COOLDOWN", reasonCode: "PROBE_COOLDOWN", retryAt: NOW + 30000 });
  f.catalogue.ownSource = { ...f.catalogue.ownSource, namespaceKey: "new-source" };
  assert.equal((await probe.GET(...request("GET", { id: 1, query }))).status, 404);
  assert.deepEqual((await (await list.GET(...request())).json()).items, []);
});

test("手动停用渠道允许主动测活，详情返回新探测记录和模型延迟", async (t) => {
  const f = healthFixture([channel(1, { status: 2 })]);
  session(t, f);
  const response = await probe.POST(...request("POST", { id: 1, body: { model: MODEL } }));
  assert.equal(response.status, 202);
  const { jobId } = await response.json();
  await setImmediate();
  const query = `ownStationId=own&jobId=${jobId}`;
  const job = await (await probe.GET(...request("GET", { id: 1, query }))).json();
  assert.equal(job.state, "complete");
  assert.equal(job.result.triggerKind, 1);
  const payload = await (await detail.GET(...request("GET", { id: 1 }))).json();
  assert.equal(payload.summary.healthState, "disabled");
  assert.equal(payload.records.length, 1);
  assert.deepEqual(payload.records[0], job.result);
  assert.deepEqual(payload.modelSummaries, [{ model: MODEL, healthState: "healthy", reasonCode: null, reasonDetail: null,
    latencyMs: OK.latencyMs, observedAtMs: NOW, availability: 1 }]);
  const item = (await (await list.GET(...request())).json()).items[0];
  assert.equal(item.models[0].heartbeat, "0".repeat(47) + "1");
  assert.equal(item.models[0].availability24h, 1);
  assert.equal(item.heartbeat, item.models[0].heartbeat);
  f.catalogue.stale = true;
  const stale = await probe.POST(...request("POST", { id: 1 }));
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { code: "CATALOGUE_STALE", reasonCode: "CATALOGUE_STALE" });
});

test("导航把渠道健康放在资源与分析的上游资源之后", () => {
  const item = navItemFor("/channel-health");
  assert.equal(item?.label, "渠道健康");
  const group = NAV_GROUPS.find(({ label }) => label === "资源与分析");
  assert.equal(group.items[group.items.indexOf(item) - 1]?.path, "/stations");
});

test("页面 API 客户端从同步目录、开启监测到配置模型和探测全链路", async (t) => {
  const defaults = { testModel: "catalogue-default", models: [MODEL, "flagship"] };
  const f = healthFixture();
  const { rt } = f, calls = [];
  rt.store.settings.channelHealthEnabled = false;
  rt.store.updateSettings = async (patch) => Object.assign(rt.store.settings, patch);
  rt.history = { getSummary: async () => ({}) };
  const { promise: firstProbe, resolve: finishFirstProbe } = Promise.withResolvers();
  session(t, f, { probe: (_, id, { model }) => {
    calls.push({ id, model });
    return calls.length === 1 ? firstProbe : Promise.resolve(OK);
  } });
  rt.channelOnboarding = await createChannelOnboardingModule(rt, {
    repository: { getCatalogue: async () => null, listLinks: async () => [], saveCatalogue: async () => {} },
    queryIdentity: async (station) => ({ provider: "newapi", baseUrl: station.baseUrl, accountId: "1" }),
    queryChannels: async () => [channel(1, { ...defaults, autoBan: true, baseUrl: "https://up.test" }), channel(2, { models: [] })],
    now: () => NOW,
  }).load();

  const routes = {
    "/api/settings": settings,
    "/api/channel-onboarding/sync": sync,
    "/api/channel-health": list,
    "/api/channel-health/selection": selection,
    "/api/channel-health/1": detail,
    "/api/channel-health/1/config": config,
    "/api/channel-health/1/probe": probe,
    "/api/channel-health/2/probe": probe,
  };
  t.mock.method(globalThis, "fetch", (path, init) => {
    const url = new URL(path, "https://panel.test");
    const headers = new Headers(init.headers);
    headers.set("cookie", `${COOKIE_NAME}=valid`);
    return routes[url.pathname][init.method](new Request(url, { ...init, headers }), {
      params: Promise.resolve({ id: /^\/api\/channel-health\/(\d+)/.exec(url.pathname)?.[1] }),
    });
  });

  const query = "?ownStationId=own", endpoint = `/api/channel-health/1/probe${query}`;
  const health = (suffix = "") => api(`/api/channel-health/1${query}${suffix}`);
  const patchConfig = (body) => api(`/api/channel-health/1/config${query}`, { method: "PATCH", body });
  const pollJobs = async ({ jobs }) => {
    await setImmediate();
    return Promise.all(jobs.map(({ jobId }) => api(`${endpoint}&jobId=${encodeURIComponent(jobId)}`)));
  };
  await assert.rejects(api(`/api/channel-health${query}`), { status: 409, code: "CATALOGUE_UNVERIFIED" });
  await api("/api/channel-onboarding/sync", { method: "POST" });
  await api(`/api/channel-health/selection${query}`, { method: "PUT", body: { channelIds: [1, 2] } });
  const baseline = await api(`/api/channel-health${query}`);
  assert.equal(baseline.catalogueSyncedAt, NOW);
  assert.equal(baseline.items.find(({ channelId }) => channelId === 1).autoBan, true);
  await rt.channelHealth.tick(); // Disabled tick sets the regular scan deadline.
  assert.deepEqual(calls, []);

  const enabled = await api("/api/settings", { method: "PUT", body: { channelHealthEnabled: true } });
  assert.equal(enabled.settings.channelHealthEnabled, true);
  await setImmediate();
  assert.deepEqual(calls, [{ id: 1, model: defaults.testModel }], "立即测活，同时设置请求无需等待远端结果");
  finishFirstProbe(OK);
  await rt.channelHealth.tick();
  assert.deepEqual((await health()).series.map(({ latencyMs }) => latencyMs), [OK.latencyMs]);

  await assert.rejects(api(`/api/channel-health/2/probe${query}`, { method: "POST", body: {} }),
    { status: 409, code: "MODEL_CONFIG_ERROR" });
  assert.deepEqual((await patchConfig({ testModels: defaults.models })).customTestModels, defaults.models);
  const batch = await api(endpoint, { method: "POST", body: {} });
  assert.deepEqual((await pollJobs(batch)).map(({ model, state }) => [model, state]), defaults.models.map((model) => [model, "complete"]));
  await assert.rejects(api(endpoint, { method: "POST", body: { model: MODEL } }), { status: 429, code: "PROBE_COOLDOWN" });
  assert.deepEqual((await health("&range=7d&model=flagship")).records.map(({ model }) => model), ["flagship"]);

  assert.deepEqual((await patchConfig({ testModels: null })).customTestModels, []);
  assert.deepEqual((await health()).summary.effectiveModels, [defaults.testModel]);
  const single = await api(endpoint, { method: "POST", body: { model: defaults.testModel } });
  assert.equal(single.model, defaults.testModel);
  assert.deepEqual((await pollJobs(single)).map(({ result }) => result.model), [defaults.testModel]);
});

test("目录更新后展示新名称和新增渠道，已确认删除的渠道从接口消失", async (t) => {
  const original = channel(1, { name: "原渠道", models: [MODEL, "flagship"] });
  const f = healthFixture([original]), source = session(t, f);
  const patch = await config.PATCH(...request("PATCH", { id: 1, body: { testModels: ["flagship"] } }));
  assert.equal(patch.status, 200);
  await f.store.record(source, attempt(NOW - STEP, { model: "flagship" }), () => ({ determined: "healthy" }));
  const read = async () => (await list.GET(...request())).json();
  const [before] = (await read()).items;
  assert.equal(before.name, "原渠道");
  assert.match(before.heartbeat, /1/);

  const renamed = { ...original, name: "新渠道名" };
  const added = channel(2);
  f.catalogue.channels = [renamed, added];
  const payload = await read();
  const [after] = payload.items;
  assert.equal(after.channelId, original.id);
  assert.equal(after.name, renamed.name);
  assert.equal(after.heartbeat, before.heartbeat);
  assert.deepEqual(after.customTestModels, ["flagship"]);
  assert.equal(payload.items.length, 1);
  assert.equal(payload.totalCandidateCount, 2);

  f.catalogue.channels = [{ ...renamed, missing: true }, added];
  assert.deepEqual((await read()).items, []);
  assert.equal((await detail.GET(...request("GET", { id: 1 }))).status, 404);
  assert.equal((await probe.POST(...request("POST", { id: 1 }))).status, 404);
});

test("多模型心跳彼此独立，定时最严重优先，缺定时时取最近手动结果并返回摘要", async (t) => {
  const second = "future-mini", f = healthFixture([channel(1, { models: [MODEL, second] })]);
  const source = session(t, f);
  await f.store.updateConfig(source, 1, { testModels: [MODEL, second] });
  const save = async (slot, attrs, state = {}) => f.store.record(source, attempt(slot, attrs), () => state);
  await save(NOW - STEP + 1000, { triggerKind: 1, outcome: 3 });
  await save(NOW - STEP + 2000, { triggerKind: 1, outcome: 1 });
  await save(NOW, { model: second, triggerKind: 1, outcome: 3, reasonCode: "UPSTREAM_AUTH_FAILED", reasonDetail: "401 [已脱敏]" },
    { fault: true, reasonCode: "UPSTREAM_AUTH_FAILED", reasonDetail: "401 [已脱敏]", observedAtMs: NOW });
  await save(NOW, { outcome: 2 });
  await save(NOW - STEP / 2, { outcome: 3, attemptNo: 2 });
  await save(NOW - STEP / 2, { triggerKind: 1, outcome: 1 });
  const item = (await (await list.GET(...request())).json()).items[0];
  assert.equal(item.models.length, 2);
  assert.equal(item.models[0].heartbeat.slice(-2), "32");
  assert.equal(item.models[0].availability24h, 0.5);
  assert.equal(item.models[1].heartbeat.slice(-2), "03");
  assert.equal(item.models[1].availability24h, 0);
  assert.equal(item.reasonCode, "UPSTREAM_AUTH_FAILED");
  assert.equal(Object.hasOwn(item, "reasonDetail"), false);
  assert.equal(Object.hasOwn(item.models[1], "reasonDetail"), false);
  assert.equal(item.heartbeat.slice(-2), "33");
  const result = await (await detail.GET(...request("GET", { id: 1 }))).json();
  assert.equal(result.modelSummaries[1].reasonDetail, "401 [已脱敏]");
  assert.equal(result.records.find((r) => r.model === second).reasonDetail, "401 [已脱敏]");
});

test("候选列表与监测清单可分别读取，批量增删保留模型和历史心跳", async (t) => {
  const f = healthFixture([channel(1, { status: 3 }), channel(2), channel(3, { status: 2 }), channel(4, { missing: true })],
    { monitoredIds: [] });
  f.rt.store.settings.channelHealthEnabled = false;
  const source = session(t, f);
  await f.store.updateConfig(source, 1, { autoEnabled: false, testModels: [MODEL] });
  await f.store.record(source, attempt(NOW - STEP), () => ({ determined: "healthy" }));
  const readList = async () => (await list.GET(...request())).json();
  const readCandidates = async () => (await candidates.GET(...request())).json();
  const replace = (channelIds) => selection.PUT(...request("PUT", { body: { channelIds } }));
  const empty = await readList();
  assert.deepEqual([empty.monitoredCount, empty.totalCandidateCount, empty.summary.total, empty.items], [0, 3, 0, []]);
  const blocked = await probe.POST(...request("POST", { id: 1, body: {} }));
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json()).code, "CHANNEL_NOT_MONITORED");
  for (const ids of [null, 1, ["1"], [1, 4], [0], [1.5], [999], [1, 1, 1, 1]]) assert.equal((await replace(ids)).status, 400);
  assert.deepEqual(await (await replace([1, 3, 1])).json(), { monitoredIds: [1, 3], monitoredCount: 2 });
  const selected = await readCandidates();
  assert.equal(selected.catalogueSyncedAt, f.catalogue.syncedAt);
  assert.equal(selected.asOf, NOW);
  assert.deepEqual(selected.items.map(({ channelId, monitored }) => [channelId, monitored]), [[3, true], [1, true], [2, false]]);
  assert.deepEqual(selected.items[1], { channelId: 1, name: "渠道 1", channelStatus: 3,
    upstream: { id: "up", name: "已核验上游" }, modelCount: 1, customModelCount: 1, monitored: true });
  const added = await readList();
  const original = added.items.find(({ channelId }) => channelId === 1);
  assert.deepEqual([added.monitoredCount, added.summary.total], [2, 2]);
  assert.match(original.heartbeat, /1/);
  assert.deepEqual(await (await replace([])).json(), { monitoredIds: [], monitoredCount: 0 });
  assert.deepEqual((await readList()).items, []);
  const patch = (monitored) => config.PATCH(...request("PATCH", { id: 1, body: { monitored } }));
  assert.equal((await patch("true")).status, 400);
  assert.deepEqual(await (await patch(true)).json(), { channelId: 1, autoEnabled: false, customTestModels: [MODEL], monitored: true });
  assert.equal((await readList()).items[0].heartbeat, original.heartbeat);
  assert.equal((await (await patch(false)).json()).monitored, false);
  assert.deepEqual((await readList()).items, []);
  await f.rt.channelHealth.tick();
});

test("候选列表只传选择所需字段，500 渠道低于 256 KiB", async (t) => {
  const channels = Array.from({ length: 500 }, (_, i) => channel(i + 1, { name: `新渠道 ${i + 1}` }));
  const f = healthFixture(channels, { monitoredIds: [] });
  session(t, f);
  const response = await candidates.GET(...request());
  const raw = await response.text();
  assert.equal(JSON.parse(raw).items.length, 500);
  const bytes = Buffer.byteLength(raw);
  t.diagnostic(`500 个候选渠道压缩前 ${bytes} 字节`);
  assert.ok(bytes < 256 * 1024, String(bytes));
});

test("批量选择和单渠道移出均唤醒告警同步，定时关闭时也收口", async (t) => {
  const f = healthFixture([channel(1, { status: 3 }), channel(2, { status: 3 })], { monitoredIds: [1] });
  const source = session(t, f);
  const service = f.rt.channelHealth;
  const alertKey = `ch_health:${source.toString("hex").slice(0, 22)}`;
  const active = async () => (await f.alertRepository.listAlertStates(alertKey)).filter(({ active }) => active).map(({ event_code }) => event_code);
  await service.tick();
  assert.deepEqual(await active(), ["channelAutoDisabled:channel:1"]);
  f.rt.store.settings.channelHealthEnabled = false;
  assert.equal((await selection.PUT(...request("PUT", { body: { channelIds: [2] } }))).status, 200);
  await service.tick();
  assert.deepEqual(await active(), []);
  f.rt.store.settings.channelHealthEnabled = true;
  service.wake();
  await service.tick();
  assert.deepEqual(await active(), ["channelAutoDisabled:channel:2"]);
  f.rt.store.settings.channelHealthEnabled = false;
  assert.equal((await config.PATCH(...request("PATCH", { id: 2, body: { monitored: false } }))).status, 200);
  await service.tick();
  assert.deepEqual(await active(), []);
  assert.equal(f.notifications.length, 2);
});

test("移出同一上游的最后一个故障渠道后关闭聚合告警，保留同组健康渠道", async (t) => {
  const f = healthFixture([channel(1, { status: 3 }), channel(2, { status: 3 }), channel(3)]);
  const source = session(t, f);
  const service = f.rt.channelHealth;
  const alertKey = `ch_health:${source.toString("hex").slice(0, 22)}`;
  await service.tick();
  const [event] = await f.alertRepository.listAlertStates(alertKey);
  assert.match(event.event_code, /^channelAutoDisabled:upstream:/);
  f.rt.store.settings.channelHealthEnabled = false;
  const replace = (channelIds) => selection.PUT(...request("PUT", { body: { channelIds } }));
  await replace([2, 3]);
  await service.tick();
  assert.equal((await f.alertRepository.listAlertStates(alertKey))[0].active, true);
  await replace([3]);
  await service.tick();
  assert.equal((await f.alertRepository.listAlertStates(alertKey))[0].active, false);
  assert.equal(f.notifications.length, 1, "移出监测不发送恢复通知");
});

test("全部自定义模型下线保留自定义模式，无指定模型的手动测活返回 409", async (t) => {
  const f = healthFixture();
  const source = session(t, f, { probe: async () => assert.fail("无有效模型时不应发送探测") });
  await f.store.updateConfig(source, 1, { testModels: ["removed-model"] });
  const { items: [item] } = await (await list.GET(...request())).json();
  assert.equal(item.healthState, "needs_model");
  assert.equal(item.modelSource, "custom");
  assert.deepEqual(item.effectiveModels, []);
  const res = await probe.POST(...request("POST", { id: 1, body: {} }));
  assert.equal(res.status, 409);
  assert.equal((await res.json()).code, "MODEL_CONFIG_ERROR");
});

test("按上游筛选时仍返回全部已监测上游，且排除未监测上游", async (t) => {
  const f = healthFixture([channel(1), channel(2), channel(3)], { monitoredIds: [1, 2] });
  const up = f.stations.get("up");
  f.stations.set("up-b", { ...up, id: "up-b", name: up.name, verifiedIdentity: { ...up.verifiedIdentity, accountId: "18" } });
  f.stations.set("up-c", { ...up, id: "up-c", name: "未选上游", verifiedIdentity: { ...up.verifiedIdentity, accountId: "19" } });
  f.rt.channelOnboarding.getMonitorLinks = () => [1, 2, 3].map((channelId, idx) => ({
    channelId, ownStationId: "own", stationId: ["up", "up-b", "up-c"][idx],
  }));
  session(t, f);
  const data = await (await list.GET(...request("GET", { query: "ownStationId=own&upstreamId=up" }))).json();
  assert.deepEqual(data.items.map(({ channelId }) => channelId), [1]);
  assert.deepEqual(data.upstreams, [{ id: "up", name: up.name }, { id: "up-b", name: up.name }]);
});

test("32 渠道 × 5 个满长模型和摘要仍可逐页完整读取且每页低于 256 KiB", async (t) => {
  const models = Array.from({ length: 5 }, (_, i) => i + "模".repeat(CHANNEL_HEALTH_MODEL_MAX - 1));
  const f = healthFixture(Array.from({ length: 32 }, (_, i) => channel(i + 1, { models, name: "渠".repeat(160) })));
  f.stations.get("up").name = "供".repeat(160);
  const source = session(t, f);
  for (let channelId = 1; channelId <= 32; channelId++) {
    await f.store.updateConfig(source, channelId, { testModels: models });
    for (const model of models) {
      await f.store.record(source, attempt(NOW, { channelId, model, attemptNo: 2, outcome: 3 }),
        () => ({ fault: true, reasonCode: "UPSTREAM_SERVER_ERROR", reasonDetail: "错".repeat(160), observedAtMs: NOW }));
    }
  }
  const ids = [], sizes = [];
  let nextCursor;
  do {
    const query = new URLSearchParams({ ownStationId: "own" });
    if (nextCursor) query.set("cursor", nextCursor);
    const raw = await (await list.GET(...request("GET", { query }))).text();
    sizes.push(Buffer.byteLength(raw));
    const data = JSON.parse(raw);
    nextCursor = data.nextCursor;
    for (const item of data.items) {
      assert.ok(!Object.hasOwn(item, "reasonDetail"));
      assert.deepEqual(item.models.map(({ model }) => model), models);
      assert.ok(item.models.every((model) => !Object.hasOwn(model, "reasonDetail")));
      ids.push(item.channelId);
    }
  } while (nextCursor && ids.length < 32);
  assert.equal(nextCursor, null);
  assert.deepEqual(ids, Array.from({ length: 32 }, (_, i) => i + 1));
  assert.ok(sizes.every((size) => size < 256 * 1024), sizes.join(", "));
  t.diagnostic(`长字段夹具压缩前每页字节数 ${sizes.join("、")}`);
});
