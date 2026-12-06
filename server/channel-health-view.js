import { createHash } from "node:crypto";
import { storedIdentity, onboardingBaseUrl } from "../lib/channel-onboarding.js";
import { canonicalBillingKey } from "../lib/reconciliation-scope-policy.js";
import { balanceViewOf, stationDisplayName } from "../lib/overview-actions.js";
import { CHANNEL_HEALTH_MAX_MODELS, CHANNEL_HEALTH_MODEL_MAX, CHANNEL_HEALTH_OUTCOME, HEARTBEAT_STEP_MS, channelHealthModelState } from "../lib/channel-health.js";

const NON_CHAT_MODEL = /embed|rerank|whisper|tts|audio|speech|dall-e|midjourney|flux|imagen|sora|video|image|moderation|realtime|transcribe/i;
const LIGHT_MODEL = /nano|mini|haiku|flash-lite|flash|lite|fast/i;

export function effectiveTestModels(channel, config) {
  const supported = channel.models || [];
  if (config?.testModels?.length) {
    const effectiveModels = [...new Set(config.testModels.filter((model) => supported.includes(model)))].slice(0, CHANNEL_HEALTH_MAX_MODELS);
    return { effectiveModels, modelSource: "custom" };
  }
  if (channel.testModel && channel.testModel.length <= CHANNEL_HEALTH_MODEL_MAX) {
    return { effectiveModels: [channel.testModel], modelSource: "newapi" };
  }
  const candidates = supported.filter((model) => !NON_CHAT_MODEL.test(model));
  const model = candidates.find((model) => LIGHT_MODEL.test(model)) ?? candidates[0] ?? supported[0];
  return { effectiveModels: model ? [model] : [], modelSource: model ? "auto" : null };
}

const groupId = (key) => createHash("sha256").update(JSON.stringify(key)).digest("hex").slice(0, 32);
const accountIdOf = (identity) => groupId([identity.provider, onboardingBaseUrl(identity.baseUrl), String(identity.accountId)]);

export async function confirmedChannelAttribution(rt, context) {
  const candidates = new Map();
  function add(channelId, station, key) {
    const identity = storedIdentity(station);
    if (!context.channels.has(channelId) || !identity || station.archivedAt || station.isOwn) return;
    const accountId = accountIdOf(identity);
    const matches = candidates.get(channelId) || new Map();
    const match = matches.get(accountId) || { accountId, station, keys: new Set() };
    if (key) match.keys.add(groupId(key));
    if (station.monitorEnabled !== false) match.station = station;
    matches.set(accountId, match);
    candidates.set(channelId, matches);
  }
  const onboarding = rt.channelOnboarding;
  for (const link of onboarding.getMonitorLinks?.() || []) {
    if (link.ownStationId !== context.station.id) continue;
    const channelId = Number(link.channelId);
    if (link.channelRevision != null && context.channels.get(channelId)?.revision !== link.channelRevision) continue;
    add(channelId, rt.store.get(link.stationId));
  }
  for (const rule of await (rt.reconciliation?.listRules?.() || [])) {
    if (!rule.enabled || rule.archivedAt || rule.ownStationId !== context.station.id
        || rule.ownSource?.namespaceKey !== context.catalogue.ownSource.namespaceKey
        || onboarding.getRuleSource(rule, context.channels).status !== "confirmed") continue;
    const station = rt.store.get(rule.upstreamStationId);
    const identity = storedIdentity(station);
    if (!identity || station.archivedAt) continue;
    const key = rule.canonicalKey && canonicalBillingKey(station, identity, rule.tokenId) === rule.canonicalKey
      ? rule.canonicalKey : null;
    const proof = rule.keyVerification;
    const fingerprints = proof?.source === "own_channel_keys" && proof.stationId === context.station.id
      && proof.upstreamStationId === rule.upstreamStationId && Number(proof.tokenId) === Number(rule.tokenId)
      ? new Map((proof.keys || []).map(({ channelId, fingerprint }) => [Number(channelId), fingerprint])) : null;
    for (const { channelId } of rule.channels) {
      const fingerprint = fingerprints?.get(Number(channelId));
      add(Number(channelId), station, key && (fingerprint ? ["fingerprint", fingerprint] : ["billing", key]));
    }
  }
  const result = new Map();
  for (const [channelId, matches] of candidates) {
    if (matches.size !== 1) continue;
    const { accountId, station, keys } = matches.values().next().value;
    const runway = balanceViewOf(station, { settings: rt.store.settings, rules: rt.store.rules });
    result.set(channelId, {
      accountId, keyId: keys.size === 1 ? keys.values().next().value : null,
      upstream: { id: station.id, name: stationDisplayName(station).slice(0, 160) },
      runway: { ...runway, days: Number.isFinite(runway.days) ? runway.days : null },
    });
  }
  return result;
}

export function channelHealthMonitoring(channel, config) {
  const selection = effectiveTestModels(channel, config);
  const modelStates = selection.effectiveModels.map((model) => {
    const state = channelHealthModelState(config?.state, model) ?? {};
    const healthState = state.fault ? "failing" : state.reasonCode === "MODEL_CONFIG_ERROR" ? "needs_model" : state.determined ?? "unknown";
    return {
      model, healthState, reasonCode: (state.fault ? state.faultReason ?? state.reasonCode : state.reasonCode) ?? null,
      reasonDetail: state.reasonDetail ?? null,
      latencyMs: state.fault ? null : state.latencyMs ?? null, observedAtMs: state.observedAtMs ?? null,
      lastSuccessAt: state.lastSuccessAt ?? null,
    };
  });
  return { ...selection, modelStates };
}

export function channelSummary(channel, config, attribution, monitoring = channelHealthMonitoring(channel, config)) {
  const { effectiveModels, modelSource, modelStates } = monitoring;
  const failing = modelStates.filter((state) => state.healthState === "failing");
  const failedModels = failing.map(({ model }) => model);
  const autoEnabled = config?.autoEnabled ?? true;
  const healthState = channel.status === 3 ? "auto_disabled" : channel.status !== 1 ? "disabled"
    : !autoEnabled ? "paused" : modelStates.every((state) => state.healthState === "needs_model") ? "needs_model"
      : failing.length ? "failing" : modelStates.some((state) => state.healthState === "slow") ? "slow"
        : modelStates.some((state) => state.healthState === "healthy") ? "healthy" : "unknown";
  const latest = modelStates.reduce((current, state) => (state.observedAtMs ?? -1) > (current?.observedAtMs ?? -1) ? state : current, null);
  const latencyMs = modelStates.reduce((max, state) => state.latencyMs == null ? max : Math.max(max ?? 0, state.latencyMs), null);
  return {
    channelId: channel.id, name: String(channel.name).slice(0, 160), channelStatus: channel.status,
    statusTime: channel.statusTime ?? null, autoBan: channel.autoBan ?? null,
    healthState, reasonCode: (failing[0] ?? latest)?.reasonCode ?? null,
    reasonDetail: (failing[0] ?? latest)?.reasonDetail ?? null, autoEnabled, modelSource,
    effectiveModels, effectiveModel: effectiveModels[0] ?? null, customTestModels: config?.testModels ?? [],
    failedModels, modelCount: effectiveModels.length, failedModelCount: failedModels.length,
    latencyMs, observedAtMs: latest?.observedAtMs ?? null,
    upstream: attribution?.upstream ?? null, runway: attribution?.runway ?? null,
    attribution: attribution ? { upstreamAccountId: attribution.accountId, sharedKeyId: attribution.keyId } : null,
  };
}

const levels = ["upstream", "key", "channel"];
function groupsByLevel(items) {
  const groups = new Map();
  for (const item of items) {
    const keys = [item.attribution?.upstreamAccountId, item.attribution?.sharedKeyId, item.channelId];
    for (const [index, key] of keys.entries()) {
      if (key == null) continue;
      const level = levels[index], id = `${level}:${key}`;
      if (!groups.has(id)) groups.set(id, { id, level, items: [] });
      groups.get(id).items.push(item);
    }
  }
  return groups;
}

export function aggregateChannelHealth(items, activeIds = []) {
  const groups = groupsByLevel(items), selected = [], covered = new Set();
  // 已告警的范围保留到该范围最后一个故障恢复，避免由上游聚合降级成单渠道告警。
  function select(group, members) {
    selected.push({ ...group, items: members });
    for (const item of members) covered.add(item.channelId);
  }
  for (const id of activeIds) if (groups.has(id)) select(groups.get(id), groups.get(id).items);
  for (const group of groups.values()) {
    if (group.level !== "upstream") continue;
    const members = group.items.filter((item) => !covered.has(item.channelId));
    if (members.length > 1) select(group, members);
  }
  for (const group of groups.values()) {
    if (group.level === "upstream") continue;
    const members = group.items.filter((item) => !covered.has(item.channelId));
    if (members.length >= (group.level === "channel" ? 1 : 2)) select(group, members);
  }
  return selected;
}

export function channelHealthGroupMembers(items) {
  return groupsByLevel(items);
}

export function channelHealthSlots(attempts) {
  const models = new Map();
  for (const row of attempts) {
    if (row.outcome === CHANNEL_HEALTH_OUTCOME.unavailable) continue;
    const slotMs = Math.floor((row.triggerKind === 1 ? row.observedAtMs : row.slotMs) / HEARTBEAT_STEP_MS) * HEARTBEAT_STEP_MS;
    const key = JSON.stringify([row.model, slotMs]), current = models.get(key);
    const scheduled = row.triggerKind !== 1, currentScheduled = current?.triggerKind !== 1;
    if (!current || scheduled && !currentScheduled
        || scheduled && currentScheduled && (row.outcome > current.outcome
          || row.outcome === current.outcome && (row.latencyMs ?? -1) > (current.latencyMs ?? -1))
        || !scheduled && !currentScheduled && (row.observedAtMs > current.observedAtMs
          || row.observedAtMs === current.observedAtMs && row.attemptNo > current.attemptNo)) {
      models.set(key, { ...row, slotMs });
    }
  }
  const slots = new Map();
  for (const row of models.values()) {
    const current = slots.get(row.slotMs);
    if (!current || row.outcome > current.outcome
        || row.outcome === current.outcome && (row.latencyMs ?? -1) > (current.latencyMs ?? -1)) slots.set(row.slotMs, row);
  }
  return [...slots.values()].sort((a, b) => a.slotMs - b.slotMs);
}

export function channelHealthAvailability(slots) {
  const observedSlots = slots.length;
  const successfulSlots = slots.filter(({ outcome }) => outcome === CHANNEL_HEALTH_OUTCOME.healthy || outcome === CHANNEL_HEALTH_OUTCOME.slow).length;
  return { observedSlots, successfulSlots, availability: observedSlots ? successfulSlots / observedSlots : null };
}

export function channelHealthHeartbeat(slots, startMs) {
  const heartbeat = Array(48).fill("0");
  for (const { slotMs, outcome } of slots) {
    const index = Math.floor((slotMs - startMs) / HEARTBEAT_STEP_MS);
    if (index >= 0 && index < heartbeat.length) heartbeat[index] = String(Math.max(Number(heartbeat[index]), outcome));
  }
  return heartbeat.join("");
}
