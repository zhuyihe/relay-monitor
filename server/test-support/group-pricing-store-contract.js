import assert from "node:assert/strict";
import test from "node:test";

export function defineGroupPricingStoreContract(name, createStore) {
  test(`${name} 渠道组说明隔离站点、账号和大小写，编辑保留创建标志，删站清理`, async () => {
    const store = await createStore();
    const stationId = "pricing-channel-meta", namespaceKey = "original", otherStation = `${stationId}-other`;
    const input = { stationId, namespaceKey, groupName: "Gold", savedDescription: "初始说明", createdByConsole: true, updatedAtMs: 1234 };
    try {
      assert.equal(await store.getChannelGroupMeta(stationId, namespaceKey, "Gold"), null);
      const first = await store.upsertChannelGroupMeta(input);
      assert.deepEqual(first, { ...input, createdAtMs: 1234 });
      const otherCase = await store.upsertChannelGroupMeta({ ...input, groupName: "gold", createdByConsole: false, savedDescription: "" });
      const swapped = await store.upsertChannelGroupMeta({ ...input, namespaceKey: "swapped" });
      const separate = await store.upsertChannelGroupMeta({ ...input, stationId: otherStation });
      const changed = await store.upsertChannelGroupMeta({ ...input, savedDescription: "编辑说明", createdByConsole: false, updatedAtMs: 1235 });
      assert.deepEqual(changed, { ...first, savedDescription: "编辑说明", updatedAtMs: 1235 });
      assert.deepEqual(await store.getChannelGroupMeta(stationId, namespaceKey, "Gold"), changed);
      assert.deepEqual(await store.getChannelGroupMeta(stationId, namespaceKey, "gold"), otherCase);
      const rows = await store.listChannelGroupMeta(stationId, namespaceKey);
      assert.deepEqual(new Map(rows.map(row => [row.groupName, row])), new Map([["Gold", changed], ["gold", otherCase]]));
      assert.deepEqual(await store.listChannelGroupMeta(stationId, "swapped"), [swapped]);
      await store.deleteChannelGroupMeta(stationId, namespaceKey, "Gold");
      await store.deleteChannelGroupMeta(stationId, namespaceKey, "Gold");
      assert.equal(await store.getChannelGroupMeta(stationId, namespaceKey, "Gold"), null);
      assert.deepEqual(await store.listChannelGroupMeta(stationId, namespaceKey), [otherCase]);
      assert.deepEqual(await store.listChannelGroupMeta(stationId, "swapped"), [swapped]);
      await store.deleteStation(stationId);
      assert.deepEqual(await store.listChannelGroupMeta(stationId, namespaceKey), []);
      assert.deepEqual(await store.listChannelGroupMeta(stationId, "swapped"), []);
      assert.deepEqual(await store.listChannelGroupMeta(otherStation, namespaceKey), [separate]);
    } finally {
      await store.deleteStation(stationId);
      await store.deleteStation(otherStation);
    }
  });

  test(`${name} 每组取最新已确认删除记录，按站点、账号和分组大小写区分`, async () => {
    const store = await createStore();
    const stationId = "pricing-delete-contract", namespaceKey = "original", otherStation = `${stationId}-other`;
    const input = { stationId, namespaceKey, channelGroup: "Gold", actor: "tester", kind: "delete_channel_group", sellRate: 1,
      sellRateConfigured: false, summary: "删除分组", before: {}, target: {}, changes: [], createdAtMs: 1234 };
    try {
      assert.equal(await store.latestGroupRevisionId(stationId, namespaceKey, "Gold"), null);
      assert.deepEqual(await store.latestConfirmedDeleteRevisionIds(stationId, namespaceKey), new Map());
      await store.createRevision({ ...input, status: "applied" });
      const ratio = { target: "channel_group_delete_ratio", applied: true };
      const partial = await store.createRevision({ ...input, status: "partial", changes: [ratio, { target: "channel_group_delete_visibility", applied: false }] });
      const localMeta = await store.upsertChannelGroupMeta({ stationId, namespaceKey, groupName: "gold", savedDescription: "备用", updatedAtMs: 1234 });
      const local = await store.deleteChannelGroupMetaWithAudit({ ...input, channelGroup: "gold", status: "applied",
        changes: [{ target: "channel_group_delete_meta", applied: true, beforeDescription: localMeta.savedDescription }] });
      assert.equal(await store.getChannelGroupMeta(stationId, namespaceKey, "gold"), null);
      assert.deepEqual(await store.getRevision(local.id), local);
      await store.createRevision({ ...input, status: "partial", changes: [{ ...ratio, applied: false }, { target: "channel_group_delete_visibility", applied: true }] });
      await store.createRevision({ ...input, kind: "apply", status: "applied" });
      const pending = await store.createRevision({ ...input, channelGroup: "pending", status: "pending" });
      const unverified = await store.createRevision({ ...input, channelGroup: "unverified", status: "unverified" });
      const newest = await store.createRevision({ ...input, kind: "create_channel_group", status: "applied" });
      await store.createRevision({ ...input, namespaceKey: "other", status: "partial" });
      await store.createRevision({ ...input, stationId: otherStation, status: "applied" });
      assert.deepEqual(await store.latestConfirmedDeleteRevisionIds(stationId, namespaceKey), new Map([["Gold", partial.id], ["gold", local.id]]));
      assert.equal(await store.latestGroupRevisionId(stationId, namespaceKey, "Gold"), newest.id);
      assert.equal(await store.latestGroupRevisionId(stationId, namespaceKey, "gold"), local.id);
      assert.deepEqual(await store.unsettledDeletedChannelGroups(stationId, namespaceKey), new Set([pending.channelGroup, unverified.channelGroup]));
    } finally {
      await store.deleteStation(stationId);
      await store.deleteStation(otherStation);
    }
  });

  test(`${name} 删除保护只受同组最新生命周期事件影响`, async () => {
    const store = await createStore();
    const stationId = "pricing-delete-lifecycle", namespaceKey = "original", channelGroup = "Gold";
    const input = { stationId, namespaceKey, channelGroup, actor: "tester", kind: "delete_channel_group", status: "partial",
      sellRate: 1, sellRateConfigured: false, summary: "分组记录", before: {}, target: {}, changes: [], createdAtMs: 1234 };
    const create = data => store.createRevision({ ...input, ...data });
    const unsettled = () => store.unsettledDeletedChannelGroups(stationId, namespaceKey);
    try {
      await create();
      for (const kind of ["apply", "channel_visibility", "rollback"]) await create({ kind, status: "applied" });
      for (const status of ["failed", "unchanged"]) await create({ status });
      await create({ namespaceKey: "other", status: "applied" });
      await create({ channelGroup: "gold", status: "applied" });
      assert.deepEqual(await unsettled(), new Set(["Gold"]));

      await create({ status: "applied" });
      assert.deepEqual(await unsettled(), new Set());
      await create();
      assert.deepEqual(await unsettled(), new Set(["Gold"]));
      await create({ changes: [{ target: "channel_group_delete_ratio", applied: true }] });
      assert.deepEqual(await unsettled(), new Set());

      await create();
      const creation = { kind: "create_channel_group", changes: [{ target: "channel_group_create", applied: false }] };
      await create(creation);
      assert.deepEqual(await unsettled(), new Set(["Gold"]));
      await create({ ...creation, changes: [{ target: "channel_group_create", applied: true }] });
      assert.deepEqual(await unsettled(), new Set());
    } finally {
      await store.deleteStation(stationId);
    }
  });

  test(`${name} 分组定价记录的来源隔离、分页、读回及彻底删除`, async () => {
    const store = await createStore();
    const input = { stationId: "pricing-contract", namespaceKey: "original", channelGroup: "Gold", actor: "tester", kind: "apply",
      sellRate: 1, sellRateConfigured: false, summary: "调价", before: { groupRatio: { Gold: 1 }, groupGroupRatio: {} },
      target: { groupRatio: { Gold: 2 }, groupGroupRatio: {} }, changes: [{ target: "public", applied: null }], createdAtMs: 1234 };
    const otherStation = "pricing-contract-other";
    try {
      const first = await store.createRevision(input);
      assert.deepEqual(await store.getRevision(first.id), first);
      assert.equal(first.status, "pending");
      const settled = await store.updateRevision(first.id, { after: first.target, changes: [{ target: "public", applied: true }],
        status: "applied", errorMessage: null, updatedAtMs: 1235 });
      assert.deepEqual(settled.after, first.target);
      assert.equal(settled.changes[0].applied, true);
      assert.equal(await store.latestPendingRevision(input.stationId, input.namespaceKey), null);
      const next = await store.createRevision({ ...input, channelGroup: "gold", kind: "rollback", sourceRevisionId: first.id,
        sellRate: 1.234567, sellRateConfigured: true, floorCny: 1.1 });
      assert.deepEqual(await store.getRevision(next.id), next);
      const batchChanges = ["Gold", "silver"].map(channelGroup => ({ target: "override", channelGroup, userGroup: "customer", applied: true }));
      const batch = await store.createRevision({ ...input, channelGroup: null, changes: batchChanges, status: "applied" });
      assert.deepEqual(await store.getRevision(batch.id), batch);
      const swapped = await store.createRevision({ ...input, namespaceKey: "swapped" });
      const other = await store.createRevision({ ...input, stationId: otherStation });
      const filter = { stationId: input.stationId, namespaceKey: input.namespaceKey };
      assert.deepEqual(await store.listRevisions(filter), [batch, next, settled]);
      assert.deepEqual(await store.listRevisions({ ...filter, limit: 1 }), [batch]);
      assert.deepEqual(await store.listRevisions({ ...filter, beforeId: batch.id }), [next, settled]);
      assert.deepEqual(await store.listRevisions({ ...filter, beforeId: next.id }), [settled]);
      assert.deepEqual(await store.listRevisions({ ...filter, channelGroup: "Gold" }), [settled]);
      assert.deepEqual(await store.latestPendingRevision(input.stationId, input.namespaceKey), next);
      await store.updateRevision(next.id, { after: null, changes: next.changes, status: "unverified", errorMessage: "读不到价格", updatedAtMs: 1236 });
      assert.equal((await store.latestPendingRevision(input.stationId, input.namespaceKey)).status, "unverified");
      await store.deleteStation(input.stationId);
      assert.equal(await store.getRevision(first.id), null);
      assert.equal(await store.getRevision(batch.id), null);
      assert.equal(await store.getRevision(swapped.id), null);
      assert.deepEqual(await store.getRevision(other.id), other);
    } finally {
      await store.deleteStation(input.stationId);
      await store.deleteStation(otherStation);
    }
  });

  test(`${name} 切组记录独立分页，未结按用户和来源查找，删站清除两类记录`, async () => {
    const store = await createStore();
    const stationId = "pricing-assignment-contract", namespaceKey = "a".repeat(64), otherNamespace = "b".repeat(64);
    const otherStation = `${stationId}-other`;
    const input = { stationId, namespaceKey, userId: 11, username: "alice", actor: "tester", fromGroup: "default", toGroup: "Gold", createdAtMs: 1234 };
    const filter = { stationId, namespaceKey };
    try {
      const previewHash = "f".repeat(64);
      const first = await store.createAssignment({ ...input, pricingRevisionId: 25, previewHash, note: "调整" });
      assert.deepEqual(await store.getAssignment(first.id), first);
      assert.deepEqual(await store.listAssignments(filter), [first]);
      assert.equal(first.status, "pending");
      assert.equal(first.observedGroup, null);
      assert.equal(first.resultCode, null);
      const missing = { observedGroup: null, status: "unverified", resultCode: "USER_ASSIGN_UNVERIFIED", updatedAtMs: 1235 };
      await store.updateAssignment(first.id, missing);
      assert.deepEqual(await store.latestPendingAssignment(stationId, namespaceKey, 11), { ...first, ...missing });
      const next = await store.createAssignment(input);
      const anotherUser = await store.createAssignment({ ...input, userId: 12 });
      const otherSource = await store.createAssignment({ ...input, namespaceKey: otherNamespace, previewHash });
      const separate = await store.createAssignment({ ...input, stationId: otherStation, previewHash });
      await assert.rejects(store.createAssignment({ ...input, userId: 12, previewHash }), { code: "ER_DUP_ENTRY" });
      assert.deepEqual(await store.latestPendingAssignment(stationId, namespaceKey, 11), next);
      await store.updateAssignment(next.id, { ...missing, observedGroup: "third" });
      assert.deepEqual(await store.latestPendingAssignment(stationId, namespaceKey, 11), { ...first, ...missing });
      const settled = { observedGroup: "Gold", status: "applied_post_error", resultCode: "USER_ASSIGN_APPLIED_POST_ERROR", updatedAtMs: 1236 };
      await store.updateAssignment(first.id, settled);
      assert.equal(await store.latestPendingAssignment(stationId, namespaceKey, 11), null);
      assert.deepEqual(await store.latestPendingAssignment(stationId, namespaceKey, 12), anotherUser);
      assert.deepEqual(await store.listAssignments({ ...filter, limit: 1 }), [anotherUser]);
      assert.deepEqual(await store.listAssignments({ ...filter, beforeId: anotherUser.id }), [{ ...next, ...missing, observedGroup: "third" }, { ...first, ...settled }]);
      const revision = await store.createRevision({ ...filter, actor: "tester", kind: "apply", sellRate: 1, sellRateConfigured: false,
        summary: "调价", before: {}, target: {}, changes: [], createdAtMs: 1234 });
      await store.deleteStation(stationId);
      assert.equal(await store.getRevision(revision.id), null);
      assert.equal(await store.getAssignment(first.id), null);
      assert.deepEqual(await store.listAssignments(filter), []);
      assert.deepEqual(await store.listAssignments({ ...filter, namespaceKey: otherSource.namespaceKey }), []);
      assert.deepEqual(await store.listAssignments({ ...filter, stationId: otherStation }), [separate]);
    } finally {
      await store.deleteStation(stationId);
      await store.deleteStation(otherStation);
    }
  });
}
