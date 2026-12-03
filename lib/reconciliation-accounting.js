import { reconciliationAccountingStart } from "./reconciliation-contract.js";
import { dayStartInTz, shiftedDayStartInTz } from "./business-time.js";

export const ACCOUNTING_POLICY = "current-binding-v2";
const boundBy = (rule) => rule.rotationStartMs ?? rule.boundAtMs ?? rule.billingEffectiveFrom ?? Date.parse(rule.createdAt);

export function rotationBlocksWindow(rule, window) {
  const issue = rule.keyIssue;
  if (issue?.code !== "KEY_ROTATION_TIME_REQUIRED") return false;
  const end = typeof window === "string" ? shiftedDayStartInTz(dayStartInTz(window, rule.timezone), 1, rule.timezone) : window.endMs;
  return end > issue.sinceMs;
}

// 当前关系优先；已停止且未被替代的渠道保留历史收入，Key 成本按组只记一次。
export function relatedAccountingRules(rules, roots) {
  const related = new Map();
  for (const rule of roots) if (!related.has(rule.id)) related.set(rule.id, rule);
  const queue = [...roots];
  for (let i = 0; i < queue.length; i += 1) {
    const rule = queue[i];
    for (const other of rules) {
      if (related.has(other.id) || other.ownStationId !== rule.ownStationId
        || (other.ownSource?.namespaceKey ?? null) !== (rule.ownSource?.namespaceKey ?? null)) continue;
      if (rule.rotationEndMs != null || other.rotationEndMs != null || rule.rotationStartMs !== other.rotationStartMs && (rule.rotationStartMs != null || other.rotationStartMs != null)) continue;
      const stoppedAt = rule.archivedAtMs ?? other.archivedAtMs;
      const shared = rule.canonicalKey && rule.canonicalKey === other.canonicalKey
        && (stoppedAt == null || [rule, other].every((item) => !(boundBy(item) > stoppedAt)));
      if (shared
        || other.channels.some((channel) => rule.channels.some((item) => item.channelId === channel.channelId))) {
        related.set(other.id, other);
        queue.push(other);
      }
    }
  }
  return [...related.values()];
}

export function currentAccountingRules(rules) {
  // 老数据可能在复用旧 Key 时没有存起点。只用确定已结束的前段和新绑定时刻恢复边界。
  rules = rules.map((rule) => {
    if (rule.archivedAt || !rule.enabled || rule.rotationStartMs != null || rule.boundAtMs == null) return rule;
    const predecessor = rules.some((other) => other.ownStationId === rule.ownStationId
      && other.ownSource?.namespaceKey === rule.ownSource?.namespaceKey
      && other.rotationEndMs != null && other.rotationEndMs <= rule.boundAtMs
      && (rule.canonicalKey && rule.canonicalKey === other.canonicalKey
        || rule.channels.some((channel) => other.channels.some((item) => item.channelId === channel.channelId))));
    return predecessor ? { ...rule, rotationStartMs: rule.boundAtMs } : rule;
  });
  const selected = rules.filter((rule) => rule.enabled && !rule.archivedAt || rule.rotationEndMs != null);
  const channels = new Map(selected.map((rule) => [rule.id, rule.channels]));
  const channelKey = (rule, channel) => JSON.stringify([rule.ownStationId,
    rule.ownSource?.namespaceKey ?? null, channel.channelId]);
  const covered = new Set(selected.filter((rule) => rule.rotationEndMs == null).flatMap((rule) => rule.channels.map((channel) => channelKey(rule, channel))));
  const lastHandoff = new Map();
  for (const rule of selected.filter((item) => item.rotationEndMs != null)) for (const channel of rule.channels) {
    const key = channelKey(rule, channel);
    lastHandoff.set(key, Math.max(lastHandoff.get(key) ?? -Infinity, rule.rotationEndMs));
  }
  // 当前渠道优先；已停止的渠道保留最后一次关系的历史收入。共享 Key 不能抹掉另一个渠道。
  const stopped = rules.filter((rule) => rule.archivedAt && rule.rotationEndMs == null).sort((a, b) =>
    Number(b.archivedAtMs ?? Date.parse(b.archivedAt)) - Number(a.archivedAtMs ?? Date.parse(a.archivedAt)) || a.id.localeCompare(b.id));
  for (const rule of stopped) {
    const stoppedAt = rule.archivedAtMs ?? Date.parse(rule.archivedAt);
    const retained = rule.channels.filter((channel) => {
      const key = channelKey(rule, channel);
      return !covered.has(key) && !(stoppedAt < (lastHandoff.get(key) ?? -Infinity));
    });
    if (!retained.length) continue;
    selected.push(rule);
    channels.set(rule.id, retained);
    for (const channel of retained) covered.add(channelKey(rule, channel));
  }
  // 正常轮换前后的绑定各自负责其有效时段。普通停算留下的收入引用当时整组的成本。
  const keyOf = (rule) => JSON.stringify([rule.ownStationId, rule.ownSource?.namespaceKey ?? null,
    rule.canonicalKey ?? [rule.upstreamStationId, rule.tokenId]]);
  const owners = new Map(selected.map((rule) => {
    const at = rule.archivedAtMs ?? Date.parse(rule.archivedAt);
    const peers = selected.filter((item) => keyOf(item) === keyOf(rule));
    const existedAtStop = (item) => !Number.isFinite(at) || !(boundBy(item) > at);
    const owner = rule.rotationEndMs != null ? rule : peers.find((item) => !item.archivedAt && existedAtStop(item))
      ?? peers.find((item) => item.rotationEndMs != null && at <= item.rotationEndMs && existedAtStop(item))
      ?? peers.find((item) => item.rotationEndMs == null && (item === rule || existedAtStop(item)));
    return [rule.id, owner.id];
  }));
  const byId = new Map(selected.map((rule) => {
    return [rule.id, Object.defineProperty({ ...rule }, "accountingScope", { configurable: true,
      value: { channels: channels.get(rule.id), costRuleId: owners.get(rule.id),
        costChannels: selected.filter((member) => owners.get(member.id) === owners.get(rule.id))
          .flatMap((member) => channels.get(member.id).map((channel) => ({ channelId: channel.channelId, archivedAtMs: member.archivedAtMs ?? null }))),
        historyFromMs: rule.rotationEndMs != null ? reconciliationAccountingStart(rule)
          : relatedAccountingRules(rules, [rule]).map(reconciliationAccountingStart).filter(Number.isFinite).sort((a, b) => a - b)[0] ?? null } })];
  }));
  return rules.filter((rule) => byId.has(rule.id)).map((rule) => byId.get(rule.id));
}

export const CALCULATION_BLOCKERS = new Set([
  "ACCESS_TOKEN_LEGACY_RETIRED",
  "ACCESS_TOKEN_SCOPE_DENIED",
  "OWN_CONSUME_LOG_OFF",
  "OWN_CONSUME_LOG_GAP",
  "UPSTREAM_FEATURE_UNSUPPORTED",
  "KEY_INVALID_OR_DENIED",
  "UPSTREAM_DATA_UNAVAILABLE",
  "OWN_BILLING_UNAVAILABLE",
  "OWN_OPTION_UNREADABLE",
  "OWN_FLOW_INCOMPLETE",
  "UPSTREAM_EMPTY_WITH_SALES",
  "SOURCE_BINDING_UNCONFIRMED",
  "LEGACY_IDENTITY_UNVERIFIED",
  "CANONICAL_KEY_CONFLICT",
  "SUB2_KEY_DAY_UNATTRIBUTED",
  "COST_OWNER_UNVERIFIED",
  "COST_COVERAGE_UNKNOWN",
  "BILLING_TIMEZONE_UNVERIFIED",
  "BILLING_WINDOW_MISMATCH",
  "DUPLICATE_CHANNEL_ASSIGNMENT",
  "WAITING_FOR_BILL",
  "UPSTREAM_CAPABILITY_UNVERIFIED",
]);

export function calculationFromAmounts(upstreamUsd, downstreamUsd, issues = []) {
  const differenceUsd = upstreamUsd == null || downstreamUsd == null ? null : downstreamUsd - upstreamUsd;
  const confirmed = differenceUsd != null && !issues.some((issue) => !issue.reference && CALCULATION_BLOCKERS.has(issue.code));
  return {
    differenceUsd,
    profitUsd: confirmed ? differenceUsd : null,
    riskDifferenceUsd: confirmed ? null : differenceUsd,
    marginRate: confirmed && downstreamUsd > 0 ? differenceUsd / downstreamUsd : null,
  };
}


// 保存的来源只用稳定身份判定是否同一版依据，读取时刻变化不会制造账单版本。
export function accountingBasis(rule, window) {
  const fields = [ACCOUNTING_POLICY, rule.ownSource?.namespaceKey ?? rule.ownStationId,
    rule.canonicalKey, (rule.accountingScope?.channels ?? rule.channels).map((channel) => channel.channelId).sort((a, b) => a - b),
    rule.accountingScope?.costRuleId ?? rule.id];
  if (window && (rule.rotationStartMs != null || rule.rotationEndMs != null)) {
    const start = typeof window === "string" ? dayStartInTz(window, rule.timezone) : window.startMs;
    const end = typeof window === "string" ? shiftedDayStartInTz(start, 1, rule.timezone) : window.endMs;
    const from = Math.max(start, rule.rotationStartMs ?? start), to = Math.min(end, rule.rotationEndMs ?? end);
    if (from >= to) return null;
    if (from !== start || to !== end) fields.push([from !== start ? from : null, to !== end ? to : null]);
  }
  return JSON.stringify(fields);
}

// 当前关系只有一把 Key。历史多 Key 的记录保留成本，不在读页面时猜收入分摊。
export function incomeForCurrentKey(keys) {
  return keys.length === 1 ? { basis: "single", shares: new Map([[keys[0].tokenId, 1]]) }
    : { basis: "pending", shares: new Map() };
}

export function matchesAccountingBasis(rule, basis, window) {
  if (window && rotationBlocksWindow(rule, window)) return false;
  return basis != null && basis === accountingBasis(rule, window);
}
