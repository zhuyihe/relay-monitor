// 财务审计中的跨日、共享 Key、范围、缺数及倍率回归。
import assert from "node:assert/strict";
import test from "node:test";

import { buildProfitDetail, buildProfitPage, dayLabelsOf } from "../lib/profit-page.js";
import { assertChannelKeyScope } from "../lib/channel-key-binding.js";
import { expectedCostForDay } from "../lib/expected-cost-day.js";
import { pricingTableOf } from "../lib/expected-cost.js";
import { RECONCILIATION_CALCULATION_VERSION } from "../lib/reconciliation-contract.js";
import { computeProfit } from "../server/own-helpers.js";
import { financialSummaryFixture } from "../server/test-support/financial-summary-fixture.js";

const day = "2026-11-28";
const startMs = Date.parse(day + "T00:00:00Z");
const hourMs = 3600000;
const dayMs = 24 * hourMs;
const window = { preset: "custom", startMs, endMs: startMs + 2 * dayMs, timezone: "UTC" };
const now = window.endMs + dayMs;
const rule = {
  id: "rule-1", ownStationId: "own", upstreamStationId: "up", tokenId: 7, channels: [{ channelId: 1 }],
  timezone: "UTC", billingPolicy: "immediate", costCoverage: "complete", billingEffectiveFrom: startMs,
};

test("01 正对照 · 经营统计原样采用利润页的人民币汇总", async () => {
  const summary = financialSummaryFixture({ incomeCny: 40, upstreamCostCny: 14, fixedCostCny: 2 });
  const rt = { reconciliation: { profitPage: async () => ({ financialSummary: summary }) } };
  assert.deepEqual(await computeProfit(rt, { id: "own" }, { startMs, now }), summary);
});

test("01 回归 · 从包月改为按量后，跨两日汇总仅计第二天的变动成本", () => {
  // 服务端多日结果已合并收入、实扣，rates 沿用最后一个已结账日的配置。
  // 包月日的 12 是上游真实用量，仅用于留证；采购摊销在净利项另扣。
  const result = {
    rule, window, requestedWindow: window, settledAt: new Date(now).toISOString(),
    calculationVersion: RECONCILIATION_CALCULATION_VERSION,
    rates: { income: { cnyPerUsd: 1 }, cost: { cnyPerUsd: 2 }, costBasis: "usage" },
    billingTimezone: { state: "verified" }, health: { code: "READY", issues: [] },
    displayStatus: { state: "settled" }, calculation: { profitUsd: 33 },
    downstream: { state: "complete", amountUsd: 40, knownAmountUsd: 40, window },
    upstream: { state: "complete", amountUsd: 7, countedAmountUsd: 7, ownershipState: "unique", window },
  };
  const fact = { ruleId: rule.id, revenueUsd: 20, revenueRate: 1, costRate: 2 };
  const page = buildProfitPage({ results: [result], window, now, dayFacts: [
    { ...fact, billDate: day, costBasis: "fixed", costUsd: 12 },
    { ...fact, billDate: "2026-11-29", costBasis: "usage", costUsd: 7 },
  ] });
  const [row] = page.rows;
  assert.equal(row.counted, true);
  assert.deepEqual({ daily: row.daily.map((entry) => entry.actualCostCny), total: row.actualCostCny },
    { daily: [0, 14], total: 14 });
});

const key = { stationId: "up", tokenId: 7 };
const channel = (channelId, refs) => ({ channelId, slots: refs.map((ref, index) =>
  ({ index, state: "identified", matches: [ref] })) });
const single = channel(1, [key]);

test("03 正对照 · 两个单 Key 渠道均被纳入同一组", () => {
  const identified = { ok: true, stale: false, channels: [single, channel(2, [key])] };
  assert.doesNotThrow(() => assertChannelKeyScope(identified, key, [1, 2]));
});

test("03 回归 · 多 Key 渠道共用同一把 Key 时不得单独确认单 Key 渠道", () => {
  const identified = { ok: true, stale: false, channels: [single, channel(2, [key, { stationId: "up", tokenId: 8 }])] };
  assert.throws(() => assertChannelKeyScope(identified, key, [1]),
    (err) => ["COST_COVERAGE_UNKNOWN", "KEY_SHARED_WITH_MULTI_KEY"].includes(err?.code));
});

test("16 回归 · 跨 401 个业务日时保留范围的最后一天", () => {
  const endMs = startMs + 401 * dayMs;
  const dates = dayLabelsOf({ startMs, endMs }, "UTC", endMs);
  assert.deepEqual([dates.length, dates[0], dates.at(-1)], [401, day, new Date(endMs - 1).toISOString().slice(0, 10)]);
});

for (const [label, amount] of [["正对照 · 已确认收入为零", 0], ["回归 · 未读到的收入保留未知", null]]) {
  test("17 " + label, () => {
    const downstream = { state: amount === null ? "unavailable" : "complete", amountUsd: amount, window };
    const result = { downstream, upstream: { state: "complete", amountUsd: 0 }, calculation: { profitUsd: amount } };
    const detail = buildProfitDetail([{ rule, result }], { day });
    assert.deepEqual({ usd: detail.income.usd, cny: detail.income.cny }, { usd: amount, cny: amount });
  });
}

test("18 回归 · 同一模型跨两个倍率段，原价与应付各自正确", () => {
  const pricing = pricingTableOf({ data: [{ model_name: "per-call", quota_type: 1, model_price: 1 }] });
  const dayWindow = { ...window, endMs: startMs + dayMs };
  const buckets = [startMs, startMs + hourMs].map((slotMs) =>
    ({ slotMs, channelId: 1, semantic: "openai", model: "per-call", requests: 1 }));
  const result = expectedCostForDay({ window: dayWindow, channelIds: [1], pricing, buckets, segments: [
    { startMs, endMs: startMs + hourMs, group: "normal", ratio: 1 },
    { startMs: startMs + hourMs, endMs: dayWindow.endMs, group: "premium", ratio: 2 },
  ], flags: { platform: "newapi", coveredFromMs: startMs, coveredToMs: dayWindow.endMs } });
  assert.deepEqual({ expected: result.usd, beforeRatio: result.byModel[0].beforeRatioUsd }, { expected: 3, beforeRatio: 2 });
});
