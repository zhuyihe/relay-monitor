// 对比同一隔离库副本、同一完整业务日的新旧利润 API 导出。只读取文件。
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { dayBoundsInTz } from "../lib/business-time.js";

function amounts(source, fields) {
  const values = {};
  for (const field of fields) {
    const value = source[field];
    if (value !== null && !Number.isFinite(value)) throw new Error(`导出缺少有效金额 ${field}`);
    values[field] = value;
  }
  return values;
}

async function snapshot(file) {
  const { range, rows, financialSummary } = JSON.parse(await readFile(file, "utf8"));
  if (!range?.timezone || !Number.isFinite(range.startMs) || !Array.isArray(rows) || !financialSummary) {
    throw new Error("需要 /api/reconciliation/profit 的完整响应");
  }
  const day = dayBoundsInTz(range.startMs, range.timezone);
  if (day.startMs !== range.startMs || day.endMs !== range.endMs || day.endMs > Date.now()) {
    throw new Error("请选择已经结束的一个完整业务日");
  }
  const entries = new Map();
  function record(key, evidence, values) {
    if (entries.has(key)) throw new Error(`导出包含重复记录 ${key}`);
    entries.set(key, { evidence, values });
  }
  record("summary", { complete: financialSummary.complete },
    amounts(financialSummary, ["incomeCny", "upstreamCostCny", "fixedCostCny", "grossProfitCny", "netProfitCny"]));
  for (const cost of financialSummary.costs) {
    record(JSON.stringify(["upstream", cost.stationId, cost.mode]), { stationId: cost.stationId, mode: cost.mode }, amounts(cost, ["cny"]));
  }
  for (const row of rows) {
    const dayRow = row.daily.find((x) => x.day === day.label);
    if (!dayRow) throw new Error(`渠道行 ${row.rowKey} 缺少日期 ${day.label}`);
    const evidence = { stationId: row.upstream.stationId, ruleIds: [...row.ruleIds].sort(),
      channelIds: row.channels.map((c) => c.channelId).sort((a, b) => a - b), counted: row.counted, state: dayRow.state };
    record(JSON.stringify(["row", row.rowKey]), evidence, amounts(dayRow, ["incomeUsd", "actualCostUsd", "incomeCny", "actualCostCny"]));
    for (const k of row.keys) {
      const stationId = k.upstream.stationId;
      record(JSON.stringify(["key", row.rowKey, stationId, k.tokenId]), { ...evidence, stationId, tokenId: k.tokenId },
        amounts(k, ["costUsd", "costCny", "incomeUsd", "incomeCny"]));
    }
  }
  return { window: { ...day, timezone: range.timezone }, entries };
}

try {
  const files = process.argv.slice(2);
  if (files.length !== 2) throw new Error("用法：node scripts/compare-profit.mjs 旧版响应.json 候选版响应.json");
  const [before, after] = await Promise.all(files.map(snapshot));
  if (!isDeepStrictEqual(before.window, after.window)) throw new Error("两个导出的业务日期或时区不同");
  const changes = [];
  for (const key of [...new Set([...before.entries.keys(), ...after.entries.keys()])].sort()) {
    const old = before.entries.get(key) ?? null, current = after.entries.get(key) ?? null;
    if (isDeepStrictEqual(old, current)) continue;
    const delta = {};
    for (const field of Object.keys((current || old).values)) {
      const a = old?.values[field], b = current?.values[field];
      delta[field] = a == null || b == null ? null : Number((b - a).toFixed(10));
    }
    changes.push({ key, before: old, after: current, delta });
  }
  console.log(JSON.stringify({ ...before.window, count: changes.length, changes }, null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
