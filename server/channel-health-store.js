import { createHash } from "node:crypto";
import { CHANNEL_HEALTH_DAY_MS, CHANNEL_HEALTH_TRIGGER, channelHealthModelState } from "../lib/channel-health.js";

export function channelHealthSourceId(ownStationId, namespace) {
  return createHash("sha256").update(JSON.stringify([ownStationId, namespace])).digest();
}

export const CHANNEL_HEALTH_RECORD_LIMIT = 32;
export const CHANNEL_HEALTH_RETENTION_MS = 14 * CHANNEL_HEALTH_DAY_MS;
const EXPIRY_BATCH_SIZE = 2000;
const EXPIRY_BATCHES = 5;

const asJson = (value) => (typeof value === "string" ? JSON.parse(value) : value) ?? null;
const stateOf = (row) => ({
  monitored: row.monitored === 1,
  autoEnabled: row.auto_enabled !== 0,
  testModels: asJson(row.test_models),
  state: asJson(row.state_json) ?? {},
});

const attemptOf = (row) => ({
  channelId: row.channel_id,
  triggerKind: row.trigger_kind,
  slotMs: Number(row.slot_ms),
  attemptNo: row.attempt_no,
  observedAtMs: Number(row.observed_at_ms),
  model: row.model,
  outcome: row.outcome,
  latencyMs: row.latency_ms,
  reasonCode: row.reason_code,
  reasonDetail: row.reason_detail ?? null,
});

const actionOf = (row) => ({
  id: row.id, sourceId: row.source_id, stationId: row.station_id, ownNamespaceKey: row.own_namespace_key,
  action: row.action, actor: row.actor, sourceActionId: row.source_action_id, status: row.status,
  items: asJson(row.items_json), createdAtMs: Number(row.created_at_ms), updatedAtMs: Number(row.updated_at_ms),
});

export class ChannelHealthStore {
  constructor(pool) {
    this.pool = pool;
  }

  async createAction(row) {
    await this.pool.query(
      `INSERT INTO channel_health_actions
       (id, source_id, station_id, own_namespace_key, action, actor, source_action_id, status, items_json, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [row.id, row.sourceId, row.stationId, row.ownNamespaceKey, row.action, row.actor, row.sourceActionId,
        row.status, JSON.stringify(row.items), row.createdAtMs, row.updatedAtMs],
    );
  }

  async updateAction(id, { status, items, updatedAtMs }) {
    await this.pool.query("UPDATE channel_health_actions SET status = ?, items_json = ?, updated_at_ms = ? WHERE id = ?",
      [status, JSON.stringify(items), updatedAtMs, id]);
  }

  async getAction(sourceId, id) {
    const [[row]] = await this.pool.query("SELECT * FROM channel_health_actions WHERE source_id = ? AND id = ?", [sourceId, id]);
    return row ? actionOf(row) : null;
  }

  async listActions(sourceId, { limit = CHANNEL_HEALTH_RECORD_LIMIT, cursor = null } = {}) {
    const [rows] = await this.pool.query(
      `SELECT * FROM channel_health_actions WHERE source_id = ?
       ${cursor ? "AND (created_at_ms, id) < (?, ?)" : ""} ORDER BY created_at_ms DESC, id DESC LIMIT ?`,
      [sourceId, ...(cursor ? [cursor.createdAtMs, cursor.id] : []), limit],
    );
    return rows.map(actionOf);
  }

  async listPendingActions(sourceId) {
    const [rows] = await this.pool.query(
      `SELECT * FROM channel_health_actions WHERE source_id = ? AND status = 'pending'
       ORDER BY created_at_ms DESC, id DESC`, [sourceId],
    );
    return rows.map(actionOf);
  }

  // shortcut: 按单实例中低频处置量全量读取非失败动作以保老摘流归属不丢，积累到数千条且查询变慢时再拆渠道最新状态表
  async listRecentActionsForOwnership(sourceId) {
    const [rows] = await this.pool.query(
      `SELECT * FROM channel_health_actions WHERE source_id = ? AND status <> 'failed'
       ORDER BY created_at_ms DESC, id DESC`, [sourceId],
    );
    return rows.map(actionOf);
  }

  async deleteActionsByStation(stationId, conn = this.pool) {
    await conn.query("DELETE FROM channel_health_actions WHERE station_id = ?", [stationId]);
  }

  async states(sourceId, channelId) {
    const [rows] = channelId == null
      ? await this.pool.query("SELECT * FROM channel_health_state WHERE source_id = ?", [sourceId])
      : await this.pool.query("SELECT * FROM channel_health_state WHERE source_id = ? AND channel_id = ?", [sourceId, channelId]);
    return new Map(rows.map((row) => [row.channel_id, stateOf(row)]));
  }

  async updateConfig(sourceId, channelId, { autoEnabled, testModels, monitored }) {
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query(
        `INSERT INTO channel_health_state (source_id, channel_id) VALUES (?, ?)
         ON DUPLICATE KEY UPDATE channel_id = VALUES(channel_id)`, [sourceId, channelId]
      );
      const [[previous]] = await conn.query(
        "SELECT monitored FROM channel_health_state WHERE source_id = ? AND channel_id = ? FOR UPDATE",
        [sourceId, channelId]
      );
      await conn.query(
        `UPDATE channel_health_state SET auto_enabled = COALESCE(?, auto_enabled),
         test_models = IF(?, ?, test_models), monitored = COALESCE(?, monitored)
         WHERE source_id = ? AND channel_id = ?`,
        [autoEnabled ?? null, testModels !== undefined, testModels == null ? null : JSON.stringify(testModels),
          monitored ?? null, sourceId, channelId]
      );
      const [[row]] = await conn.query(
        "SELECT auto_enabled, test_models, monitored FROM channel_health_state WHERE source_id = ? AND channel_id = ?",
        [sourceId, channelId]
      );
      const { state, ...config } = stateOf(row);
      await conn.commit();
      return { ...config, wasMonitored: previous.monitored === 1 };
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
  }

  async setMonitored(sourceId, channelIds) {
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      const [rows] = await conn.query(
        "SELECT channel_id, monitored FROM channel_health_state WHERE source_id = ? ORDER BY channel_id FOR UPDATE",
        [sourceId]
      );
      const selected = new Set(channelIds);
      const previous = new Set(rows.filter(({ monitored }) => monitored === 1).map(({ channel_id }) => channel_id));
      const removed = [...previous].filter((id) => !selected.has(id));
      const added = channelIds.filter((id) => !previous.has(id)).sort((a, b) => a - b);
      if (removed.length) {
        await conn.query(
          "UPDATE channel_health_state SET monitored = 0 WHERE source_id = ? AND channel_id IN (?)",
          [sourceId, removed]
        );
      }
      if (added.length) {
        await conn.query(
          "INSERT INTO channel_health_state (source_id, channel_id, monitored) VALUES ? ON DUPLICATE KEY UPDATE monitored = 1",
          [added.map((id) => [sourceId, id, 1])]
        );
      }
      await conn.commit();
      return { monitoredIds: channelIds, removed };
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
  }

  // 状态行是同渠道写入的锁。只在读最新状态、插入本次尝试和更新状态期间持有。
  async record(sourceId, attempt, transition) {
    const { channelId, triggerKind, slotMs, attemptNo, observedAtMs, model, outcome, latencyMs, reasonCode, reasonDetail = null } = attempt;
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query(
        `INSERT INTO channel_health_state (source_id, channel_id) VALUES (?, ?)
         ON DUPLICATE KEY UPDATE channel_id = VALUES(channel_id)`, [sourceId, channelId]
      );
      const [rows] = await conn.query(
        "SELECT state_json FROM channel_health_state WHERE source_id = ? AND channel_id = ? FOR UPDATE", [sourceId, channelId]
      );
      const prior = asJson(rows[0].state_json) ?? {};
      const [existing] = await conn.query(
        "SELECT attempt_no FROM channel_health_attempts WHERE source_id = ? AND channel_id = ? AND trigger_kind = ? AND slot_ms = ? AND model = ? AND attempt_no = ?",
        [sourceId, channelId, triggerKind, slotMs, model, attemptNo]
      );
      if (existing.length) {
        await conn.commit();
        return prior;
      }
      await conn.query(
        `INSERT INTO channel_health_attempts
         (source_id, channel_id, trigger_kind, slot_ms, attempt_no, observed_at_ms, model, outcome, latency_ms, reason_code, reason_detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [sourceId, channelId, triggerKind, slotMs, attemptNo, observedAtMs, model, outcome, latencyMs, reasonCode, reasonDetail]
      );
      const next = { models: { ...prior.models, [model]: transition(channelHealthModelState(prior, model) ?? {}) } };
      await conn.query("UPDATE channel_health_state SET state_json = ? WHERE source_id = ? AND channel_id = ?",
        [JSON.stringify(next), sourceId, channelId]);
      await conn.commit();
      return next;
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
  }

  async observations(sourceId, channelIds, startMs, endMs) {
    if (!channelIds.length) return [];
    const [rows] = await this.pool.query(
      `SELECT channel_id, trigger_kind, slot_ms, attempt_no, observed_at_ms, model, outcome, latency_ms, reason_code, reason_detail
       FROM channel_health_attempts WHERE source_id = ? AND channel_id IN (?) AND trigger_kind IN (0, 1) AND slot_ms >= ? AND slot_ms < ?`,
      [sourceId, channelIds, startMs, endMs]
    );
    return rows.map(attemptOf);
  }

  async jobAttempts(sourceId, channelId, triggerKind, slotMs) {
    const [rows] = await this.pool.query(
      `SELECT * FROM channel_health_attempts WHERE source_id = ? AND channel_id = ? AND trigger_kind = ? AND slot_ms = ?
       ORDER BY model, attempt_no`,
      [sourceId, channelId, triggerKind, slotMs]
    );
    return rows.map(attemptOf);
  }

  async records(sourceId, channelId, fromMs, cursor, model = null) {
    const limit = CHANNEL_HEALTH_RECORD_LIMIT;
    const lists = await Promise.all(Object.values(CHANNEL_HEALTH_TRIGGER).map(async (kind) => {
      const values = [sourceId, channelId, kind, fromMs];
      const filters = [];
      if (model != null) {
        filters.push("AND model = ?");
        values.push(model);
      }
      if (cursor) {
        filters.push(kind > cursor.triggerKind ? "AND slot_ms < ?" : "AND slot_ms <= ?");
        values.push(cursor.slotMs);
        if (kind === cursor.triggerKind) {
          filters.push("AND (slot_ms < ? OR (model, attempt_no) < (?, ?))");
          values.push(cursor.slotMs, cursor.model, cursor.attemptNo);
        }
      }
      const [rows] = await this.pool.query(
        `SELECT * FROM channel_health_attempts WHERE source_id = ? AND channel_id = ? AND trigger_kind = ? AND slot_ms >= ?
         ${filters.join(" ")} ORDER BY slot_ms DESC, model DESC, attempt_no DESC LIMIT ${limit + 1}`, values
      );
      return rows.map(attemptOf);
    }));
    return lists.flat().sort((a, b) => b.slotMs - a.slotMs || b.triggerKind - a.triggerKind)
      .slice(0, limit + 1);
  }

  async cleanup(now) {
    let count = 0;
    for (let i = 0; i < EXPIRY_BATCHES; i++) {
      const [result] = await this.pool.query(
        `DELETE FROM channel_health_attempts WHERE slot_ms < ? ORDER BY slot_ms LIMIT ${EXPIRY_BATCH_SIZE}`, [now - CHANNEL_HEALTH_RETENTION_MS]
      );
      count += result.affectedRows;
      if (result.affectedRows < EXPIRY_BATCH_SIZE) break;
    }
    return count;
  }
}
