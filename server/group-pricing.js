import { createHash } from "node:crypto";
import { ACCESS_TOKEN_LEGACY_RETIRED, ACCESS_TOKEN_SCOPE_DENIED } from "../lib/access-token-scopes.js";
import { businessTimeZone } from "../lib/business-time.js";
import { planGroupPricingApply, planGroupPricingCustomerApply, planGroupPricingRollback, pricingBaseHash, pricingGroupNameIsValid as nameIsValid, pricingInputError, reconcileActualState } from "../lib/group-pricing.js";
import { invalidateOwnOptionShare, queryAccountIdentity, readOwnGroupRatiosStrict, updateOwnOption } from "../lib/providers.js";
import { groupPricingStoreOf } from "./group-pricing-store.js";
import { ownChannelList } from "./own-helpers.js";
import { ownStationOf } from "./user-ops.js";
import { UserOpsStore } from "./user-ops-store.js";

const pricingError = (code, message, details) => Object.assign(new Error(message), { code, ...details });
const stalePricing = () => pricingError("PRICING_STALE", "主站价格或站点设置已变化，请重新查看价格");
const unavailable = () => pricingError("UPSTREAM_UNAVAILABLE", "暂时读不到自营站点的数据");
const WRITE_RESULTS = {
  partial: "主站只改了部分价格", unchanged: "主站价格没有修改", unverified: "还不能确认主站价格", failed: "主站价格没有修改",
};
const validHash = (hash) => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash);
const validId = (id) => (typeof id === "number" || typeof id === "string" && /^\d+$/.test(id)) && Number.isSafeInteger(Number(id)) && Number(id) > 0;
const ratioIn = (record, key) => Object.hasOwn(record, key) ? record[key] : null;
const tablesOf = ({ groupRatio, groupGroupRatio }) => ({ groupRatio, groupGroupRatio });

const STATUS = new Map([
  ["PRICING_INVALID_INPUT", 400], ["OWN_STATION_UNSET", 404], ["GROUP_RATIO_MALFORMED", 422],
  ["OWN_OPTION_READ_DENIED", 403], ["OWN_OPTION_WRITE_DENIED", 403], ["PRICING_STALE", 409],
  ["PRICING_UNRESOLVED_PENDING", 409], ["PRICING_ROLLBACK_CONFLICT", 409], ["UPSTREAM_UNAVAILABLE", 502],
  ["OWN_OPTION_PARTIAL_WRITE", 502], ["OWN_OPTION_UNVERIFIED", 502], ["OWN_OPTION_WRITE_FAILED", 502],
]);

export function groupPricingErrorResponse(error) {
  const status = STATUS.get(error?.code);
  if (!status) return null;
  const { code, message, reason, scope, revision, pendingRevision, conflicts } = error;
  return { status, body: { error: message, code, ...(reason ? { reason, scope: scope ?? null } : {}),
    ...(revision ? { revision } : {}), ...(pendingRevision ? { pendingRevision } : {}), ...(conflicts ? { conflicts } : {}) } };
}

function publicRevision({ namespaceKey, before, target, after, ...revision }) { return revision; }

async function withOwn(rt, writing, run) {
  const station = ownStationOf(rt);
  if (!station) {
    if (writing) throw stalePricing();
    throw pricingError("OWN_STATION_UNSET", "请先设置自营站点");
  }
  return rt.store.withStationLocks([station.id], async () => {
    const current = ownStationOf(rt);
    if (current?.id !== station.id) {
      if (writing || current) throw stalePricing();
      throw pricingError("OWN_STATION_UNSET", "请先设置自营站点");
    }
    const identity = await queryAccountIdentity(current).catch(() => { throw unavailable(); });
    const namespaceKey = createHash("sha256").update(JSON.stringify([identity.provider, identity.baseUrl, identity.accountId])).digest("hex");
    const rate = Number(current.cnyPerUsd);
    const sellRateConfigured = Number.isFinite(rate) && rate > 0;
    return run(current, { id: current.id, name: current.name, namespaceKey, sellRate: sellRateConfigured ? rate : 1, sellRateConfigured });
  });
}

async function readOptions(station) {
  const settings = await readOwnGroupRatiosStrict(station).catch(error => {
    if (error.code === "GROUP_RATIO_MALFORMED") throw error;
    throw unavailable();
  });
  if (settings.denied) throw pricingError("OWN_OPTION_READ_DENIED", "没有权限读取主站价格", { reason: settings.denied, scope: settings.scope });
  return settings;
}

async function reconcilePending(store, pending, options) {
  const actual = tablesOf(options);
  const observed = reconcileActualState({ ...pending, actual });
  await store.updateRevision(pending.id, { ...observed, after: actual, errorMessage: WRITE_RESULTS[observed.status] ?? null, updatedAtMs: Date.now() });
}

async function readCurrent(rt, station, own, writing) {
  const store = groupPricingStoreOf(rt);
  const pending = await store.latestPendingRevision(own.id, own.namespaceKey);
  const options = await readOptions(station).catch(error => {
    if (writing && pending) throw pricingError("PRICING_UNRESOLVED_PENDING", "上次修改的结果还不能确认", { pendingRevision: publicRevision(pending) });
    if (writing && error.code === "OWN_OPTION_READ_DENIED") {
      throw pricingError("OWN_OPTION_WRITE_DENIED", "修改价格前需要先读取主站价格", { reason: error.reason, scope: error.scope });
    }
    throw error;
  });
  if (pending) await reconcilePending(store, pending, options);
  return { options, asOf: Date.now(), baseHash: pricingBaseHash({ ...own, authVersion: station.authVersion || 1, ...options }) };
}

const localDirectory = (rt, stationId) => rt._userOpsDirectory?.stationId === stationId
  ? rt._userOpsDirectory
  : (rt._userOpsStore || (typeof rt.pool?.query === "function" ? (rt._userOpsStore = new UserOpsStore(rt.pool)) : null))?.getDirectory(stationId);

async function readPageInputs(rt, station, own) {
  const [users, channels, sources] = await Promise.all([
    localDirectory(rt, own.id),
    ownChannelList(rt, station).catch(() => { throw unavailable(); }),
    rt.reconciliation?.cachedGroupPricingSources?.(own, own.namespaceKey),
  ]);
  return { users: users?.users ?? [], channels: channels.filter(channel => channel.status === 1), sources: sources ?? new Map() };
}

function pricingPage(own, { options, asOf, baseHash }, { channels, users, sources }) {
  const { groupRatio, groupGroupRatio, userUsableGroups = {}, aliasKeysPresent } = options;
  const emptyCounts = { activeUsers: 0, totalUsers: 0, sampleUsers: [] };
  const counts = new Map(Object.keys(groupGroupRatio).map(name => [name, { ...emptyCounts, sampleUsers: [] }]));
  for (const user of users) {
    if (user.role >= 10 || !user.group) continue;
    if (!counts.has(user.group)) counts.set(user.group, { ...emptyCounts, sampleUsers: [] });
    const row = counts.get(user.group);
    row.totalUsers++;
    if (user.status === 1) row.activeUsers++;
    if (row.sampleUsers.length < 5) row.sampleUsers.push(user.username);
  }
  const groups = new Map(Object.keys(groupRatio).map(name => [name, { sources: [], overrides: [] }]));
  for (const channel of channels) {
    for (const name of channel.groups) {
      if (!groups.has(name)) groups.set(name, { sources: [], overrides: [] });
      groups.get(name).sources.push({ channelId: channel.id, channelName: channel.name, ...(sources.get(channel.id) ?? {
        upstreamStationId: null, upstreamName: null, kind: "unknown", costCny: null, upstreamRatio: null,
        buyRate: null, observedAtMs: null, reason: "这个渠道未关联上游",
      }) });
    }
  }
  for (const [userGroup, overrides] of Object.entries(groupGroupRatio)) {
    for (const [name, ratio] of Object.entries(overrides)) {
      if (!groups.has(name)) groups.set(name, { sources: [], overrides: [] });
      groups.get(name).overrides.push({ userGroup, ratio, ...counts.get(userGroup) });
    }
  }
  const hasUsableList = Object.keys(userUsableGroups).length > 0;
  // 过滤纯客户用户组占位（无启用渠道、无客户专属价指向它，且本身是客户用户组或不在用户可用分组里），避免把几十个客户名混进渠道分组栏。
  const isCustomerPlaceholder = (name, group) =>
    group.sources.length === 0 && group.overrides.length === 0 && name !== "default" &&
    (counts.has(name) || (hasUsableList && !Object.hasOwn(userUsableGroups, name)));
  const channelGroups = [...groups].filter(([name, group]) => !isCustomerPlaceholder(name, group)).sort(([a], [b]) => a.localeCompare(b)).map(([name, group]) => {
    const inGroupRatio = Object.hasOwn(groupRatio, name), publicRatio = ratioIn(groupRatio, name) ?? 1;
    const publicPriceCny = publicRatio * own.sellRate;
    const knownCosts = group.sources.filter(source => source.kind === "usage").map(source => source.costCny);
    const knownChannels = knownCosts.length, totalChannels = group.sources.length;
    const fixedChannels = group.sources.filter(source => source.kind === "fixed").length;
    const cost = { minCny: knownChannels ? Math.min(...knownCosts) : null, maxCny: knownChannels ? Math.max(...knownCosts) : null,
      knownChannels, totalChannels, fixedChannels, missingChannels: totalChannels - knownChannels - fixedChannels, sources: group.sources };
    const overrides = group.overrides.sort((a, b) => a.userGroup.localeCompare(b.userGroup)).map(override => {
      const priceCny = override.ratio * own.sellRate;
      return { ...override, priceCny, diffFromPublicCny: priceCny - publicPriceCny, belowCost: cost.maxCny != null && priceCny + 1e-9 < cost.maxCny };
    });
    const belowCostCount = overrides.filter(override => override.belowCost).length + Number(cost.maxCny != null && publicPriceCny + 1e-9 < cost.maxCny);
    const description = userUsableGroups[name] || null;
    return { name, description, inGroupRatio, publicRatio, publicPriceCny, overrideCount: overrides.length, belowCostCount, channelCount: totalChannels, cost, overrides };
  });
  return { own, asOf, tz: businessTimeZone(), baseHash, aliasKeysPresent, pendingRevision: null,
    summary: { channelGroupCount: channelGroups.length, overrideUserGroupCount: Object.keys(groupGroupRatio).length,
      overrideEntryCount: channelGroups.reduce((sum, group) => sum + group.overrideCount, 0),
      belowCostGroupCount: channelGroups.filter(group => group.belowCostCount).length,
      belowCostEntryCount: channelGroups.reduce((sum, group) => sum + group.belowCostCount, 0) },
    userGroups: [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([name, stats]) => ({ name, ...stats })), channelGroups };
}

export function getGroupPricing(rt) {
  return withOwn(rt, false, async (station, own) => {
    const current = await readCurrent(rt, station, own, false);
    return pricingPage(own, current, await readPageInputs(rt, station, own));
  });
}

export async function searchGroupPricingCustomers(rt, { q = "", limit: rawLimit = "20" }) {
  const limit = Number(rawLimit);
  if (typeof q !== "string" || [...q].length > 128 || !/^\d+$/.test(rawLimit) || !Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw pricingInputError("客户搜索的条件不正确");
  }
  const own = ownStationOf(rt);
  if (!own) throw pricingError("OWN_STATION_UNSET", "请先设置自营站点");
  const directory = await localDirectory(rt, own.id);
  if (directory?.stationId !== own.id || ownStationOf(rt)?.id !== own.id) {
    return { customers: [], directoryAt: null, truncated: false };
  }
  const keyword = q.trim().toLowerCase();
  const matches = directory.users.filter(user => user.role < 10 && (!keyword ||
    [user.username, user.displayName ?? user.display_name, user.group].some(value => String(value ?? "").toLowerCase().includes(keyword))));
  matches.sort((a, b) => a.username.localeCompare(b.username));
  const customers = matches.slice(0, limit).map(user => ({
    id: user.id, username: user.username, displayName: user.displayName ?? user.display_name ?? "", group: user.group ?? "", status: user.status,
  }));
  return { customers, directoryAt: directory.at ?? null, truncated: matches.length > limit };
}

export function listGroupPricingRevisions(rt, input) {
  const limit = input.limit == null || input.limit === "" ? 20 : Number(input.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || input.beforeId && !validId(input.beforeId) || input.channelGroup && !nameIsValid(input.channelGroup)) {
    throw pricingInputError("改价记录的筛选条件不正确");
  }
  return withOwn(rt, false, async (station, own) => {
    const store = groupPricingStoreOf(rt), pending = await store.latestPendingRevision(own.id, own.namespaceKey);
    if (pending) {
      const options = await readOptions(station).catch(() => null);
      if (options) await reconcilePending(store, pending, options);
    }
    const revisions = await store.listRevisions({ stationId: own.id, namespaceKey: own.namespaceKey,
      channelGroup: input.channelGroup || null, limit: limit + 1, beforeId: input.beforeId ? Number(input.beforeId) : undefined });
    return { revisions: revisions.slice(0, limit).map(publicRevision), hasMore: revisions.length > limit };
  });
}

async function publish(rt, station, own, { options }, inputs, plan, { channelGroup, actor, floorCny = null, sourceRevisionId = null, note = "" }) {
  if (ownStationOf(rt)?.id !== own.id) throw stalePricing();
  if (own.sellRate < 0.000001 || own.sellRate > 999999.999999) throw pricingInputError("自营站点售价超出可记录的范围");
  const store = groupPricingStoreOf(rt), before = tablesOf(options);
  const summary = [...(note ? `${plan.summary}。${note}` : plan.summary)].slice(0, 255).join("");
  const revision = await store.createRevision({ stationId: own.id, namespaceKey: own.namespaceKey, channelGroup, actor,
    kind: sourceRevisionId == null ? "apply" : "rollback", sourceRevisionId, sellRate: own.sellRate,
    sellRateConfigured: own.sellRateConfigured, floorCny, summary, before, target: plan.target, changes: plan.changes, createdAtMs: Date.now() });
  let writeError = null, acknowledged = 0;
  try {
    for (const key of plan.steps) {
      await updateOwnOption(station, key, plan.target[key === "GroupRatio" ? "groupRatio" : "groupGroupRatio"]);
      acknowledged++;
    }
  } catch (error) { writeError = error; }
  invalidateOwnOptionShare(station);
  if (rt._userGroups) delete rt._userGroups.ratios;
  const readback = await readOptions(station).catch(() => null);
  const writeDenied = writeError?.code === ACCESS_TOKEN_SCOPE_DENIED || writeError?.code === "OWN_OPTION_WRITE_DENIED";
  const tokenInvalid = writeError?.code === ACCESS_TOKEN_LEGACY_RETIRED || writeError?.code === "OWN_OPTION_TOKEN_INVALID";
  const rejected = acknowledged === 0 && (writeDenied || tokenInvalid);
  const actual = readback && tablesOf(readback);
  const observed = actual ? reconcileActualState({ ...revision, actual }) : { status: rejected ? "failed" : "unverified", changes: revision.changes };
  const errorMessage = observed.status === "applied" ? null : tokenInvalid ? "主站的访问令牌无效或已过期" :
    writeDenied ? "没有权限修改主站价格" : WRITE_RESULTS[observed.status];
  const saved = publicRevision(await store.updateRevision(revision.id, { ...observed, after: actual, errorMessage, updatedAtMs: Date.now() }));
  if (observed.status === "applied") {
    const baseHash = pricingBaseHash({ ...own, authVersion: station.authVersion || 1, ...readback });
    return { ok: true, status: "applied", revision: saved, data: pricingPage(own, { options: readback, asOf: Date.now(), baseHash }, inputs) };
  }
  if (rejected && writeDenied && ["unchanged", "failed"].includes(observed.status)) {
    throw pricingError("OWN_OPTION_WRITE_DENIED", errorMessage, {
      reason: writeError.reason ?? "scope", scope: writeError.code === ACCESS_TOKEN_SCOPE_DENIED ? writeError.scope || "option:write" : null,
    });
  }
  const code = observed.status === "partial" ? "OWN_OPTION_PARTIAL_WRITE" : observed.status === "unverified" ? "OWN_OPTION_UNVERIFIED" : "OWN_OPTION_WRITE_FAILED";
  throw pricingError(code, errorMessage, { revision: saved });
}

export function applyGroupPricing(rt, input, { actor }) {
  const byCustomer = input != null && Object.hasOwn(input, "userGroup");
  if (!input || !validHash(input.baseHash) || byCustomer === Object.hasOwn(input, "channelGroup") ||
    !nameIsValid(byCustomer ? input.userGroup : input.channelGroup) ||
    input.note != null && (typeof input.note !== "string" || [...input.note].length > 128) ||
    input.floorCny != null && (!Number.isFinite(input.floorCny) || input.floorCny < 0 || input.floorCny > 999999.999999)) {
    throw pricingInputError("请检查要修改的分组、最低价和备注");
  }
  const { channelGroup = null, userGroup, floorCny, publicChange, overrideChanges = [] } = input;
  return withOwn(rt, true, async (station, own) => {
    const current = await readCurrent(rt, station, own, true);
    if (current.baseHash !== input.baseHash) throw stalePricing();
    const tables = current.options;
    if (byCustomer) {
      const inputs = await readPageInputs(rt, station, own);
      if (!Object.hasOwn(tables.groupGroupRatio, userGroup) && !inputs.users.some(user => user.group === userGroup)) {
        throw pricingInputError("找不到要修改的用户组");
      }
      const activeChannelGroups = new Set(inputs.channels.flatMap(channel => channel.groups));
      const plan = planGroupPricingCustomerApply({ ...tables, userGroup, sellRate: own.sellRate, floorCny,
        changes: input.changes, activeChannelGroups });
      return publish(rt, station, own, current, inputs, plan, { channelGroup: null, actor, floorCny, note: input.note?.trim() });
    }
    const plan = planGroupPricingApply({ ...current.options, channelGroup, sellRate: own.sellRate, floorCny, publicChange, overrideChanges });
    const inputs = await readPageInputs(rt, station, own);
    const existingGroup = Object.hasOwn(tables.groupRatio, channelGroup) || inputs.channels.some(channel => channel.groups.includes(channelGroup)) ||
      Object.values(tables.groupGroupRatio).some(overrides => Object.hasOwn(overrides, channelGroup));
    if (!existingGroup) throw pricingInputError("找不到要修改的渠道分组");
    const userGroups = new Set(inputs.users.map(user => user.group));
    for (const change of plan.changes) {
      if (change.target === "override" && !Object.hasOwn(tables.groupGroupRatio, change.userGroup) && !userGroups.has(change.userGroup)) {
        throw pricingInputError("找不到要修改的用户组");
      }
    }
    return publish(rt, station, own, current, inputs, plan, { channelGroup, actor, floorCny, note: input.note?.trim() });
  });
}

export function rollbackGroupPricing(rt, input, { actor }) {
  if (!input || !validId(input.revisionId) || !validHash(input.baseHash) || input.dryRun != null && typeof input.dryRun !== "boolean") {
    throw pricingInputError("请先选择要恢复的改价记录");
  }
  return withOwn(rt, true, async (station, own) => {
    const current = await readCurrent(rt, station, own, true);
    if (current.baseHash !== input.baseHash) throw stalePricing();
    const revision = await groupPricingStoreOf(rt).getRevision(Number(input.revisionId));
    if (!revision || revision.stationId !== own.id || revision.namespaceKey !== own.namespaceKey || !["applied", "partial"].includes(revision.status)) {
      throw pricingInputError("找不到可恢复的改价记录");
    }
    const channelGroup = revision.channelGroup ?? null;
    const plan = planGroupPricingRollback({ currentGroupRatio: current.options.groupRatio,
      currentGroupGroupRatio: current.options.groupGroupRatio, revision, sellRate: own.sellRate });
    if (input.dryRun) return { ok: true, preview: { revisionId: revision.id, channelGroup, changes: plan.changes, conflicts: plan.conflicts } };
    if (plan.conflicts.length) throw pricingError("PRICING_ROLLBACK_CONFLICT", "这些价格后来改过，请重新查看", { conflicts: plan.conflicts });
    const inputs = await readPageInputs(rt, station, own);
    return publish(rt, station, own, current, inputs, plan, { channelGroup, actor, sourceRevisionId: revision.id });
  });
}
