import { summarizeProfit } from "../../lib/profit.js";

// 独立的已核算结果，用于验证读取方只转交结果，不再从消费、余额或账号用量另算。
export function financialSummaryFixture(overrides = {}) {
  const money = { incomeCny: 0, upstreamCostCny: 0, fixedCostCny: 0, ...overrides };
  const summary = summarizeProfit(money);
  return { ...money, ...summary, totalCostCny: money.upstreamCostCny + money.fixedCostCny,
    profitCny: summary.netProfitCny, marginPct: summary.netMarginPct,
    adminUsageCny: 0, resoldCny: 0, resoldKeys: [], incomeDaily: [], costs: [], unmatched: [],
    complete: true, estimated: false, excludedStationIds: [], rateUnsetStations: [], warnings: [], warningCodes: [], windowDays: 1,
    ...overrides };
}
