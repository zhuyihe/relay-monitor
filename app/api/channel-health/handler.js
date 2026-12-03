import {
  CHANNEL_HEALTH_DAY_MS, CHANNEL_HEALTH_MAX_MODELS, CHANNEL_HEALTH_MODEL_MAX, CHANNEL_HEALTH_STATE_GROUPS, CHANNEL_HEALTH_STATES,
  HEARTBEAT_STEP_MS,
} from "../../../lib/channel-health.js";
import { CHANNEL_HEALTH_RECORD_LIMIT } from "../../../server/channel-health-store.js";
import {
  aggregateChannelHealth, channelHealthAvailability, channelHealthHeartbeat, channelHealthMonitoring, channelHealthSlots,
  channelSummary, confirmedChannelAttribution,
} from "../../../server/channel-health-view.js";

const PAGE_SIZE = 32;
const SUPPORTED_MODELS_LIMIT = 256;
const stationIdPattern = /^[A-Za-z0-9_-]{1,32}$/;
const channelIdPattern = /^[1-9][0-9]{0,9}$/;
const idOf = (value) => channelIdPattern.test(value) && Number(value) <= 2147483647 ? Number(value) : null;
const rankOf = (item) => CHANNEL_HEALTH_STATES.indexOf(item.healthState);
const modelName = (value) => typeof value === "string" && value.length > 0 && value.length <= CHANNEL_HEALTH_MODEL_MAX;
const invalid = () => Response.json({ error: "渠道健康请求无效", code: "INVALID_REQUEST" }, { status: 400 });
const notFound = () => Response.json({ error: "找不到该站点、渠道或任务", code: "NOT_FOUND" }, { status: 404 });

export async function handleChannelHealth(request, rt, operation, params) {
  const service = rt.channelHealth;
  if (!service) return Response.json({ error: "系统还没准备好，请稍后刷新", code: "NOT_READY" }, { status: 503 });
  const query = new URL(request.url).searchParams;
  const ownStationId = query.get("ownStationId") || "";
  if (!stationIdPattern.test(ownStationId)) return invalid();
  const station = rt.store.get(ownStationId);
  if (!station?.isOwn || station.type !== "newapi" || station.archivedAt || station.monitorEnabled === false) return notFound();
  const ctx = service.context(ownStationId);
  if (!ctx) return Response.json({ error: "自营站点的渠道目录待同步", code: "CATALOGUE_UNVERIFIED" }, { status: 409 });

  if (operation === "candidates") {
    const [states, attribution] = await Promise.all([service.store.states(ctx.sourceId), confirmedChannelAttribution(rt, ctx)]);
    const items = [...ctx.channels.values()].map((channel) => {
      const saved = states.get(channel.id);
      return {
        channelId: channel.id, name: String(channel.name).slice(0, 160), channelStatus: channel.status,
        upstream: attribution.get(channel.id)?.upstream ?? null, modelCount: channel.models?.length ?? 0,
        customModelCount: saved?.testModels?.length ?? 0, monitored: saved?.monitored === true,
      };
    }).sort((a, b) => Number(b.monitored) - Number(a.monitored) || a.channelStatus - b.channelStatus || a.channelId - b.channelId);
    return Response.json({ asOf: service.now(), catalogueSyncedAt: ctx.catalogue.syncedAt, items });
  }

  if (operation === "selection") {
    const body = await request.json().catch(() => null);
    const ids = body?.channelIds;
    if (!Array.isArray(ids) || ids.some((id) => !ctx.channels.has(id))) return invalid();
    const selected = new Set(ids);
    const previous = await service.store.states(ctx.sourceId);
    const monitoredIds = await service.store.setMonitored(ctx.sourceId, [...selected]);
    const removed = [...previous].filter(([id, saved]) => saved.monitored && !selected.has(id)).map(([id]) => id);
    service.wake(ctx.sourceId, removed);
    return Response.json({ monitoredIds, monitoredCount: monitoredIds.length });
  }

  if (operation === "list") {
    const state = query.get("state"), upstreamId = query.get("upstreamId");
    const stateGroup = Object.hasOwn(CHANNEL_HEALTH_STATE_GROUPS, state) ? CHANNEL_HEALTH_STATE_GROUPS[state] : null;
    const q = (query.get("q") || "").trim().toLowerCase(), cursor = query.get("cursor");
    const cursorParts = cursor === null ? null : /^(\d):(.+)$/.exec(cursor);
    const cursorRank = cursorParts ? Number(cursorParts[1]) : -1;
    const cursorId = cursorParts ? idOf(cursorParts[2]) : null;
    if (state != null && !stateGroup && !CHANNEL_HEALTH_STATES.includes(state)
        || upstreamId != null && !stationIdPattern.test(upstreamId)
        || q.length > 160 || cursor != null && (!cursorId || cursorRank >= CHANNEL_HEALTH_STATES.length)) return invalid();

    const asOf = service.now();
    const heartbeatStartMs = Math.floor(asOf / HEARTBEAT_STEP_MS) * HEARTBEAT_STEP_MS - 47 * HEARTBEAT_STEP_MS;
    const startMs = heartbeatStartMs;
    const [states, attribution] = await Promise.all([service.store.states(ctx.sourceId), confirmedChannelAttribution(rt, ctx)]);
    const items = [...ctx.channels.values()].filter(({ id }) => states.get(id)?.monitored === true)
      .map((channel) => channelSummary(channel, states.get(channel.id), attribution.get(channel.id)));
    const summary = { total: items.length, ...Object.fromEntries(CHANNEL_HEALTH_STATES.map((key) => [key, 0])) };
    for (const item of items) summary[item.healthState]++;
    const incidents = ["auto_disabled", "failing"].flatMap((healthState) =>
      aggregateChannelHealth(items.filter((item) => item.healthState === healthState))
        .filter(({ level }) => level !== "channel")
        .map(({ id, level, items: affected }) => ({
          id: `${healthState}:${id}`, level, healthState, channelCount: affected.length,
          channelIds: affected.slice(0, 8).map((item) => item.channelId), upstream: affected[0].upstream,
        }))).sort((a, b) => b.channelCount - a.channelCount || a.id.localeCompare(b.id)).slice(0, 16);
    const matches = items.filter((item) => {
      const rank = rankOf(item);
      return (rank > cursorRank || rank === cursorRank && item.channelId > cursorId)
        && (stateGroup ? stateGroup.includes(item.healthState) : !state || item.healthState === state)
        && (!upstreamId || item.upstream?.id === upstreamId)
        && (!q || String(item.channelId) === q
          || [item.name, ...item.effectiveModels, item.upstream?.name].some((value) => value?.toLowerCase().includes(q)));
    }).sort((a, b) => rankOf(a) - rankOf(b) || a.channelId - b.channelId);
    const page = matches.slice(0, PAGE_SIZE), byChannel = new Map();
    const lastItem = page.at(-1);
    const rows = await service.store.observations(ctx.sourceId, page.map((item) => item.channelId), startMs, asOf + 1);
    for (const row of rows) {
      if (!byChannel.has(row.channelId)) byChannel.set(row.channelId, []);
      byChannel.get(row.channelId).push(row);
    }
    return Response.json({
      asOf, catalogueSyncedAt: ctx.catalogue.syncedAt, heartbeatStartMs, heartbeatStepMs: HEARTBEAT_STEP_MS, summary, incidents,
      monitoredCount: items.length, totalCandidateCount: ctx.channels.size,
      items: page.map((item) => {
        const slots = channelHealthSlots((byChannel.get(item.channelId) || []).filter((row) => item.effectiveModels.includes(row.model)));
        const monitoring = channelHealthMonitoring(ctx.channels.get(item.channelId), states.get(item.channelId));
        const models = monitoring.modelStates.map(({ lastSuccessAt, ...state }) => {
          const modelSlots = channelHealthSlots((byChannel.get(item.channelId) || []).filter((row) => row.model === state.model));
          return { ...state, availability24h: channelHealthAvailability(modelSlots).availability, heartbeat: channelHealthHeartbeat(modelSlots, heartbeatStartMs) };
        });
        return { ...item, models, availability24h: channelHealthAvailability(slots).availability, heartbeat: channelHealthHeartbeat(slots, heartbeatStartMs) };
      }),
      nextCursor: matches.length > PAGE_SIZE ? `${rankOf(lastItem)}:${lastItem.channelId}` : null,
    });
  }

  const channelId = idOf(params.id);
  if (!channelId) return invalid();
  const channel = ctx.channels.get(channelId);
  if (!channel) return notFound();

  if (operation === "submit") {
    const body = request.body ? await request.json().catch(() => null) : {};
    if (!body || typeof body !== "object" || Array.isArray(body)) return invalid();
    const { model } = body;
    if (model !== undefined && !modelName(model)) return invalid();
    const { status, ...result } = await service.submit(ctx, channel, model);
    if (result.jobId) return Response.json(result, { status: 202 });
    return Response.json({ ...result, code: result.reasonCode }, { status: status ?? (result.retryAt == null ? 409 : 429) });
  }

  if (operation === "job") {
    const jobId = query.get("jobId");
    if (!jobId || jobId.length > 64) return invalid();
    const job = await service.getJob(ctx, channelId, jobId);
    return job ? Response.json(job) : notFound();
  }

  if (operation === "config") {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) return invalid();
    const { autoEnabled, testModels, monitored } = body;
    if (autoEnabled === undefined && testModels === undefined && monitored === undefined
        || autoEnabled !== undefined && typeof autoEnabled !== "boolean" || monitored !== undefined && typeof monitored !== "boolean"
        || testModels != null && (!Array.isArray(testModels) || testModels.some((model) => !modelName(model) || !channel.models?.includes(model)))) return invalid();
    const unique = testModels == null ? testModels : [...new Set(testModels)];
    if (unique?.length > CHANNEL_HEALTH_MAX_MODELS) return invalid();
    const wasMonitored = monitored === false && (await service.store.states(ctx.sourceId, channelId)).get(channelId)?.monitored;
    const config = await service.store.updateConfig(ctx.sourceId, channelId, { autoEnabled, testModels: unique?.length === 0 ? null : unique, monitored });
    if (monitored !== undefined) service.wake(ctx.sourceId, wasMonitored ? [channelId] : []);
    return Response.json({ channelId, autoEnabled: config.autoEnabled, customTestModels: config.testModels ?? [], monitored: config.monitored });
  }

  const range = query.get("range") ?? "24h", cursor = query.get("cursor"), model = query.get("model");
  if (range !== "24h" && range !== "7d" || model != null && !modelName(model)) return invalid();
  const recordCursor = cursor == null ? null : /^(\d{1,15}):([01]):([12]):([A-Za-z0-9_-]{1,512})$/.exec(cursor);
  if (cursor != null && !recordCursor) return invalid();
  const before = recordCursor && {
    slotMs: Number(recordCursor[1]), triggerKind: Number(recordCursor[2]), attemptNo: Number(recordCursor[3]),
    model: Buffer.from(recordCursor[4], "base64url").toString("utf8"),
  };
  if (before && (!modelName(before.model) || model != null && before.model !== model)) return invalid();
  const asOf = service.now(), startMs = asOf - (range === "24h" ? 1 : 7) * CHANNEL_HEALTH_DAY_MS;
  const [states, attribution, rows, records] = await Promise.all([
    service.store.states(ctx.sourceId, channelId), confirmedChannelAttribution(rt, ctx),
    service.store.observations(ctx.sourceId, [channelId], startMs, asOf + 1),
    service.store.records(ctx.sourceId, channelId, startMs, before, model),
  ]);
  const saved = states.get(channelId), monitoring = channelHealthMonitoring(channel, saved);
  const slots = channelHealthSlots(rows.filter((row) => model == null ? monitoring.effectiveModels.includes(row.model) : row.model === model));
  const page = records.slice(0, CHANNEL_HEALTH_RECORD_LIMIT), last = page.at(-1);
  return Response.json({
    asOf, range, startMs,
    summary: channelSummary(channel, saved, attribution.get(channelId), monitoring),
    supportedModels: (channel.models || []).filter(modelName).slice(0, SUPPORTED_MODELS_LIMIT), maxModels: CHANNEL_HEALTH_MAX_MODELS,
    modelSummaries: monitoring.modelStates.map(({ lastSuccessAt, ...state }) => ({
      ...state, availability: channelHealthAvailability(channelHealthSlots(rows.filter((row) => row.model === state.model))).availability,
    })),
    series: slots.map(({ slotMs, observedAtMs, latencyMs, outcome, reasonCode, reasonDetail }) => ({ slotMs, observedAtMs, latencyMs, outcome, reasonCode, reasonDetail })),
    ...channelHealthAvailability(slots), records: page,
    nextCursor: records.length > CHANNEL_HEALTH_RECORD_LIMIT
      ? `${last.slotMs}:${last.triggerKind}:${last.attemptNo}:${Buffer.from(last.model).toString("base64url")}` : null,
  });
}
