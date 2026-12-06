import assert from "node:assert/strict";
import test from "node:test";
import { ChannelHealthStore, channelHealthSourceId, CHANNEL_HEALTH_RETENTION_MS } from "./channel-health-store.js";
import { defineChannelHealthStoreContract } from "./test-support/channel-health-store-contract.js";
import { memoryChannelHealthStore } from "./test-support/channel-health-fixture.js";

defineChannelHealthStoreContract("内存夹具", async () => memoryChannelHealthStore());

test("操作存储按同来源和稳定游标分页，清理按站点执行", async () => {
  const calls = [], sourceId = channelHealthSourceId("own", "verified");
  const store = new ChannelHealthStore({ query: async (sql, values) => {
    calls.push([sql, values]);
    return [[]];
  } });
  const cursor = { createdAtMs: 1234, id: "00000000-0000-0000-0000-000000000001" };
  assert.deepEqual(await store.listActions(sourceId, { cursor, limit: 33 }), []);
  assert.match(calls[0][0], /WHERE source_id = \?\s+AND \(created_at_ms, id\) < \(\?, \?\) ORDER BY created_at_ms DESC, id DESC LIMIT \?/);
  assert.deepEqual(calls[0][1], [sourceId, cursor.createdAtMs, cursor.id, 33]);
  assert.deepEqual(await store.listPendingActions(sourceId), []);
  assert.match(calls[1][0], /WHERE source_id = \? AND status = 'pending'\s+ORDER BY created_at_ms DESC, id DESC$/);
  assert.deepEqual(calls[1][1], [sourceId]);
  await store.deleteActionsByStation("own");
  assert.deepEqual(calls[2], ["DELETE FROM channel_health_actions WHERE station_id = ?", ["own"]]);
});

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
      else if (sql.startsWith("INSERT INTO channel_health_attempts")) { log.push("attempt"); assert.deepEqual(params.slice(-2), ["NO_USABLE_KEY", "上游无可用 Key"]); }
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
    outcome: 3, latencyMs: null, reasonCode: "NO_USABLE_KEY", reasonDetail: "上游无可用 Key" };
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

test("SQL 时间范围批量读取定时和手动观测，所有记录读取保留摘要", async () => {
  const calls = [], source = channelHealthSourceId("own", "one");
  const store = new ChannelHealthStore({ query: async (sql, values) => {
    calls.push({ sql, values });
    return [[{ channel_id: 1, trigger_kind: 1, slot_ms: 100, attempt_no: 2, observed_at_ms: 120,
      model: "mini", outcome: 3, latency_ms: null, reason_code: "UPSTREAM_AUTH_FAILED", reason_detail: "401 [已脱敏]" }]];
  } });
  for (const rows of [await store.observations(source, [1, 2], 0, 200),
    await store.jobAttempts(source, 1, 1, 100), await store.records(source, 1, 0, null)]) {
    assert.equal(rows[0].reasonDetail, "401 [已脱敏]");
  }
  assert.match(calls[0].sql, /channel_id IN \(\?\).*trigger_kind IN \(0, 1\).*slot_ms >= \?.*slot_ms < \?/);
  assert.deepEqual(calls[0].values, [source, [1, 2], 0, 200]);
  assert.deepEqual(await store.observations(source, [], 0, 200), []);
});

test("SQL 更换监测清单只写监测列，插入失败时回滚清除操作", async () => {
  const source = channelHealthSourceId("own", "one"), calls = [];
  let fail = false;
  const conn = {
    beginTransaction: async () => calls.push("begin"),
    commit: async () => calls.push("commit"),
    rollback: async () => calls.push("rollback"),
    release: () => calls.push("release"),
    query: async (sql, params) => {
      if (sql.startsWith("SELECT")) {
        assert.match(sql, /ORDER BY channel_id FOR UPDATE$/);
        assert.deepEqual(params, [source]);
        calls.push("lock");
        return [[{ channel_id: 1, monitored: 1 }, { channel_id: 4, monitored: 0 }]];
      }
      if (sql.startsWith("UPDATE")) {
        assert.equal(sql, "UPDATE channel_health_state SET monitored = 0 WHERE source_id = ? AND channel_id IN (?)");
        assert.deepEqual(params, [source, [1]]);
        calls.push("clear");
      } else {
        assert.match(sql, /\(source_id, channel_id, monitored\) VALUES \? ON DUPLICATE KEY UPDATE monitored = 1$/);
        assert.deepEqual(params, [[[source, 3, 1], [source, 7, 1]]]);
        calls.push("select");
        if (fail) throw new Error("SQL write failed");
      }
    },
  };
  const store = new ChannelHealthStore({ getConnection: async () => conn });
  assert.deepEqual(await store.setMonitored(source, [7, 3]), { monitoredIds: [7, 3], removed: [1] });
  assert.deepEqual(calls.splice(0), ["begin", "lock", "clear", "select", "commit", "release"]);
  fail = true;
  await assert.rejects(store.setMonitored(source, [3, 7]), /SQL write failed/);
  assert.deepEqual(calls, ["begin", "lock", "clear", "select", "rollback", "release"]);
});

test("单渠道配置从持锁的事务读取移出前状态，提交后返回", async () => {
  const source = channelHealthSourceId("own", "one"), calls = [];
  const conn = {
    beginTransaction: async () => calls.push("begin"),
    commit: async () => calls.push("commit"),
    rollback: async () => assert.fail("unexpected rollback"),
    release: () => calls.push("release"),
    query: async (sql, params) => {
      if (sql.startsWith("INSERT")) {
        assert.deepEqual(params, [source, 7]);
        calls.push("ensure");
      } else if (sql.endsWith("FOR UPDATE")) {
        assert.deepEqual(params, [source, 7]);
        calls.push("lock prior");
        return [[{ monitored: 1 }]];
      } else if (sql.startsWith("UPDATE")) {
        assert.deepEqual(params, [null, false, null, false, source, 7]);
        calls.push("write");
      } else {
        calls.push("read changed");
        return [[{ monitored: 0, auto_enabled: 0, test_models: ["kept-mini"] }]];
      }
    },
  };
  const store = new ChannelHealthStore({ getConnection: async () => conn });
  assert.deepEqual(await store.updateConfig(source, 7, { monitored: false }),
    { monitored: false, autoEnabled: false, testModels: ["kept-mini"], wasMonitored: true });
  assert.deepEqual(calls, ["begin", "ensure", "lock prior", "write", "read changed", "commit", "release"]);
});
