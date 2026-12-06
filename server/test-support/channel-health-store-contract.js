import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { channelHealthSourceId } from "../channel-health-store.js";
import { CHANNEL_HEALTH_DAY_MS as DAY, HEARTBEAT_STEP_MS as STEP } from "../../lib/channel-health.js";

export function defineChannelHealthStoreContract(name, create, cleanup = async () => {}) {
  test(`${name} 渠道操作合同：写入意图、逐项确认、分页、来源隔离和清站`, async (t) => {
    const store = await create(), stationId = randomUUID(), otherStationId = randomUUID();
    const ownNamespaceKey = "1".repeat(64), otherNamespaceKey = "2".repeat(64);
    const sourceId = channelHealthSourceId(stationId, ownNamespaceKey);
    const nextSource = channelHealthSourceId(stationId, otherNamespaceKey);
    const unrelated = channelHealthSourceId(otherStationId, ownNamespaceKey);
    t.after(() => cleanup([sourceId, nextSource, unrelated]));
    const row = { id: "00000000-0000-4000-8000-000000000001", stationId, ownNamespaceKey, sourceId,
      action: "drain", actor: "测试员", sourceActionId: null, status: "pending", createdAtMs: 1760000000000,
      updatedAtMs: 1760000000000, items: [{ channelId: 7, state: "sending", requiredModels: ["mini", "大模型"] }] };
    const second = { ...row, id: "00000000-0000-4000-8000-000000000002", status: "failed" };
    const next = { ...row, id: "00000000-0000-4000-8000-000000000003", ownNamespaceKey: otherNamespaceKey, sourceId: nextSource };
    const other = { ...row, id: "00000000-0000-4000-8000-000000000004", stationId: otherStationId, sourceId: unrelated };
    const earlier = { ...row, id: "00000000-0000-4000-8000-000000000005", createdAtMs: row.createdAtMs - 1 };
    for (const action of [row, second, next, other, earlier]) await store.createAction(action);
    await assert.rejects(store.createAction(row));
    assert.deepEqual(await store.getAction(sourceId, row.id), row);
    assert.equal(await store.getAction(unrelated, row.id), null);
    const [first] = await store.listActions(sourceId, { limit: 1 });
    assert.deepEqual(first, second);
    assert.deepEqual(await store.listActions(sourceId, { cursor: first }), [row, earlier]);
    assert.deepEqual(await store.listRecentActionsForOwnership(sourceId), [row, earlier]);
    assert.deepEqual(await store.listPendingActions(sourceId), [row, earlier]);
    const result = { status: "confirmed", items: [{ ...row.items[0], state: "confirmed" }], updatedAtMs: row.updatedAtMs + 1 };
    await store.updateAction(row.id, result);
    assert.deepEqual(await store.getAction(sourceId, row.id), { ...row, ...result });
    assert.deepEqual(await store.listPendingActions(sourceId), [earlier]);
    assert.deepEqual(await store.listPendingActions(nextSource), [next]);
    await store.deleteActionsByStation(stationId);
    assert.deepEqual(await store.listActions(sourceId), []);
    assert.deepEqual(await store.listActions(nextSource), []);
    assert.deepEqual(await store.listPendingActions(sourceId), []);
    assert.deepEqual(await store.listActions(unrelated), [other]);
  });

  test(`${name} 渠道健康 Store 合同：配置、原子尝试、去重、查询分页与来源隔离`, async (t) => {
    const store = await create();
    const station = randomUUID();
    const source = channelHealthSourceId(station, "verified-a");
    const other = channelHealthSourceId(station, "verified-b");
    t.after(() => cleanup([source, other]));
    const id = 7, now = Date.UTC(2026, 10, 1);
    const row = (slotMs, extra = {}) => ({
      channelId: id, triggerKind: 0, slotMs, observedAtMs: slotMs + 10, model: "gpt-4o-mini",
      attemptNo: 1, outcome: 1, latencyMs: 310, reasonCode: null, reasonDetail: null, ...extra,
    });
    assert.deepEqual(await store.updateConfig(source, id, { autoEnabled: false, testModels: ["override", "other"] }),
      { autoEnabled: false, testModels: ["override", "other"], monitored: false, wasMonitored: false });
    assert.deepEqual(await store.updateConfig(source, id, { testModels: null }), { autoEnabled: false, testModels: null, monitored: false, wasMonitored: false });
    const original = row(now - STEP, { outcome: 0, latencyMs: null, reasonCode: "NO_USABLE_KEY", reasonDetail: "无可用 Key" });
    const retry = row(now - STEP, { attemptNo: 2 });
    const sibling = row(now - STEP, { model: "GPT-4o-mini", latencyMs: 820 });
    await store.record(source, original, () => ({ reasonCode: "NO_USABLE_KEY" }));
    await store.record(source, sibling, () => ({ latencyMs: 820 }));
    await assert.rejects(store.record(source, retry, () => { throw new Error("abort transition"); }), /abort transition/);
    assert.deepEqual(await store.jobAttempts(source, id, 0, retry.slotMs), [sibling, original], "失败的状态写入回滚尝试");
    assert.deepEqual((await store.states(source, id)).get(id).state.models[original.model], { reasonCode: "NO_USABLE_KEY" });
    await store.record(source, retry, () => ({ reasonCode: null }));
    await store.record(source, retry, () => assert.fail("已保存的尝试应幂等"));
    assert.deepEqual(await store.jobAttempts(source, id, 0, retry.slotMs), [sibling, original, retry]);
    assert.deepEqual((await store.states(source, id)).get(id), { autoEnabled: false, testModels: null, monitored: false,
      state: { models: { [original.model]: { reasonCode: null }, [sibling.model]: { latencyMs: 820 } } } });
    assert.equal(source.byteLength, 32);
    assert.deepEqual(channelHealthSourceId(station, "verified-a"), source, "凭据不参与来源身份");
    assert.notDeepEqual(source, other);
    assert.equal((await store.states(other)).size, 0);
    assert.deepEqual(await store.jobAttempts(other, id, 0, retry.slotMs), []);
    for (const record of [row(now - 5 * DAY), row(now - 8 * DAY), row(retry.slotMs, { triggerKind: 1 })]) {
      await store.record(source, record, (state) => state);
    }

    const observations = await store.observations(source, [id], now - DAY, now);
    assert.equal(observations.length, 4);
    assert.equal(observations.filter(({ triggerKind }) => triggerKind === 0).length, 3);
    assert.equal(observations.find((a) => a.reasonCode === "NO_USABLE_KEY").reasonDetail, "无可用 Key");
    assert.deepEqual(await store.observations(other, [id], now - DAY, now), []);
    assert.deepEqual(await store.observations(source, [], now - DAY, now), []);
    assert.deepEqual((await store.records(source, id, now - 7 * DAY, null)).map((a) => [a.triggerKind, a.attemptNo]), [[1, 1], [0, 2], [0, 1], [0, 1], [0, 1]]);
    assert.deepEqual(await store.records(source, id, now - 7 * DAY, retry), [original, sibling, row(now - 5 * DAY)]);
    assert.deepEqual(await store.records(source, id, now - 7 * DAY, null, sibling.model), [sibling]);

    const { wasMonitored, ...before } = await store.updateConfig(source, id, { monitored: true, testModels: ["override"] });
    assert.equal(wasMonitored, false);
    assert.equal((await store.updateConfig(source, id, { monitored: true })).wasMonitored, true);
    assert.deepEqual(before, { monitored: true, autoEnabled: false, testModels: ["override"] });
    await store.setMonitored(other, [id]);
    assert.deepEqual(await store.setMonitored(source, [id + 1]), { monitoredIds: [id + 1], removed: [id] });
    const deselected = await store.states(source);
    assert.deepEqual(deselected.get(id), { ...before, monitored: false,
      state: { models: { [original.model]: { reasonCode: null }, [sibling.model]: { latencyMs: 820 } } } });
    assert.deepEqual(deselected.get(id + 1), { monitored: true, autoEnabled: true, testModels: null, state: {} });
    assert.equal((await store.states(other)).get(id).monitored, true);
    assert.deepEqual(await store.jobAttempts(source, id, 0, retry.slotMs), [sibling, original, retry]);
    assert.deepEqual(await store.setMonitored(source, []), { monitoredIds: [], removed: [id + 1] });
    assert.equal((await store.states(source)).get(id + 1).monitored, false);
  });
}
