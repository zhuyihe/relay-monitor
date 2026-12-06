import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { stationBusinessVersion } from "../db/store.js";
import { validAccessTokenScope } from "../lib/access-token-scopes.js";
import { CHANNEL_HEALTH_FAILURE_CODES, CHANNEL_HEALTH_MODEL_MAX, CHANNEL_HEALTH_OUTCOME, channelHealthModelState } from "../lib/channel-health.js";
import { endpointKey } from "../lib/endpoint.js";
import { ownChannelConfigHash, queryOwnChannels, readOwnChannelById, updateOwnChannelStatus } from "../lib/providers.js";
import { channelHealthMonitoring, channelSummary, confirmedChannelAttribution, aggregateChannelHealth } from "./channel-health-view.js";
import { channelRevisionOf } from "./channel-onboarding.js";
import { identifiedKeysByChannel } from "./key-agent-identify.js";

export const CHANNEL_ACTION_MAX = 8;
export const CHANNEL_ACTION_BYTE_LIMIT = 256 * 1024;
const PREVIEW_TTL = 120_000;
const VERIFIED_AGE = 60 * 60_000;
const RESTORE_AGE = 10 * 60_000;
const REJECTED = new Set(["ACCESS_TOKEN_SCOPE_DENIED", "ACCESS_TOKEN_LEGACY_RETIRED", "ADMIN_AUTH_DENIED", "CHANNEL_STATUS_REJECTED"]);
const hash = (data) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const pairOf = (group, model) => JSON.stringify([group, model]);
const byChannelId = (a, b) => a - b;

function actionError(code, status = 409) {
  return Object.assign(new Error(code), { code, status });
}

// 清站等待正在执行的动作，执行请求则立即返回忙，避免另一次确认排队后自行发出。
export async function withChannelHealthActionLock(rt, stationId, run, failIfBusy = false) {
  const locks = (rt._channelHealthActionLocks ??= new Map());
  const prior = locks.get(stationId);
  if (prior && failIfBusy) throw actionError("CHANNEL_ACTION_BUSY");
  const pending = (prior ?? Promise.resolve()).catch(() => {}).then(run);
  locks.set(stationId, pending);
  try {
    return await pending;
  } finally {
    if (locks.get(stationId) === pending) locks.delete(stationId);
  }
}

function latestActions(rows) {
  const latest = new Map();
  for (const row of rows) {
    for (const item of row.items) {
      if (!latest.has(item.channelId) && ["confirmed", "sending", "unconfirmed"].includes(item.state)) {
        latest.set(item.channelId, { row, item });
      }
    }
  }
  return latest;
}

export function sameChannelStop(channel, item) {
  return (channel.statusTime ?? null) === (item.statusTime ?? null) && (channel.statusReason ?? null) === (item.statusReason ?? null);
}

function ownedDrain(channel, latest) {
  const entry = latest.get(channel.id);
  return channel.status === 2 && entry?.row.action === "drain" && entry.item.state === "confirmed"
    && channel.revision === entry.item.revision && sameChannelStop(channel, entry.item) ? entry : null;
}

export function actionRecord(row) {
  const { id, stationId, action, actor, sourceActionId, status, createdAtMs, updatedAtMs } = row;
  return {
    id, ownStationId: stationId, action, actor, sourceActionId, status, createdAtMs, updatedAtMs,
    items: row.items.map(({ channelId, name, fromStatus, toStatus, observedStatus, state, ack, code, scope, requiredModels, probes, coverageCounts }) =>
      ({ channelId, name, fromStatus, toStatus, observedStatus, state, ack, code, scope: scope ?? null, requiredModels, probes, coverageCounts })),
  };
}

function drainFailureModels(channel, saved, summary) {
  if (channel.status !== 1 || !saved?.monitored || summary.healthState !== "failing") return [];
  return summary.failedModels.filter((model) => {
    const fact = channelHealthModelState(saved.state, model);
    return CHANNEL_HEALTH_FAILURE_CODES.has(fact.faultReason ?? fact.reasonCode)
      && (fact.channelRevision == null || fact.channelRevision === channel.revision)
      && (fact.configHash == null || fact.configHash === channel.configHash);
  });
}

function passedProbe(fact, channel, now, maxAge) {
  return fact && !fact.fault && (fact.outcome === CHANNEL_HEALTH_OUTCOME.healthy || fact.outcome === CHANNEL_HEALTH_OUTCOME.slow)
    && fact.channelRevision === channel.revision && fact.configHash === channel.configHash
    && fact.observedAtMs <= now && fact.observedAtMs >= now - maxAge;
}

function drainPlan(ids, { channels, states, domains, summaries, time, includeCoverage = true }) {
  const items = new Map(), pairs = new Map(), selected = new Set(ids);
  const faultAddresses = new Set(), faultAccounts = new Set(), faultKeys = new Set(), faultFingerprints = new Set();
  let unknownFault = false;
  for (const id of ids) {
    const channel = channels.get(id);
    const failedModels = channel ? drainFailureModels(channel, states.get(id), summaries.get(id)) : [];
    const code = !channel || channel.status !== 1 ? "CHANNEL_STATUS_CHANGED"
      : channel.routingAmbiguous ? "ROUTING_UNVERIFIED" : !failedModels.length ? "CHANNEL_NOT_FAILING" : null;
    items.set(id, { channelId: id, name: channel?.name.slice(0, 160) ?? "", channelStatus: channel?.status ?? null,
      eligible: !code, code, sourceActionId: null,
      requiredModels: failedModels, passedModels: [] });
    const domain = domains.get(id);
    if (domain) {
      faultAccounts.add(domain.accountId);
      if (domain.keyId) faultKeys.add(domain.keyId);
      for (const address of domain.addresses) faultAddresses.add(address);
      for (const fingerprint of domain.fingerprints) faultFingerprints.add(fingerprint);
    } else unknownFault = true;
    if (code) continue;
    for (const group of channel.groups) {
      for (const model of channel.models) {
        const key = pairOf(group, model);
        if (!pairs.has(key)) pairs.set(key, { group, model, affectedChannelIds: [], backupChannelIds: [], level: "uncovered" });
        pairs.get(key).affectedChannelIds.push(id);
      }
    }
  }
  const backupFacts = new Map();
  for (const channel of unknownFault || !pairs.size ? [] : channels.values()) {
    if (selected.has(channel.id) || channel.status !== 1 || channel.routingAmbiguous || summaries.get(channel.id).failedModels.length) continue;
    const saved = states.get(channel.id), domain = domains.get(channel.id);
    if (!domain || faultAccounts.has(domain.accountId) || faultKeys.has(domain.keyId)
        || domain.addresses.some((address) => faultAddresses.has(address))
        || domain.fingerprints.some((fingerprint) => faultFingerprints.has(fingerprint))) continue;
    for (const group of channel.groups) {
      for (const model of channel.models) {
        const pair = pairs.get(pairOf(group, model));
        if (!pair || pair.affectedChannelIds.some((id) => {
          const affected = channels.get(id);
          return affected.responsesWebSocket && !channel.responsesWebSocket || affected.tag && affected.tag !== channel.tag;
        })) continue;
        const fact = channelHealthModelState(saved?.state, model);
        if (fact?.fault || fact?.outcome === CHANNEL_HEALTH_OUTCOME.failing) continue;
        if (includeCoverage) pair.backupChannelIds.push(channel.id);
        if (includeCoverage && passedProbe(fact, channel, time, VERIFIED_AGE)) pair.level = "covered_verified";
        else if (pair.level === "uncovered") pair.level = "covered_unprobed";
        if (includeCoverage) backupFacts.set(channel.id, [channel.id, channel.revision, channel.configHash, domain.accountId, domain.keyId]);
      }
    }
  }
  const counts = new Map(ids.map((id) => [id, { covered_verified: 0, covered_unprobed: 0, uncovered: 0 }]));
  for (const pair of pairs.values()) {
    for (const id of pair.affectedChannelIds) {
      if (includeCoverage) counts.get(id)[pair.level]++;
      if (pair.level === "uncovered") Object.assign(items.get(id), { eligible: false, code: "CHANNEL_UNCOVERED" });
    }
  }
  const coverage = includeCoverage ? [...pairs.values()].sort((a, b) => a.group.localeCompare(b.group) || a.model.localeCompare(b.model)) : [];
  return { items: [...items.values()], coverage, counts, backupFacts: [...backupFacts.values()] };
}

function finalStatus(items) {
  const confirmed = items.filter(({ state }) => state === "confirmed").length;
  if (confirmed === items.length) return "confirmed";
  if (confirmed) return "partial";
  return items.some(({ state }) => state === "unconfirmed") ? "unconfirmed" : "failed";
}

export function createChannelHealthActions(rt, {
  context, store, now, queryChannels = queryOwnChannels, readChannel = readOwnChannelById, writeStatus = updateOwnChannelStatus,
}) {
  const liveChannel = (ctx, channel) => ({
    ...channel, revision: channelRevisionOf(ctx.namespace, channel), configHash: channel.configHash ?? ownChannelConfigHash(channel),
  });
  const sign = (payload) => createHmac("sha256", rt.sessions.secret).update(`channel-health-actions:${payload}`).digest();

  async function read(ctx, channelId) {
    const current = await readChannel(ctx.station, channelId);
    return current ? liveChannel(ctx, current) : null;
  }

  async function ownership(ctx) {
    const stopped = [...ctx.channels.values()].filter(({ status }) => status === 2);
    if (!stopped.length) return new Map();
    const latest = latestActions(await store.listRecentActionsForOwnership(ctx.sourceId));
    return new Map(stopped.flatMap((channel) => {
      const drain = ownedDrain(channel, latest);
      return drain ? [[channel.id, drain.row.id]] : [];
    }));
  }

  async function restoreProbe(ctx, channelId, sourceActionId) {
    const [current, rows] = await Promise.all([read(ctx, channelId), store.listRecentActionsForOwnership(ctx.sourceId)]);
    const drain = current && ownedDrain(current, latestActions(rows));
    if (!drain || drain.row.id !== sourceActionId) throw actionError("RESTORE_NOT_OWNED");
    if (current.configHash !== drain.item.configHash) throw actionError("CHANNEL_CONFIG_CHANGED");
    return { id: drain.row.id, item: drain.item };
  }

  async function plan(ctx, { action, channelIds, incidentId }) {
    function finalize(selectedChannelIds, items, channels, { coverage = [], counts = new Map(), backupFacts = [],
      sourceActionId = null, probes = [], candidateCount = selectedChannelIds.length } = {}) {
      const selectedItems = items.filter(({ channelId }) => selectedChannelIds.includes(channelId));
      const blockedCode = selectedItems.find(({ eligible }) => !eligible)?.code
        ?? (selectedChannelIds.length ? null : items[0]?.code ?? "CHANNEL_NOT_FAILING");
      const targets = selectedItems.map(({ channelId, requiredModels }) => {
        const channel = channels.get(channelId);
        return { channelId, name: channel?.name.slice(0, 160) ?? "", revision: channel?.revision ?? null,
          configHash: channel?.configHash ?? null,
          fromStatus: action === "drain" ? 1 : 2, toStatus: action === "drain" ? 2 : 1,
          statusTime: channel?.statusTime ?? null, statusReason: channel?.statusReason ?? null,
          observedStatus: null, confirmedAtMs: null, state: "not_sent", ack: null, code: null,
          requiredModels, probes, coverageCounts: counts.get(channelId) ?? null };
      });
      const digest = hash([stationBusinessVersion(ctx.station), ctx.catalogue.sourceVersion, sourceActionId, targets, backupFacts, coverage]);
      return { items, coverage, selectedChannelIds, candidateCount, blockedCode, sourceActionId, targets, digest };
    }
    if (action === "restore") {
      const [id] = channelIds;
      const [target, states, rows] = await Promise.all([
        read(ctx, id), store.states(ctx.sourceId, id), store.listRecentActionsForOwnership(ctx.sourceId),
      ]);
      const drain = target && ownedDrain(target, latestActions(rows));
      const sourceActionId = drain?.row.id ?? null;
      const requiredModels = drain?.item.requiredModels ?? [];
      let probes = [];
      if (drain && target.configHash === drain.item.configHash) {
        const time = now();
        probes = requiredModels.flatMap((model) => {
          const fact = channelHealthModelState(states.get(id)?.state, model);
          return passedProbe(fact, target, time, RESTORE_AGE) && fact.channelStatus === 2
            && fact.observedAtMs > drain.item.confirmedAtMs && (fact.restoreActionId == null || fact.restoreActionId === sourceActionId)
            ? [{ model, observedAtMs: fact.observedAtMs, outcome: fact.outcome }] : [];
        });
      }
      const code = !drain ? "RESTORE_NOT_OWNED" : target.configHash !== drain.item.configHash ? "CHANNEL_CONFIG_CHANGED"
        : !requiredModels.length || probes.length !== requiredModels.length ? "RESTORE_RETEST_REQUIRED" : null;
      const items = [{ channelId: id, name: target?.name.slice(0, 160) ?? "", channelStatus: target?.status ?? null,
        eligible: !code, code, sourceActionId, requiredModels, passedModels: probes.map(({ model }) => model) }];
      return finalize(channelIds, items, new Map([[id, target]]), { sourceActionId, probes });
    }

    const [list, states] = await Promise.all([
      queryChannels(ctx.station, { fresh: true }), store.states(ctx.sourceId),
    ]);
    if (list.totalValidated !== true) throw actionError("CATALOGUE_UNVERIFIED");
    const channels = new Map(list.map((channel) => [channel.id, liveChannel(ctx, channel)]).sort(([a], [b]) => byChannelId(a, b)));
    const time = now();
    const [attribution, keys] = await Promise.all([confirmedChannelAttribution(rt, { ...ctx, channels }), identifiedKeysByChannel(rt, ctx.station)]);
    const domains = new Map();
    for (const [id, identity] of attribution) {
      const upstream = rt.store.get(identity.upstream.id), address = endpointKey(channels.get(id).baseUrl);
      if (!address || !upstream?.baseUrl) continue;
      const addresses = [address, ...[upstream.baseUrl, ...(upstream.costAliases ?? [])].map(endpointKey)].filter(Boolean);
      const key = keys.get(id);
      const fingerprints = key && !key.stale && !key.keyless
        ? (key.slots ?? []).map((slot) => slot.fingerprint).filter((value) => typeof value === "string" && value.length > 0) : [];
      domains.set(id, { accountId: identity.accountId, keyId: identity.keyId, addresses, fingerprints });
    }
    const summaries = new Map([...channels].map(([id, channel]) =>
      [id, channelSummary(channel, states.get(id), attribution.get(id), channelHealthMonitoring(channel, states.get(id)))]));
    const facts = { channels, states, domains, summaries, time };
    if (!incidentId) {
      const selected = drainPlan(channelIds, facts);
      return finalize(channelIds, selected.items, channels, selected);
    }
    const incident = aggregateChannelHealth([...summaries.values()].filter(({ channelId, healthState }) =>
      healthState === "failing" && states.get(channelId)?.monitored === true))
      .find(({ id }) => incidentId === `failing:${id}`);
    const ids = incident?.items.map(({ channelId }) => channelId).sort(byChannelId) ?? [];
    const { items } = drainPlan(ids, { ...facts, includeCoverage: false });
    const selected = items.filter(({ eligible }) => eligible).slice(0, CHANNEL_ACTION_MAX).map(({ channelId }) => channelId);
    const select = (ids) => finalize(ids, items, channels, { ...drainPlan(ids, facts), candidateCount: items.length });
    return { ...select(selected), select };
  }

  async function preview(ctx, input, actor) {
    const result = await plan(ctx, input);
    const actionId = randomUUID(), expires = now() + PREVIEW_TTL;
    function responseOf({ items, coverage, selectedChannelIds, candidateCount, blockedCode, digest }) {
      const expiresAtMs = blockedCode ? null : expires;
      let previewHash = null;
      if (!blockedCode) {
        const payload = Buffer.from(JSON.stringify({ actor, actionId, sourceId: ctx.sourceId.toString("hex"),
          action: input.action, channelIds: selectedChannelIds, expiresAtMs, digest })).toString("base64url");
        previewHash = `${payload}.${sign(payload).toString("base64url")}`;
      }
      return { action: input.action, previewHash, expiresAtMs, selectedChannelIds, candidateCount, blockedCode, items, coverage };
    }
    const fits = (response) => Buffer.byteLength(JSON.stringify(response)) <= CHANNEL_ACTION_BYTE_LIMIT;
    const initial = responseOf(result);
    if (fits(initial)) return initial;
    const blocked = { ...initial, previewHash: null, expiresAtMs: null, blockedCode: "ACTION_BATCH_TOO_LARGE", coverage: [] };
    if (fits(blocked)) {
      if (result.select) {
        for (let size = result.selectedChannelIds.length - 1; size > 0; size--) {
          const smaller = responseOf(result.select(result.selectedChannelIds.slice(0, size)));
          if (fits(smaller)) return smaller;
        }
      }
      return blocked;
    }
    // 成员列表本身超限时保留已选成员和能容纳的其他成员，candidateCount 仍反映整个事件。
    const selected = new Set(blocked.selectedChannelIds);
    blocked.items = initial.items.filter(({ channelId }) => selected.has(channelId));
    let bytes = Buffer.byteLength(JSON.stringify(blocked));
    if (bytes > CHANNEL_ACTION_BYTE_LIMIT) throw actionError("ACTION_BATCH_TOO_LARGE");
    for (const item of initial.items) {
      if (selected.has(item.channelId)) continue;
      bytes += Buffer.byteLength(JSON.stringify(item)) + Number(blocked.items.length > 0);
      if (bytes > CHANNEL_ACTION_BYTE_LIMIT) break;
      blocked.items.push(item);
    }
    blocked.items.sort((a, b) => byChannelId(a.channelId, b.channelId));
    return blocked;
  }

  async function persist(row, status = row.status) {
    row.status = status;
    row.updatedAtMs = now();
    await store.updateAction(row.id, { status, items: row.items, updatedAtMs: row.updatedAtMs });
  }

  async function reconcile(ctx) {
    const rows = await store.listPendingActions(ctx.sourceId);
    for (const row of rows) {
      for (const item of row.items) {
        if (item.state !== "sending") continue;
        const current = await read(ctx, item.channelId).catch(() => null);
        Object.assign(item, { observedStatus: current?.status ?? null, state: "unconfirmed",
          ack: item.ack ?? "unknown", code: "CHANNEL_STATUS_UNCONFIRMED" });
      }
      await persist(row, finalStatus(row.items));
    }
  }

  async function reconcilePending(ctx) {
    if (rt._channelHealthActionLocks?.has(ctx.station.id)) return false;
    return withChannelHealthActionLock(rt, ctx.station.id, async () => {
      await reconcile(ctx);
      return true;
    }, true);
  }

  async function dispatch(ctx, row) {
    let sent = false;
    for (const item of row.items) {
      let before;
      try {
        before = await read(ctx, item.channelId);
      } catch (error) {
        Object.assign(item, { state: "failed", code: REJECTED.has(error.code) ? error.code : "OWN_STATION_UNAVAILABLE",
          scope: validAccessTokenScope(error.scope) ?? null });
        break;
      }
      const changed = before?.status !== item.fromStatus ? "CHANNEL_STATUS_CHANGED"
        : before.revision !== item.revision || before.configHash !== item.configHash ? "CHANNEL_CONFIG_CHANGED"
          : row.action === "restore" && !sameChannelStop(before, item) ? "RESTORE_NOT_OWNED" : null;
      if (changed) {
        Object.assign(item, { observedStatus: before?.status ?? null, state: "failed", code: changed });
        break;
      }
      item.state = "sending";
      await persist(row);
      sent = true;
      try {
        const { changed } = await writeStatus(ctx.station, item.channelId, item.toStatus);
        item.ack = changed ? "changed" : "unchanged";
      } catch (error) {
        item.ack = REJECTED.has(error.code) ? "rejected" : "unknown";
        if (item.ack === "rejected") {
          item.code = error.code;
          item.scope = validAccessTokenScope(error.scope) ?? null;
        }
      }
      await persist(row);
      const after = await read(ctx, item.channelId).catch(() => null);
      item.observedStatus = after?.status ?? null;
      if (item.ack === "changed" && after?.status === item.toStatus && after.revision === item.revision && after.configHash === item.configHash) {
        Object.assign(item, { state: "confirmed", confirmedAtMs: now(),
          statusReason: after.statusReason ?? null, statusTime: after.statusTime ?? null });
      } else if (item.ack === "rejected" || item.ack === "unchanged" && after?.status === item.fromStatus) {
        Object.assign(item, { state: "failed", code: item.code ?? "CHANNEL_STATUS_UNCHANGED" });
      } else {
        Object.assign(item, { state: "unconfirmed", code: "CHANNEL_STATUS_UNCONFIRMED" });
      }
      await persist(row);
      if (item.state !== "confirmed") break;
    }
    await persist(row, finalStatus(row.items));
    return sent;
  }

  async function execute(ctx, previewHash, actor) {
    const encoded = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(previewHash);
    if (!encoded || !timingSafeEqual(sign(encoded[1]), Buffer.from(encoded[2], "base64url"))) throw actionError("ACTION_PREVIEW_STALE");
    const signed = JSON.parse(Buffer.from(encoded[1], "base64url").toString("utf8"));
    if (signed.actor !== actor || signed.sourceId !== ctx.sourceId.toString("hex")) throw actionError("ACTION_PREVIEW_STALE");
    const existing = await store.getAction(ctx.sourceId, signed.actionId);
    if (existing && (existing.status !== "pending" || rt._channelHealthActionLocks?.has(ctx.station.id))) {
      return { action: actionRecord(existing), catalogueRefreshed: false };
    }
    return withChannelHealthActionLock(rt, ctx.station.id, async () => {
      let sent = false;
      const run = async () => {
        const current = context(ctx.station.id);
        if (!current || !current.sourceId.equals(ctx.sourceId)) throw actionError("ACTION_PREVIEW_STALE");
        await reconcile(current);
        const existing = await store.getAction(current.sourceId, signed.actionId);
        if (existing) return existing;
        if (signed.expiresAtMs <= now()) throw actionError("ACTION_PREVIEW_STALE");
        const result = await plan(current, signed);
        if (result.blockedCode || result.digest !== signed.digest || signed.expiresAtMs <= now()) throw actionError("ACTION_PREVIEW_STALE");
        const time = now();
        const row = { id: signed.actionId, sourceId: current.sourceId, stationId: current.station.id, ownNamespaceKey: current.namespace,
          action: signed.action, actor, sourceActionId: result.sourceActionId, status: "pending", items: result.targets, createdAtMs: time, updatedAtMs: time };
        await store.createAction(row);
        sent = await dispatch(current, row);
        return row;
      };
      const row = rt.store.withStationLocks ? await rt.store.withStationLocks([ctx.station.id], run) : await run();
      let catalogueRefreshed = false;
      if (sent) {
        try {
          await rt._channelOnboardingSync?.catch(() => {});
          const refreshed = await rt.channelOnboarding.sync();
          catalogueRefreshed = refreshed?.stale === false && !refreshed.error;
        } catch {
          // 主站操作已经落盘，目录刷新失败由页面单独提示。
        }
      }
      return { action: actionRecord(row), catalogueRefreshed };
    }, true);
  }

  return { preview, execute, read, ownership, restoreProbe, reconcilePending };
}
