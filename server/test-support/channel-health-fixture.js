import { channelHealthSourceId, CHANNEL_HEALTH_RETENTION_MS, CHANNEL_HEALTH_RECORD_LIMIT } from "../channel-health-store.js";
import { channelHealthModelState } from "../../lib/channel-health.js";

export const HEALTH_NOW = Date.UTC(2026, 10, 1, 0, 0);
export const MODEL = "gpt-4o-mini";
export const OK = { success: true, latencyMs: 250, reasonCode: null };
export const FAIL = { success: false, latencyMs: null, reasonCode: "NO_USABLE_KEY" };
export const channel = (id, attrs) => ({ id, name: `渠道 ${id}`, status: 1, models: [MODEL], ...attrs });

export function memoryChannelHealthStore(sourceId, monitoredIds = []) {
  const saved = new Map(), attempts = new Map(), actions = new Map();
  const defaults = { monitored: false, autoEnabled: true, testModels: null, state: {} };
  function collection(target, source) {
    const key = source.toString("hex");
    if (!target.has(key)) target.set(key, new Map());
    return target.get(key);
  }
  const attemptKey = (a) => JSON.stringify([a.channelId, a.triggerKind, a.slotMs, a.model, a.attemptNo]);
  const compareModels = (a, b) => Buffer.compare(Buffer.from(a.model), Buffer.from(b.model));
  const ordered = (a, b) => b.slotMs - a.slotMs || b.triggerKind - a.triggerKind || compareModels(b, a) || b.attemptNo - a.attemptNo;
  const actionOrder = (a, b) => b.createdAtMs - a.createdAtMs || b.id.localeCompare(a.id);
  const copyAction = (row) => ({ ...structuredClone(row), sourceId: Buffer.from(row.sourceId) });
  if (sourceId) for (const id of monitoredIds) collection(saved, sourceId).set(id, { ...defaults, monitored: true });
  return {
    async createAction(row) {
      if (actions.has(row.id)) throw new Error("duplicate action");
      actions.set(row.id, copyAction(row));
    },
    async updateAction(id, { status, items, updatedAtMs }) {
      Object.assign(actions.get(id), { status, items: structuredClone(items), updatedAtMs });
    },
    async getAction(source, id) {
      const row = actions.get(id);
      return row?.sourceId.equals(source) ? copyAction(row) : null;
    },
    async listActions(source, { limit = CHANNEL_HEALTH_RECORD_LIMIT, cursor = null } = {}) {
      return [...actions.values()].filter((row) => row.sourceId.equals(source) && (!cursor || actionOrder(row, cursor) > 0))
        .sort(actionOrder).slice(0, limit).map(copyAction);
    },
    async listRecentActionsForOwnership(source) {
      return [...actions.values()].filter((row) => row.sourceId.equals(source) && row.status !== "failed")
        .sort(actionOrder).map(copyAction);
    },
    async listPendingActions(source) {
      return [...actions.values()].filter((row) => row.sourceId.equals(source) && row.status === "pending")
        .sort(actionOrder).map(copyAction);
    },
    async deleteActionsByStation(id) {
      for (const [key, row] of actions) if (row.stationId === id) actions.delete(key);
    },
    async states(source, id) {
      return structuredClone(new Map([...collection(saved, source)].filter(([key]) => id == null || key === id)));
    },
    async updateConfig(source, id, patch) {
      const configs = collection(saved, source);
      const prior = configs.get(id) || { ...defaults };
      const wasMonitored = prior.monitored;
      for (const [key, value] of Object.entries(patch)) if (value !== undefined) prior[key] = value;
      configs.set(id, prior);
      const { state, ...config } = prior;
      return { ...config, wasMonitored };
    },
    async setMonitored(source, ids) {
      const configs = collection(saved, source), selected = new Set(ids);
      const removed = [...configs].filter(([id, config]) => config.monitored && !selected.has(id)).map(([id]) => id).sort((a, b) => a - b);
      for (const [id, config] of configs) config.monitored = selected.has(id);
      for (const id of ids) if (!configs.has(id)) configs.set(id, { ...defaults, monitored: true });
      return { monitoredIds: ids, removed };
    },
    async record(source, attempt, transition) {
      const rows = collection(attempts, source), configs = collection(saved, source), key = attemptKey(attempt);
      const config = configs.get(attempt.channelId) || defaults;
      if (rows.has(key)) return config.state;
      const next = { models: { ...config.state.models, [attempt.model]: transition(channelHealthModelState(config.state, attempt.model) ?? {}) } };
      configs.set(attempt.channelId, { ...config, state: next });
      rows.set(key, { ...attempt });
      return next;
    },
    async observations(source, ids, start, end) {
      return [...collection(attempts, source).values()].filter((a) => ids.includes(a.channelId) && a.slotMs >= start && a.slotMs < end);
    },
    async jobAttempts(source, channelId, triggerKind, slotMs) {
      return [...collection(attempts, source).values()]
        .filter((a) => a.channelId === channelId && a.triggerKind === triggerKind && a.slotMs === slotMs)
        .sort((a, b) => compareModels(a, b) || a.attemptNo - b.attemptNo);
    },
    async records(source, id, from, cursor, model = null) {
      return [...collection(attempts, source).values()].filter((a) =>
        a.channelId === id && a.slotMs >= from && (model == null || a.model === model) && (!cursor || ordered(a, cursor) > 0))
        .sort(ordered).slice(0, CHANNEL_HEALTH_RECORD_LIMIT + 1);
    },
    async cleanup(now) {
      for (const rows of attempts.values()) for (const [key, row] of rows) if (row.slotMs < now - CHANNEL_HEALTH_RETENTION_MS) rows.delete(key);
    },
  };
}

export function healthFixture(channels = [channel(1)], { monitoredIds = channels.map(({ id }) => id) } = {}) {
  const own = { id: "own", isOwn: true, type: "newapi", baseUrl: "https://own.test" };
  const upstream = { id: "up", type: "newapi", name: "已核验上游", baseUrl: "https://up.test",
    verifiedIdentity: { provider: "newapi", baseUrl: "https://up.test", accountId: "17" } };
  const catalogue = { verified: true, stale: false, syncedAt: HEALTH_NOW - 1000, ownSource: { stationId: own.id, namespaceKey: "one" }, channels };
  const stations = new Map([[own.id, own], [upstream.id, upstream]]);
  const rt = {
    store: {
      get: (id) => stations.get(id), list: () => [...stations.values()],
      settings: { channelHealthEnabled: true },
      channels: [{ id: "notice" }], rules: { renotifyHours: 24 },
    },
    channelOnboarding: {
      getSourceCatalogue: () => catalogue,
      getMonitorLinks: () => catalogue.channels.map(({ id }) => ({ ownStationId: own.id, channelId: id, stationId: upstream.id })),
      getRuleSource: () => ({ status: "confirmed" }),
    },
  };
  const alerts = new Map(), notifications = [];
  const alertRepository = {
    listAlertStates: async (namespace) => [...(alerts.get(namespace)?.values() || [])],
    setAlertState: async (namespace, event_code, next) => {
      if (!alerts.has(namespace)) alerts.set(namespace, new Map());
      alerts.get(namespace).set(event_code, { event_code, active: next.active, first_seen_at: next.firstSeenAt, last_notified_at: next.lastNotifiedAt });
    },
  };
  const store = memoryChannelHealthStore(channelHealthSourceId(own.id, catalogue.ownSource.namespaceKey), monitoredIds);
  const notify = async (...args) => {
    notifications.push(args);
    return args[0].map(({ id }) => ({ id, ok: true }));
  };
  const actionProviders = { readChannel: async (_, id) => catalogue.channels.find((channel) => channel.id === id) ?? null };
  return { rt, catalogue, stations, store, notifications, alertRepository, notify, actionProviders };
}
