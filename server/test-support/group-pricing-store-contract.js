import assert from "node:assert/strict";
import test from "node:test";

export function defineGroupPricingStoreContract(name, createStore) {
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
}
