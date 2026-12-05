import { createHmac, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ACCESS_TOKEN_LEGACY_RETIRED, ACCESS_TOKEN_SCOPE_DENIED, validAccessTokenScope } from "../lib/access-token-scopes.js";
import { businessTimeZone } from "../lib/business-time.js";
import { planChannelGroupCreate, planChannelGroupVisibility, planGroupPricingApply, planGroupPricingCustomerApply, planGroupPricingRollback,
  pricingBaseHash, pricingGroupNameIsValid as nameIsValid, pricingInputError, reconcileActualState, roundRatio } from "../lib/group-pricing.js";
import { accountIdentityNamespaceKey, invalidateOwnOptionShare, queryAccountIdentity, queryOwnUserAssignmentVersion, readOwnGroupRatiosStrict,
  readOwnUserForAssignment, updateOwnOption, updateOwnUserGroup } from "../lib/providers.js";
import { groupPricingStoreOf } from "./group-pricing-store.js";
import { ownChannelList, refreshVerifiedOwnUsers, sharedOwnChannelList, sharedOwnUsers } from "./own-helpers.js";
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
const validNote = (note) => note == null || typeof note === "string" && [...note].length <= 128;
const ratioIn = (record, key) => Object.hasOwn(record, key) ? record[key] : null;
const optionFields = { GroupRatio: "groupRatio", GroupGroupRatio: "groupGroupRatio", UserUsableGroups: "userUsableGroupsRaw" };
const ratioAliases = { GroupRatio: "group_ratio_setting.group_ratio", GroupGroupRatio: "group_ratio_setting.group_group_ratio" };
function assertWritablePricingOptions({ customizedAliasKeys }, steps) {
  if (steps.some(key => customizedAliasKeys.includes(ratioAliases[key]))) {
    throw pricingError("GROUP_RATIO_MALFORMED", "主站有两份分组倍率设置，请先在主站整理后再修改");
  }
}
const tablesOf = ({ groupRatio, groupGroupRatio, userUsableGroupsRaw }, withVisibility) => ({ groupRatio, groupGroupRatio,
  ...(withVisibility ? { userUsableGroupsRaw } : {}) });
const managesVisibility = revision => revision.changes.some(change => change.target === "channel_group_visibility");
const specialGroupReferences = groups => Object.values(groups).flatMap(rules =>
  (Array.isArray(rules) ? rules : Object.keys(rules)).map(name => name.replace(/^[+-]:/, "")));
const pricingStateHash = (own, authVersion, options, channelMeta) => pricingBaseHash({ ...own, authVersion, ...options,
  channelMeta: Object.fromEntries([...channelMeta].map(([name, row]) => [name, [row.savedDescription, row.createdByConsole]])) });
const USER_ASSIGN_VERSIONS = ["1.0.0-rc.51"];
const USER_PREVIEW_TTL_MS = 10 * 60000;

const STATUS = new Map([
  ["PRICING_INVALID_INPUT", 400], ["OWN_STATION_UNSET", 404], ["GROUP_RATIO_MALFORMED", 422],
  ["OWN_OPTION_READ_DENIED", 403], ["OWN_OPTION_WRITE_DENIED", 403], ["PRICING_STALE", 409],
  ["PRICING_UNRESOLVED_PENDING", 409], ["PRICING_ROLLBACK_CONFLICT", 409], ["UPSTREAM_UNAVAILABLE", 502],
  ["OWN_OPTION_PARTIAL_WRITE", 502], ["OWN_OPTION_UNVERIFIED", 502], ["OWN_OPTION_WRITE_FAILED", 502],
  ["PRICING_GROUP_EXISTS", 409], ["PRICING_CATALOGUE_UNAVAILABLE", 502],
  ["USER_ASSIGN_DISABLED", 403], ["OWN_USER_ACCESS_DENIED", 403], ["OWN_USER_TOKEN_INVALID", 502],
  ["USER_ASSIGN_USER_NOT_FOUND", 404], ["USER_ASSIGN_STALE", 409], ["USER_ASSIGN_UNRESOLVED_PENDING", 409],
  ["USER_ASSIGN_APPLIED_POST_ERROR", 502], ["USER_ASSIGN_UNCHANGED", 502], ["USER_ASSIGN_UNVERIFIED", 502],
  ["USER_ASSIGN_AUDIT_UNAVAILABLE", 500],
]);

export function groupPricingErrorResponse(error) {
  const status = STATUS.get(error?.code);
  if (!status) return null;
  const { code, message, reason, scope, revision, pendingRevision, conflicts, assignment } = error;
  const safeScope = validAccessTokenScope(scope);
  return { status, body: { error: message, code, ...(reason ? { reason } : {}),
    ...(safeScope != null || reason && code.startsWith("OWN_OPTION_") ? { scope: safeScope ?? null } : {}),
    ...(revision ? { revision } : {}), ...(pendingRevision ? { pendingRevision } : {}), ...(conflicts ? { conflicts } : {}),
    ...(assignment ? { assignment } : {}) } };
}

function publicRevision({ namespaceKey, before, target, after, ...revision }) { return revision; }

async function withOwn(rt, writing, run, mode) {
  const station = ownStationOf(rt);
  if (!station) {
    if (writing) throw stalePricing();
    throw pricingError("OWN_STATION_UNSET", "请先设置自营站点");
  }
  return rt.store.withStationLocks([station.id], async () => {
    const current = ownStationOf(rt);
    if (current?.id !== station.id) {
      if (mode === "assign") throw staleAssignment();
      if (writing || current) throw stalePricing();
      throw pricingError("OWN_STATION_UNSET", "请先设置自营站点");
    }
    let version;
    if (mode === "assign") {
      version = await queryOwnUserAssignmentVersion(current).catch(() => { throw unavailable(); });
      if (!USER_ASSIGN_VERSIONS.includes(version)) {
        throw pricingError("USER_ASSIGN_DISABLED", "当前主站版本暂不支持从控制台换组", { reason: "unsupported_version" });
      }
    }
    const identity = await queryAccountIdentity(current, { redirect: "manual" }).catch(error => {
      throw mode ? assignmentReadError(error) : unavailable();
    });
    const namespaceKey = accountIdentityNamespaceKey(identity);
    const rate = Number(current.cnyPerUsd);
    const sellRateConfigured = Number.isFinite(rate) && rate > 0;
    return run(current, { id: current.id, name: current.name, namespaceKey, sellRate: sellRateConfigured ? rate : 1, sellRateConfigured }, version);
  });
}

async function readOptions(station, { requireUsableGroups = false, forAssignment = false } = {}) {
  const settings = await readOwnGroupRatiosStrict(station, { requireUsableGroups }).catch(error => {
    if (error.code === "GROUP_RATIO_MALFORMED") throw error;
    throw forAssignment ? assignmentReadError(error) : unavailable();
  });
  if (settings.denied && forAssignment) {
    throw pricingError("OWN_USER_ACCESS_DENIED", "没有权限读取主站价格", {
      reason: settings.denied === "scope" ? "scope" : "role", scope: settings.scope,
    });
  }
  if (settings.denied) throw pricingError("OWN_OPTION_READ_DENIED", "没有权限读取主站价格", { reason: settings.denied, scope: settings.scope });
  return settings;
}

async function saveRevisionChannelMeta(store, revision, actual, changes, updatedAtMs) {
  const { savedDescription } = revision.target;
  const creating = revision.kind === "create_channel_group";
  if (savedDescription === undefined) return null;
  const confirmed = creating ? actual && Object.hasOwn(actual.groupRatio, revision.channelGroup)
    : changes.some(change => change.target === "channel_group_visibility" && change.applied === true);
  if (!confirmed) return null;
  return store.upsertChannelGroupMeta({ stationId: revision.stationId, namespaceKey: revision.namespaceKey,
    groupName: revision.channelGroup, savedDescription, createdByConsole: creating, updatedAtMs });
}

async function reconcilePending(store, pending, options) {
  const withVisibility = managesVisibility(pending);
  if (withVisibility && options.userUsableGroupsRaw == null) return false;
  const actual = tablesOf(options, Object.hasOwn(pending.target, "userUsableGroupsRaw"));
  const observed = reconcileActualState({ ...pending, actual });
  const updatedAtMs = Date.now();
  await saveRevisionChannelMeta(store, pending, actual, observed.changes, updatedAtMs);
  await store.updateRevision(pending.id, { ...observed, after: actual, errorMessage: WRITE_RESULTS[observed.status] ?? null, updatedAtMs });
  return true;
}

async function readCurrent(rt, station, own, writing, { requireUsableGroups = false } = {}) {
  const store = groupPricingStoreOf(rt);
  const pending = await store.latestPendingRevision(own.id, own.namespaceKey);
  const options = await readOptions(station, { requireUsableGroups }).catch(error => {
    if (requireUsableGroups && error.code === "GROUP_RATIO_MALFORMED") throw error;
    if (writing && pending) throw pricingError("PRICING_UNRESOLVED_PENDING", "上次修改的结果还不能确认", { pendingRevision: publicRevision(pending) });
    if (writing && error.code === "OWN_OPTION_READ_DENIED") {
      throw pricingError("OWN_OPTION_WRITE_DENIED", "修改价格前需要先读取主站价格", { reason: error.reason, scope: error.scope });
    }
    throw error;
  });
  const pendingRevision = pending && !await reconcilePending(store, pending, options) ? publicRevision(pending) : null;
  if (writing && pendingRevision) throw pricingError("PRICING_UNRESOLVED_PENDING", "上次修改的结果还不能确认", { pendingRevision });
  const metadata = await store.listChannelGroupMeta(own.id, own.namespaceKey);
  const channelMeta = new Map(metadata.map(row => [row.groupName, row]));
  const authVersion = station.authVersion || 1;
  return { options, asOf: Date.now(), authVersion, channelMeta, baseHash: pricingStateHash(own, authVersion, options, channelMeta), pendingRevision };
}

const localDirectory = (rt, stationId) => rt._userOpsDirectory?.stationId === stationId
  ? rt._userOpsDirectory
  : (rt._userOpsStore || (typeof rt.pool?.query === "function" ? (rt._userOpsStore = new UserOpsStore(rt.pool)) : null))?.getDirectory(stationId);

async function readPageInputs(rt, station, own, { refreshChannels = false } = {}) {
  const [users, allChannels, sources] = await Promise.all([
    localDirectory(rt, own.id),
    ownChannelList(rt, station, { refresh: refreshChannels }).catch(() => { throw unavailable(); }),
    rt.reconciliation?.cachedGroupPricingSources?.(own, own.namespaceKey),
  ]);
  return { users: users?.users ?? [], allChannels, channels: allChannels.filter(channel => channel.status === 1),
    sources: sources ?? new Map() };
}

function pricingPage(own, { options, asOf, baseHash, channelMeta, pendingRevision = null }, { allChannels, users, sources }) {
  const { groupRatio, groupGroupRatio, userUsableGroups, specialUsableGroups, autoGroups, aliasKeysPresent } = options;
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
  const groups = new Map();
  const channelGroup = name => {
    if (!groups.has(name)) groups.set(name, { sources: [], overrides: [], disabledChannelCount: 0 });
    return groups.get(name);
  };
  for (const name of Object.keys(groupRatio)) channelGroup(name);
  for (const channel of allChannels) {
    for (const name of channel.groups) {
      const group = channelGroup(name);
      if (channel.status !== 1) {
        group.disabledChannelCount++;
        continue;
      }
      group.sources.push({ channelId: channel.id, channelName: channel.name, ...(sources.get(channel.id) ?? {
        upstreamStationId: null, upstreamName: null, kind: "unknown", costCny: null, upstreamRatio: null,
        buyRate: null, observedAtMs: null, reason: "这个渠道未关联上游",
      }) });
    }
  }
  for (const [userGroup, overrides] of Object.entries(groupGroupRatio)) {
    for (const [name, ratio] of Object.entries(overrides)) {
      channelGroup(name).overrides.push({ userGroup, ratio, ...counts.get(userGroup) });
    }
  }
  const hasUsableList = Object.keys(userUsableGroups).length > 0;
  const specialRuleCounts = new Map();
  for (const name of specialGroupReferences(specialUsableGroups)) specialRuleCounts.set(name, (specialRuleCounts.get(name) ?? 0) + 1);
  // 过滤纯客户用户组占位（无启用渠道、无客户专属价指向它，且本身是客户用户组或不在用户可用分组里），避免把几十个客户名混进渠道分组栏。
  const isCustomerPlaceholder = (name, group) =>
    group.sources.length === 0 && group.disabledChannelCount === 0 && group.overrides.length === 0 && name !== "default" &&
    !channelMeta.has(name) &&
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
    const metadata = channelMeta.get(name);
    const defaultUsable = Object.hasOwn(userUsableGroups, name);
    const upstreamDescription = defaultUsable ? userUsableGroups[name] || null : null;
    const savedDescription = metadata?.savedDescription || null;
    return { name, description: defaultUsable ? upstreamDescription : savedDescription, defaultUsable, upstreamDescription, savedDescription,
      disabledChannelCount: group.disabledChannelCount, managedByConsole: metadata?.createdByConsole === true,
      inAutoGroups: autoGroups.includes(name), specialUsableRuleCount: specialRuleCounts.get(name) ?? 0,
      inGroupRatio, publicRatio, publicPriceCny, overrideCount: overrides.length, belowCostCount, channelCount: totalChannels, cost, overrides };
  });
  return { own, asOf, tz: businessTimeZone(), baseHash, aliasKeysPresent, pendingRevision,
    assignableUserGroups: Object.keys(groupRatio).filter(name => name !== "auto").sort((a, b) => a.localeCompare(b)),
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

async function publish(rt, station, own, { options, channelMeta, authVersion }, inputs, plan, { channelGroup, actor, floorCny = null, sourceRevisionId = null,
  kind = sourceRevisionId == null ? "apply" : "rollback", note = "", savedDescription }) {
  if (ownStationOf(rt)?.id !== own.id) throw stalePricing();
  if (own.sellRate < 0.000001 || own.sellRate > 999999.999999) throw pricingInputError("自营站点售价超出可记录的范围");
  if (savedDescription !== undefined && Buffer.byteLength(savedDescription, "utf8") > 60000) {
    throw pricingInputError("分组说明过长，请填写较短的说明后再试");
  }
  const creatingChannelGroup = kind === "create_channel_group";
  if (!creatingChannelGroup) assertWritablePricingOptions(options, plan.steps);
  const withVisibility = managesVisibility(plan);
  const store = groupPricingStoreOf(rt), before = tablesOf(options, Object.hasOwn(plan.target, "userUsableGroupsRaw"));
  const target = savedDescription === undefined ? plan.target : { ...plan.target, savedDescription };
  if (savedDescription !== undefined) before.savedDescription = channelMeta.get(channelGroup)?.savedDescription ?? null;
  const summary = [...(note ? `${plan.summary}。${note}` : plan.summary)].slice(0, 255).join("");
  const revision = await store.createRevision({ stationId: own.id, namespaceKey: own.namespaceKey, channelGroup, actor, kind,
    sourceRevisionId, sellRate: own.sellRate, sellRateConfigured: own.sellRateConfigured, floorCny, summary,
    before, target, changes: plan.changes, createdAtMs: Date.now() });
  const registeringUser = plan.changes.some(change => change.target === "user_group_register");
  let writeError = null, acknowledged = 0, intermediateMismatch = false, intermediate = null;
  try {
    for (const key of plan.steps) {
      await updateOwnOption(station, key, target[optionFields[key]]);
      acknowledged++;
      if (key === "GroupGroupRatio" && registeringUser) {
        intermediate = await readOptions(station);
        const expected = { ...options, groupGroupRatio: target.groupGroupRatio };
        intermediateMismatch = pricingBaseHash(intermediate) !== pricingBaseHash(expected);
      }
      if (key === "GroupRatio" && creatingChannelGroup && withVisibility) {
        intermediate = await readOptions(station, { requireUsableGroups: true }).catch(error => {
          if (error.code === "GROUP_RATIO_MALFORMED") intermediateMismatch = true;
          throw error;
        });
        intermediateMismatch = !isDeepStrictEqual(intermediate.groupRatio, target.groupRatio) ||
          !isDeepStrictEqual(intermediate.userUsableGroupsRaw, before.userUsableGroupsRaw) ||
          !isDeepStrictEqual(intermediate.groupGroupRatio, before.groupGroupRatio) ||
          !isDeepStrictEqual(intermediate.specialUsableGroups, options.specialUsableGroups) ||
          !isDeepStrictEqual(intermediate.autoGroups, options.autoGroups);
      }
      if (intermediateMismatch) break;
    }
  } catch (error) { writeError = error; }
  invalidateOwnOptionShare(station);
  if (rt._userGroups) delete rt._userGroups.ratios;
  const readback = await readOptions(station).catch(() => intermediateMismatch ? intermediate : null);
  const writeDenied = writeError?.code === ACCESS_TOKEN_SCOPE_DENIED || writeError?.code === "OWN_OPTION_WRITE_DENIED";
  const tokenInvalid = writeError?.code === ACCESS_TOKEN_LEGACY_RETIRED || writeError?.code === "OWN_OPTION_TOKEN_INVALID";
  const rejected = acknowledged === 0 && (writeDenied || tokenInvalid);
  const actual = readback && tablesOf(readback, Object.hasOwn(target, "userUsableGroupsRaw"));
  const observed = actual ? reconcileActualState({ ...revision, actual })
    : { status: rejected ? "failed" : "unverified", changes: revision.changes };
  if (withVisibility && actual && actual.userUsableGroupsRaw == null) observed.status = rejected ? "failed" : "unverified";
  if (intermediateMismatch && actual) {
    observed.status = "partial";
    if (creatingChannelGroup) observed.changes[1] = { ...observed.changes[1], applied: false };
  }
  const errorMessage = observed.status === "applied" ? null : tokenInvalid ? "主站的访问令牌无效或已过期" :
    writeDenied ? "没有权限修改主站价格" : observed.status === "partial" && (creatingChannelGroup || withVisibility)
      ? "主站只改了部分分组设置" : WRITE_RESULTS[observed.status];
  const updatedAtMs = Date.now();
  const metadata = await saveRevisionChannelMeta(store, revision, readback ?? intermediate, observed.changes, updatedAtMs);
  if (metadata) channelMeta.set(channelGroup, metadata);
  const saved = publicRevision(await store.updateRevision(revision.id, { ...observed, after: actual, errorMessage, updatedAtMs }));
  if (observed.status === "applied") {
    const baseHash = pricingStateHash(own, authVersion, readback, channelMeta);
    return { ok: true, status: "applied", revision: saved,
      data: pricingPage(own, { options: readback, asOf: Date.now(), baseHash, channelMeta }, inputs) };
  }
  if (rejected && writeDenied && ["unchanged", "failed"].includes(observed.status)) {
    throw pricingError("OWN_OPTION_WRITE_DENIED", errorMessage, {
      reason: writeError.reason ?? "scope", scope: writeError.code === ACCESS_TOKEN_SCOPE_DENIED ? writeError.scope || "option:write" : null,
      ...(creatingChannelGroup || withVisibility ? { revision: saved } : {}),
    });
  }
  const code = observed.status === "partial" ? "OWN_OPTION_PARTIAL_WRITE" : observed.status === "unverified" ? "OWN_OPTION_UNVERIFIED" : "OWN_OPTION_WRITE_FAILED";
  throw pricingError(code, errorMessage, { revision: saved });
}

export function applyGroupPricing(rt, input, { actor }) {
  const byCustomer = input != null && Object.hasOwn(input, "userGroup");
  if (!input || Object.hasOwn(input, "createUserGroup") || Object.hasOwn(input, "registerRatio") ||
    !validHash(input.baseHash) || byCustomer === Object.hasOwn(input, "channelGroup") ||
    !nameIsValid(byCustomer ? input.userGroup : input.channelGroup) ||
    !validNote(input.note) ||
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
    const existingGroup = Object.hasOwn(tables.groupRatio, channelGroup) || inputs.allChannels.some(channel => channel.groups.includes(channelGroup)) ||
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

const assignableGroupName = (group) => typeof group === "string" && group.trim() !== "" && [...group].length <= 64 && group !== "auto";

function channelGroupEdit(input) {
  const name = typeof input?.name === "string" ? input.name.trim() : "";
  const { description = "", defaultUsable, baseHash, confirmed, note } = input ?? {};
  if (!assignableGroupName(name) || /[,\p{Cc}]/u.test(name) ||
    typeof description !== "string" || /\p{Cc}/u.test(description) || [...description.trim()].length > 200 ||
    typeof defaultUsable !== "boolean" || confirmed !== true || !validHash(baseHash) || !validNote(note)) {
    throw pricingInputError("请检查渠道分组名称、说明和默认可用性");
  }
  return { name, description: description.trim(), defaultUsable };
}

export function createGroupPricingChannelGroup(rt, input, { actor }) {
  const edit = channelGroupEdit(input);
  const { name, description } = edit;
  const lowerName = name.toLowerCase();
  if (lowerName === "default" || lowerName === "auto") throw pricingInputError("这个分组名已保留，请换一个名字");
  const { baseHash, note } = input;
  const publicRatio = roundRatio(input.publicRatio);
  return withOwn(rt, true, async (station, own) => {
    const allUsers = await refreshVerifiedOwnUsers(rt, station, own.namespaceKey).catch(() => null);
    if (!allUsers) throw pricingError("PRICING_CATALOGUE_UNAVAILABLE", "暂时读不到当前用户目录，请等主站资料同步后再试");
    const allChannels = await ownChannelList(rt, station, { refresh: true }).catch(() => { throw unavailable(); });
    const current = await readCurrent(rt, station, own, true, { requireUsableGroups: true });
    if (current.baseHash !== baseHash) throw stalePricing();
    assertWritablePricingOptions(current.options, ["GroupRatio"]);
    const { groupRatio, groupGroupRatio, userUsableGroupsRaw, specialUsableGroups, autoGroups } = current.options;
    if (Object.hasOwn(groupRatio, name) || Object.hasOwn(userUsableGroupsRaw, name) || Object.hasOwn(groupGroupRatio, name) ||
      Object.values(groupGroupRatio).some(overrides => Object.hasOwn(overrides, name)) || Object.hasOwn(specialUsableGroups, name) ||
      specialGroupReferences(specialUsableGroups).includes(name) || autoGroups.includes(name) ||
      allUsers.some(user => user.group === name) || allChannels.some(channel => channel.groups.some(group => group.toLowerCase() === lowerName))) {
      throw pricingError("PRICING_GROUP_EXISTS", "主站已经有这个分组名，请换一个名字");
    }
    const plan = planChannelGroupCreate({ ...current.options, ...edit, publicRatio, sellRate: own.sellRate });
    const inputs = await readPageInputs(rt, station, own);
    return publish(rt, station, own, current, inputs, plan, { channelGroup: name, actor, kind: "create_channel_group",
      note: note?.trim(), savedDescription: description });
  });
}

export function updateGroupPricingChannelGroupVisibility(rt, input, { actor }) {
  const edit = channelGroupEdit(input);
  const { name, description, defaultUsable } = edit;
  return withOwn(rt, true, async (station, own) => {
    const current = await readCurrent(rt, station, own, true, { requireUsableGroups: true });
    if (current.baseHash !== input.baseHash) throw stalePricing();
    const inputs = await readPageInputs(rt, station, own);
    const group = pricingPage(own, current, inputs).channelGroups.find(group => group.name === name);
    if (!group) throw pricingInputError("找不到可修改的渠道分组");
    if (defaultUsable && !Object.hasOwn(current.options.groupRatio, name)) {
      throw pricingInputError("请先为该渠道分组保存公开价，再加入默认可用组");
    }
    if (!group.defaultUsable && !defaultUsable) {
      const { channelMeta, authVersion, options } = current;
      const prior = channelMeta.get(name)?.savedDescription ?? "";
      if (description === prior) throw pricingInputError("没有需要修改的说明");
      const metadata = await groupPricingStoreOf(rt).upsertChannelGroupMeta({ stationId: own.id, namespaceKey: own.namespaceKey,
        groupName: name, savedDescription: description, updatedAtMs: Date.now() });
      channelMeta.set(name, metadata);
      const baseHash = pricingStateHash(own, authVersion, options, channelMeta);
      return { ok: true, status: "applied", localOnly: true, revision: null, data: pricingPage(own, { ...current, baseHash }, inputs) };
    }
    const plan = planChannelGroupVisibility({ ...current.options, ...edit });
    if (!plan.changes.length) throw pricingInputError("没有需要修改的分组设置");
    const savedDescription = defaultUsable ? description : description || plan.changes[0].beforeDescription;
    return publish(rt, station, own, current, inputs, plan, { channelGroup: name, actor, kind: "channel_visibility",
      note: input.note?.trim(), savedDescription });
  });
}

export function createGroupPricingCustomerGroup(rt, input, { actor }) {
  const userGroup = typeof input?.userGroup === "string" ? input.userGroup.trim() : "";
  if (!validHash(input?.baseHash) || input.confirmed !== true || !assignableGroupName(userGroup) || userGroup === "default" ||
    /[,\p{Cc}]/u.test(userGroup) || typeof input.registerRatio !== "number" || !validNote(input.note) ||
    input.floorCny != null && (!Number.isFinite(input.floorCny) || input.floorCny < 0 || input.floorCny > 999999.999999)) {
    throw pricingInputError("请检查新建分组、倍率、最低价和备注");
  }
  return withOwn(rt, true, async (station, own) => {
    const allUsers = sharedOwnUsers(rt, station, own.namespaceKey);
    if (!allUsers) throw pricingError("PRICING_CATALOGUE_UNAVAILABLE", "暂时读不到当前用户目录，请等主站资料同步后再试");
    const inputs = await readPageInputs(rt, station, own, { refreshChannels: true });
    const current = await readCurrent(rt, station, own, true, { requireUsableGroups: true });
    if (current.baseHash !== input.baseHash) throw stalePricing();
    const { groupRatio, groupGroupRatio, userUsableGroups } = current.options;
    const activeChannelGroups = new Set(inputs.channels.flatMap(channel => channel.groups));
    if (Object.hasOwn(groupRatio, userGroup) || Object.hasOwn(groupGroupRatio, userGroup) || Object.hasOwn(userUsableGroups, userGroup) ||
      Object.values(groupGroupRatio).some(overrides => Object.hasOwn(overrides, userGroup)) || activeChannelGroups.has(userGroup) ||
      allUsers.some(user => user.group === userGroup)) {
      throw pricingError("PRICING_GROUP_EXISTS", "主站已经有这个分组名，请换一个名字");
    }
    const plan = planGroupPricingCustomerApply({ groupRatio, groupGroupRatio, userGroup, sellRate: own.sellRate, changes: input.changes,
      activeChannelGroups, floorCny: input.floorCny, registerRatio: input.registerRatio });
    return publish(rt, station, own, current, inputs, plan, { channelGroup: null, actor, floorCny: input.floorCny, note: input.note?.trim() });
  });
}

export function rollbackGroupPricing(rt, input, { actor }) {
  if (!input || !validId(input.revisionId) || !validHash(input.baseHash) || input.dryRun != null && typeof input.dryRun !== "boolean") {
    throw pricingInputError("请先选择要恢复的改价记录");
  }
  return withOwn(rt, true, async (station, own) => {
    const store = groupPricingStoreOf(rt), revisionId = Number(input.revisionId);
    let revision = await store.getRevision(revisionId);
    const hasVisibility = revision?.stationId === own.id && revision.namespaceKey === own.namespaceKey && managesVisibility(revision);
    const current = await readCurrent(rt, station, own, true, { requireUsableGroups: hasVisibility });
    if (current.baseHash !== input.baseHash) throw stalePricing();
    if (revision && ["pending", "unverified"].includes(revision.status)) revision = await store.getRevision(revisionId);
    if (!revision || revision.stationId !== own.id || revision.namespaceKey !== own.namespaceKey || !["applied", "partial"].includes(revision.status)) {
      throw pricingInputError("找不到可恢复的改价记录");
    }
    const channelGroup = revision.channelGroup ?? null;
    const protectedChannelGroups = new Set([...current.channelMeta.values()].filter(row => row.createdByConsole).map(row => row.groupName));
    const plan = planGroupPricingRollback({ currentGroupRatio: current.options.groupRatio,
      currentGroupGroupRatio: current.options.groupGroupRatio, currentUserUsableGroupsRaw: current.options.userUsableGroupsRaw,
      revision, sellRate: own.sellRate, protectedChannelGroups });
    const { changes, conflicts, retainedUserGroups, retainedChannelGroups } = plan;
    const retained = { retainedUserGroups, ...(retainedChannelGroups ? { retainedChannelGroups } : {}) };
    const visibility = changes.find(change => change.target === "channel_group_visibility");
    const savedDescription = visibility && (visibility.afterDefaultUsable ? visibility.afterDescription
      : revision.before.savedDescription ?? visibility.beforeDescription);
    if (visibility) {
      const currentDescription = current.channelMeta.get(channelGroup)?.savedDescription ?? "";
      const expectedDescription = revision.target.savedDescription;
      if (currentDescription !== savedDescription && currentDescription !== expectedDescription) {
        const currentDefaultUsable = Object.hasOwn(current.options.userUsableGroupsRaw, channelGroup);
        conflicts.push({ target: "channel_group_visibility", channelGroup, userGroup: null, expectedDescription, currentDescription,
          expectedDefaultUsable: visibility.beforeDefaultUsable, currentDefaultUsable });
      }
    }
    if (input.dryRun) return { ok: true, preview: { revisionId: revision.id, channelGroup,
      changes: conflicts.length ? [] : changes, conflicts, ...retained } };
    if (conflicts.length) throw pricingError("PRICING_ROLLBACK_CONFLICT", hasVisibility ? "这些分组设置后来改过，请重新查看" : "这些价格后来改过，请重新查看", { conflicts });
    if (!changes.length && !retainedChannelGroups) throw pricingInputError("这次改价没有可恢复的价格");
    const inputs = await readPageInputs(rt, station, own);
    if (!changes.length) return { ok: true, status: "applied", revision: null, data: pricingPage(own, current, inputs), ...retained };
    const result = await publish(rt, station, own, current, inputs, plan, { channelGroup, actor, sourceRevisionId: revision.id, savedDescription });
    return { ...result, ...retained };
  });
}

function assignmentReadError(error) {
  if (error.code === "OWN_USER_ACCESS_DENIED" || error.code === "OWN_USER_TOKEN_INVALID") return error;
  if (error.upstream?.status === 401 || error.code === ACCESS_TOKEN_LEGACY_RETIRED || error.code === "OWN_OPTION_TOKEN_INVALID") {
    return pricingError("OWN_USER_TOKEN_INVALID", "主站的访问令牌无效或已过期");
  }
  if (error.code === ACCESS_TOKEN_SCOPE_DENIED) {
    return pricingError("OWN_USER_ACCESS_DENIED", "主站的访问令牌缺少所需权限", { reason: "scope", scope: error.scope || undefined });
  }
  if (error.upstream?.status === 403 || error.code === "UPSTREAM_AUTH_DENIED") {
    return pricingError("OWN_USER_ACCESS_DENIED", "当前账号没有权限读取主站用户资料", { reason: "role" });
  }
  return unavailable();
}

const publicAssignment = ({ namespaceKey, previewHash, ...assignment }) => assignment;
const staleAssignment = (reason) => pricingError("USER_ASSIGN_STALE", "用户分组或价格已变化，请重新预览", { reason });
const USER_READ_FAILURES = {
  OWN_USER_TOKEN_INVALID: "token_invalid", USER_ASSIGN_USER_NOT_FOUND: "user_not_found", UPSTREAM_UNAVAILABLE: "upstream_unavailable",
};
function pendingAssignment(row, error) {
  const reason = error?.code === "OWN_USER_ACCESS_DENIED" ? (error.reason === "scope" ? "scope" : "role") : USER_READ_FAILURES[error?.code];
  return pricingError("USER_ASSIGN_UNRESOLVED_PENDING", "上次换组的结果还不能确认", {
    assignment: publicAssignment(row), reason, scope: reason === "scope" ? error.scope : undefined,
  });
}
const auditUnavailable = (row) => pricingError("USER_ASSIGN_AUDIT_UNAVAILABLE", "暂时无法保存切组记录", row && { assignment: publicAssignment(row) });

function requireUserAssignmentEnabled(rt) {
  const enabled = rt?.store?.settings?.groupPricingUserAssignEnabled === true
    || process.env.GROUP_PRICING_USER_ASSIGN_ENABLED === "1";
  if (!enabled) {
    throw pricingError("USER_ASSIGN_DISABLED", "控制台未开通换组", { reason: "disabled" });
  }
}

function assignmentInputIsValid(input) {
  return Number.isSafeInteger(input?.userId) && input.userId > 0 && assignableGroupName(input.toGroup) &&
    (input.pricingRevisionId == null || Number.isSafeInteger(input.pricingRevisionId) && input.pricingRevisionId > 0) &&
    (input.revertAssignmentId == null || Number.isSafeInteger(input.revertAssignmentId) && input.revertAssignmentId > 0);
}

async function readAssignmentUser(station, userId) {
  const user = await readOwnUserForAssignment(station, userId).catch(error => { throw assignmentReadError(error); });
  if (!user) throw pricingError("USER_ASSIGN_USER_NOT_FOUND", "找不到这个主站用户");
  return user;
}

async function readRevertAssignment(store, own, { userId, toGroup, revertAssignmentId }) {
  if (revertAssignmentId == null) return null;
  const row = await store.getAssignment(revertAssignmentId);
  if (!row || row.stationId !== own.id || row.namespaceKey !== own.namespaceKey || !["applied", "applied_post_error"].includes(row.status) ||
    row.userId !== userId || row.fromGroup !== toGroup) throw staleAssignment("revert_source_mismatch");
  return row;
}

async function readAssignmentOptions(store, station, own, { toGroup, pricingRevisionId }) {
  const options = await readOptions(station, { forAssignment: true });
  const { groupRatio, groupGroupRatio } = options;
  if (!Object.hasOwn(groupRatio, toGroup)) throw staleAssignment();
  if (pricingRevisionId != null) {
    const revision = await store.getRevision(pricingRevisionId);
    const target = ratioIn(groupGroupRatio, toGroup) ?? {};
    if (!revision || revision.stationId !== own.id || revision.namespaceKey !== own.namespaceKey || revision.status !== "applied" ||
      !revision.changes.some(change => change.target === "user_group_register" && change.userGroup === toGroup &&
        change.applied === true && change.afterRatio === groupRatio[toGroup]) ||
      revision.changes.some(change => change.target === "override" && (change.userGroup !== toGroup || change.applied !== true ||
        ratioIn(target, change.channelGroup) !== change.afterRatio))) throw staleAssignment();
  }
  return options;
}

function assertUserAssignable(user, revert) {
  if (revert && user.currentGroup !== revert.toGroup) throw staleAssignment("revert_group_changed");
  if (user.role !== 1) throw pricingError("OWN_USER_ACCESS_DENIED", "只允许切换普通用户的分组", { reason: "target_role" });
}

function assignmentBasis(rt, station, { groupRatio, groupGroupRatio }, { currentGroup }, toGroup) {
  const channels = sharedOwnChannelList(rt, station, { requireSource: true });
  const overridesOf = (group) => {
    const table = ratioIn(groupGroupRatio, group) ?? {};
    return Object.keys(table).sort().map(channelGroup => ({ channelGroup, ratio: table[channelGroup] }));
  };
  const oldOverrides = overridesOf(currentGroup), targetOverrides = overridesOf(toGroup);
  const relevantGroups = new Set([...oldOverrides, ...targetOverrides].map(row => row.channelGroup));
  const publicRatios = [...relevantGroups].sort().map(group => [group, ratioIn(groupRatio, group)]);
  return { targetRatio: groupRatio[toGroup], oldOverrides, targetOverrides, publicRatios,
    targetHasEnabledChannel: channels?.some(channel => channel.status === 1 && channel.groups.includes(toGroup)) ?? null };
}

function signAssignment(rt, station, own, version, actor, user, basis, { toGroup, pricingRevisionId, revertAssignmentId, previewExpiresAtMs }) {
  return createHmac("sha256", rt.sessions.secret).update("group-pricing-user-assignment-v2\0").update(JSON.stringify([
    own.id, own.namespaceKey, station.authVersion || 1, version, actor, user, toGroup, pricingRevisionId ?? null, revertAssignmentId ?? null,
    own.sellRate, own.sellRateConfigured, basis, previewExpiresAtMs,
  ])).digest("hex");
}

async function settleUserAssignment(rt, station, row, observedGroup, putError, readError) {
  let status = "unverified", error;
  if (observedGroup === row.toGroup) {
    status = putError === null ? "applied" : "applied_post_error";
    if (status === "applied_post_error") {
      error = pricingError("USER_ASSIGN_APPLIED_POST_ERROR", "用户已切换分组，会话和缓存的更新结果还不能确认");
    }
  } else if (observedGroup === row.fromGroup) {
    status = "unchanged";
    error = ["OWN_USER_ACCESS_DENIED", "OWN_USER_TOKEN_INVALID"].includes(putError?.code) ? putError :
      pricingError("USER_ASSIGN_UNCHANGED", "用户仍在原分组");
  } else {
    const tokenInvalid = putError?.code === "OWN_USER_TOKEN_INVALID" || readError?.code === "OWN_USER_TOKEN_INVALID";
    error = pricingError("USER_ASSIGN_UNVERIFIED", "还不能确认这次换组的结果", tokenInvalid ? { reason: "token_invalid" } : undefined);
  }
  const settled = { observedGroup, status, resultCode: error?.code ?? null, updatedAtMs: Date.now() };
  await groupPricingStoreOf(rt).updateAssignment(row.id, settled).catch(() => { throw auditUnavailable(row); });
  if (observedGroup === row.toGroup) {
    const directory = rt._userOpsDirectory?.stationId === station.id ? rt._userOpsDirectory.users : null;
    for (const list of [directory, sharedOwnUsers(rt, station, row.namespaceKey)]) {
      const entry = list?.find(user => Number(user.id) === row.userId);
      if (entry) entry.group = observedGroup;
    }
  }
  return { assignment: publicAssignment({ ...row, ...settled }), error };
}

export function previewGroupPricingUserAssignment(rt, input, { actor }) {
  requireUserAssignmentEnabled(rt);
  if (!assignmentInputIsValid(input)) throw pricingInputError("请选择用户和目标分组");
  const { userId, toGroup } = input;
  return withOwn(rt, false, async (station, own, version) => {
    const store = groupPricingStoreOf(rt);
    const revert = await readRevertAssignment(store, own, input);
    const pending = await store.latestPendingAssignment(own.id, own.namespaceKey, userId);
    const user = await readAssignmentUser(station, userId).catch(error => {
      throw pending ? pendingAssignment(pending, error) : error;
    });
    if (pending) await settleUserAssignment(rt, station, pending, user.currentGroup);
    assertUserAssignable(user, revert);
    const options = await readAssignmentOptions(store, station, own, input);
    const basis = assignmentBasis(rt, station, options, user, toGroup);
    const { oldOverrides, targetOverrides, targetHasEnabledChannel } = basis;
    const alreadyInGroup = user.currentGroup === toGroup;
    const previewExpiresAtMs = alreadyInGroup ? null : Date.now() + USER_PREVIEW_TTL_MS;
    const userPreviewHash = alreadyInGroup ? null : signAssignment(rt, station, own, version, actor, user, basis, { ...input, previewExpiresAtMs });
    const { id, username, displayName, currentGroup, status } = user;
    return { ok: true, user: { id, username, displayName, currentGroup, status }, toGroup, alreadyInGroup, sellRate: own.sellRate,
      oldGroupOverrides: oldOverrides.slice(0, 200),
      oldGroupOverrideCount: oldOverrides.length, targetGroupOverrides: targetOverrides.slice(0, 200),
      targetGroupOverrideCount: targetOverrides.length, targetHasEnabledChannel, userPreviewHash, previewExpiresAtMs };
  }, "assign");
}

export function assignGroupPricingUser(rt, input, { actor }) {
  requireUserAssignmentEnabled(rt);
  if (!assignmentInputIsValid(input) || typeof input.expectedGroup !== "string" || [...input.expectedGroup].length > 64 ||
    input.expectedGroup === input.toGroup || input.acknowledgeRoutingRisk !== true || !validHash(input.userPreviewHash) ||
    !Number.isSafeInteger(input.previewExpiresAtMs) || !validNote(input.note)) throw pricingInputError("请检查换组请求并确认可能的影响");
  const { userId, toGroup, expectedGroup, pricingRevisionId, userPreviewHash, previewExpiresAtMs } = input;
  return withOwn(rt, false, async (station, own, version) => {
    const store = groupPricingStoreOf(rt);
    const [pending, pendingPrice] = await Promise.all([
      store.latestPendingAssignment(own.id, own.namespaceKey, userId), store.latestPendingRevision(own.id, own.namespaceKey),
    ]);
    if (pending) throw pendingAssignment(pending);
    if (pendingPrice) throw pricingError("PRICING_UNRESOLVED_PENDING", "上次修改的结果还不能确认");
    const revert = await readRevertAssignment(store, own, input);
    const options = await readAssignmentOptions(store, station, own, input);
    const user = await readAssignmentUser(station, userId);
    assertUserAssignable(user, revert);
    const basis = assignmentBasis(rt, station, options, user, toGroup);
    const expectedHash = signAssignment(rt, station, own, version, actor, user, basis, input);
    if (ownStationOf(rt)?.id !== own.id || Date.now() >= previewExpiresAtMs || user.currentGroup !== expectedGroup ||
      !timingSafeEqual(Buffer.from(userPreviewHash, "hex"), Buffer.from(expectedHash, "hex"))) throw staleAssignment();
    const row = await store.createAssignment({ stationId: own.id, namespaceKey: own.namespaceKey, actor, userId, username: user.username,
      fromGroup: user.currentGroup, toGroup, pricingRevisionId: pricingRevisionId ?? null, previewHash: userPreviewHash,
      note: input.note?.trim() || null, createdAtMs: Date.now() })
      .catch(error => { throw error.code === "ER_DUP_ENTRY" ? staleAssignment() : auditUnavailable(); });
    const putError = await updateOwnUserGroup(station, user, toGroup).then(() => null, assignmentReadError);
    let readError;
    const readback = await readAssignmentUser(station, userId).catch(error => { readError = error; return null; });
    const { assignment, error } = await settleUserAssignment(rt, station, row, readback?.currentGroup ?? null, putError, readError);
    if (error) throw Object.assign(error, { assignment });
    return { ok: true, status: "applied", assignment };
  }, "assign");
}

export function listGroupPricingAssignments(rt, input) {
  requireUserAssignmentEnabled(rt);
  const limit = input.limit == null || input.limit === "" ? 20 : Number(input.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || input.beforeId && !validId(input.beforeId)) {
    throw pricingInputError("切组记录的筛选条件不正确");
  }
  return withOwn(rt, false, async (_station, own) => {
    const rows = await groupPricingStoreOf(rt).listAssignments({ stationId: own.id, namespaceKey: own.namespaceKey,
      limit: limit + 1, beforeId: input.beforeId ? Number(input.beforeId) : undefined });
    return { assignments: rows.slice(0, limit).map(publicAssignment), hasMore: rows.length > limit };
  }, "assignment_history");
}
