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

export function pricingBaseHash({ namespaceKey, authVersion, sellRate, sellRateConfigured, groupRatio, groupGroupRatio,
  userUsableGroupsRaw, specialUsableGroups, autoGroups, channelMeta }) {
  const values = [namespaceKey, authVersion, sellRate, sellRateConfigured, canonical(groupRatio), canonical(groupGroupRatio, true)];
  if (userUsableGroupsRaw !== undefined || specialUsableGroups !== undefined || autoGroups !== undefined) {
    values.push(userUsableGroupsRaw == null ? userUsableGroupsRaw : canonical(userUsableGroupsRaw),
      specialUsableGroups && canonical(specialUsableGroups).map(([name, rules]) => [name,
        Array.isArray(rules) ? [...rules].sort() : canonical(rules)]), autoGroups);
  }
  if (channelMeta !== undefined) values.push(canonical(channelMeta));
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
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

export function planChannelGroupCreate({ groupRatio, groupGroupRatio, userUsableGroupsRaw, name, publicRatio: afterRatio, description, defaultUsable, sellRate }) {
  const afterPriceCny = afterRatio * sellRate;
  const target = { groupRatio: { ...groupRatio, [name]: afterRatio }, groupGroupRatio, userUsableGroupsRaw };
  const steps = ["GroupRatio"];
  const changes = [{ target: "channel_group_create", channelGroup: name, userGroup: null, action: "set", beforeRatio: null,
    afterRatio, beforePriceCny: null, afterPriceCny, effectiveAfterPriceCny: afterPriceCny, applied: null }];
  if (defaultUsable) {
    const visibility = planChannelGroupVisibility({ ...target, name, description, defaultUsable });
    target.userUsableGroupsRaw = visibility.target.userUsableGroupsRaw;
    steps.push(...visibility.steps);
    changes.push(...visibility.changes);
  }
  return { target, steps, changes, summary: `新建渠道分组「${name}」` };
}

export function planChannelGroupVisibility({ groupRatio, groupGroupRatio, userUsableGroupsRaw, name, description, defaultUsable }) {
  const beforeDescription = ownValue(userUsableGroupsRaw, name);
  const afterDescription = defaultUsable ? description : null;
  const target = { groupRatio, groupGroupRatio, userUsableGroupsRaw };
  const steps = [], changes = [];
  if (beforeDescription !== afterDescription) {
    target.userUsableGroupsRaw = { ...userUsableGroupsRaw, [name]: description };
    if (!defaultUsable) delete target.userUsableGroupsRaw[name];
    steps.push("UserUsableGroups");
    changes.push({ target: "channel_group_visibility", channelGroup: name, userGroup: null, action: defaultUsable ? "set" : "remove",
      beforeDefaultUsable: beforeDescription !== null, afterDefaultUsable: defaultUsable, beforeDescription, afterDescription, applied: null });
  }
  return { target, steps, changes, summary: `修改「${name}」的说明和默认可用性` };
}

export function planChannelGroupDelete({ groupRatio, groupGroupRatio, userUsableGroupsRaw, name, sellRate }) {
  const target = { groupRatio, groupGroupRatio, userUsableGroupsRaw };
  const steps = [], changes = [];
  if (Object.hasOwn(userUsableGroupsRaw, name)) {
    target.userUsableGroupsRaw = { ...userUsableGroupsRaw };
    delete target.userUsableGroupsRaw[name];
    steps.push("UserUsableGroups");
    changes.push({ target: "channel_group_delete_visibility", channelGroup: name, userGroup: null, action: "remove",
      beforeDefaultUsable: true, afterDefaultUsable: false, beforeDescription: userUsableGroupsRaw[name], afterDescription: null, applied: null });
  }
  if (Object.hasOwn(groupRatio, name)) {
    target.groupRatio = { ...groupRatio };
    delete target.groupRatio[name];
    if (!Object.keys(target.groupRatio).length) throw pricingInputError("请至少保留一个有公开倍率的分组");
    const beforeRatio = groupRatio[name];
    steps.push("GroupRatio");
    changes.push({ target: "channel_group_delete_ratio", channelGroup: name, userGroup: null, action: "remove",
      beforeRatio, afterRatio: null, beforePriceCny: beforeRatio * sellRate, afterPriceCny: null, effectiveAfterPriceCny: null, applied: null });
  }
  return { target, steps, changes, summary: `删除渠道分组「${name}」` };
}

export function planGroupPricingRollback({ currentGroupRatio, currentGroupGroupRatio, currentUserUsableGroupsRaw, revision, sellRate,
  protectedChannelGroups, deletedChannelGroupIds }) {
  if (revision.kind === "delete_channel_group") throw pricingInputError("删除分组的记录不能直接恢复，如需使用请重新新建渠道分组");
  const before = { groupRatio: currentGroupRatio, groupGroupRatio: currentGroupGroupRatio };
  const target = { ...before };
  const leaves = [], conflicts = [], retainedUserGroups = [], retainedChannelGroups = [];
  const visibilityChanges = [];
  for (const change of revision.changes) {
    const { userGroup, beforeRatio, afterRatio } = change;
    const channelGroup = change.channelGroup ?? revision.channelGroup;
    if (deletedChannelGroupIds?.get(channelGroup) > revision.id ||
      change.target === "override" && deletedChannelGroupIds?.get(userGroup) > revision.id) {
      conflicts.push({ target: change.target, channelGroup, userGroup, reason: "group_deleted" });
      continue;
    }
    if (change.target === "user_group_register") {
      if (Object.hasOwn(currentGroupRatio, change.userGroup)) retainedUserGroups.push(change.userGroup);
      continue;
    }
    if (change.target === "channel_group_create") {
      if (Object.hasOwn(currentGroupRatio, change.channelGroup)) retainedChannelGroups.push(change.channelGroup);
      continue;
    }
    if (change.applied !== true) continue;
    if (change.target === "public" && beforeRatio == null && protectedChannelGroups?.has(channelGroup)) {
      retainedChannelGroups.push(channelGroup);
      continue;
    }
    if (change.target === "channel_group_visibility") {
      if (change.beforeDefaultUsable === true && !Object.hasOwn(currentGroupRatio, channelGroup)) {
        conflicts.push({ target: change.target, channelGroup, userGroup: null, reason: "missing_group_ratio" });
        continue;
      }
      const currentDescription = ownValue(currentUserUsableGroupsRaw, channelGroup);
      const currentDefaultUsable = currentDescription !== null;
      if (currentDefaultUsable !== change.afterDefaultUsable || currentDefaultUsable && currentDescription !== change.afterDescription) {
        conflicts.push({ target: change.target, channelGroup, userGroup: null, expectedDefaultUsable: change.afterDefaultUsable,
          currentDefaultUsable, expectedDescription: change.afterDescription, currentDescription });
        continue;
      }
      const visibility = planChannelGroupVisibility({ ...target, userUsableGroupsRaw: target.userUsableGroupsRaw ?? currentUserUsableGroupsRaw,
        name: channelGroup, description: change.beforeDescription, defaultUsable: change.beforeDefaultUsable });
      target.userUsableGroupsRaw = visibility.target.userUsableGroupsRaw;
      visibilityChanges.push(...visibility.changes);
      continue;
    }
    const currentRatio = ratioOf(before, channelGroup, userGroup);
    if (!closeRatio(currentRatio, afterRatio)) {
      conflicts.push({ target: change.target, channelGroup, userGroup, expectedRatio: afterRatio, currentRatio });
      continue;
    }
    replaceLeaf(target, channelGroup, userGroup, beforeRatio);
    leaves.push({ channelGroup, userGroup, beforeRatio: currentRatio, afterRatio: beforeRatio });
  }
  const details = { conflicts, retainedUserGroups, ...(retainedChannelGroups.length ? { retainedChannelGroups } : {}) };
  if (conflicts.length || !leaves.length && !visibilityChanges.length) return { ...details, changes: [] };
  const plan = leaves.length ? completePlan(before, target, leaves, revision.channelGroup, sellRate, true)
    : { target, steps: [], changes: [], summary: `恢复「${revision.channelGroup}」的说明和默认可用性` };
  if (visibilityChanges.length) {
    plan.steps.push("UserUsableGroups");
    plan.changes.push(...visibilityChanges);
  }
  return { ...plan, ...details };
}

export function reconcileActualState({ before, target, actual, changes, channelGroup: revisionChannelGroup }) {
  let countApplied = 0, countUnchanged = 0;
  const observed = changes.map(change => {
    const { userGroup } = change;
    const registration = change.target === "user_group_register";
    const channelGroup = registration ? null : change.channelGroup ?? revisionChannelGroup;
    const actualChannel = registration ? userGroup : channelGroup;
    const actualUser = registration ? null : userGroup;
    if (change.target === "channel_group_delete_meta") {
      countApplied++;
      return { ...change, channelGroup, applied: true };
    }
    const visibility = change.target === "channel_group_visibility" || change.target === "channel_group_delete_visibility";
    if (visibility && actual.userUsableGroupsRaw == null) return { ...change, channelGroup, applied: null };
    const deletingRatio = change.target === "channel_group_delete_ratio";
    const current = visibility ? ownValue(actual.userUsableGroupsRaw, channelGroup) : ratioOf(actual, actualChannel, actualUser);
    const expected = visibility ? (change.afterDefaultUsable ? change.afterDescription : null)
      : change.target === "channel_group_create" ? change.afterRatio : ratioOf(target, actualChannel, actualUser);
    const previous = visibility ? (change.beforeDefaultUsable ? change.beforeDescription : null) : ratioOf(before, actualChannel, actualUser);
    const applied = deletingRatio ? !Object.hasOwn(actual.groupRatio, channelGroup) : current === expected;
    if (applied) countApplied++;
    else if (current === previous) countUnchanged++;
    return { ...change, channelGroup, applied };
  });
  return { status: countApplied === changes.length ? "applied" : countUnchanged === changes.length ? "unchanged" : "partial", changes: observed };
}
