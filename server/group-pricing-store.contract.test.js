import assert from "node:assert/strict";
import test from "node:test";
import { GroupPricingStore, MemoryGroupPricingStore } from "./group-pricing-store.js";
import { defineGroupPricingStoreContract } from "./test-support/group-pricing-store-contract.js";

defineGroupPricingStoreContract("内存", () => new MemoryGroupPricingStore());

test("渠道分组说明使用 MySQL 8.0.17 可执行的参数化 upsert，空值读为空说明", async () => {
  const calls = [];
  const row = { station_id: "own", own_namespace_key: "account", group_name: "Gold", saved_description: null,
    created_by_console: 1, created_at_ms: 1, updated_at_ms: 2 };
  const store = new GroupPricingStore({ async query(sql, params) {
    calls.push({ sql, params });
    return sql.startsWith("INSERT") ? [{}] : [[row]];
  } });
  const metadata = await store.upsertChannelGroupMeta({ stationId: "own", namespaceKey: "account", groupName: "Gold",
    savedDescription: "保存说明", createdByConsole: false, updatedAtMs: 2 });
  assert.match(calls[0].sql, /VALUES \(\?, \?, \?, \?, \?, \?, \?\)\s+ON DUPLICATE KEY UPDATE saved_description = \?, created_by_console = GREATEST\(created_by_console, \?\), updated_at_ms = \?/);
  assert.deepEqual(calls[0].params, ["own", "account", "Gold", "保存说明", 0, 2, 2, "保存说明", 0, 2]);
  assert.deepEqual([metadata.savedDescription, metadata.createdByConsole], ["", true]);
});
