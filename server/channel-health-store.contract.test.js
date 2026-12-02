import assert from "node:assert/strict";
import test from "node:test";
import { ChannelHealthStore, channelHealthSourceId, CHANNEL_HEALTH_RETENTION_MS } from "./channel-health-store.js";
import { defineChannelHealthStoreContract } from "./test-support/channel-health-store-contract.js";
import { memoryChannelHealthStore } from "./test-support/channel-health-fixture.js";

defineChannelHealthStoreContract("内存夹具", async () => memoryChannelHealthStore());

test("SQL 原子写入失败时回滚并释放，成功时先写尝试再写状态", async () => {
  const log = [];
  let fail = false;
  const conn = {
    beginTransaction: async () => log.push("begin"),
    commit: async () => log.push("commit"),
    rollback: async () => log.push("rollback"),
    release: () => log.push("release"),
    query: async (sql, params) => {
      if (sql.startsWith("INSERT INTO channel_health_state")) log.push("ensure state");
      else if (sql.includes("FOR UPDATE")) { log.push("lock state"); return [[{ state_json: '{"models":{"mini":{"preserved":1},"large":{"latencyMs":350}}}' }]]; }
      else if (sql.startsWith("SELECT attempt_no")) {
        log.push("check unique attempt");
        assert.deepEqual(params.slice(-3), [123, "mini", 2]);
        return [[]];
      }
      else if (sql.startsWith("INSERT INTO channel_health_attempts")) { log.push("attempt"); assert.equal(params.at(-1), "NO_USABLE_KEY"); }
      else if (sql.startsWith("UPDATE channel_health_state")) {
        log.push("state");
        assert.deepEqual(JSON.parse(params[0]), { models: { mini: { preserved: 1, fault: true }, large: { latencyMs: 350 } } });
        if (fail) throw new Error("SQL write failed");
      } else assert.fail(sql);
      return [{}];
    },
  };
  const store = new ChannelHealthStore({ getConnection: async () => conn });
  const source = channelHealthSourceId("own", "verified");
  const attempt = { channelId: 1, triggerKind: 0, slotMs: 123, attemptNo: 2, observedAtMs: 124, model: "mini",
    outcome: 3, latencyMs: null, reasonCode: "NO_USABLE_KEY" };
  const save = () => store.record(source, attempt, (prior) => ({ ...prior, fault: true }));
  await save();
  const expected = ["begin", "ensure state", "lock state", "check unique attempt", "attempt", "state"];
  assert.deepEqual(log.splice(0), [...expected, "commit", "release"]);
  fail = true;
  await assert.rejects(save(), /SQL write failed/);
  assert.deepEqual(log, [...expected, "rollback", "release"]);
});

test("SQL 保留 14 天，每次最多五批、每批 2,000 行，空了立即停止", async () => {
  const sqlCalls = [];
  let remaining = 10001;
  const store = new ChannelHealthStore({ query: async (sql, params) => {
    sqlCalls.push([sql, params]);
    const affectedRows = Math.min(2000, remaining);
    remaining -= affectedRows;
    return [{ affectedRows }];
  } });
  const now = Date.UTC(2026, 10, 1);
  assert.equal(await store.cleanup(now), 10000);
  assert.equal(sqlCalls.length, 5);
  assert.equal(await store.cleanup(now), 1);
  assert.equal(sqlCalls.length, 6);
  for (const [sql, params] of sqlCalls) {
    assert.match(sql, /WHERE slot_ms < \? ORDER BY slot_ms LIMIT 2000$/);
    assert.deepEqual(params, [now - CHANNEL_HEALTH_RETENTION_MS]);
  }
});
