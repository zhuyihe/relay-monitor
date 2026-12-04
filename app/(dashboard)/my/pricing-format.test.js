import test from "node:test";
import assert from "node:assert/strict";
import {
  applyBatchDelta,
  applyFloorToDraft,
  applyPublicFollow,
  buildDraftPlan,
  initGroupDraft,
  pickInitialGroup,
  ratioFromPriceCny,
} from "./pricing-format.ts";

const sampleGroup = {
  name: "claude-pro",
  inGroupRatio: true,
  publicRatio: 0.8,
  publicPriceCny: 1.6,
  overrideCount: 2,
  belowCostCount: 2,
  channelCount: 2,
  cost: { minCny: 1.5, maxCny: 1.7, knownChannels: 2, totalChannels: 2, fixedChannels: 0, missingChannels: 0, sources: [] },
  overrides: [
    { userGroup: "vip_a", ratio: 0.7, priceCny: 1.4, diffFromPublicCny: -0.2, activeUsers: 3, totalUsers: 4, sampleUsers: ["alice"], belowCost: true },
    { userGroup: "vip_b", ratio: 0.65, priceCny: 1.3, diffFromPublicCny: -0.3, activeUsers: 1, totalUsers: 1, sampleUsers: ["bob"], belowCost: true },
  ],
};

test("改公开价按原差额跟调专属价，并按本次保底价夹紧", () => {
  const initial = initGroupDraft(sampleGroup);
  const withFloor = { ...initial, floorPriceText: "1.75" };
  const updated = applyPublicFollow(withFloor, sampleGroup, "2.0");
  assert.equal(updated.overrides.vip_a.priceText, "1.8");
  assert.equal(updated.overrides.vip_a.floored, false);
  assert.equal(updated.overrides.vip_b.priceText, "1.75");
  assert.equal(updated.overrides.vip_b.floored, true);

  const plan = buildDraftPlan(sampleGroup, updated, 2, new Map());
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.publicChange, { action: "set", ratio: 1 });
  assert.deepEqual(plan.overrideChanges, [
    { userGroup: "vip_a", action: "set", ratio: 0.9 },
    { userGroup: "vip_b", action: "set", ratio: 0.875 },
  ]);
  assert.equal(plan.belowCostCount, 0);
  assert.equal(plan.flooredCount, 1);
});

test("取消勾选的客户组跳过跟调、加减和提交，标记恢复公开价生成 remove 动作", () => {
  let draft = initGroupDraft(sampleGroup);
  draft.overrides.vip_b = { ...draft.overrides.vip_b, selected: false };
  draft = applyPublicFollow(draft, sampleGroup, "1.9");
  assert.equal(draft.overrides.vip_a.priceText, "1.7");
  assert.equal(draft.overrides.vip_b.priceText, "1.3");

  draft = applyBatchDelta(draft, 0.1, false);
  assert.equal(draft.overrides.vip_a.priceText, "1.8");
  assert.equal(draft.overrides.vip_b.priceText, "1.3");

  draft.overrides.vip_a = { ...draft.overrides.vip_a, action: "remove" };
  const plan = buildDraftPlan(sampleGroup, draft, 2, new Map());
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.overrideChanges, [{ userGroup: "vip_a", action: "remove" }]);
  assert.equal(plan.items.find((i) => i.userGroup === "vip_a")?.effectiveAfterPriceCny, 1.9);
});

test("拉齐保底价只上调低于保底的已勾选行，并拒绝 0 与超限倍率", () => {
  const draft = initGroupDraft(sampleGroup);
  const { draft: lifted, lifted: count } = applyFloorToDraft(draft, 1.5);
  assert.equal(count, 2);
  assert.equal(lifted.publicPriceText, "1.6");
  assert.equal(lifted.overrides.vip_a.priceText, "1.5");
  assert.equal(lifted.overrides.vip_b.priceText, "1.5");
  assert.equal(ratioFromPriceCny(0, 2), null);
  assert.equal(ratioFromPriceCny(2500, 2), null);
});

test("非整除售价系数下拉齐保底价向上取 6 位倍率，确保满足后端保底校验", () => {
  const g3 = {
    ...sampleGroup,
    publicRatio: 0.5,
    publicPriceCny: 1.5,
    overrides: [{ ...sampleGroup.overrides[0], ratio: 0.4, priceCny: 1.2 }],
  };
  const { draft } = applyFloorToDraft(initGroupDraft(g3), 1.75, 3);
  const plan = buildDraftPlan(g3, draft, 3, new Map());
  assert.equal(plan.floorCny, 1.75);
  assert.equal(plan.publicChange.ratio, 0.583334);
  assert.ok(plan.publicChange.ratio * 3 >= 1.75);
});

test("默认选中优先挑低于参考成本的分组，其次有专属价的分组", () => {
  const safe = { ...sampleGroup, name: "safe", belowCostCount: 0, overrideCount: 0 };
  const over = { ...sampleGroup, name: "over", belowCostCount: 0, overrideCount: 3 };
  assert.equal(pickInitialGroup([safe, over, sampleGroup]), "claude-pro");
  assert.equal(pickInitialGroup([safe, over]), "over");
  assert.equal(pickInitialGroup([safe, over, sampleGroup], "safe"), "safe");
});
