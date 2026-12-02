import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { mockNewApiData, mockNewApiDataFlow, mockNewApiSelfLogs, mockNewApiSelfLogStat } from "./demo.js";

const request = (params) => new Request("https://demo.test/?" + new URLSearchParams(params), {
  headers: { authorization: "Bearer fixture" },
});

test("演示账单逐页取数和统计用同一时间、Key 和分组", () => {
  for (const filter of [{}, { token_name: "oai" }, { group: "gemini_mixed" }, { type: "1" }]) {
    const query = { start_timestamp: "1003", end_timestamp: "14909", ...filter };
    const get = (p) => mockNewApiSelfLogs(request({ ...query, p: String(p), page_size: "3" })).body.data;
    const rows = [];
    const total = get(1).total;
    for (let p = 1; p <= Math.ceil(total / 3); p++) rows.push(...get(p).items);
    assert.equal(rows.length, total);
    assert.equal(new Set(rows.map((r) => r.id)).size, total);
    assert.ok(rows.every((r, i) => i === 0 || rows[i - 1].created_at >= r.created_at));
    assert.equal(mockNewApiSelfLogStat(request(query)).body.data.quota, rows.reduce((sum, r) => sum + r.quota, 0));
    assert.deepEqual(get(total + 1).items, []);
  }
});

test("演示账单默认查最近一天，拒绝超出一年或无效的窗口", () => {
  const defaults = mockNewApiSelfLogs(request({})).body.data;
  assert.equal(defaults.total, (96 + 1) * 2);
  assert.equal(defaults.items.length, 10);
  const limit = mockNewApiSelfLogs(request({ start_timestamp: "0", end_timestamp: String(366 * 86400), page_size: "200" }));
  assert.equal(limit.body.data.items.length, 100);
  for (const read of [mockNewApiSelfLogs, mockNewApiSelfLogStat, mockNewApiData, mockNewApiDataFlow]) {
    assert.equal(read(request({ start_timestamp: "0", end_timestamp: String(367 * 86400) })).status, 400);
    assert.equal(read(request({ start_timestamp: "invalid" })).status, 400);
  }
});

test("New API 演示账号用量路由返回按小时、模型汇总的额度并沿用时间范围限制", async () => {
  const hook = registerHooks({ resolve: (name, context, next) => next(name === "next/server" ? "next/server.js" : name, context) });
  let mockSelfUsage;
  try { ({ GET: mockSelfUsage } = await import("../app/mock/newapi/[acc]/api/data/self/route.js")); }
  finally { hook.deregister(); }
  const response = await mockSelfUsage(request({ start_timestamp: "3600", end_timestamp: "3600" }));
  assert.equal(response.status, 200);
  const { success, data } = await response.json();
  assert.equal(success, true);
  assert.ok(data.length > 0 && data.every(row => row.created_at === 3600 && row.model_name && row.quota > 0 && row.count > 0 && row.token_used > 0));
  assert.equal((await mockSelfUsage(request({ start_timestamp: "0", end_timestamp: String(367 * 86400) }))).status, 400);
});
