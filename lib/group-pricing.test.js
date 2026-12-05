import assert from "node:assert/strict";
import test from "node:test";
import { planChannelGroupCreate, planChannelGroupDelete, planChannelGroupVisibility, planGroupPricingApply, planGroupPricingCustomerApply,
  planGroupPricingRollback, pricingBaseHash, reconcileActualState, roundRatio } from "./group-pricing.js";

const before = { groupRatio: { retail: 1.6, legacy: 0 }, groupGroupRatio: { a: { retail: 1.4, legacy: 0 }, b: { retail: 1.3 } } };
const apply = (changes = {}) => planGroupPricingApply({ ...before, channelGroup: "retail", sellRate: 1,
  publicChange: { action: "set", ratio: 2 }, overrideChanges: [{ userGroup: "a", action: "set", ratio: 1.8 }], ...changes });

test("删除分组先移出默认可用组，保留其他原始说明和零倍率，并逐项判定", () => {
  const tables = { groupRatio: { gold: 0, default: 1 }, groupGroupRatio: { vip: { default: 0 } },
    userUsableGroupsRaw: { default: " 原始说明 ", gold: "" } };
  const plan = planChannelGroupDelete({ ...tables, name: "gold", sellRate: 2 });
  assert.deepEqual(plan.steps, ["UserUsableGroups", "GroupRatio"]);
  assert.deepEqual(plan.target, { ...tables, userUsableGroupsRaw: { default: " 原始说明 " }, groupRatio: { default: 1 } });
  assert.deepEqual(plan.changes, [
    { target: "channel_group_delete_visibility", channelGroup: "gold", userGroup: null, action: "remove", beforeDefaultUsable: true,
      afterDefaultUsable: false, beforeDescription: "", afterDescription: null, applied: null },
    { target: "channel_group_delete_ratio", channelGroup: "gold", userGroup: null, action: "remove", beforeRatio: 0,
      afterRatio: null, beforePriceCny: 0, afterPriceCny: null, effectiveAfterPriceCny: null, applied: null },
  ]);
  const reconcile = actual => reconcileActualState({ ...plan, before: tables, actual });
  assert.equal(reconcile(tables).status, "unchanged");
  assert.equal(reconcile(plan.target).status, "applied");
  assert.deepEqual(reconcile({ ...plan.target, groupRatio: tables.groupRatio }).changes.map(change => change.applied), [true, false]);
  assert.deepEqual(reconcile({ ...plan.target, userUsableGroupsRaw: null }).changes.map(change => change.applied), [null, true]);
  assert.deepEqual(planChannelGroupDelete({ ...tables, userUsableGroupsRaw: {}, name: "gold", sellRate: 1 }).steps, ["GroupRatio"]);
  assert.deepEqual(planChannelGroupDelete({ ...tables, groupRatio: { default: 1 }, name: "gold", sellRate: 1 }).steps, ["UserUsableGroups"]);
  assert.throws(() => planChannelGroupDelete({ ...tables, groupRatio: { gold: 0 }, name: "gold", sellRate: 1 }), { code: "PRICING_INVALID_INPUT" });
  const meta = { target: "channel_group_delete_meta", channelGroup: "gold", userGroup: null, applied: true };
  assert.deepEqual(reconcileActualState({ actual: {}, changes: [meta] }), { status: "applied", changes: [meta] });
});

test("删除分界保护跨渠道专属价的客户组，较新的改价仍能恢复", () => {
  const change = { target: "override", channelGroup: "retail", userGroup: "a", beforeRatio: 1.4, afterRatio: 1.8, applied: true };
  const input = { currentGroupRatio: before.groupRatio, currentGroupGroupRatio: { a: { retail: 1.8 } }, sellRate: 1,
    revision: { id: 11, channelGroup: null, changes: [change] }, deletedChannelGroupIds: new Map([["a", 12]]) };
  const blocked = planGroupPricingRollback(input);
  assert.deepEqual(blocked.changes, []);
  assert.deepEqual(blocked.conflicts, [{ target: "override", channelGroup: "retail", userGroup: "a", reason: "group_deleted" }]);
  assert.deepEqual(planGroupPricingRollback({ ...input, revision: { ...input.revision, id: 13 } }).target.groupGroupRatio, { a: { retail: 1.4 } });
  assert.throws(() => planGroupPricingRollback({ ...input, revision: { kind: "delete_channel_group" } }), { code: "PRICING_INVALID_INPUT" });
});

test("六位舍入保留十进制半值，拒绝零、误舍入为零和过大倍率", () => {
  assert.equal(roundRatio(1.0000005), 1.000001);
  assert.equal(roundRatio(5e-7), 0.000001);
  assert.equal(roundRatio(1.37500001), 1.375);
  assert.equal(roundRatio(1000), 1000);
  for (const ratio of [0, -1, 4.99999e-7, NaN, Infinity, 1000.00000001, "1"]) assert.throws(() => roundRatio(ratio), { code: "PRICING_INVALID_INPUT" });
});

test("指纹忽略键顺序并绑定来源、授权以及售价设置", () => {
  const input = { ...before, namespaceKey: "own", authVersion: 1, sellRate: 1, sellRateConfigured: false };
  const hash = pricingBaseHash(input);
  assert.equal(hash, pricingBaseHash({ ...input, groupRatio: { legacy: 0, retail: 1.6 }, groupGroupRatio: { b: { retail: 1.3 }, a: { legacy: 0, retail: 1.4 } } }));
  for (const scope of [{ namespaceKey: "other" }, { authVersion: 2 }, { sellRate: 7.25 }, { sellRateConfigured: true }]) {
    assert.notEqual(hash, pricingBaseHash({ ...input, ...scope }));
  }
});

test("定价指纹区分说明原值、特殊可用规则与自动分组顺序", () => {
  const options = { ...before, userUsableGroupsRaw: { retail: " 说明 ", legacy: "" },
    specialUsableGroups: { vip: { "-:retail": "", "+:legacy": "说明" } }, autoGroups: ["retail", "legacy"] };
  const hash = pricingBaseHash(options);
  assert.equal(hash, pricingBaseHash({ ...options, userUsableGroupsRaw: { legacy: "", retail: " 说明 " },
    specialUsableGroups: { vip: { "+:legacy": "说明", "-:retail": "" } } }));
  for (const edit of [{ userUsableGroupsRaw: null }, { userUsableGroupsRaw: { ...options.userUsableGroupsRaw, retail: "说明" } },
    { specialUsableGroups: { vip: { "+:retail": "" } } }, { autoGroups: ["legacy", "retail"] }]) {
    assert.notEqual(hash, pricingBaseHash({ ...options, ...edit }));
  }
  assert.notEqual(hash, pricingBaseHash(before));
});

test("本地渠道组指纹忽略组名顺序，绑定暂存说明和创建标志", () => {
  const baseline = pricingBaseHash(before);
  const channelMeta = { gold: ["原说明", true], silver: ["", false] };
  const hash = pricingBaseHash({ ...before, channelMeta });
  assert.notEqual(hash, baseline);
  assert.equal(hash, pricingBaseHash({ ...before, channelMeta: { silver: channelMeta.silver, gold: channelMeta.gold } }));
  assert.notEqual(hash, pricingBaseHash({ ...before, channelMeta: { ...channelMeta, gold: ["新说明", true] } }));
  assert.notEqual(hash, pricingBaseHash({ ...before, channelMeta: { ...channelMeta, gold: ["原说明", false] } }));
  assert.equal(pricingBaseHash({ ...before, channelMeta: undefined }), baseline);
});

test("渠道建组及默认可用性规划保留原始说明并按单个分组判定结果", () => {
  const input = { ...before, userUsableGroupsRaw: { retail: " 说明 " }, name: "__proto__", description: "",
    publicRatio: 1.2, defaultUsable: true, sellRate: 2 };
  const plan = planChannelGroupCreate(input);
  assert.deepEqual(plan.steps, ["GroupRatio", "UserUsableGroups"]);
  assert.deepEqual(plan.changes, [{ target: "channel_group_create", channelGroup: "__proto__", userGroup: null, action: "set",
    beforeRatio: null, afterRatio: 1.2, beforePriceCny: null, afterPriceCny: 2.4, effectiveAfterPriceCny: 2.4, applied: null },
  { target: "channel_group_visibility", channelGroup: "__proto__", userGroup: null, action: "set", beforeDefaultUsable: false,
    afterDefaultUsable: true, beforeDescription: null, afterDescription: "", applied: null }]);
  assert.equal(Object.hasOwn(plan.target.userUsableGroupsRaw, "__proto__"), true);
  assert.equal(plan.target.userUsableGroupsRaw.retail, " 说明 ");
  assert.equal(Object.hasOwn(input.userUsableGroupsRaw, "__proto__"), false);
  assert.deepEqual(planChannelGroupCreate({ ...input, defaultUsable: false }).steps, ["GroupRatio"]);
  assert.deepEqual(planChannelGroupVisibility({ ...plan.target, name: input.name, description: "", defaultUsable: true }).steps, []);
  const readback = actual => reconcileActualState({ before: input, ...plan, actual });
  assert.equal(readback(input).status, "unchanged");
  assert.equal(readback(plan.target).status, "applied");
  const partial = readback({ ...plan.target, userUsableGroupsRaw: { retail: " 说明 ", [input.name]: " " } });
  assert.equal(partial.status, "partial");
  assert.deepEqual(partial.changes.map(change => change.applied), [true, false]);
});

test("渠道回滚恢复说明原值并保留其他键和已创建倍率，说明漂移才提示冲突", () => {
  const input = { ...before, userUsableGroupsRaw: { retail: " 原值 ", legacy: " 无关 " }, name: "retail", description: "",
    defaultUsable: false };
  const plan = planChannelGroupVisibility(input);
  const rollback = currentUserUsableGroupsRaw => planGroupPricingRollback({ currentGroupRatio: before.groupRatio,
    currentGroupGroupRatio: before.groupGroupRatio, currentUserUsableGroupsRaw, sellRate: 1,
    revision: { channelGroup: "retail", changes: [{ target: "channel_group_create", channelGroup: "retail", applied: true },
      { ...plan.changes[0], applied: true }] } });
  const result = rollback({ legacy: " 最新 " });
  assert.deepEqual(result.retainedChannelGroups, ["retail"]);
  assert.deepEqual(result.steps, ["UserUsableGroups"]);
  assert.equal(result.target.groupRatio, before.groupRatio);
  assert.deepEqual(result.target.userUsableGroupsRaw, { retail: " 原值 ", legacy: " 最新 " });
  assert.deepEqual(rollback({ retail: "" }).conflicts, [{ target: "channel_group_visibility", channelGroup: "retail",
    userGroup: null, expectedDefaultUsable: false, currentDefaultUsable: true, expectedDescription: null, currentDescription: "" }]);
});

test("叶子级写回，保留其他倍率，只删空掉的专属价父对象", () => {
  const plan = apply({ overrideChanges: [{ userGroup: "a", action: "remove" }, { userGroup: "b", action: "remove" }] });
  assert.deepEqual(plan.steps, ["GroupRatio", "GroupGroupRatio"]);
  assert.deepEqual(plan.target, { groupRatio: { retail: 2, legacy: 0 }, groupGroupRatio: { a: { legacy: 0 } } });
  assert.deepEqual(plan.changes.map(c => [c.target, c.action, c.beforeRatio, c.afterRatio, c.effectiveAfterPriceCny]),
    [["public", "set", 1.6, 2, 2], ["override", "remove", 1.4, null, 2], ["override", "remove", 1.3, null, 2]]);
  assert.equal(before.groupGroupRatio.a.retail, 1.4);
  const last = apply({ groupGroupRatio: { b: { retail: 1.3 } }, publicChange: null, overrideChanges: [{ userGroup: "b", action: "remove" }] });
  assert.deepEqual(last.target.groupGroupRatio, {});
  assert.deepEqual(last.steps, ["GroupGroupRatio"]);
});

test("选安全写入顺序，两个中间态都越界则拒绝，防止公开价整表删除", () => {
  assert.deepEqual(apply().steps, ["GroupGroupRatio", "GroupRatio"]);
  assert.deepEqual(apply({ publicChange: { action: "set", ratio: 1.5 }, overrideChanges: [] }).steps, ["GroupRatio"]);
  assert.throws(() => apply({ publicChange: { action: "remove" } }), { code: "PRICING_INVALID_INPUT" });
  assert.throws(() => apply({ floorCny: 1.9 }), { code: "PRICING_INVALID_INPUT" });
  assert.throws(() => apply({ groupGroupRatio: { a: { retail: 1.8 } }, overrideChanges: [
    { userGroup: "a", action: "remove" }, { userGroup: "new", action: "set", ratio: 1.7 },
  ] }), /分两次/);
  const unsafeRollback = { channelGroup: "new", changes: [{ userGroup: null, beforeRatio: null, afterRatio: 2, applied: true }] };
  assert.throws(() => planGroupPricingRollback({ currentGroupRatio: { new: 2 }, currentGroupGroupRatio: {}, revision: unsafeRollback, sellRate: 1 }), /至少要保留/);
});

test("主站实际状态只认已匹配目标的叶子，回滚保留其他人后续改价", () => {
  const { target, changes } = apply();
  const check = (actual) => reconcileActualState({ before, target, actual, changes });
  assert.equal(check(target).status, "applied");
  assert.equal(check(before).status, "unchanged");
  const actual = { groupRatio: { retail: 2, legacy: 1 }, groupGroupRatio: before.groupGroupRatio };
  const observed = check(actual);
  assert.equal(observed.status, "partial");
  assert.deepEqual(observed.changes.map(change => change.applied), [true, false]);
  const revision = { channelGroup: "retail", ...observed };
  const rollback = (groupRatio) => planGroupPricingRollback({ currentGroupRatio: groupRatio, currentGroupGroupRatio: actual.groupGroupRatio, revision, sellRate: 2 });
  const restored = rollback({ ...actual.groupRatio, retail: 2 + 5e-10 });
  assert.deepEqual(restored.target.groupRatio, { retail: 1.6, legacy: 1 });
  assert.equal(restored.changes[0].effectiveAfterPriceCny, 3.2);
  assert.deepEqual(rollback({ ...actual.groupRatio, retail: 8 }).conflicts,
    [{ target: "public", channelGroup: "retail", userGroup: null, expectedRatio: 2, currentRatio: 8 }]);
  assert.equal(check({ ...actual, groupRatio: { retail: 4 } }).status, "partial");
});

test("主站分组名作为普通键合并", () => {
  const plan = apply({ channelGroup: "__proto__", publicChange: { action: "set", ratio: 2 },
    overrideChanges: [{ userGroup: "constructor", action: "set", ratio: 2 }] });
  assert.equal(Object.hasOwn(plan.target.groupRatio, "__proto__"), true);
  assert.equal(Object.hasOwn(plan.target.groupGroupRatio.constructor, "__proto__"), true);
  assert.equal(Object.getPrototypeOf(plan.target.groupRatio), Object.prototype);
});

test("客户批次仅改同一用户组的专属价，记录每个渠道并清空空父对象", () => {
  const basis = { groupRatio: { retail: 1.6, standby: 1.8 }, groupGroupRatio: { a: { retail: 1.4, standby: 1.5 }, b: { standby: 0 } } };
  const plan = (changes, floorCny) => planGroupPricingCustomerApply({ ...basis, userGroup: "a", sellRate: 2,
    activeChannelGroups: new Set(["live"]), changes, floorCny });
  const edits = [{ channelGroup: "retail", action: "set", ratio: 1.55000049 }, { channelGroup: "standby", action: "remove" }];
  const result = plan(edits, 3.1);
  assert.deepEqual(result.steps, ["GroupGroupRatio"]);
  assert.equal(result.target.groupRatio, basis.groupRatio);
  assert.deepEqual(result.target.groupGroupRatio, { a: { retail: 1.55 }, b: { standby: 0 } });
  assert.equal(result.summary, "修改「a」的 2 项专属价");
  assert.deepEqual(result.changes.map(c => [c.channelGroup, c.userGroup, c.beforeRatio, c.afterRatio, c.effectiveAfterPriceCny]),
    [["retail", "a", 1.4, 1.55, 3.1], ["standby", "a", 1.5, null, 3.6]]);
  assert.deepEqual(plan(edits.map(edit => ({ ...edit, action: "remove" }))).target.groupGroupRatio, { b: { standby: 0 } });
  assert.throws(() => plan(edits, 3.11), { code: "PRICING_INVALID_INPUT" });
  assert.throws(() => plan([edits[1]], 3.7), { code: "PRICING_INVALID_INPUT" });
  assert.throws(() => plan([{ ...edits[1], channelGroup: "live" }, edits[0]], 2.1), { code: "PRICING_INVALID_INPUT" });
  assert.throws(() => plan([edits[0], edits[0]]), { code: "PRICING_INVALID_INPUT" });
  assert.throws(() => plan([{ ...edits[0], ratio: 1.4 }]), { code: "PRICING_INVALID_INPUT" });
  assert.throws(() => plan(Array(201).fill(edits[0])), { code: "PRICING_INVALID_INPUT" });
});

test("跨组回读与部分回滚逐项定位，旧记录仍可使用表头分组", () => {
  const old = { groupRatio: { retail: 2, standby: 3 }, groupGroupRatio: { a: { retail: 1.5, standby: 2.5 } } };
  const { target, changes } = planGroupPricingCustomerApply({ ...old, userGroup: "a", sellRate: 1, activeChannelGroups: new Set(),
    changes: [{ channelGroup: "retail", action: "set", ratio: 1.6 }, { channelGroup: "standby", action: "remove" }] });
  const actual = { ...old, groupGroupRatio: { a: { retail: 1.5 }, b: { standby: 2 } } };
  const partial = reconcileActualState({ before: old, target, actual, changes, channelGroup: null });
  assert.equal(partial.status, "partial");
  assert.deepEqual(partial.changes.map(c => c.applied), [false, true]);
  const revert = (current, revision) => planGroupPricingRollback({ currentGroupRatio: current.groupRatio,
    currentGroupGroupRatio: current.groupGroupRatio, revision, sellRate: 1 });
  const plan = revert(actual, { ...partial, channelGroup: null });
  assert.deepEqual(plan.changes.map(c => [c.channelGroup, c.afterRatio]), [["standby", 2.5]]);
  assert.deepEqual(plan.target.groupGroupRatio, { a: { retail: 1.5, standby: 2.5 }, b: { standby: 2 } });
  assert.deepEqual(revert(actual, { channelGroup: null, changes: changes.map(change => ({ ...change, applied: true })) }).conflicts, [
    { target: "override", channelGroup: "retail", userGroup: "a", expectedRatio: 1.6, currentRatio: 1.5 },
  ]);
  const legacy = [{ ...changes[0], channelGroup: undefined }];
  const legacyObserved = reconcileActualState({ before: old, target, actual: target, changes: legacy, channelGroup: "retail" });
  assert.equal(legacyObserved.changes[0].channelGroup, "retail");
  assert.equal(revert(target, { channelGroup: "retail", changes: legacyObserved.changes }).target.groupGroupRatio.a.retail, 1.5);
});

test("客户组注册用单独的倍率目标，恢复仅处理已确认的专属价", () => {
  const plan = planGroupPricingCustomerApply({ ...before, userGroup: "new", sellRate: 1, activeChannelGroups: new Set(["retail"]),
    registerRatio: 0.5, floorCny: 1, changes: [{ channelGroup: "retail", action: "set", ratio: 1.2 }] });
  assert.deepEqual(plan.steps, ["GroupGroupRatio", "GroupRatio"]);
  assert.deepEqual(plan.target, { groupRatio: { ...before.groupRatio, new: 0.5 }, groupGroupRatio: { ...before.groupGroupRatio, new: { retail: 1.2 } } });
  const { changes } = reconcileActualState({ before, target: plan.target, actual: plan.target, changes: plan.changes, channelGroup: null });
  assert.deepEqual(changes[1], { target: "user_group_register", userGroup: "new", channelGroup: null, action: "set", beforeRatio: null,
    afterRatio: 0.5, beforePriceCny: null, afterPriceCny: null, effectiveAfterPriceCny: null, applied: true });
  const rollback = planGroupPricingRollback({ currentGroupRatio: plan.target.groupRatio, currentGroupGroupRatio: plan.target.groupGroupRatio,
    revision: { channelGroup: null, changes }, sellRate: 1 });
  assert.deepEqual(rollback.steps, ["GroupGroupRatio"]);
  assert.deepEqual(rollback.retainedUserGroups, ["new"]);
  assert.deepEqual(rollback.target, { groupRatio: plan.target.groupRatio, groupGroupRatio: before.groupGroupRatio });
});
