import test from "node:test";
import assert from "node:assert/strict";
import { defineUserOpsStoreContract } from "./test-support/user-ops-store-contract.js";
import { MemoryUserOpsStore } from "./test-support/user-ops-memory-store.js";
import { UserOpsStore } from "./user-ops-store.js";

defineUserOpsStoreContract({ name: "memory", create: () => new MemoryUserOpsStore() });

test("MySQL 多批小时用量一起提交，后半批失败会回滚", async () => {
  const calls = [];
  let fail = true;
  const conn = {
    beginTransaction: async () => { calls.push("begin"); },
    query: async (sql, [rows]) => {
      assert.match(sql, /INSERT INTO user_usage_hours/);
      calls.push(rows.length);
      if (fail && rows.length === 1) throw new Error("第二条 INSERT 失败");
    },
    commit: async () => { calls.push("commit"); },
    rollback: async () => { calls.push("rollback"); },
    release: () => { calls.push("release"); },
  };
  const store = new UserOpsStore({ getConnection: async () => conn });
  const rows = Array.from({ length: 2001 }, (_, id) => ({ username: `u${id}`, hourMs: 0, quota: 500, requests: 1 }));
  await assert.rejects(store.upsertUsageHours("own", rows), /第二条 INSERT 失败/);
  assert.deepEqual(calls, ["begin", 2000, 1, "rollback", "release"]);
  calls.length = 0;
  fail = false;
  assert.equal(await store.upsertUsageHours("own", rows), rows.length);
  assert.deepEqual(calls, ["begin", 2000, 1, "commit", "release"]);
});

test("MySQL 目录和名单兼容字符串 JSON，损坏的 JSON 会报错", async () => {
  const directory = { synced_ms: "123", users: '[{"id":1,"username":"u"}]' };
  const selection = { mode: "manual", user_ids: "[1,2]", revision: "3" };
  const store = new UserOpsStore({ query: async (sql) => [[sql.includes("user_ops_directory") ? directory : selection]] });
  assert.deepEqual(await store.getDirectory("own"), { stationId: "own", at: 123, users: [{ id: 1, username: "u" }] });
  assert.deepEqual(await store.getSelection("own"), { mode: "manual", userIds: [1, 2], revision: 3 });
  directory.users = "[{";
  selection.user_ids = "[1,";
  await assert.rejects(() => store.getDirectory("own"), SyntaxError);
  await assert.rejects(() => store.getSelection("own"), SyntaxError);
});

test("MySQL 名单和提醒计时同一事务，写入出错会回滚", async () => {
  const calls = [];
  let fail = false;
  const conn = {
    beginTransaction: async () => { calls.push("begin"); },
    async query(sql, values) {
      calls.push([sql, values]);
      if (sql.includes("FOR UPDATE")) return [[{ mode: "manual", user_ids: "[1,2]", revision: 1 }]];
      if (fail && sql.startsWith("UPDATE user_ops_alert")) throw new Error("alert update failed");
      return [{}];
    },
    commit: async () => { calls.push("commit"); },
    rollback: async () => { calls.push("rollback"); },
    release: () => { calls.push("release"); },
  };
  const store = new UserOpsStore({ getConnection: async () => conn });
  const update = (revision) => store.saveSelection("own", revision, (previous) => {
    assert.deepEqual(previous, { mode: "manual", userIds: [1, 2], revision: 1 });
    return { mode: "manual", userIds: [2], removed: [1] };
  });
  assert.deepEqual(await update(1), { mode: "manual", userIds: [2], revision: 2 });
  assert.equal(calls[0], "begin");
  assert.match(calls[1][0], /INSERT INTO user_ops_key_selection/);
  assert.match(calls[2][0], /FOR UPDATE/);
  assert.deepEqual(calls[3][1], ["manual", "[2]", 2, "own"]);
  assert.match(calls[4][0], /UPDATE user_ops_alert SET soon_since_ms = NULL.*user_id IN/);
  assert.deepEqual(calls[4][1], ["own", [1]]);
  assert.deepEqual(calls.slice(5), ["commit", "release"]);

  calls.length = 0;
  assert.deepEqual(await update(0), { code: "REVISION_CONFLICT" });
  assert.deepEqual(calls.slice(3), ["rollback", "release"]);
  calls.length = 0;
  fail = true;
  await assert.rejects(update(1), /alert update failed/);
  assert.deepEqual(calls.slice(5), ["rollback", "release"]);
});
