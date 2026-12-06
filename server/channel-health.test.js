import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { createChannelHealth } from "./channel-health.js";
import { aggregateChannelHealth, channelHealthHeartbeat, channelHealthSlots, channelSummary, confirmedChannelAttribution, effectiveTestModels } from "./channel-health-view.js";
import { CHANNEL_HEALTH_OUTCOME } from "../lib/channel-health.js";
import { resetOwnRequestBudget } from "../lib/own-request-budget.js";
import { canonicalBillingKey } from "../lib/reconciliation-scope-policy.js";
import { HEALTH_NOW, MODEL, OK, FAIL, channel, healthFixture } from "./test-support/channel-health-fixture.js";

const halfHour = 1800000;
const setupClock = (t) => t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: HEALTH_NOW });

test("监控关联只为目录中同一版本的渠道归因，旧记录兼容无版本链接", async () => {
  const f = healthFixture([channel(1, { revision: "new" }), channel(2, { revision: "same" }), channel(3)]);
  f.rt.channelOnboarding.getMonitorLinks = () => [
    { ownStationId: "own", stationId: "up", channelId: 1, channelRevision: "old" },
    { ownStationId: "own", stationId: "up", channelId: 2, channelRevision: "same" },
    { ownStationId: "own", stationId: "up", channelId: 3 },
  ];
  const ctx = createChannelHealth(f.rt, f).context("own");
  assert.deepEqual([...await confirmedChannelAttribution(f.rt, ctx)].map(([id, match]) => [id, match.upstream.id]), [[2, "up"], [3, "up"]]);
});

test("在途测活遇到渠道版本变更时取消，不写入结果也不启动复测", async (t) => {
  setupClock(t);
  const f = healthFixture([channel(1, { revision: "old" })]);
  const started = Promise.withResolvers(), response = Promise.withResolvers();
  const probe = t.mock.fn(() => {
    started.resolve();
    return response.promise;
  });
  const service = createChannelHealth(f.rt, { ...f, retryDelay: () => 25000, probe });
  const ctx = service.context("own"), run = service.tick();
  await started.promise;
  f.catalogue.channels = [channel(1, { revision: "new" })];
  response.resolve(FAIL);
  await setImmediate();
  t.mock.timers.tick(25000);
  await run;
  assert.deepEqual(await f.store.jobAttempts(ctx.sourceId, 1, 0, HEALTH_NOW), []);
  assert.equal(probe.mock.callCount(), 1);
});

test("首次失败后渠道变更，取消旧版本排队中的复测", async (t) => {
  setupClock(t);
  const f = healthFixture([channel(1, { revision: "old" })]);
  const probe = t.mock.fn(async () => FAIL);
  const service = createChannelHealth(f.rt, { ...f, retryDelay: () => 25000, probe });
  const { sourceId } = service.context("own"), run = service.tick();
  await setImmediate();
  f.catalogue.channels = [channel(1, { revision: "new" })];
  t.mock.timers.tick(25000);
  await run;
  assert.deepEqual((await f.store.jobAttempts(sourceId, 1, 0, HEALTH_NOW)).map(({ attemptNo }) => attemptNo), [1]);
  assert.equal(probe.mock.callCount(), 1);
});

test("同一个半小时心跳格保留 15 分钟定时测活中最严重的结果", () => {
  const slots = [
    { slotMs: HEALTH_NOW, outcome: 3 },
    { slotMs: HEALTH_NOW + halfHour / 2, outcome: 1 },
    { slotMs: HEALTH_NOW + halfHour, outcome: 1 },
    { slotMs: HEALTH_NOW + halfHour * 1.5, outcome: 2 },
  ];
  const expected = "32" + "0".repeat(46);
  assert.equal(channelHealthHeartbeat(slots, HEALTH_NOW), expected);
  assert.equal(channelHealthHeartbeat(slots.toReversed(), HEALTH_NOW), expected);
});

test("同渠道多模型串行探测，失败等待期间下一模型能用释放的并发位", async (t) => {
  setupClock(t);
  const second = "flagship";
  const f = healthFixture([channel(1, { models: [MODEL, second] }), ...[2, 3, 4, 5].map((id) => channel(id))]);
  const calls = [];
  const service = createChannelHealth(f.rt, { ...f, retryDelay: () => 25000, probe: (_, id, { model }) => {
    const { promise, resolve } = Promise.withResolvers();
    calls.push({ id, model, resolve });
    return promise;
  } });
  const { sourceId } = service.context("own");
  await f.store.updateConfig(sourceId, 1, { testModels: [MODEL, second] });
  const round = service.tick();
  await setImmediate();
  assert.deepEqual(calls.map(({ id }) => id), [1, 2, 3, 4]);
  calls[0].resolve(FAIL);
  await setImmediate();
  assert.deepEqual([calls[4].id, calls[4].model], [1, second]);
  t.mock.timers.tick(25000);
  await setImmediate();
  assert.equal(calls.length, 5, "首模型已到复测时间，仍等同渠道另一模型结束");
  calls.slice(1).forEach(({ resolve }) => resolve(OK));
  await setImmediate();
  assert.deepEqual(calls.slice(5).map(({ id, model }) => [id, model]), [[5, MODEL], [1, MODEL]]);
  calls.slice(5).forEach(({ resolve }) => resolve(OK));
  await round;
  const rows = await f.store.jobAttempts(sourceId, 1, 0, HEALTH_NOW);
  assert.deepEqual(rows.map(({ model, attemptNo }) => [model, attemptNo]), [[second, 1], [MODEL, 1], [MODEL, 2]]);
});

test("手动优先、每渠道一个任务、最多四个在途且待复测释放并发位", async (t) => {
  setupClock(t);
  const f = healthFixture([1, 2, 3, 4, 5, 6].map((id) => channel(id)).concat(channel(7, { status: 3 })));
  const calls = [];
  const service = createChannelHealth(f.rt, { ...f, retryDelay: () => 25000, probe: (_, id) => {
    const { promise, resolve } = Promise.withResolvers();
    calls.push({ id, resolve });
    return promise;
  } });
  const round = service.tick();
  await setImmediate();
  assert.deepEqual(calls.map(({ id }) => id), [1, 2, 3, 4]);
  const ctx = service.context("own"), last = ctx.channels.get(7);
  const [a, b] = await Promise.all([service.submit(ctx, last), service.submit(ctx, last)]);
  assert.equal(a.jobId, b.jobId);
  assert.equal(a.state, "queued");
  assert.equal(await service.getJob(ctx, 6, a.jobId), null, "任务编号绑定渠道");
  calls[0].resolve(FAIL);
  await setImmediate();
  assert.deepEqual(calls.map(({ id }) => id), [1, 2, 3, 4, 7], "等待复测的渠道腾出并发位，先处理手动请求");
  const reused = await service.submit(ctx, ctx.channels.get(1));
  assert.equal(reused.state, "waiting");
  const data = await f.store.states(ctx.sourceId);
  assert.equal(data.get(1).state.models[MODEL].fault, undefined);
  assert.equal(f.notifications.length, 0);
  calls.slice(1).forEach(({ resolve }) => resolve(OK));
  await setImmediate();
  assert.deepEqual(calls.slice(5).map(({ id }) => id), [5, 6]);
  calls.slice(5).forEach(({ resolve }) => resolve(OK));
  t.mock.timers.tick(24999);
  await setImmediate();
  assert.equal(calls.length, 7);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(calls.at(-1).id, 1);
  calls.at(-1).resolve(OK);
  await round;
  assert.equal((await service.getJob(ctx, 1, reused.jobId)).result.attemptNo, 2);
  assert.equal((await service.getJob(ctx, 7, a.jobId)).result.triggerKind, 1);
});

test("两次渠道失败才开告警，同上游合并、冷却跨重启、等组内全部恢复才合并发送恢复", async (t) => {
  setupClock(t);
  const f = healthFixture([channel(1), channel(2), channel(3, { status: 2 })], { monitoredIds: [1, 2] });
  const recovered = new Set();
  const options = { ...f, retryDelay: () => 25000, probe: async (_, id) => recovered.has(id) ? OK : FAIL };
  const service = createChannelHealth(f.rt, options);
  const first = service.tick();
  await setImmediate();
  assert.equal(f.notifications.length, 0);
  t.mock.timers.tick(25000);
  await first;
  assert.equal(f.notifications.length, 1);
  assert.match(f.notifications[0][1], /渠道连续测活失败/);
  assert.match(f.notifications[0][2], /渠道 1\(#1\)、渠道 2\(#2\)/);
  assert.equal(await f.store.states(service.context("own").sourceId, 3).then((rows) => rows.size), 0);

  const restarted = createChannelHealth(f.rt, options);
  await restarted.tick();
  assert.equal(f.notifications.length, 1);
  t.mock.timers.tick(halfHour);
  recovered.add(1);
  const second = restarted.tick();
  await setImmediate();
  t.mock.timers.tick(25000);
  await second;
  assert.equal(f.notifications.length, 1, "剩一条故障时保持上游告警范围");
  recovered.add(2);
  t.mock.timers.tick(halfHour);
  await restarted.tick();
  assert.equal(f.notifications.length, 2);
  assert.match(f.notifications[1][1], /渠道恢复正常/);
  assert.match(f.notifications[1][2], /渠道 1\(#1\)、渠道 2\(#2\)/);
});

test("同渠道多模型失败合并通知，仍有一项故障时保留事件，全部恢复才推送", async (t) => {
  setupClock(t);
  const second = "flagship", f = healthFixture([channel(1, { models: [MODEL, second] })]);
  const healthy = new Set();
  const service = createChannelHealth(f.rt, { ...f, retryDelay: () => 25000,
    probe: async (_, __, { model }) => healthy.has(model) ? OK : FAIL });
  const { sourceId } = service.context("own");
  await f.store.updateConfig(sourceId, 1, { testModels: [MODEL, second] });
  const runWithRetry = async () => {
    const round = service.tick();
    await setImmediate();
    t.mock.timers.tick(25000);
    await round;
  };
  await runWithRetry();
  assert.equal(f.notifications.length, 1);
  assert.match(f.notifications[0][2], /影响模型：2 个/);
  const summary = async () => channelSummary(f.catalogue.channels[0], (await f.store.states(sourceId)).get(1));
  assert.deepEqual((await summary()).failedModels, [MODEL, second]);
  assert.equal((await summary()).latencyMs, null);
  healthy.add(MODEL);
  t.mock.timers.tick(halfHour);
  await runWithRetry();
  assert.equal(f.notifications.length, 1);
  assert.deepEqual((await summary()).failedModels, [second]);
  assert.equal((await summary()).latencyMs, 250);
  healthy.add(second);
  t.mock.timers.tick(halfHour);
  await service.tick();
  assert.equal(f.notifications.length, 2);
  assert.match(f.notifications[1][1], /渠道恢复正常/);
});

test("重启后按模型恢复各自持久化的第 2 次测活", async (t) => {
  setupClock(t);
  const second = "flagship", f = healthFixture([channel(1, { models: [MODEL, second] })]);
  const service = createChannelHealth(f.rt, { ...f, retryDelay: () => 25000, probe: async () => FAIL });
  const { sourceId } = service.context("own");
  await f.store.updateConfig(sourceId, 1, { testModels: [MODEL, second] });
  void service.tick();
  await setImmediate();
  const { models } = (await f.store.states(sourceId)).get(1).state;
  assert.equal(models[MODEL].pending.retryAt, HEALTH_NOW + 25000);
  assert.equal(models[second].pending.retryAt, HEALTH_NOW + 25000);
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: HEALTH_NOW + 25000 });
  const restarted = createChannelHealth(f.rt, { ...f, probe: async () => FAIL });
  await restarted.tick();
  const attempts = await f.store.jobAttempts(sourceId, 1, 0, HEALTH_NOW);
  assert.deepEqual(attempts.map((row) => [row.model, row.attemptNo, row.outcome]),
    [[second, 1, 0], [second, 2, 3], [MODEL, 1, 0], [MODEL, 2, 3]]);
  assert.equal(f.notifications.length, 1);
});

test("不开定时测活时允许手动任务，站点级错误不确认故障，目录自动停用独立告警", async () => {
  const f = healthFixture([channel(1), channel(2, { status: 3 }), channel(3, { status: 3 })]);
  f.rt.store.settings.channelHealthEnabled = false;
  f.rt.store.rules.channelsFor = { channelAutoDisabled: ["preferred"] };
  f.rt.store.channels.push({ id: "preferred" });
  let now = HEALTH_NOW;
  let calls = 0;
  const denied = { success: false, reasonCode: "ADMIN_AUTH_DENIED", latencyMs: null };
  const service = createChannelHealth(f.rt, { ...f, now: () => now, probe: async () => { calls++; return denied; } });
  await service.tick();
  assert.equal(calls, 0);
  const ctx = service.context("own");
  const job = await service.submit(ctx, ctx.channels.get(2));
  await setImmediate();
  assert.equal((await service.getJob(ctx, 2, job.jobId)).result.reasonCode, "ADMIN_AUTH_DENIED");
  assert.equal(calls, 1);
  assert.equal((await service.submit(ctx, ctx.channels.get(2))).reasonCode, "PROBE_COOLDOWN");
  f.rt.store.settings.channelHealthEnabled = true;
  now += halfHour;
  await service.tick();
  assert.equal(calls, 2);
  assert.equal(f.notifications.length, 1);
  assert.deepEqual(f.notifications[0][0], [{ id: "preferred" }]);
  assert.match(f.notifications[0][1], /渠道自动停用/);
  assert.match(f.notifications[0][2], /渠道 2\(#2\)、渠道 3\(#3\)/);
});

test("手动停用渠道跳过定时探测，手动失败照常记录和复测，无故障告警", async (t) => {
  setupClock(t);
  const f = healthFixture([channel(1), channel(2, { status: 2 })]), calls = [];
  const service = createChannelHealth(f.rt, { ...f, retryDelay: () => 25000, probe: async (_, id) => {
    calls.push(id);
    return id === 2 ? FAIL : OK;
  } });
  const ctx = service.context("own"), disabled = ctx.channels.get(2);
  await service.tick();
  assert.deepEqual(calls, [1]);

  const job = await service.submit(ctx, disabled);
  await setImmediate();
  t.mock.timers.tick(25000);
  await setImmediate();
  const completed = await service.getJob(ctx, disabled.id, job.jobId);
  assert.equal(completed.state, "complete");
  assert.equal(completed.result.observedAtMs, HEALTH_NOW + 25000);
  const attempts = await f.store.jobAttempts(ctx.sourceId, disabled.id, 1, HEALTH_NOW);
  assert.deepEqual(attempts.map(({ attemptNo, outcome }) => [attemptNo, outcome]), [[1, 0], [2, 3]]);
  const saved = (await f.store.states(ctx.sourceId, disabled.id)).get(disabled.id);
  assert.equal(saved.state.models[MODEL].fault, true);
  assert.equal(channelSummary(disabled, saved).healthState, "disabled");

  await service.tick();
  assert.deepEqual(calls, [1, 2, 2]);
  assert.equal(f.notifications.length, 0);
});

test("目录确认删除渠道后关闭活动告警", async (t) => {
  setupClock(t);
  const stopped = channel(1, { status: 3 }), f = healthFixture([stopped]);
  const service = createChannelHealth(f.rt, f);
  const { sourceId } = service.context("own");
  const key = `ch_health:${sourceId.toString("hex").slice(0, 22)}`;
  await service.tick();
  const [opened] = await f.alertRepository.listAlertStates(key);
  assert.equal(opened.active, true);
  assert.equal(opened.event_code, "channelAutoDisabled:channel:1");

  f.catalogue.channels = [{ ...stopped, missing: true }];
  t.mock.timers.tick(60000);
  await service.tick();
  const [closed] = await f.alertRepository.listAlertStates(key);
  assert.equal(closed.active, false);
  assert.equal(f.notifications.length, 1, "删除渠道没有产生恢复通知");
});

test("模型优先次序和动态轻量选择，失效配置保留自定义模式", () => {
  const entry = channel(1, { models: [MODEL, "custom"], testModel: "new-api-choice" });
  assert.deepEqual(effectiveTestModels(entry, { testModels: ["custom", "removed", MODEL, "custom"] }),
    { effectiveModels: ["custom", MODEL], modelSource: "custom" });
  assert.deepEqual(effectiveTestModels(entry, { testModels: [] }), { effectiveModels: ["new-api-choice"], modelSource: "newapi" });
  assert.deepEqual(effectiveTestModels(channel(2), {}), { effectiveModels: [MODEL], modelSource: "auto" });
  assert.deepEqual(effectiveTestModels(entry, { testModels: ["removed"] }), { effectiveModels: [], modelSource: "custom" });
  assert.equal(channelSummary(entry, { testModels: ["removed"] }).healthState, "needs_model");
  const summary = channelSummary(entry, { testModels: ["removed", MODEL, "custom"], state: { models: {
    removed: { fault: true, latencyMs: 9999 }, [MODEL]: { determined: "slow", latencyMs: 3500 },
    custom: { determined: "healthy", latencyMs: 225 },
  } } });
  assert.deepEqual([summary.healthState, summary.latencyMs, summary.failedModels], ["slow", 3500, []]);
  const expensive = channel(2, { models: ["gpt-image-1", "o3", "gpt-4o-mini-reasoning"] });
  assert.equal(effectiveTestModels(expensive).effectiveModels[0], "gpt-4o-mini-reasoning");
});

test("仅用已确认来源与当前 Key 做账号、共享 Key 和渠道三级归因", async () => {
  const f = healthFixture([channel(1), channel(2), channel(3), channel(4)]);
  const up = f.stations.get("up"), other = { ...up, id: "second", verifiedIdentity: { ...up.verifiedIdentity, accountId: "18" } };
  f.stations.set(other.id, other);
  f.rt.channelOnboarding.getMonitorLinks = () => [];
  const binding = (station, ids) => ({
    enabled: true, ownStationId: "own", ownSource: { namespaceKey: "one" }, upstreamStationId: station.id,
    tokenId: 4, canonicalKey: canonicalBillingKey(station, station.verifiedIdentity, 4),
    channels: ids.map((channelId) => ({ channelId })),
    keyVerification: { source: "own_channel_keys", stationId: "own", upstreamStationId: station.id, tokenId: 4,
      keys: ids.map((channelId) => ({ channelId, fingerprint: "kept-private" })) },
  });
  f.rt.reconciliation = { listRules: async () => [binding(up, [1, 3]), binding(other, [2]), { ...binding(up, [4]), ownSource: { namespaceKey: "old" } }] };
  const ctx = createChannelHealth(f.rt, f).context("own");
  const byChannel = await confirmedChannelAttribution(f.rt, ctx);
  assert.equal(byChannel.has(4), false);
  const items = [...ctx.channels.values()].map((item) => channelSummary(item, {}, byChannel.get(item.id)));
  assert.deepEqual(aggregateChannelHealth([items[0], items[1], items[3]]).map((group) => group.level), ["key", "channel"]);
  assert.deepEqual(aggregateChannelHealth(items).map((group) => group.level), ["upstream", "channel", "channel"]);
  assert.doesNotMatch(JSON.stringify(items), /kept-private/);
});

test("保留期清理每小时运行一次，功能关闭时也清理", async (t) => {
  setupClock(t);
  const f = healthFixture();
  t.mock.method(f.store, "cleanup");
  f.rt.store.settings.channelHealthEnabled = false;
  const service = createChannelHealth(f.rt, f);
  await service.tick();
  t.mock.timers.tick(3599999);
  await service.tick();
  assert.equal(f.store.cleanup.mock.callCount(), 1);
  t.mock.timers.tick(1);
  await service.tick();
  assert.equal(f.store.cleanup.mock.callCount(), 2);
});

test("动态默认模型不依赖固定型号，优先轻量对话模型，非对话全排除时仍可回退", () => {
  for (const [models, expected] of [
    [["text-embedding-3", "flagship-v99", "future-mini-99", "future-fast"], "future-mini-99"],
    [["audio-mini", "image-flash", "next-pro", "next-reasoner"], "next-pro"],
    [["embedding-1", "whisper", "tts", "rerank"], "embedding-1"],
    [["gemini-future-flash-lite", "gpt-next-nano"], "gemini-future-flash-lite"],
    [["claude-future-haiku"], "claude-future-haiku"],
  ]) assert.deepEqual(effectiveTestModels(channel(1, { models })), { effectiveModels: [expected], modelSource: "auto" });
  assert.deepEqual(effectiveTestModels(channel(1, { models: [] })), { effectiveModels: [], modelSource: null });
});

test("新上游原因码进入失败复测，摘要记入模型状态和尝试但不进入外部告警", async (t) => {
  setupClock(t);
  for (const reasonCode of ["UPSTREAM_RATE_LIMITED", "UPSTREAM_AUTH_FAILED", "UPSTREAM_QUOTA_EXCEEDED", "UPSTREAM_SERVER_ERROR"]) {
    const f = healthFixture();
    const reasonDetail = "仅控制台摘要 [已脱敏]";
    const service = createChannelHealth(f.rt, { ...f, retryDelay: () => 20000,
      probe: async () => ({ success: false, latencyMs: null, reasonCode, reasonDetail }) });
    const round = service.tick();
    await setImmediate();
    t.mock.timers.tick(20000);
    await round;
    const ctx = service.context("own"), saved = (await f.store.states(ctx.sourceId)).get(1);
    assert.equal(saved.state.models[MODEL].fault, true);
    assert.equal(saved.state.models[MODEL].reasonDetail, reasonDetail);
    const records = await f.store.records(ctx.sourceId, 1, 0, null);
    assert.equal(records.length, 2);
    assert.ok(records.every((r) => r.reasonDetail === reasonDetail));
    assert.equal(f.notifications.length, 1);
    assert.ok(f.notifications.every((args) => !JSON.stringify(args).includes(reasonDetail)));
  }
});

test("外层模型错误码包裹上游无渠道或限流时，真实测活流程复测后产生红格及故障告警", async (t) => {
  setupClock(t);
  let message;
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ success: false, code: "model_not_found", message }));
  for (const [detail, reasonCode] of [
    ["bad response status code 429, message: No available channel for model claude-sonnet-5-5 under group default (distributor)", "UPSTREAM_NO_CHANNEL"],
    ["429", "UPSTREAM_RATE_LIMITED"],
  ]) {
    resetOwnRequestBudget();
    message = detail;
    const f = healthFixture([channel(1, { models: ["claude-sonnet-5-5"] })]);
    f.stations.get("own").accessToken = "site-test-token";
    const service = createChannelHealth(f.rt, { ...f, retryDelay: () => 20000 });
    const { sourceId } = service.context("own");
    const before = fetch.mock.callCount(), round = service.tick();
    await setImmediate();
    assert.equal(fetch.mock.callCount(), before + 1);
    assert.equal(f.notifications.length, 0);
    t.mock.timers.tick(20000);
    await round;
    assert.equal(fetch.mock.callCount(), before + 2);
    const observations = (await f.store.observations(sourceId, [1], HEALTH_NOW, HEALTH_NOW + halfHour)).filter(({ triggerKind }) => triggerKind === 0);
    assert.deepEqual(observations.map(({ attemptNo, outcome, reasonCode }) => [attemptNo, outcome, reasonCode]),
      [[1, CHANNEL_HEALTH_OUTCOME.unavailable, reasonCode], [2, CHANNEL_HEALTH_OUTCOME.failing, reasonCode]]);
    const saved = (await f.store.states(sourceId)).get(1);
    const summary = channelSummary(f.catalogue.channels[0], saved);
    assert.equal(summary.healthState, "failing");
    assert.equal(summary.reasonCode, reasonCode);
    assert.equal(channelHealthHeartbeat(channelHealthSlots(observations), HEALTH_NOW), "3" + "0".repeat(47));
    assert.equal(f.notifications.length, 1);
    assert.match(f.notifications[0][1], /渠道连续测活失败/);
  }
});

test("未加入清单的渠道不探测、不告警，暂停定时探测仍收口移出的活动告警", async () => {
  const f = healthFixture([channel(1), channel(2, { status: 3 }), channel(3), channel(4, { status: 3 })],
    { monitoredIds: [1, 2] });
  const calls = [];
  const service = createChannelHealth(f.rt, { ...f, now: () => HEALTH_NOW, probe: async (_, id) => { calls.push(id); return OK; } });
  const ctx = service.context("own");
  await service.tick();
  assert.deepEqual(calls, [1]);
  assert.deepEqual(await service.submit(ctx, ctx.channels.get(3)), { reasonCode: "CHANNEL_NOT_MONITORED" });
  const key = `ch_health:${ctx.sourceId.toString("hex").slice(0, 22)}`;
  const [opened] = await f.alertRepository.listAlertStates(key);
  assert.equal(opened.event_code, "channelAutoDisabled:channel:2");
  assert.equal(opened.active, true);
  f.rt.store.settings.channelHealthEnabled = false;
  await f.store.setMonitored(ctx.sourceId, [1, 4]);
  service.wake();
  await service.tick();
  assert.equal((await f.alertRepository.listAlertStates(key))[0].active, false);
  assert.equal(f.notifications.length, 1, "停用定时探测时移出关闭旧告警，新增不发告警");
  assert.deepEqual(calls, [1]);
});

test("渠道移出清单后，等待中的失败复测不再发请求或告警", async (t) => {
  setupClock(t);
  const f = healthFixture();
  let calls = 0;
  const service = createChannelHealth(f.rt, { ...f, retryDelay: () => 25000, probe: async () => { calls++; return FAIL; } });
  const { sourceId } = service.context("own");
  const round = service.tick();
  await setImmediate();
  assert.equal(calls, 1);
  await f.store.setMonitored(sourceId, []);
  service.wake();
  t.mock.timers.tick(25000);
  await round;
  await service.tick();
  assert.equal(calls, 1);
  assert.equal(f.notifications.length, 0);
  assert.equal((await f.store.jobAttempts(sourceId, 1, 0, HEALTH_NOW)).length, 1);
});

test("全部自定义模型下线时定时扫描不会改测默认模型", async () => {
  const entry = channel(1, { testModel: MODEL });
  const f = healthFixture([entry]);
  let calls = 0;
  const service = createChannelHealth(f.rt, { ...f, probe: async () => { calls++; return OK; } });
  const ctx = service.context("own");
  await f.store.updateConfig(ctx.sourceId, 1, { testModels: ["removed-model"] });
  await service.tick();
  assert.equal(calls, 0);
  assert.deepEqual(await f.store.records(ctx.sourceId, 1, 0, null), []);
  assert.deepEqual(await service.submit(ctx, entry), { reasonCode: "MODEL_CONFIG_ERROR" });
});

test("暂停或换模型后取消已经排队的定时复测", async (t) => {
  setupClock(t);
  for (const patch of [{ autoEnabled: false }, { testModels: ["replacement-mini"] }]) {
    const f = healthFixture([channel(1, { models: [MODEL, "replacement-mini"] })]);
    const calls = [];
    const service = createChannelHealth(f.rt, { ...f, retryDelay: () => 20000, probe: async (_, id, { model }) => {
      calls.push(model);
      return FAIL;
    } });
    const { sourceId } = service.context("own");
    const round = service.tick();
    await setImmediate();
    assert.deepEqual(calls, [MODEL]);
    await f.store.updateConfig(sourceId, 1, patch);
    t.mock.timers.tick(20000);
    await round;
    assert.deepEqual(calls, [MODEL]);
    assert.equal(f.notifications.length, 0);
  }
});

test("告警全投递失败不占冷却，部分成功才记录通知时间", async () => {
  const f = healthFixture([channel(1, { status: 3 })]);
  f.rt.store.channels.push({ id: "other-notice" });
  let now = HEALTH_NOW, deliveries = 0, succeed = false;
  const service = createChannelHealth(f.rt, { ...f, now: () => now, notify: async (channels) => {
    deliveries++;
    return channels.map(({ id }, i) => ({ id, ok: succeed && i === 1 }));
  } });
  const { sourceId } = service.context("own");
  const alert = async () => (await f.alertRepository.listAlertStates(`ch_health:${sourceId.toString("hex").slice(0, 22)}`))[0];
  await service.tick();
  assert.equal((await alert()).active, true);
  assert.equal((await alert()).last_notified_at, null);
  now += 60000;
  succeed = true;
  await service.tick();
  assert.equal(deliveries, 2);
  assert.equal((await alert()).first_seen_at, HEALTH_NOW);
  assert.equal((await alert()).last_notified_at, now);
  const lastSent = now;
  now += 60000;
  await service.tick();
  assert.equal(deliveries, 2, "部分送达成功后进入冷却");
  now += 24 * 3600000;
  succeed = false;
  await service.tick();
  assert.equal(deliveries, 3);
  assert.equal((await alert()).last_notified_at, lastSent, "后续全失败仍保留上次成功投递时间");
});

test("聚合推送脱敏并截断渠道名和上游名，保留渠道编号与正文行结构", async () => {
  const f = healthFixture([
    channel(1, { status: 3, name: "渠道一 sk-fixture_123\n\t后缀" }),
    channel(2, { status: 3, name: "Bearer fake.probe!value\u0007\n" + "长".repeat(50) }),
    channel(3, { status: 3, name: "" }),
  ]);
  const up = f.stations.get("up");
  up.accessToken = "fixture-station!value";
  up.name = "供应商\nAuthorization: Bearer upstream.fake!value\n" + up.accessToken + " " + "名".repeat(55);
  await createChannelHealth(f.rt, { ...f, now: () => HEALTH_NOW }).tick();
  assert.equal(f.notifications.length, 1);
  const body = f.notifications[0][2];
  assert.doesNotMatch(body, /sk-|Bearer|fake!value|fixture-station|fake\.probe|\u0007/);
  const [upstream, channels, signature] = body.split("\n");
  assert.match(upstream, /^上游：供应商 .*\[已隐藏\]/);
  assert.ok(Array.from(upstream.slice("上游：".length)).length <= 40);
  assert.match(channels, /^影响渠道：渠道一 \[已隐藏\] 后缀\(#1\)、\[已隐藏\] 长+\(#2\)、#3（共 3 个）$/);
  assert.ok(signature);
  assert.equal(body.split("\n").length, 3);
});
