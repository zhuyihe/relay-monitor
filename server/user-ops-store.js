// 用户运营的存储，按站点分开：
//   user_balance_points：每个用户的余额快照（站点、用户 id、时刻、美元）。变了才写，没变每天补一条；留 14 天（7 天窗口 + 余量）
//   user_usage_hours：每个用户按小时的用量（站点、用户名、小时起点、quota、请求数）。每 10 分钟读最近 3 小时、按小时覆盖写；回补 60 天；留 65 天
//   user_ops_progress：每个站点一行：回补读到哪儿了、快照和用量最近一次读成的时刻、上一条用户提醒推出去的时刻（30 分钟内新触发的合成一条）
//   user_ops_alert：每个用户提醒到哪一级了、什么时候提醒的、上次的余额、第一次判成快用完的时刻（要持续 30 分钟才推；重启以后接着算）
//   user_ops_directory / user_ops_key_selection：同步的用户目录 / 运营配置的重点用户名单
// 内存实现（server/test-support/user-ops-memory-store.js）和这个跑同一组契约用例。
const PROGRESS_FIELDS = Object.freeze({
  backfillCursorMs: "backfill_cursor_ms", backfillTargetMs: "backfill_target_ms", backfillStartedMs: "backfill_started_ms",
  usageSyncedMs: "usage_synced_ms", balanceSyncedMs: "balance_synced_ms", alertPushedMs: "alert_pushed_ms",
});
const num = (value) => (value == null ? null : Number(value));
const parseJsonColumn = (value) => typeof value === "string" ? JSON.parse(value) : value;
const progressFromRow = (row) => (row ? Object.fromEntries([["stationId", row.station_id], ...Object.entries(PROGRESS_FIELDS).map(([field, column]) => [field, num(row[column])])]) : null);
const CHUNK = 2000;
export const DEFAULT_USER_SELECTION = Object.freeze({ mode: "auto", userIds: Object.freeze([]), revision: 0 });
const selectionFromRow = (row) => row ? { mode: row.mode, userIds: parseJsonColumn(row.user_ids), revision: Number(row.revision) } : DEFAULT_USER_SELECTION;

export class UserOpsStore {
  constructor(pool) { this.pool = pool; }

  async getDirectory(stationId) {
    const [[row]] = await this.pool.query("SELECT synced_ms, users FROM user_ops_directory WHERE station_id = ?", [stationId]);
    return row ? { stationId, at: Number(row.synced_ms), users: parseJsonColumn(row.users) } : null;
  }

  async saveDirectory(stationId, users, at) {
    await this.pool.query(
      "INSERT INTO user_ops_directory (station_id, synced_ms, users) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE synced_ms = VALUES(synced_ms), users = VALUES(users)",
      [stationId, at, JSON.stringify(users)]);
  }

  async getSelection(stationId) {
    const [[row]] = await this.pool.query("SELECT mode, user_ids, revision FROM user_ops_key_selection WHERE station_id = ?", [stationId]);
    return selectionFromRow(row);
  }

  // 插入初始行同时锁定首次保存；校验失败时回滚，空站仍然没有配置行。
  async saveSelection(stationId, revision, change) {
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query(`INSERT INTO user_ops_key_selection (station_id, user_ids, revision) VALUES (?, JSON_ARRAY(), 0)
        ON DUPLICATE KEY UPDATE station_id = station_id`, [stationId]);
      const [[row]] = await conn.query("SELECT mode, user_ids, revision FROM user_ops_key_selection WHERE station_id = ? FOR UPDATE", [stationId]);
      const previous = selectionFromRow(row);
      const result = previous.revision === revision ? change(previous) : { code: "REVISION_CONFLICT" };
      if (result.code) {
        await conn.rollback();
        return result;
      }
      const { mode, userIds, removed, keepTimersFor } = result;
      const selection = { mode, userIds, revision: revision + 1 };
      await conn.query("UPDATE user_ops_key_selection SET mode = ?, user_ids = ?, revision = ? WHERE station_id = ?",
        [mode, JSON.stringify(userIds), selection.revision, stationId]);
      if (keepTimersFor) {
        const outside = keepTimersFor.length ? " AND user_id NOT IN (?)" : "";
        await conn.query(`UPDATE user_ops_alert SET soon_since_ms = NULL WHERE station_id = ? AND soon_since_ms IS NOT NULL${outside}`,
          outside ? [stationId, keepTimersFor] : [stationId]);
      } else if (removed.length) {
        await conn.query("UPDATE user_ops_alert SET soon_since_ms = NULL WHERE station_id = ? AND user_id IN (?) AND soon_since_ms IS NOT NULL", [stationId, removed]);
      }
      await conn.commit();
      return selection;
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
  }

  async upsertUsageHours(stationId, rows) {
    if (!rows.length) return 0;
    const insert = (executor, batch) => executor.query(
      "INSERT INTO user_usage_hours (station_id, username, hour_ms, quota, requests) VALUES ? ON DUPLICATE KEY UPDATE quota = VALUES(quota), requests = VALUES(requests)",
      [batch.map((row) => [stationId, String(row.username).slice(0, 128), Math.round(row.hourMs), Math.round(row.quota) || 0, Math.round(row.requests) || 0])]);
    if (rows.length <= CHUNK) {
      await insert(this.pool, rows);
      return rows.length;
    }
    // 采集截止时刻只在整批成功后更新，多条 INSERT 必须一起提交。
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      for (let offset = 0; offset < rows.length; offset += CHUNK) await insert(conn, rows.slice(offset, offset + CHUNK));
      await conn.commit();
      return rows.length;
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
  }

  // [fromMs, toMs) 里每个用户每小时的用量（只取算法要的三列）
  async listUsageHours(stationId, fromMs, toMs = Number.MAX_SAFE_INTEGER) {
    const [rows] = await this.pool.query("SELECT username, hour_ms, quota FROM user_usage_hours WHERE station_id = ? AND hour_ms >= ? AND hour_ms < ?", [stationId, fromMs, toMs]);
    return rows.map((row) => ({ username: row.username, hourMs: Number(row.hour_ms), quota: Number(row.quota) }));
  }

  // 一个用户的按小时用量（抽屉用）
  async listUserUsageHours(stationId, username, fromMs, toMs = Number.MAX_SAFE_INTEGER) {
    const [rows] = await this.pool.query("SELECT hour_ms, quota FROM user_usage_hours WHERE station_id = ? AND username = ? AND hour_ms >= ? AND hour_ms < ? ORDER BY hour_ms", [stationId, username, fromMs, toMs]);
    return rows.map((row) => ({ hourMs: Number(row.hour_ms), quota: Number(row.quota) }));
  }

  // 一个用户的余额快照（抽屉用），升序 [[t, 美元], …]
  async listUserBalancePoints(stationId, userId, sinceMs) {
    const [rows] = await this.pool.query("SELECT t, balance_usd FROM user_balance_points WHERE station_id = ? AND user_id = ? AND t >= ? ORDER BY t", [stationId, Number(userId), sinceMs]);
    return rows.map((row) => [Number(row.t), Number(row.balance_usd)]);
  }

  async addBalancePoints(stationId, rows) {
    for (let i = 0; i < rows.length; i += CHUNK) {
      const chunk = rows.slice(i, i + CHUNK);
      if (!chunk.length) continue;
      await this.pool.query("INSERT IGNORE INTO user_balance_points (station_id, user_id, t, balance_usd) VALUES ?", [chunk.map((row) => [stationId, Number(row.userId), Math.round(row.t), row.balanceUsd])]);
    }
  }

  // 每个用户最新的一条快照：Map(用户 id → { t, balanceUsd })
  async lastBalancePoints(stationId) {
    const [rows] = await this.pool.query(
      `SELECT p.user_id, p.t, p.balance_usd FROM user_balance_points p
         JOIN (SELECT user_id, MAX(t) AS t FROM user_balance_points WHERE station_id = ? GROUP BY user_id) m ON m.user_id = p.user_id AND m.t = p.t
        WHERE p.station_id = ?`, [stationId, stationId]);
    return new Map(rows.map((row) => [Number(row.user_id), { t: Number(row.t), balanceUsd: Number(row.balance_usd) }]));
  }

  // sinceMs 以后的快照：Map(用户 id → [[t, 美元], …] 升序)
  async listBalancePoints(stationId, sinceMs) {
    const [rows] = await this.pool.query("SELECT user_id, t, balance_usd FROM user_balance_points WHERE station_id = ? AND t >= ? ORDER BY user_id, t", [stationId, sinceMs]);
    const out = new Map();
    for (const row of rows) {
      const id = Number(row.user_id);
      if (!out.has(id)) out.set(id, []);
      out.get(id).push([Number(row.t), Number(row.balance_usd)]);
    }
    return out;
  }

  async getProgress(stationId) {
    const [rows] = await this.pool.query("SELECT * FROM user_ops_progress WHERE station_id = ?", [stationId]);
    return progressFromRow(rows[0]);
  }

  // 只更新给到的字段
  async saveProgress(stationId, patch, now = Date.now()) {
    const fields = Object.keys(PROGRESS_FIELDS).filter((field) => field in patch);
    const columns = fields.map((field) => PROGRESS_FIELDS[field]);
    const values = fields.map((field) => num(patch[field]));
    await this.pool.query(
      `INSERT INTO user_ops_progress (station_id, ${[...columns, "updated_at_ms"].join(", ")}) VALUES (?${", ?".repeat(columns.length + 1)})
       ON DUPLICATE KEY UPDATE ${[...columns, "updated_at_ms"].map((column) => `${column} = VALUES(${column})`).join(", ")}`,
      [stationId, ...values, now]);
    return this.getProgress(stationId);
  }

  async getAlertStates(stationId) {
    const [rows] = await this.pool.query("SELECT user_id, level, notified_at_ms, last_balance_usd, soon_since_ms FROM user_ops_alert WHERE station_id = ?", [stationId]);
    return new Map(rows.map((row) => [Number(row.user_id), { level: Number(row.level), notifiedAt: num(row.notified_at_ms), lastBalanceUsd: num(row.last_balance_usd), soonSince: num(row.soon_since_ms) }]));
  }

  async saveAlertState(stationId, userId, state, now = Date.now()) {
    await this.pool.query(
      `INSERT INTO user_ops_alert (station_id, user_id, level, notified_at_ms, last_balance_usd, soon_since_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE level = VALUES(level), notified_at_ms = VALUES(notified_at_ms), last_balance_usd = VALUES(last_balance_usd), soon_since_ms = VALUES(soon_since_ms), updated_at_ms = VALUES(updated_at_ms)`,
      [stationId, Number(userId), state.level, num(state.notifiedAt), num(state.lastBalanceUsd), num(state.soonSince), now]);
  }

  // 清早的数据，一批一批删；返回删了多少行
  async prune(stationId, { usageBeforeMs, balanceBeforeMs }, limit = 5000) {
    const [usage] = await this.pool.query("DELETE FROM user_usage_hours WHERE station_id = ? AND hour_ms < ? LIMIT ?", [stationId, usageBeforeMs, limit]);
    const [balance] = await this.pool.query("DELETE FROM user_balance_points WHERE station_id = ? AND t < ? LIMIT ?", [stationId, balanceBeforeMs, limit]);
    return { usage: usage.affectedRows ?? 0, balance: balance.affectedRows ?? 0 };
  }

  // 站点彻底删除、或者自营站点换了地址（同一个 id 读另一个站）：全清
  async deleteStation(stationId) {
    for (const table of ["user_balance_points", "user_usage_hours", "user_ops_progress", "user_ops_alert", "user_ops_directory", "user_ops_key_selection"]) {
      await this.pool.query(`DELETE FROM ${table} WHERE station_id = ?`, [stationId]);
    }
  }
}
