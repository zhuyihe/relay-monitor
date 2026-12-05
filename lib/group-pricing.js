import { createHash } from "node:crypto";

export const MAX_WRITABLE_RATIO = 1000;
export const pricingInputError = (message) => Object.assign(new Error(message), { code: "PRICING_INVALID_INPUT" });
export const pricingGroupNameIsValid = (name) => typeof name === "string" && name.trim() !== "" && [...name].length <= 128;

export function roundRatio(n) {
  if (!Number.isFinite(n) || n <= 0 || n > MAX_WRITABLE_RATIO) throw pricingInputError("请填写大于零且不超过一千的倍率");
  const [decimal, exponent = "0"] = String(n).split("e");
  const rounded = Math.round(Number(`${decimal}e${Number(exponent) + 6}`)) / 1e6;
  if (rounded === 0) throw pricingInputError("换算后倍率太小，请提高价格");
  return rounded;
}

const canonical = (table, nested = false) => Object.keys(table).sort().map(key => [key, nested ? canonical(table[key]) : table[key]]);

export function pricingBaseHash({ namespaceKey, authVersion, sellRate, sellRateConfigured, groupRatio, groupGroupRatio }) {
  return createHash("sha256").update(JSON.stringify([namespaceKey, authVersion, sellRate, sellRateConfigured,
    canonical(groupRatio), canonical(groupGroupRatio, true)])).digest("hex");
}

const ownValue = (map, key) => map && Object.hasOwn(map, key) ? map[key] : null;
const ratioOf = (tables, channelGroup, userGroup) => userGroup == null
  ? ownValue(tables.groupRatio, channelGroup) : ownValue(ownValue(tables.groupGroupRatio, userGroup), channelGroup);
const publicRatioOf = (tables, channelGroup) => ratioOf(tables, channelGroup, null) ?? 1;
const effectiveRatioOf = (tables, channelGroup, userGroup) => ratioOf(tables, channelGroup, userGroup) ?? publicRatioOf(tables, channelGroup);
const closeRatio = (a, b) => a === b || a != null && b != null && Math.abs(a - b) <= 1e-9;

function replaceLeaf(tables, channelGroup, userGroup, value) {
  const { groupRatio, groupGroupRatio } = tables;
  if (userGroup == null) {
    tables.groupRatio = { ...groupRatio, [channelGroup]: value };
    if (value == null) delete tables.groupRatio[channelGroup];
    return;
  }
  const inner = { ...ownValue(groupGroupRatio, userGroup), [channelGroup]: value };
  if (value == null) delete inner[channelGroup];
  tables.groupGroupRatio = { ...groupGroupRatio, [userGroup]: inner };
  if (!Object.keys(inner).length) delete tables.groupGroupRatio[userGroup];
}

function completePlan(before, target, leaves, channelGroup, sellRate, rollback) {
  const changes = leaves.map(({ channelGroup, userGroup, beforeRatio, afterRatio }) => ({
    target: userGroup == null ? "public" : "override", channelGroup, userGroup,
    action: afterRatio == null ? "remove" : "set", beforeRatio, afterRatio,
    beforePriceCny: beforeRatio == null ? null : beforeRatio * sellRate,
    afterPriceCny: afterRatio == null ? null : afterRatio * sellRate,
    effectiveAfterPriceCny: effectiveRatioOf(target, channelGroup, userGroup) * sellRate, applied: null,
  }));
  const publicChange = changes.some(change => change.target === "public");
  const overrideCount = changes.length - Number(publicChange);
  let steps = [];
  if (publicChange && !Object.keys(target.groupRatio).length) throw pricingInputError("公开价至少要保留一个分组");
  if (publicChange && overrideCount) {
    const safe = (intermediate) => changes.every(({ channelGroup, userGroup }) => {
      const a = effectiveRatioOf(before, channelGroup, userGroup);
      const b = effectiveRatioOf(target, channelGroup, userGroup);
      const middle = effectiveRatioOf(intermediate, channelGroup, userGroup);
      return middle >= Math.min(a, b) && middle <= Math.max(a, b);
    });
    const byPublic = safe({ groupRatio: target.groupRatio, groupGroupRatio: before.groupGroupRatio });
    const byOverride = safe({ groupRatio: before.groupRatio, groupGroupRatio: target.groupGroupRatio });
    if (!byPublic && !byOverride) throw pricingInputError("同时修改会让部分价格短暂超出改价前后的范围，请分两次修改");
    const preferPublic = publicRatioOf(target, channelGroup) < publicRatioOf(before, channelGroup) ||
      publicRatioOf(target, channelGroup) > publicRatioOf(before, channelGroup) && changes.some(change => change.action === "remove" && change.target === "override");
    steps = byPublic && (preferPublic || !byOverride) ? ["GroupRatio", "GroupGroupRatio"] : ["GroupGroupRatio", "GroupRatio"];
  } else if (publicChange) steps = ["GroupRatio"];
  else if (overrideCount) steps = ["GroupGroupRatio"];
  const items = [publicChange ? "公开价" : "", overrideCount ? `${overrideCount} 条专属价` : ""].filter(Boolean).join("、");
  const subject = channelGroup == null ? `「${changes[0].userGroup}」的 ${overrideCount} 项专属价` : `「${channelGroup}」的${items}`;
  return { target, changes, steps, summary: `${rollback ? "恢复" : "修改"}${subject}` };
}

export function planGroupPricingApply({ groupRatio, groupGroupRatio, channelGroup, sellRate, publicChange, overrideChanges, floorCny = null }) {
  const before = { groupRatio, groupGroupRatio };
  const target = { ...before };
  const leaves = [];
  if (publicChange != null && publicChange?.action !== "set") throw pricingInputError("公开价只能修改倍率");
  if (!Array.isArray(overrideChanges)) throw pricingInputError("请选择要修改的专属价");
  const seen = new Set();
  const edits = publicChange == null ? overrideChanges : [{ ...publicChange, userGroup: null }, ...overrideChanges];
  for (const [index, edit] of edits.entries()) {
    const publicEdit = index === 0 && publicChange != null;
    const userGroup = publicEdit ? null : edit?.userGroup;
    if (!publicEdit && (!pricingGroupNameIsValid(userGroup) || seen.has(userGroup))) {
      throw pricingInputError("请选择不同的用户组");
    }
    seen.add(userGroup);
    if (edit.action !== "set" && edit.action !== "remove") throw pricingInputError("请选择修改专属价或恢复公开价");
    const beforeRatio = ratioOf(before, channelGroup, userGroup);
    const afterRatio = edit.action === "remove" ? null : roundRatio(edit.ratio);
    if (beforeRatio === afterRatio) continue;
    replaceLeaf(target, channelGroup, userGroup, afterRatio);
    leaves.push({ channelGroup, userGroup, beforeRatio, afterRatio });
  }
  if (!leaves.length) throw pricingInputError("没有需要修改的价格");
  const plan = completePlan(before, target, leaves, channelGroup, sellRate, false);
  if (floorCny != null && plan.changes.some(change => change.effectiveAfterPriceCny + 1e-9 < floorCny)) {
    throw pricingInputError("部分修改后的价格低于本次最低价");
  }
  return plan;
}

export function planGroupPricingCustomerApply({ groupRatio, groupGroupRatio, userGroup, sellRate, changes, activeChannelGroups, floorCny = null, registerRatio }) {
  if (!Array.isArray(changes) || changes.length < 1 || changes.length > 200) throw pricingInputError("请选择一至两百项要修改的专属价");
  const creating = registerRatio !== undefined;
  const registration = creating ? roundRatio(registerRatio) : null;
  const before = { groupRatio, groupGroupRatio };
  const target = { ...before };
  const leaves = [], seen = new Set();
  for (const edit of changes) {
    const channelGroup = edit?.channelGroup;
    if (!pricingGroupNameIsValid(channelGroup) || seen.has(channelGroup)) throw pricingInputError("请选择不同的渠道分组");
    seen.add(channelGroup);
    const beforeRatio = ratioOf(before, channelGroup, userGroup);
    if (!activeChannelGroups.has(channelGroup) && (creating || !Object.hasOwn(groupRatio, channelGroup) && beforeRatio == null)) {
      throw pricingInputError("找不到要修改的渠道分组");
    }
    if (edit.action !== "set" && (creating || edit.action !== "remove")) {
      throw pricingInputError(creating ? "建组时只能设置专属价" : "请选择修改专属价或恢复公开价");
    }
    const afterRatio = edit.action === "remove" ? null : roundRatio(edit.ratio);
    if (floorCny != null && (afterRatio ?? publicRatioOf(before, channelGroup)) * sellRate + 1e-9 < floorCny) {
      throw pricingInputError("部分修改后的价格低于本次最低价");
    }
    if (beforeRatio === afterRatio) continue;
    replaceLeaf(target, channelGroup, userGroup, afterRatio);
    leaves.push({ channelGroup, userGroup, beforeRatio, afterRatio });
  }
  if (!leaves.length) throw pricingInputError("没有需要修改的价格");
  const plan = completePlan(before, target, leaves, null, sellRate, false);
  if (creating) {
    replaceLeaf(target, userGroup, null, registration);
    plan.changes.push({ target: "user_group_register", userGroup, channelGroup: null, action: "set", beforeRatio: null,
      afterRatio: registration, beforePriceCny: null, afterPriceCny: null, effectiveAfterPriceCny: null, applied: null });
    plan.steps.push("GroupRatio");
    plan.summary = `新建「${userGroup}」并设置 ${leaves.length} 项专属价`;
  }
  return plan;
}

export function planGroupPricingRollback({ currentGroupRatio, currentGroupGroupRatio, revision, sellRate }) {
  const before = { groupRatio: currentGroupRatio, groupGroupRatio: currentGroupGroupRatio };
  const target = { ...before };
  const leaves = [], conflicts = [], retainedUserGroups = [];
  for (const change of revision.changes) {
    if (change.target === "user_group_register") {
      if (Object.hasOwn(currentGroupRatio, change.userGroup)) retainedUserGroups.push(change.userGroup);
      continue;
    }
    if (change.applied !== true) continue;
    const { userGroup, beforeRatio, afterRatio } = change;
    const channelGroup = change.channelGroup ?? revision.channelGroup;
    const currentRatio = ratioOf(before, channelGroup, userGroup);
    if (!closeRatio(currentRatio, afterRatio)) {
      conflicts.push({ target: change.target, channelGroup, userGroup, expectedRatio: afterRatio, currentRatio });
      continue;
    }
    replaceLeaf(target, channelGroup, userGroup, beforeRatio);
    leaves.push({ channelGroup, userGroup, beforeRatio: currentRatio, afterRatio: beforeRatio });
  }
  if (conflicts.length || !leaves.length) return { conflicts, changes: [], retainedUserGroups };
  return { ...completePlan(before, target, leaves, revision.channelGroup, sellRate, true), conflicts, retainedUserGroups };
}

export function reconcileActualState({ before, target, actual, changes, channelGroup: revisionChannelGroup }) {
  let countApplied = 0, countUnchanged = 0;
  const observed = changes.map(change => {
    const { userGroup } = change;
    const registration = change.target === "user_group_register";
    const channelGroup = registration ? null : change.channelGroup ?? revisionChannelGroup;
    const actualChannel = registration ? userGroup : channelGroup;
    const actualUser = registration ? null : userGroup;
    const current = ratioOf(actual, actualChannel, actualUser);
    const applied = current === ratioOf(target, actualChannel, actualUser);
    if (applied) countApplied++;
    else if (current === ratioOf(before, actualChannel, actualUser)) countUnchanged++;
    return { ...change, channelGroup, applied };
  });
  return { status: countApplied === changes.length ? "applied" : countUnchanged === changes.length ? "unchanged" : "partial", changes: observed };
}
