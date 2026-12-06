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

test("MySQL 删除按主键传参，按原分组名取回最大删除记录编号", async () => {
  const calls = [];
  const store = new GroupPricingStore({ async query(sql, params) {
    calls.push({ sql, params });
    if (sql.startsWith("SELECT id")) return [[{ id: "9" }]];
    if (sql.startsWith("SELECT channel_group FROM")) return [[{ channel_group: "Gold" }]];
    return [[{ channel_group: "Gold", id: "3" }, { channel_group: "gold", id: "7" }]];
  } });
  await store.deleteChannelGroupMeta("own", "account", "Gold");
  assert.match(calls[0].sql, /WHERE station_id = \? AND own_namespace_key = \? AND group_name = \?$/);
  assert.deepEqual(calls[0].params, ["own", "account", "Gold"]);
  assert.deepEqual(await store.latestConfirmedDeleteRevisionIds("own", "account"), new Map([["Gold", 3], ["gold", 7]]));
  assert.match(calls[1].sql, /MAX\(id\).*\s.*\s.*JSON_CONTAINS\(changes_json, \?\)/);
  assert.deepEqual(calls[1].params, ["own", "account", '[{"target":"channel_group_delete_ratio","applied":true}]']);
  assert.equal(await store.latestGroupRevisionId("own", "account", "Gold"), 9);
  assert.match(calls[2].sql, /channel_group = \? ORDER BY id DESC LIMIT 1$/);
  assert.deepEqual(calls[2].params, ["own", "account", "Gold"]);
  assert.deepEqual(await store.unsettledDeletedChannelGroups("own", "account"), new Set(["Gold"]));
  assert.match(calls[3].sql, /GROUP BY channel_group\s+HAVING MAX\(CASE WHEN kind = 'delete_channel_group' AND status IN \(\?\) THEN id ELSE 0 END\) >/);
  assert.deepEqual(calls[3].params, ["own", "account", ["pending", "unverified", "partial"],
    '[{"target":"channel_group_delete_ratio","applied":true}]', '[{"target":"channel_group_create","applied":true}]']);
});

for (const auditFails of [true, false]) {
  test(`MySQL 本地删除与审计共用事务，插入失败时还原说明（${auditFails}）`, async () => {
    const operations = [], auditError = new Error("audit insert failed");
    let savedDescription = "备用", stagedDescription;
    const conn = {
      async beginTransaction() { operations.push("begin"); stagedDescription = savedDescription; },
      async query(sql, params) {
        if (sql.startsWith("DELETE")) {
          operations.push("delete");
          assert.deepEqual(params, ["own", "account", "Gold"]);
          stagedDescription = null;
          return [{}];
        }
        operations.push("audit");
        assert.match(sql, /^INSERT INTO group_pricing_revisions/);
        assert.deepEqual(params.slice(0, 5), ["own", "account", "Gold", "system", "delete_channel_group"]);
        if (auditFails) throw auditError;
        return [{ insertId: 7 }];
      },
      async commit() { operations.push("commit"); savedDescription = stagedDescription; },
      async rollback() { operations.push("rollback"); stagedDescription = savedDescription; },
      release() { operations.push("release"); },
    };
    const store = new GroupPricingStore({ getConnection: async () => conn });
    const result = store.deleteChannelGroupMetaWithAudit({ stationId: "own", namespaceKey: "account", channelGroup: "Gold", actor: "system",
      kind: "delete_channel_group", status: "applied", sellRate: 1, sellRateConfigured: false, summary: "清理本地说明",
      before: { savedDescription }, target: { savedDescription: null }, changes: [{ target: "channel_group_delete_meta", applied: true }], createdAtMs: 1234 });
    if (auditFails) await assert.rejects(result, auditError);
    else assert.equal((await result).id, 7);
    assert.deepEqual(operations, ["begin", "delete", "audit", auditFails ? "rollback" : "commit", "release"]);
    assert.equal(savedDescription, auditFails ? "备用" : null);
  });
}

test("MySQL 事务回退出错时保留最初的插入错误并销毁连接", async () => {
  const operations = [], auditError = new Error("audit insert failed");
  const conn = {
    async beginTransaction() { operations.push("begin"); },
    async query(sql) {
      if (sql.startsWith("DELETE")) return [{}];
      operations.push("audit");
      throw auditError;
    },
    async rollback() { operations.push("rollback"); throw new Error("rollback failed"); },
    destroy() { operations.push("destroy"); },
    release() { operations.push("release"); },
  };
  const store = new GroupPricingStore({ getConnection: async () => conn });
  await assert.rejects(store.deleteChannelGroupMetaWithAudit({ stationId: "own", namespaceKey: "account", channelGroup: "Gold" }),
    error => error === auditError);
  assert.deepEqual(operations, ["begin", "audit", "rollback", "destroy"]);
});

test("内存 Store 写不了审计时保留本地说明", async () => {
  const store = new MemoryGroupPricingStore();
  const metadata = await store.upsertChannelGroupMeta({ stationId: "own", namespaceKey: "account", groupName: "Gold",
    savedDescription: "备用", updatedAtMs: 1234 });
  await assert.rejects(store.deleteChannelGroupMetaWithAudit({ stationId: "own", namespaceKey: "account", channelGroup: "Gold",
    summary: () => "无法保存的记录" }), { name: "DataCloneError" });
  assert.deepEqual(await store.getChannelGroupMeta("own", "account", "Gold"), metadata);
  assert.equal(await store.latestGroupRevisionId("own", "account", "Gold"), null);
});
