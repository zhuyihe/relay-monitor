const parseJson = (value) => typeof value === "string" ? JSON.parse(value) : value;
const unresolved = ["pending", "unverified"];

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

  async deleteStation(stationId) {
    await this.pool.query("DELETE FROM group_pricing_revisions WHERE station_id = ?", [stationId]);
  }
}

export class MemoryGroupPricingStore {
  #rows = new Map();
  #nextId = 1;

  async createRevision(data) {
    const revision = { ...initialRevision(data), id: this.#nextId++ };
    this.#rows.set(revision.id, structuredClone(revision));
    return structuredClone(revision);
  }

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

  async deleteStation(stationId) {
    for (const [id, row] of this.#rows) if (row.stationId === stationId) this.#rows.delete(id);
  }
}

export const groupPricingStoreOf = (rt) => rt._groupPricingStore ||= new GroupPricingStore(rt.pool);

export async function forgetGroupPricing(rt, stationId) {
  if (!rt?.pool && !rt?._groupPricingStore) return;
  const clear = () => groupPricingStoreOf(rt).deleteStation(stationId);
  return rt.store?.withStationLocks ? rt.store.withStationLocks([stationId], clear) : clear();
}
