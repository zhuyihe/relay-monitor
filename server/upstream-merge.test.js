import test from "node:test";
import assert from "node:assert/strict";
import { applyUpstreamMerge, cachedMergeCounts, estimateGroups, invalidateMergeCounts, listMergeRecords, previewUpstreamMerges as previewUpstreamMerge, undoUpstreamMerge } from "./upstream-merge.js";
import { businessTimeZone, dayKeyInTz, shiftDayLabel } from "../lib/business-time.js";
import { applyMergeRows, MERGE_LOG_KIND } from "../db/upstream-merge-repository.js";

import { serializeReconciliationWrite } from "./reconciliation-repository.js";

const NOW = Date.parse("2026-10-25T06:00:00Z");
const TODAY = dayKeyInTz(NOW, businessTimeZone());
const day = (back) => shiftDayLabel(TODAY, -back);
const identity = { provider: "newapi", baseUrl: "https://up.example.com", accountId: "42" };
const station = (id, created, extra = {}) => ({ id, name: id, type: "newapi", baseUrl: identity.baseUrl, createdAt: created, monitorEnabled: true, includeInProfit: true,
  costAliases: [], fixedPurchases: [], resoldAdminKeys: [], verifiedIdentity: identity, ...extra });
const group = (blockers = []) => ({ retained: { id: "a", name: "a" }, merged: [{ id: "b", name: "b" }], blockers });
const fakeRt = (stations, { rows = [], onQuery = () => {} } = {}) => ({
  store: { get: (id) => stations.find((s) => s.id === id), getWithMerged: (id) => stations.find((s) => s.id === id), list: () => stations },
  pool: { async query(sql, params) {
    onQuery(sql);
    if (/FROM reconciliation_rules/.test(sql)) return [[]];
    if (/FROM channel_monitor_links/.test(sql)) return [[]];
    if (/COUNT\(DISTINCT merge_id\)/.test(sql)) return [[{ n: 0 }]];
    // 和真库一样只回问到的那几个上游的行
    if (/station_daily_usage/.test(sql)) return [rows.filter((row) => params[0].includes(row.stationId))];
    throw new Error("unexpected query: " + sql);
  } },
});

test("合并记录只阻止有依赖的旧合并，且同一毫秒也能区分先后", async () => {
  const docs = [{ id: "a" }, { id: "b", mergedInto: "a" }, { id: "c", mergedInto: "a" }, { id: "d" }, { id: "e", mergedInto: "d" }];
  const logged = (id, mergeId, retained, merged) => [
    { id, merge_id: mergeId, merged_at_ms: NOW, retained_id: retained, kind: MERGE_LOG_KIND.STATION_RETAINED, detail: { id: retained, name: retained } },
    { id: id + 1, merge_id: mergeId, merged_at_ms: NOW, retained_id: retained, merged_id: merged, kind: MERGE_LOG_KIND.STATION_MERGED, detail: { id: merged, name: merged } },
  ];
  const rows = [...logged(1, "first", "a", "b"), ...logged(3, "later", "a", "c"), ...logged(5, "independent", "d", "e")];
  const rt = { store: { getWithMerged: (id) => docs.find((doc) => doc.id === id) }, pool: { query: async () => [rows] } };
  const records = await listMergeRecords(rt);
  assert.deepEqual(records.map(({ mergeId, undoable }) => [mergeId, undoable]), [["independent", true], ["later", true], ["first", false]]);
  assert.match(records.at(-1).undoBlocked.detail, /先退回后续合并/);
  await assert.rejects(undoUpstreamMerge(rt, { mergeId: "first" }), { code: "UPSTREAM_MERGE_BLOCKED" });

  rows[2].undone_at_ms = rows[3].undone_at_ms = NOW + 1;
  delete docs[2].mergedInto;
  assert.equal((await listMergeRecords(rt)).find(({ mergeId }) => mergeId === "first").undoable, true);
});

test("提交时锁住保留站和被合并站，并拒绝用不同唯一键格式占用同一个编号", async () => {
  const conn = { async query(sql, params) {
    assert.match(sql, /ORDER BY id FOR UPDATE/);
    assert.match(sql, /key_issue_detail/);
    assert.deepEqual(params, [["a", "b"], ["b"]]);
    return [[{ id: "a1", upstream_station_id: "a", token_id: 9, enabled: 1, active_token_key: "a:9" },
      { id: "b1", upstream_station_id: "b", token_id: 9, enabled: 1, active_token_key: "canonical-9" }]];
  } };
  await assert.rejects(applyMergeRows(conn, { ...group(), ruleIds: ["b1"], costAliasesAfter: [] },
    { mergeId: "merge", nowMs: NOW, oldRetainedAliases: [] }), { code: "UPSTREAM_MERGE_CONFLICT" });
});

test("估算和成本估算页一样只算「按用量计费、算进利润」的上游：留下的记了固定成本，前后都不含它的用量；被合掉的不算进利润，也不含", async () => {
  const rows = [{ stationId: "a", date: day(0), usd: 10 }, { stationId: "b", date: day(0), usd: 4 }];
  const fixedRetained = fakeRt([station("a", "2026-03-01T00:00:00Z", { fixedPurchases: [{ amount: 100, days: 30, startDate: null }] }), station("b", "2026-03-02T00:00:00Z")], { rows });
  const [fixed] = await estimateGroups(fixedRetained, [group()], { now: NOW });
  assert.deepEqual([fixed.windows[0].before.cny, fixed.windows[0].after.cny], [4, 0]);
  assert.deepEqual(fixed.windows[0].before.upstreams.map((u) => [u.stationId, u.counted]), [["a", false], ["b", true]]);
  const uncounted = fakeRt([station("a", "2026-03-01T00:00:00Z", { includeInProfit: false }), station("b", "2026-03-02T00:00:00Z", { includeInProfit: false })], { rows });
  const [none] = await estimateGroups(uncounted, [group()], { now: NOW });
  assert.deepEqual([none.windows[0].before.cny, none.windows[0].after.cny, none.windows[0].approx], [0, 0, false]);
});

test("窗口起点：近 7 天是今天往前 6 天，近 30 天往前 29 天，第 7、30 天以前的不算", async () => {
  const rows = [[0, 1], [6, 2], [7, 4], [29, 8], [30, 16]].map(([back, usd]) => ({ stationId: "a", date: day(back), usd }));
  let queried;
  const rt = fakeRt([station("a", "2026-03-01T00:00:00Z"), station("b", "2026-03-02T00:00:00Z")], { rows: rows.filter((row) => row.date >= day(29)), onQuery: (sql) => { queried = sql; } });
  const [estimate] = await estimateGroups(rt, [group()], { now: NOW });
  assert.deepEqual(estimate.windows.map((w) => [w.days, w.before.cny]), [[7, 3], [30, 15]]);
  assert.ok(queried.includes("station_daily_usage"));
});

test("留下的没设汇率、被合掉的设了：这一组的估算是 null（前后的汇率不一样，加起来没有意义）", async () => {
  const rt = fakeRt([station("a", "2026-03-01T00:00:00Z"), station("b", "2026-03-02T00:00:00Z", { cnyPerUsd: 7.2 })], { rows: [{ stationId: "b", date: day(0), usd: 1 }] });
  assert.deepEqual(await estimateGroups(rt, [group([{ code: "RATE_UNSET_ON_RETAINED" }])], { now: NOW }), [null]);
});

test("入口的几个数：并发冷调用只发一轮查询；合并、退回作废以后在途的那一次读完也不写回旧值", async () => {
  let queries = 0, release;
  const gate = new Promise((resolve) => { release = resolve; });
  const rt = fakeRt([station("a", "2026-03-01T00:00:00Z"), station("b", "2026-03-02T00:00:00Z")], { onQuery: () => { queries += 1; } });
  const original = rt.pool.query;
  rt.pool.query = async (sql, params) => { await gate; return original(sql, params); };
  const calls = Array.from({ length: 20 }, () => cachedMergeCounts(rt, { now: NOW }));
  invalidateMergeCounts(rt);
  release();
  const results = await Promise.all(calls);
  assert.equal(queries, 3, "20 个并发调用共用一轮查询：绑定、关联、合并次数各一条");
  assert.ok(results.every((counts) => counts === results[0]));
  assert.equal(rt._mergeCounts.at, 0, "作废以后在途的结果不写回缓存");
  const again = await cachedMergeCounts(rt, { now: NOW + 1 });
  assert.equal(queries, 6);
  assert.deepEqual(again, { mergeable: 1, blocked: 0, accounts: 1, upstreams: 2, records: 0 });
  await cachedMergeCounts(rt, { now: NOW + 2 });
  assert.equal(queries, 6, "1 分钟内走缓存");
  await cachedMergeCounts(rt, { now: NOW + 61_000 });
  assert.equal(queries, 9);
});

test("入口校验：合并缺编号、不是数组、元素不是字符串，退回缺编号或编号不是字符串，一律 UPSTREAM_MERGE_INVALID，不会去读库、更不会「退回最近一次」", async () => {
  const rt = fakeRt([]);
  rt.pool.query = async () => assert.fail("must not query");
  for (const input of [{}, { retainedId: "a" }, { retainedId: "a", mergedIds: "b" }, { retainedId: "a", mergedIds: [] }, { retainedId: "a", mergedIds: [1] }, { retainedId: "", mergedIds: ["b"] }, { retainedId: 5, mergedIds: ["b"] }, { retainedId: "a", mergedIds: [{ toString: "x" }] }]) {
    await assert.rejects(applyUpstreamMerge(rt, input), { code: "UPSTREAM_MERGE_INVALID" }, JSON.stringify(input));
  }
  for (const input of [{}, { mergeId: "" }, { mergeId: "  " }, { mergeId: 1 }, { mergeId: null }, { mergeId: ["mg_1"] }]) {
    await assert.rejects(undoUpstreamMerge(rt, input), { code: "UPSTREAM_MERGE_INVALID" }, JSON.stringify(input));
  }
});

test("清单算到一半，另一个请求把这一组合掉了：清单照样返回（不是 500），合掉的成员按「合并后的上游」取", async () => {
  for (const estimate of [true, false]) {
    const stations = [station("a", "2026-03-01T00:00:00Z"), station("b", "2026-03-02T00:00:00Z")];
    let merged = false;
    const visible = () => stations.filter((s) => !s.mergedInto);
    const rt = {
      // 和真的 Store 一样：get / list 看不到已合并的，getWithMerged 看得到
      store: { get: (id) => visible().find((s) => s.id === id), getWithMerged: (id) => stations.find((s) => s.id === id), list: () => visible() },
      pool: { async query(sql, params) {
        if (/FROM reconciliation_rules/.test(sql) || /FROM channel_monitor_links/.test(sql)) return [[]];
        if (/COUNT\(DISTINCT merge_id\)/.test(sql)) return [[{ n: 0 }]];
        // 计划算完以后读合并记录：这时另一个请求把 b 合进了 a
        if (/FROM upstream_merge_log/.test(sql)) { if (!merged) { merged = true; stations[1].mergedInto = "a"; } return [[]]; }
        if (/station_daily_usage/.test(sql)) return [[{ stationId: "b", date: day(0), usd: 1 }].filter((row) => params[0].includes(row.stationId))];
        throw new Error("unexpected query: " + sql);
      } },
    };
    const result = await previewUpstreamMerge(rt, { estimate, now: NOW });
    assert.equal(merged, true);
    assert.equal(result.groups.length, 1, `estimate ${estimate}`);
    assert.deepEqual(Object.keys(result.groups[0].versions).sort(), ["a", "b"]);
    assert.notEqual(result.groups[0].versions.b.resourceVersion, "", "合掉的成员的版本号是真的，不是兜底的空值");
    if (estimate) assert.deepEqual(result.groups[0].estimate.windows[0].before.upstreams.map((u) => [u.stationId, u.counted, u.cny]), [["a", true, 0], ["b", true, 1]]);
  }
});

test("估算：一组里没有按量算进利润的上游时给 noCounted（都不算进利润 / 都按固定成本算），有按量算的是 null", async () => {
  const rows = [{ stationId: "a", date: day(0), usd: 10 }, { stationId: "b", date: day(0), usd: 4 }];
  const run = async (a, b) => (await estimateGroups(fakeRt([station("a", "2026-03-01T00:00:00Z", a), station("b", "2026-03-02T00:00:00Z", b)], { rows }), [group()], { now: NOW }))[0];
  const fixed = { fixedPurchases: [{ amount: 100, days: 30, startDate: null }] };
  assert.equal((await run(fixed, fixed)).noCounted, "fixed_cost");
  assert.equal((await run({ includeInProfit: false }, { includeInProfit: false })).noCounted, "not_in_profit");
  assert.equal((await run({ includeInProfit: false, ...fixed }, { includeInProfit: false })).noCounted, "not_in_profit");
  assert.equal((await run(fixed, {})).noCounted, null, "被合掉的按量算：有按量算的");
  assert.equal((await run({}, {})).noCounted, null);
});

test("合并与对账绑定写入共用队列，换绑读到先前合并已提交的状态", async () => {
  const a = station("a", "2026-03-01T00:00:00Z"), b = station("b", "2026-03-02T00:00:00Z");
  const rt = fakeRt([a, b]);
  const order = [];
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  rt.store.mergeUpstreams = async ({ patchesFor, within }) => {
    patchesFor(a, [b]);
    entered.resolve();
    await resume.promise;
    await within({ query: async () => [[]] });
    b.mergedInto = a.id;
    order.push("merge");
  };
  const merging = applyUpstreamMerge(rt, { retainedId: a.id, mergedIds: [b.id] });
  await entered.promise;
  const rebinding = serializeReconciliationWrite(rt, () => {
    assert.equal(b.mergedInto, a.id);
    order.push("rebind");
  });
  resume.resolve();
  await Promise.all([merging, rebinding]);
  assert.deepEqual(order, ["merge", "rebind"]);
});
