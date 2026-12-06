const parseJson = (value) => typeof value === "string" ? JSON.parse(value) : value;
const unresolved = ["pending", "unverified"];
const unsettledDeletes = [...unresolved, "partial"];
const deleteRatioTarget = "channel_group_delete_ratio";
const createRatioTarget = "channel_group_create";
const appliedChange = target => JSON.stringify([{ target, applied: true }]);
const isConfirmed = (row, target) => row.status === "applied" || row.changes.some(change => change.target === target && change.applied === true);

const revisionFromRow = (row) => row ? {
  id: Number(row.id), stationId: row.station_id, namespaceKey: row.own_namespace_key,
  channelGroup: row.channel_group, actor: row.actor, kind: row.kind,
  sourceRevisionId: row.source_revision_id == null ? null : Number(row.source_revision_id),
  sellRate: Number(row.sell_rate), sellRateConfigured: !!row.sell_rate_configured,
  floorCny: row.floor_cny == null ? null : Number(row.floor_cny), summary: row.summary,
  before: parseJson(row.before_json), target: parseJson(row.target_json), after: parseJson(row.after_json),
  changes: parseJson(row.changes_json), status: row.status, errorMessage: row.error_message,
  createdAtMs: Number(row.created_at_ms), updatedAtMs: Number(row.updated_at_ms),
} : null;

const initialRevision = (data) => ({ channelGroup: null, sourceRevisionId: null, floorCny: null, after: null, errorMessage: null,
  updatedAtMs: data.createdAtMs, status: "pending", ...data });

const assignmentFromRow = (row) => row ? {
  id: Number(row.id), stationId: row.station_id, namespaceKey: row.own_namespace_key, userId: Number(row.user_id),
  username: row.username, actor: row.actor, fromGroup: row.from_group, toGroup: row.to_group, observedGroup: row.observed_group,
  pricingRevisionId: row.pricing_revision_id == null ? null : Number(row.pricing_revision_id), note: row.note,
  previewHash: row.preview_hash,
  status: row.status, resultCode: row.result_code, createdAtMs: Number(row.created_at_ms), updatedAtMs: Number(row.updated_at_ms),
} : null;

const initialAssignment = (data) => ({ pricingRevisionId: null, previewHash: null, note: null, ...data, observedGroup: null,
  status: "pending", resultCode: null, updatedAtMs: data.createdAtMs });

const channelGroupMetaFromRow = (row) => row ? {
  stationId: row.station_id, namespaceKey: row.own_namespace_key, groupName: row.group_name,
  savedDescription: row.saved_description ?? "", createdByConsole: !!row.created_by_console,
  createdAtMs: Number(row.created_at_ms), updatedAtMs: Number(row.updated_at_ms),
} : null;

export class GroupPricingStore {
  constructor(pool) { this.pool = pool; }

  async createRevision(data) {
    const row = initialRevision(data);
    const [result] = await this.pool.query(`INSERT INTO group_pricing_revisions (
      station_id, own_namespace_key, channel_group, actor, kind, source_revision_id, sell_rate, sell_rate_configured,
      floor_cny, summary, before_json, target_json, after_json, changes_json, status, error_message, created_at_ms, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
      row.stationId, row.namespaceKey, row.channelGroup, row.actor, row.kind, row.sourceRevisionId, row.sellRate, Number(row.sellRateConfigured),
      row.floorCny, row.summary, JSON.stringify(row.before), JSON.stringify(row.target), row.after == null ? null : JSON.stringify(row.after),
      JSON.stringify(row.changes), row.status, row.errorMessage, row.createdAtMs, row.updatedAtMs,
    ]);
    return { ...row, id: Number(result.insertId) };
  }

  async updateRevision(id, { after, changes, status, errorMessage, updatedAtMs }) {
    await this.pool.query(`UPDATE group_pricing_revisions SET after_json = ?, changes_json = ?, status = ?, error_message = ?, updated_at_ms = ?
      WHERE id = ?`, [after == null ? null : JSON.stringify(after), JSON.stringify(changes), status, errorMessage, updatedAtMs, id]);
    return this.getRevision(id);
  }

  async getRevision(id) {
    const [[row]] = await this.pool.query("SELECT * FROM group_pricing_revisions WHERE id = ?", [id]);
    return revisionFromRow(row);
  }

  async listRevisions({ stationId, namespaceKey, channelGroup, limit = 20, beforeId }) {
    const filters = ["station_id = ?", "own_namespace_key = ?"], values = [stationId, namespaceKey];
    if (channelGroup != null) { filters.push("channel_group = ?"); values.push(channelGroup); }
    if (beforeId != null) { filters.push("id < ?"); values.push(beforeId); }
    const [rows] = await this.pool.query(`SELECT * FROM group_pricing_revisions WHERE ${filters.join(" AND ")} ORDER BY id DESC LIMIT ?`, [...values, limit]);
    return rows.map(revisionFromRow);
  }

  async latestPendingRevision(stationId, namespaceKey) {
    const [[row]] = await this.pool.query(`SELECT * FROM group_pricing_revisions WHERE station_id = ? AND own_namespace_key = ?
      AND status IN (?) ORDER BY id DESC LIMIT 1`, [stationId, namespaceKey, unresolved]);
    return revisionFromRow(row);
  }

  async latestGroupRevisionId(stationId, namespaceKey, groupName) {
    const [[row]] = await this.pool.query(`SELECT id FROM group_pricing_revisions
      WHERE station_id = ? AND own_namespace_key = ? AND channel_group = ? ORDER BY id DESC LIMIT 1`, [stationId, namespaceKey, groupName]);
    return row ? Number(row.id) : null;
  }

  async unsettledDeletedChannelGroups(stationId, namespaceKey) {
    const [rows] = await this.pool.query(`SELECT channel_group FROM group_pricing_revisions
      WHERE station_id = ? AND own_namespace_key = ? AND channel_group IS NOT NULL
      AND kind IN ('delete_channel_group', 'create_channel_group')
      GROUP BY channel_group
      HAVING MAX(CASE WHEN kind = 'delete_channel_group' AND status IN (?) THEN id ELSE 0 END) >
        MAX(CASE WHEN (kind = 'delete_channel_group' AND (status = 'applied' OR JSON_CONTAINS(changes_json, ?)))
          OR (kind = 'create_channel_group' AND (status = 'applied' OR JSON_CONTAINS(changes_json, ?))) THEN id ELSE 0 END)`,
    [stationId, namespaceKey, unsettledDeletes, appliedChange(deleteRatioTarget), appliedChange(createRatioTarget)]);
    return new Set(rows.map(row => row.channel_group));
  }

  async latestConfirmedDeleteRevisionIds(stationId, namespaceKey) {
    const [rows] = await this.pool.query(`SELECT channel_group, MAX(id) AS id FROM group_pricing_revisions
      WHERE station_id = ? AND own_namespace_key = ? AND kind = 'delete_channel_group'
      AND (status = 'applied' OR JSON_CONTAINS(changes_json, ?))
      GROUP BY channel_group`, [stationId, namespaceKey, appliedChange(deleteRatioTarget)]);
    return new Map(rows.map(row => [row.channel_group, Number(row.id)]));
  }

  async upsertChannelGroupMeta({ stationId, namespaceKey, groupName, savedDescription, createdByConsole = false, updatedAtMs }) {
    const created = Number(createdByConsole);
    await this.pool.query(`INSERT INTO group_pricing_channel_groups (
      station_id, own_namespace_key, group_name, saved_description, created_by_console, created_at_ms, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE saved_description = ?, created_by_console = GREATEST(created_by_console, ?), updated_at_ms = ?`,
    [stationId, namespaceKey, groupName, savedDescription, created, updatedAtMs, updatedAtMs, savedDescription, created, updatedAtMs]);
    return this.getChannelGroupMeta(stationId, namespaceKey, groupName);
  }

  async listChannelGroupMeta(stationId, namespaceKey) {
    const [rows] = await this.pool.query(`SELECT * FROM group_pricing_channel_groups
      WHERE station_id = ? AND own_namespace_key = ?`, [stationId, namespaceKey]);
    return rows.map(channelGroupMetaFromRow);
  }

  async getChannelGroupMeta(stationId, namespaceKey, groupName) {
    const [[row]] = await this.pool.query(`SELECT * FROM group_pricing_channel_groups
      WHERE station_id = ? AND own_namespace_key = ? AND group_name = ?`, [stationId, namespaceKey, groupName]);
    return channelGroupMetaFromRow(row);
  }

  async deleteChannelGroupMeta(stationId, namespaceKey, groupName) {
    await this.pool.query(`DELETE FROM group_pricing_channel_groups
      WHERE station_id = ? AND own_namespace_key = ? AND group_name = ?`, [stationId, namespaceKey, groupName]);
  }

  async deleteChannelGroupMetaWithAudit(data) {
    const conn = await this.pool.getConnection();
    let broken = false;
    try {
      await conn.beginTransaction();
      const store = new GroupPricingStore(conn);
      await store.deleteChannelGroupMeta(data.stationId, data.namespaceKey, data.channelGroup);
      const revision = await store.createRevision(data);
      await conn.commit();
      return revision;
    } catch (error) {
      await conn.rollback().catch(() => { broken = true; });
      if (broken && typeof conn.destroy === "function") conn.destroy();
      throw error;
    } finally {
      if (!broken) conn.release();
    }
  }

  async createAssignment(data) {
    const row = initialAssignment(data);
    const [result] = await this.pool.query(`INSERT INTO group_pricing_user_assignments (
      station_id, own_namespace_key, user_id, username, actor, from_group, to_group, observed_group,
      pricing_revision_id, preview_hash, note, status, result_code, created_at_ms, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
      row.stationId, row.namespaceKey, row.userId, row.username, row.actor, row.fromGroup, row.toGroup, row.observedGroup,
      row.pricingRevisionId, row.previewHash, row.note, row.status, row.resultCode, row.createdAtMs, row.updatedAtMs,
    ]);
    return { ...row, id: Number(result.insertId) };
  }

  async getAssignment(id) {
    const [[row]] = await this.pool.query("SELECT * FROM group_pricing_user_assignments WHERE id = ?", [id]);
    return assignmentFromRow(row);
  }

  async updateAssignment(id, { observedGroup, status, resultCode, updatedAtMs }) {
    await this.pool.query(`UPDATE group_pricing_user_assignments SET observed_group = ?, status = ?, result_code = ?, updated_at_ms = ?
      WHERE id = ?`, [observedGroup, status, resultCode, updatedAtMs, id]);
  }

  async listAssignments({ stationId, namespaceKey, limit = 20, beforeId }) {
    const cursor = beforeId == null ? [] : [beforeId];
    const [rows] = await this.pool.query(`SELECT * FROM group_pricing_user_assignments
      WHERE station_id = ? AND own_namespace_key = ?${cursor.length ? " AND id < ?" : ""}
      ORDER BY id DESC LIMIT ?`, [stationId, namespaceKey, ...cursor, limit]);
    return rows.map(assignmentFromRow);
  }

  async latestPendingAssignment(stationId, namespaceKey, userId) {
    // 每个状态单独按索引读取一行，外层最多比较两行。
    const sql = `SELECT * FROM group_pricing_user_assignments
      WHERE station_id = ? AND own_namespace_key = ? AND user_id = ? AND status = ? AND observed_group IS NULL
      ORDER BY id DESC LIMIT 1`;
    const [rows] = await this.pool.query(`(${sql}) UNION ALL (${sql})`, unresolved.flatMap(status => [stationId, namespaceKey, userId, status]));
    return assignmentFromRow(rows.reduce((latest, row) => latest == null || Number(row.id) > Number(latest.id) ? row : latest, null));
  }

  async deleteStation(stationId) {
    await this.pool.query("DELETE FROM group_pricing_revisions WHERE station_id = ?", [stationId]);
    await this.pool.query("DELETE FROM group_pricing_user_assignments WHERE station_id = ?", [stationId]);
    await this.pool.query("DELETE FROM group_pricing_channel_groups WHERE station_id = ?", [stationId]);
  }
}

export class MemoryGroupPricingStore {
  #rows = new Map();
  #nextId = 1;
  #assignments = new Map();
  #nextAssignmentId = 1;
  #channelGroupMeta = new Map();

  #insertRevision(data) {
    const revision = { ...initialRevision(data), id: this.#nextId++ };
    this.#rows.set(revision.id, structuredClone(revision));
    return structuredClone(revision);
  }

  async createRevision(data) { return this.#insertRevision(data); }

  async updateRevision(id, { after, changes, status, errorMessage, updatedAtMs }) {
    const row = this.#rows.get(id);
    if (!row) return null;
    Object.assign(row, structuredClone({ after, changes, status, errorMessage, updatedAtMs }));
    return structuredClone(row);
  }

  async getRevision(id) { return structuredClone(this.#rows.get(id) ?? null); }

  async listRevisions({ stationId, namespaceKey, channelGroup, limit = 20, beforeId }) {
    return structuredClone([...this.#rows.values()].reverse().filter(row => row.stationId === stationId && row.namespaceKey === namespaceKey &&
      (channelGroup == null || row.channelGroup === channelGroup) && (beforeId == null || row.id < beforeId)).slice(0, limit));
  }

  async latestPendingRevision(stationId, namespaceKey) {
    return structuredClone([...this.#rows.values()].reverse().find(row => row.stationId === stationId && row.namespaceKey === namespaceKey &&
      unresolved.includes(row.status)) ?? null);
  }

  async latestGroupRevisionId(stationId, namespaceKey, groupName) {
    return [...this.#rows.values()].reverse().find(row => row.stationId === stationId && row.namespaceKey === namespaceKey &&
      row.channelGroup === groupName)?.id ?? null;
  }

  async unsettledDeletedChannelGroups(stationId, namespaceKey) {
    const groups = new Set();
    for (const row of this.#rows.values()) {
      if (row.stationId !== stationId || row.namespaceKey !== namespaceKey || row.channelGroup == null) continue;
      if (row.kind === "delete_channel_group") {
        if (isConfirmed(row, deleteRatioTarget)) groups.delete(row.channelGroup);
        else if (unsettledDeletes.includes(row.status)) groups.add(row.channelGroup);
      } else if (row.kind === "create_channel_group" && isConfirmed(row, createRatioTarget)) {
        groups.delete(row.channelGroup);
      }
    }
    return groups;
  }

  async latestConfirmedDeleteRevisionIds(stationId, namespaceKey) {
    const ids = new Map();
    for (const row of this.#rows.values()) {
      if (row.stationId === stationId && row.namespaceKey === namespaceKey && row.kind === "delete_channel_group" &&
        isConfirmed(row, deleteRatioTarget)) {
        ids.set(row.channelGroup, row.id);
      }
    }
    return ids;
  }

  async upsertChannelGroupMeta({ stationId, namespaceKey, groupName, savedDescription, createdByConsole = false, updatedAtMs }) {
    const key = JSON.stringify([stationId, namespaceKey, groupName]);
    const previous = this.#channelGroupMeta.get(key);
    const row = { stationId, namespaceKey, groupName, savedDescription, createdByConsole: previous?.createdByConsole === true || createdByConsole,
      createdAtMs: previous?.createdAtMs ?? updatedAtMs, updatedAtMs };
    this.#channelGroupMeta.set(key, row);
    return { ...row };
  }

  async listChannelGroupMeta(stationId, namespaceKey) {
    return structuredClone([...this.#channelGroupMeta.values()].filter(row => row.stationId === stationId && row.namespaceKey === namespaceKey));
  }

  async getChannelGroupMeta(stationId, namespaceKey, groupName) {
    return structuredClone(this.#channelGroupMeta.get(JSON.stringify([stationId, namespaceKey, groupName])) ?? null);
  }

  async deleteChannelGroupMeta(stationId, namespaceKey, groupName) {
    this.#channelGroupMeta.delete(JSON.stringify([stationId, namespaceKey, groupName]));
  }

  async deleteChannelGroupMetaWithAudit(data) {
    const revision = this.#insertRevision(data);
    this.#channelGroupMeta.delete(JSON.stringify([data.stationId, data.namespaceKey, data.channelGroup]));
    return revision;
  }

  async createAssignment(data) {
    if (data.previewHash != null && this.#assignments.values().some(row => row.stationId === data.stationId &&
      row.namespaceKey === data.namespaceKey && row.previewHash === data.previewHash)) {
      throw Object.assign(new Error("Assignment preview already used"), { code: "ER_DUP_ENTRY" });
    }
    const row = { ...initialAssignment(data), id: this.#nextAssignmentId++ };
    this.#assignments.set(row.id, structuredClone(row));
    return structuredClone(row);
  }

  async getAssignment(id) {
    return structuredClone(this.#assignments.get(id) ?? null);
  }

  async updateAssignment(id, { observedGroup, status, resultCode, updatedAtMs }) {
    Object.assign(this.#assignments.get(id), { observedGroup, status, resultCode, updatedAtMs });
  }

  async listAssignments({ stationId, namespaceKey, limit = 20, beforeId }) {
    return structuredClone([...this.#assignments.values()].reverse().filter(row => row.stationId === stationId && row.namespaceKey === namespaceKey &&
      (beforeId == null || row.id < beforeId)).slice(0, limit));
  }

  async latestPendingAssignment(stationId, namespaceKey, userId) {
    return structuredClone([...this.#assignments.values()].reverse().find(row => row.stationId === stationId && row.namespaceKey === namespaceKey &&
      row.userId === userId && row.observedGroup === null && unresolved.includes(row.status)) ?? null);
  }

  async deleteStation(stationId) {
    for (const [id, row] of this.#rows) if (row.stationId === stationId) this.#rows.delete(id);
    for (const [id, row] of this.#assignments) if (row.stationId === stationId) this.#assignments.delete(id);
    for (const [id, row] of this.#channelGroupMeta) if (row.stationId === stationId) this.#channelGroupMeta.delete(id);
  }
}

export const groupPricingStoreOf = (rt) => rt._groupPricingStore ||= new GroupPricingStore(rt.pool);

export async function forgetGroupPricing(rt, stationId) {
  if (!rt?.pool && !rt?._groupPricingStore) return;
  const clear = () => groupPricingStoreOf(rt).deleteStation(stationId);
  return rt.store?.withStationLocks ? rt.store.withStationLocks([stationId], clear) : clear();
}
