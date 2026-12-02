// 每日利润页的纯函数（profit-format.ts）：页顶一句、四个数、渠道表的排法和每天一行、柱状图的数、合计行、原因码翻字、表下面那一行、计算明细里的几句。
// node 直接跑 .ts（去掉类型）；profit-format.ts 引 lib 下的带 .js 后缀，引同目录的 copy.ts 不带后缀（Turbopack 打包要这样），node 靠下面的 resolve 钩子补上 .ts。夹具照 lib/profit-page.test.js 的形状（接口响应）。
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

// 同目录里不带后缀的相对导入（"./copy"）：有同名 .ts 就补上 .ts；别的照旧
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier.startsWith("./") && !/\.[a-z]+$/.test(specifier) && context.parentURL) {
    const path = fileURLToPath(new URL(specifier, context.parentURL));
    if (!existsSync(path) && existsSync(`${path}.ts`)) return nextResolve(`${specifier}.ts`, context);
  }
  return nextResolve(specifier, context);
} });

const { COPY } = await import("./copy.ts");
const {
  attentionSuffix, bubbleDiagnostic, arrangeRows, chartDays, keyCells, keyLabel, keyTag, rowUpstream, hasKeyRows, footerNotes, gapReasonText, grossMetric, metrics, nextSort, pageMoney, rangeCaption, rowMoney, sortRows, totalsRow, verifyView,
  marginText, supplierGroups, livePollMs, LIVE_POLL_MS, LIVE_POLL_LONG_MS, ROWS_READING_POLL_MS, readingText, signedMoney, utcOffsetText, unitPriceText, adminUsageText, ratioLine,
} = await import("./profit-format.ts");
const { dayKeyInTz, dayStartInTz } = await import("../../../lib/business-time.js");
const { EMPTY, RATE_UNSET_USD } = await import("../../../lib/format.js");

const TZ = "Asia/Shanghai";
// 「今年」按跑测试时的业务时区算，写日期时跟着当年走，跨年也不会失效
const year = Number(dayKeyInTz(Date.now(), TZ).slice(0, 4));
const D = (md) => `${year}-${md}`;
const NOW = dayStartInTz(D("10-26"), TZ) + 14.5 * 3600000; // 10-26 14:30 上海
const ctx = { currency: "USD", tz: TZ, now: NOW };

function row(overrides = {}) {
  return {
    rowKey: "up:7", ruleIds: ["a"], channels: [{ channelId: 1, name: "备用 C" }], upstream: { stationId: "up", name: "拼车团队", provider: "newapi" },
    key: { name: "team-c", groupName: "vip", groupRatio: 0.8, upstreamKeyUrl: null }, rates: { income: null, cost: null, costBasis: "usage" },
    startedOn: null, startedAt: null, counted: true, incomeUsd: 14.6, actualCostUsd: 9.2, grossProfitUsd: 5.4, uncountedIncomeUsd: null,
    attention: null, excludedDays: 0, daily: [], ...overrides,
  };
}
function page(overrides = {}) {
  const startMs = dayStartInTz(D("10-25"), TZ);
  return {
    range: { preset: "yesterday", startMs, endMs: dayStartInTz(D("10-26"), TZ), timezone: TZ }, today: D("10-26"), dayCounts: { fixed: 1, reading: 0, today: 0 },
    pageTotals: { incomeUsd: 103.7, actualCostUsd: 64.51, grossProfitUsd: 39.19, grossMarginRate: 39.19 / 103.7 },
    counts: { channels: 7, countedChannels: 6, attentionChannels: 1 },
    gapThreshold: { usd: 0.05, rate: 0.02 }, rows: [row()], asOf: new Date(NOW).toISOString(), tz: TZ, displayCurrency: "USD", fixedCostUsd: 2.33, netProfitUsd: 36.86,
    ownIncomeUnavailable: null, unlinkedChannelCount: 2, rateUnset: [{ id: "up", name: "拼车团队" }], fixedOffProfitStations: [], ...overrides,
  };
}
const todayPage = (overrides = {}) => page({ range: { preset: "today", startMs: dayStartInTz(D("10-26"), TZ), endMs: NOW, timezone: TZ }, dayCounts: { fixed: 0, reading: 0, today: 1 }, ...overrides });
const weekPage = (overrides = {}) => page({ range: { preset: "7d", startMs: dayStartInTz(D("10-20"), TZ), endMs: NOW, timezone: TZ }, dayCounts: { fixed: 6, reading: 0, today: 1 }, ...overrides });

test("按人民币显示：固定成本直接用接口给的人民币原值，不拿美元再按自营站点汇率折回（两边汇率不同也不变）", () => {
  const r = row(); r.rates = { ...r.rates, income: 7.2 };
  const p = page({ rows: [r], fixedCostUsd: 700 / 6.8, fixedCostCny: 700, displayCurrency: "CNY", financialSummary: { fixedCostCny: 700 } });
  assert.equal(pageMoney(p, "CNY").fixedCost, 700);
  assert.equal(pageMoney(p, "USD").fixedCost, 700 / 6.8);
  assert.equal(pageMoney(p, "CNY").fixedExact, true, "人民币原值：固定成本前面不带「≈」");
  assert.equal(pageMoney(page({ rows: [r], fixedCostUsd: 100, displayCurrency: "CNY" }), "CNY").fixedCost, null, "核心结果缺失时保持未知，不在页面折算");
});

test("原因码翻字：「算应付成本」关着分固定了没有；一天不从整点开始写时差", () => {
  assert.equal(gapReasonText("EXPECTED_COST_DISABLED"), "「算应付成本」关了，这天没算，以后打开也不补");
  assert.equal(gapReasonText("EXPECTED_COST_DISABLED", [], { settled: false }), "「算应付成本」关着");
  assert.equal(gapReasonText("EXPECTED_COST_LAGGING"), "收费记录还没读到这天");
  assert.equal(gapReasonText("KEY_SHARED"), "这把 Key 别处也在用");
  assert.equal(gapReasonText("GROUP_AUTO"), "这把 Key 的分组会自动换");
  assert.equal(gapReasonText("CACHE_FIELDS_UNKNOWN"), "自营站点的记录看不出缓存用了多少");
  assert.equal(gapReasonText("MODEL_PRICE_UNREADABLE"), "读不到上游的模型价格");
  assert.equal(gapReasonText("DAY_BOUNDARY_UNSUPPORTED", [], { zone: "Asia/Kolkata" }), "这个上游按 UTC+5:30 算一天，算不了应付成本");
  assert.equal(utcOffsetText("Asia/Kathmandu"), "UTC+5:45");
  assert.equal(utcOffsetText("Asia/Shanghai"), "UTC+8");
  assert.equal(utcOffsetText("America/Sao_Paulo", Date.UTC(year, 0, 15)), "UTC−3");
  assert.equal(gapReasonText("SOMETHING_NEW"), "算不出");
  assert.equal(gapReasonText(null), "");
});

test("表下面那一行：没算进利润的上游成本、还没算利润的渠道、没设置汇率；收费记录落后 1 小时以上才写读到哪儿了", () => {
  const hrefs = { upstreams: "/stations", settings: "/settings" };
  const notes = footerNotes(page(), ctx, hrefs, { coveredToMs: NOW - 2 * 3600000 });
  assert.deepEqual(notes.map((n) => [n.key, n.text, n.link?.text]), [
    ["unlinked", "还有 2 个渠道没绑定上游，没算进来。", "去上游资源"],
    ["lagging", "自营站点的收费记录读得慢，只读到 12:30，这以后的应付成本还没算。", "去设置"],
  ]);
  assert.equal(footerNotes(page(), ctx, hrefs, { coveredToMs: NOW - 10 * 60000 }).some((n) => n.key === "lagging"), false);
  assert.equal(footerNotes(page(), ctx, hrefs, { coveredToMs: NOW - 10 * 60000, behindMs: 2 * 3600000 }).some((n) => n.key === "lagging"), true);
  assert.deepEqual(footerNotes(page({ unlinkedChannelCount: 0, rateUnset: [] }), ctx, hrefs, null), []);
});

test("计算明细里的几句：单价每百万 Token，管理员自用扣没扣，倍率变没变", () => {
  assert.equal(unitPriceText({ input: 3, output: 15 }), "每百万 Token $3 / $15");
  assert.equal(unitPriceText({ input: 2.5, output: 10 }), "每百万 Token $2.50 / $10");
  assert.equal(unitPriceText(null), "");
  const usd = (v) => `$${v.toFixed(2)}`;
  assert.equal(adminUsageText({ usd: 0.12, deducted: "all" }, usd), "已扣除管理员自用 $0.12");
  assert.equal(adminUsageText({ usd: 0, deducted: "all" }, usd), "");
  assert.equal(adminUsageText({ usd: 0.12, deducted: "some" }, usd), "已扣除管理员自用 $0.12（部分日子没扣）");
  assert.equal(adminUsageText({ usd: null, deducted: "none" }, usd), COPY.detail.adminNone);
  const detail = (segments) => ({ expected: { groupName: "vip", groupRatio: 0.8, segments } });
  assert.equal(ratioLine(detail([]), TZ), "vip 分组 ×0.8，这天没变过");
  assert.equal(ratioLine(detail([{ startMs: dayStartInTz(D("10-25"), TZ), endMs: 0, ratio: 1 }, { startMs: dayStartInTz(D("10-25"), TZ) + 14.5 * 3600000, endMs: 0, ratio: 1.2 }]), TZ), "倍率在 14:30 从 1.0 变成 1.2，分两段算");
});

test("轮询判定：含今天的范围每分钟更新；已结束且缺账的范围每五分钟检查进度，已固定的范围停止", () => {
  const todayStart = dayStartInTz(D("10-26"), TZ);
  assert.equal(livePollMs({ preset: "today" }, NOW, TZ), LIVE_POLL_MS);
  assert.equal(LIVE_POLL_MS, 60000);
  assert.equal(livePollMs({ preset: "custom", startMs: dayStartInTz(D("10-20"), TZ), endMs: NOW }, NOW, TZ), LIVE_POLL_MS, "自定义到现在：含今天");
  assert.equal(livePollMs({ preset: "custom", startMs: dayStartInTz(D("10-20"), TZ), endMs: todayStart + 86400000 }, NOW, TZ), LIVE_POLL_MS, "自定义到今天结束：含今天");
  assert.equal(livePollMs({ preset: "custom", startMs: dayStartInTz(D("10-20"), TZ), endMs: todayStart }, NOW, TZ), null, "自定义恰好到今天 0 点为止：不含今天");
  assert.equal(livePollMs({ preset: "custom", startMs: dayStartInTz(D("10-20"), TZ), endMs: todayStart - 1 }, NOW, TZ), null);
  assert.equal(livePollMs({ preset: "custom" }, NOW, TZ), null, "自定义没给终点：不轮询");
  assert.equal(livePollMs({ preset: "yesterday" }, NOW, TZ), null, "昨天已固定");
  assert.equal(livePollMs({ preset: "yesterday" }, NOW, TZ, true), LIVE_POLL_LONG_MS, "昨天还有在读取的日子：5 分钟一次");
  assert.equal(livePollMs({ preset: "custom", startMs: dayStartInTz(D("10-20"), TZ), endMs: todayStart }, NOW, TZ, true), LIVE_POLL_LONG_MS, "不含今天的自定义也一样");
  assert.equal(livePollMs({ preset: "today" }, NOW, TZ, true), LIVE_POLL_MS, "含今天的照旧 30 秒");
  for (const preset of ["7d", "month", "since"]) assert.equal(livePollMs({ preset }, NOW, TZ), LIVE_POLL_MS, `${preset} 含今天：每分钟更新`);
  assert.equal(LIVE_POLL_LONG_MS, 300000);
});

test("供应商合计：三组 Key 合并，换供应商的渠道按 Key 已分配的金额拆开；缺账不冒充零", () => {
  const a = row({ rowKey: "ch:own:1", channels: [{ channelId: 1 }], incomeUsd: 100, actualCostMain: 90 });
  const b = row({ rowKey: "ch:own:2", channels: [{ channelId: 2 }], key: { name: "B" }, incomeUsd: 20, actualCostMain: 18 });
  const swapped = row({ rowKey: "ch:own:3", channels: [{ channelId: 3 }], incomeUsd: 30, actualCostMain: 27, keys: [
    { tokenId: 1, name: "old", upstream: { stationId: "up", name: "拼车团队" }, incomeUsd: 10, costUsd: 9, costMain: 9 },
    { tokenId: 2, name: "new", upstream: { stationId: "other", name: "另一供应商" }, incomeUsd: 20, costUsd: 18, costMain: 18 },
  ] });
  const missing = row({ rowKey: "ch:own:4", channels: [{ channelId: 4 }], upstream: { stationId: "missing", name: "待核对" }, counted: false, incomeUsd: null, actualCostUsd: null, attention: { code: "CHANNEL_KEY_NO_USAGE" } });
  const groups = supplierGroups([a, b, swapped, missing], ctx, { key: "income", dir: "desc" });
  assert.deepEqual(groups.map((group) => [group.id, group.income, group.actual]), [["up", 130, 117], ["other", 20, 18], ["missing", null, null]]);
  assert.equal(groups[0].channels, 3);
  assert.equal(groups[0].keys, 3);
  assert.equal(groups[2].issues, 1);
  assert.equal(groups.slice(0, 2).reduce((sum, group) => sum + group.income, 0), 150, "跨供应商的渠道收入没有重复");
  const unknown = supplierGroups([row({ keys: [{ tokenId: 1, upstream: { stationId: "up", name: "A" }, incomeUsd: null, costUsd: 3, costMain: 3, pendingDays: 1 }, { tokenId: 2, upstream: { stationId: "other", name: "B" }, incomeUsd: 4, costUsd: 2, costMain: 2 }] })], ctx, null);
  assert.equal(unknown.find((group) => group.id === "up").income, null);
  assert.equal(unknown.find((group) => group.id === "up").actual, 3);
});

test("marginText：毛利 ÷ 收入；收入是 0 或毛利算不出写「—」", () => {
  assert.equal(marginText(5.4, 14.6), "37.0%");
  assert.equal(marginText(-1, 10), "−10.0%");
  assert.equal(marginText(null, 10), EMPTY);
  assert.equal(marginText(3, 0), EMPTY);
  assert.equal(marginText(3, null), EMPTY);
});

test("footerNotes：这一版还不算利润的渠道（Key 在两个上游里都有）只提示一句，最多点三个名，再多写「等 N 个渠道」", () => {
  const hrefs = { upstreams: "/stations", settings: "/settings" };
  const note = (unsupportedChannels) => footerNotes({ ...page(), unsupportedChannels }, ctx, hrefs).find((n) => n.key === "unsupported")?.text;
  const item = (id, upstreamNames = ["甲", "乙"]) => ({ channelId: id, name: `渠道 ${id}`, reason: "KEY_IN_OTHER_UPSTREAM", upstreamNames });
  assert.equal(note([]), undefined);
  assert.equal(note([item(1)]), "这一版还不算利润的渠道：「渠道 1」它的 Key 在上游「甲」「乙」里都有");
  assert.equal(note([item(1), item(2)]), "这一版还不算利润的渠道：「渠道 1」它的 Key 在上游「甲」「乙」里都有；「渠道 2」它的 Key 在上游「甲」「乙」里都有");
  const many = [1, 2, 3, 4, 5].map((id) => item(id));
  assert.match(note(many), /；等 5 个渠道$/);
  assert.equal(note(many).split("；").length, 4, "点三个名 + 等 N 个");
});

test("footerNotes：多天范围里没算进来的天写一句", () => {
  const hrefs = { upstreams: "/stations", settings: "/settings" };
  const notes = (notCountedDays) => footerNotes({ ...page(), notCountedDays }, ctx, hrefs).map((n) => n.text);
  assert.deepEqual(notes({ count: 0 }).filter((t) => /还没固定/.test(t)), []);
  assert.ok(notes({ count: 3 }).includes("有 3 天还没固定，没算进来"));
});


// ---- 新的：渠道表、每天一行、柱状图、四个数、合计行、页顶一句、核对上游扣费的结论 ----
const day = (md, state, overrides = {}) => ({ day: D(md), state, incomeUsd: null, actualCostUsd: null, grossUsd: null, ...overrides });
const fixedDay = (md, income, cost) => day(md, "fixed", { incomeUsd: income, actualCostUsd: cost, grossUsd: income - cost });
const chan = (name, income, cost, extra = {}) => row({ rowKey: name, channels: [{ channelId: name.length, name }], incomeUsd: income, actualCostUsd: cost, grossProfitUsd: income - cost, ...extra });

test("渠道表默认按毛利从高到低，亏钱的在后面；没算进利润的行排最后；点表头换列、再点换方向，名字从小到大", () => {
  const rows = [chan("丙", 10, 12), chan("甲", 50, 20), chan("乙", 30, 10), chan("丁", 99, 0, { counted: false, incomeUsd: null, actualCostUsd: null, grossProfitUsd: null, uncountedIncomeUsd: 99 })];
  const names = (sort) => sortRows(rows, sort, ctx).map((r) => r.channels[0].name);
  assert.deepEqual(names({ key: "gross", dir: "desc" }), ["甲", "乙", "丙", "丁"], "毛利 30、20、−2，没算进来的排最后");
  assert.deepEqual(names({ key: "gross", dir: "asc" }), ["丙", "乙", "甲", "丁"], "反过来，没算进来的还是最后");
  assert.deepEqual(names({ key: "margin", dir: "desc" }), ["乙", "甲", "丙", "丁"], "毛利率 66.7%、60%、−20%");
  assert.deepEqual(names({ key: "income", dir: "desc" }), ["丁", "甲", "乙", "丙"], "收入没算进来的也读得到（排第一）");
  assert.deepEqual(names({ key: "name", dir: "asc" }).length, 4);
  assert.deepEqual(nextSort({ key: "gross", dir: "desc" }, "gross"), { key: "gross", dir: "asc" });
  assert.deepEqual(nextSort({ key: "gross", dir: "asc" }, "gross"), { key: "gross", dir: "desc" });
  assert.deepEqual(nextSort({ key: "gross", dir: "desc" }, "income"), { key: "income", dir: "desc" });
  assert.deepEqual(nextSort({ key: "gross", dir: "desc" }, "name"), { key: "name", dir: "asc" });
});

test("排法：看今天分「有收入 / 没收入 / 已解绑」三组，组内毛利从高到低再按名字；别的范围一张表、已解绑最后；点了表头就是平铺、不分组", () => {
  const rows = [chan("丙", 10, 12, { activeNow: true }), chan("甲", 50, 20), chan("乙", 30, 10, { activeNow: true }), chan("丁", 5, 1, { bound: false }), chan("戊", 40, 5, { bound: false })];
  const shape = (arranged) => arranged.groups.map((g) => [g.key, g.title, g.rows.map((r) => r.channels[0].name)]);
  assert.deepEqual(shape(arrangeRows(rows, { today: true, sort: null }, ctx)), [
    ["active", "最近 1 小时有收入 · 2", ["乙", "丙"]], ["idle", "最近 1 小时没收入 · 1", ["甲"]], ["unbound", "已解绑 · 2", ["戊", "丁"]],
  ]);
  assert.deepEqual(shape(arrangeRows(rows, { today: false, sort: null }, ctx)), [
    ["bound", null, ["甲", "乙", "丙"]], ["unbound", "已解绑 · 2", ["戊", "丁"]],
  ], "多天：已绑定的按毛利排，已解绑放最后、有标题行");
  assert.deepEqual(shape(arrangeRows(rows, { today: true, sort: { key: "income", dir: "desc" } }, ctx)), [["flat", null, ["甲", "戊", "乙", "丙", "丁"]]]);
});

test("排法：详情或感叹号气泡开着时顺序和分组不动，新来的接在自己那组后面；关了再按新数排", () => {
  const first = arrangeRows([chan("甲", 50, 20), chan("乙", 30, 10)], { today: false, sort: null }, ctx);
  const later = [chan("乙", 90, 10), chan("甲", 50, 20), chan("丙", 60, 0)];
  const held = arrangeRows(later, { today: false, sort: null }, ctx, first.layout, true);
  assert.deepEqual(held.groups[0].rows.map((r) => r.channels[0].name), ["甲", "乙", "丙"]);
  const free = arrangeRows(later, { today: false, sort: null }, ctx, first.layout, false);
  assert.deepEqual(free.groups[0].rows.map((r) => r.channels[0].name), ["乙", "丙", "甲"]);
  const moved = arrangeRows([chan("甲", 50, 20, { activeNow: true })], { today: true, sort: null }, ctx, arrangeRows([chan("甲", 50, 20)], { today: true, sort: null }, ctx).layout, true);
  assert.equal(moved.groups[0].key, "idle", "开着气泡时这行不跳组");
});

const KEY = (name, extra = {}) => ({ tokenId: name, name, upstream: { stationId: "u1", name: "awsb", provider: "newapi" }, state: "active", firstDay: D("10-27"), lastDay: D("10-27"), days: 1, ratio: 0.5, ratioKind: "group",
  costUsd: 20, rawUsd: 40, incomeUsd: 40, incomeBasis: "raw", grossProfitUsd: 20, grossMarginRate: 0.5, pendingDays: 0, ...extra });

test("名字下面的小字：只有一把 Key 写「上游 · Key ×倍率」（整数写 ×1.0、读不到倍率不写）；两把以上不写、下面挂 Key 行", () => {
  assert.equal(rowUpstream(chan("甲", 1, 1, { keys: [KEY("oai-16")] })), "awsb · oai-16 ×0.5");
  assert.equal(rowUpstream(chan("甲", 1, 1, { keys: [KEY("oai-16", { ratio: 1 })] })), "awsb · oai-16 ×1.0");
  assert.equal(rowUpstream(chan("甲", 1, 1, { keys: [KEY("oai-16", { ratio: 0 })] })), "awsb · oai-16 ×0.0");
  assert.equal(rowUpstream(chan("甲", 1, 1, { keys: [KEY("oai-16", { ratio: null })] })), "awsb · oai-16");
  const two = chan("甲", 1, 1, { keys: [KEY("a"), KEY("b", { state: "swapped" })] });
  assert.equal(hasKeyRows(two), true); assert.equal(rowUpstream(two), "awsb", "两把以上只写上游名：在用那把 Key 的上游");
  assert.equal(rowUpstream(chan("甲", 1, 1, { keys: [KEY("a", { state: "swapped", upstream: { name: "云帆" } }), KEY("b", { state: "unbound" })] })), "拼车团队", "没有在用的（已解绑）写行上的上游");
  assert.equal(rowUpstream(chan("甲", 1, 1, { keys: [KEY("n", { upstream: { name: "云帆" } }), KEY("o", { state: "swapped" })] })), "云帆", "换过上游：写在用那把的上游");
});

test("Key 行：名字「oai-16 ×0.5」，换过上游前面加上游名；标签看多天写日子（跨月写全）、看一天只写在用 / 已换掉；已解绑渠道的最后一把不标", () => {
  assert.equal(keyLabel(KEY("oai-16"), false), "oai-16 ×0.5"); assert.equal(keyLabel(KEY("oai-16", { upstream: { name: "云帆" } }), true), "云帆 · oai-16 ×0.5");
  const tag = (key, single) => keyTag(key, single, D("10-20"), TZ, NOW);
  assert.equal(tag(KEY("a", { firstDay: D("10-26") }), false), "在用 · 26日起");
  assert.equal(tag(KEY("a", { firstDay: D("10-01") }), false), "在用 · 20日起", "这段开始以前就在用：从这段的第一天写起");
  assert.equal(tag(KEY("b", { state: "swapped", firstDay: D("10-23"), lastDay: D("10-25") }), false), "已换掉 · 用了 23日–25日");
  assert.equal(keyTag(KEY("b", { state: "swapped", firstDay: D("09-29"), lastDay: D("10-02") }), false, D("09-20"), TZ, NOW), "已换掉 · 用了 9月29日–10月2日");
  assert.equal(tag(KEY("a"), true), "在用"); assert.equal(tag(KEY("b", { state: "swapped" }), true), "已换掉"); assert.equal(tag(KEY("c", { state: "unbound" }), false), null);
});

test("Key 行的数：收入分到的、成本、毛利；收入读不到毛利写「—」；按人民币各按各自汇率", () => {
  const r = chan("甲", 1, 1, { rates: { income: 7, cost: 7.2, costBasis: "usage" } });
  assert.deepEqual(keyCells(KEY("a"), chan("甲", 1, 1), ctx), { income: 40, actual: 20, gross: 20, margin: 0.5 });
  assert.equal(keyCells(KEY("a", { incomeUsd: null }), chan("甲", 1, 1), ctx).gross, null);
  const cny = keyCells(KEY("a"), r, { ...ctx, currency: "CNY" });
  assert.equal(Math.round(cny.income * 100) / 100, 280); assert.equal(Math.round(cny.actual * 100) / 100, 144);
});

test("每天的毛利：多天才有；一天 = 算进利润的渠道这天的数相加；今天和没固定的天浅色；需处理没算进来的渠道不加；一个数都没有的天不画", () => {
  assert.deepEqual(chartDays(page(), ctx), [], "一天的范围不画");
  const a = chan("甲", 100, 60, { daily: [fixedDay("10-24", 10, 4), fixedDay("10-25", 20, 12), day("10-26", "today", { incomeUsd: 5, actualCostUsd: 2, grossUsd: 3 })] });
  const b = chan("乙", 50, 30, { daily: [fixedDay("10-24", 6, 1), day("10-25", "reading"), day("10-26", "today", { incomeUsd: 1, actualCostUsd: 1, grossUsd: 0 })] });
  const held = chan("丙", null, null, { counted: false, incomeUsd: null, actualCostUsd: null, grossProfitUsd: null, daily: [fixedDay("10-24", 1000, 1)] });
  const days = chartDays(weekPage({ range: { ...weekPage().range, startMs: dayStartInTz(D("10-24"), TZ) }, rows: [a, b, held] }), ctx);
  assert.deepEqual(days.map((x) => [x.day, x.income, x.actual, x.gross, x.light, x.stateText]), [
    [D("10-24"), 16, 5, 11, false, "已固定"],
    [D("10-25"), 20, 12, 8, true, "实时"],
  ].concat([[D("10-26"), 6, 3, 3, true, "实时"]]), "10-25 乙还在读取：这天没固定，用浅色，只加有数的渠道");
  assert.deepEqual(days.map((x) => x.margin), ["68.8%", "40.0%", "50.0%"]);
});

test("四个数：收入、上游成本、毛利、毛利率；按人民币时各行按各自汇率换算再加", () => {
  assert.deepEqual(metrics(page(), ctx).map((m) => [m.title, m.value]), [["收入", "$103.70"], ["上游成本", "$64.51"], ["毛利", "$39.19"], ["毛利率", "37.8%"]]);
  const cny = { currency: "CNY", tz: TZ, now: NOW };
  const r = row({ rates: { income: 7, cost: 6, costBasis: "usage" } });
  const m = rowMoney(r, "CNY");
  assert.deepEqual([m.income, m.actual, m.gross.toFixed(2)], [14.6 * 7, 9.2 * 6, (14.6 * 7 - 9.2 * 6).toFixed(2)]);
  assert.equal(pageMoney(page({ rows: [r], financialSummary: { incomeCny: 102.2 } }), "CNY").income, 102.2);
  assert.equal(signedMoney(-0.5, "CNY"), "−¥0.50");
  assert.deepEqual(metrics(page({ rows: [r], financialSummary: { incomeCny: 102.2, upstreamCostCny: 55.2, grossProfitCny: 47 } }), cny).map((x) => x.value).slice(0, 3), ["¥102.20", "¥55.20", "¥47.00"]);
  assert.equal(metrics(page({ rows: [], pageTotals: { incomeUsd: null, actualCostUsd: null, grossProfitUsd: null, grossMarginRate: null } }), ctx)[3].value, EMPTY, "没有渠道算进来：毛利率写「—」");
});

test("合计行：只加算进来的渠道；已固定又因为重算需处理、照算进来的，括号里补一句", () => {
  assert.deepEqual(totalsRow(page(), ctx), { label: "合计（算进来的 6 个渠道）", income: "$103.70", actual: "$64.51", gross: "$39.19", margin: "37.8%" });
  const held = row({ attention: { code: "RESETTLE_SHRUNK", title: "t", detail: null, action: null, fromDay: null, moreCount: 0, shrunk: null } });
  assert.equal(totalsRow(page({ rows: [held] }), ctx).label, "合计（算进来的 6 个渠道；其中 1 个还没重算，先按原来固定的数算）");
});

test("页顶一句：需处理没算进来的渠道接在后面——单天「其中 N 个渠道需处理，没算进来」，多天「其中 N 个渠道有 M 天需处理，没算进来」；算进来的、没有需处理的不接", () => {
  const out = chan("丙", null, null, { counted: false, incomeUsd: null, actualCostUsd: null, grossProfitUsd: null, excludedDays: 3, channels: [{ channelId: 1, name: "丙" }, { channelId: 2, name: "丁" }],
    attention: { code: "OWN_BILLING_UNAVAILABLE", title: "t", detail: null, action: null, fromDay: null, moreCount: 0, shrunk: null } });
  assert.equal(attentionSuffix(page()), "");
  assert.equal(rangeCaption(page({ rows: [out] }), ctx).endsWith(" · 其中 2 个渠道需处理，没算进来"), true, "按渠道数，同一把 Key 的两个渠道算 2 个");
  assert.equal(rangeCaption(weekPage({ rows: [out] }), ctx), "10月20日–10月26日 · 6 天已固定，今天实时 · 其中 2 个渠道共 3 天需处理，没算进来", "多天：几个渠道写共几天，天数加起来");
  const one = chan("戊", null, null, { counted: false, incomeUsd: null, actualCostUsd: null, grossProfitUsd: null, excludedDays: 2, attention: out.attention });
  assert.equal(attentionSuffix(weekPage({ rows: [one] })), "其中 1 个渠道有 2 天需处理，没算进来");
  assert.equal(attentionSuffix(weekPage({ rows: [one, { ...one, excludedDays: 3 }] })), "其中 2 个渠道共 5 天需处理，没算进来");
  // 算进来的行里有几天被挡（按天挡）：照样数这几天；没被挡的（已固定又需处理那类）不数
  const partial = chan("己", 10, 4, { excludedDays: 1, attention: out.attention });
  assert.equal(attentionSuffix(weekPage({ rows: [partial] })), "其中 1 个渠道有 1 天需处理，没算进来");
  assert.equal(attentionSuffix(weekPage({ rows: [chan("庚", 10, 4, { excludedDays: 0, attention: out.attention })] })), "", "算进来、没有天被挡：不数");
  // 提示类的（今天提醒换 Key，照常算进来）：再接一句，和需处理的那句用「 · 」隔开
  const hint = row({ notice: { code: "CHANNEL_KEY_IDLE_TODAY", text: "t", detail: null, action: null } });
  assert.equal(attentionSuffix(page({ rows: [hint] })), "其中 1 个渠道成本可能少算了");
  assert.equal(attentionSuffix(page({ rows: [hint, out] })), "其中 2 个渠道需处理，没算进来 · 其中 1 个渠道成本可能少算了");
  assert.equal(rangeCaption(todayPage({ rows: [out] }), ctx), "10月26日 0:00–14:30 · 今天的数还会变，过了零点自动固定 · 其中 2 个渠道需处理，没算进来");
  assert.equal(attentionSuffix(page({ rows: [row({ attention: out.attention })] })), "", "算进来的行（已固定又需处理）不算没算进来");
});

test("「核对上游扣费」的结论：对得上、多扣 / 少扣、换了 Key、今天；对不上的默认展开，别的收起", () => {
  const base = (gap, expected = {}) => ({ day: D("10-25"), settled: true, gap, expected: { reason: null, missingPriceModels: [], ...expected } });
  const p = page();
  assert.deepEqual(verifyView(base({ usd: 9.26, rate: 0.085, state: "over" }), p, ctx, null), { text: "多扣 $9.26，对不上", open: true, tone: "crit" });
  assert.deepEqual(verifyView(base({ usd: -0.7, rate: -0.05, state: "under" }), p, ctx, null), { text: "少扣 $0.70，对不上", open: true, tone: "crit" });
  assert.deepEqual(verifyView(base({ usd: 0.01, rate: 0, state: "within" }), p, ctx, null), { text: "对得上", open: false, tone: null });
  assert.deepEqual(verifyView(base(null, { reason: "REVENUE_ON_LATER_BINDING" }), p, ctx, null), { text: "这天换了上游，这天不比差额", open: false, tone: null });
  assert.deepEqual(verifyView(base(null, { reason: "KEY_CHANGE_RATIO_DIFFERS" }), p, ctx, null), { text: "这天换了 Key，不比差额", open: false, tone: null });
  assert.deepEqual(verifyView(base(null, { reason: "KEY_SHARED" }), p, ctx, null), { text: "这把 Key 别处也在用", open: false, tone: null });
  assert.deepEqual(verifyView({ ...base(null), day: p.today }, p, ctx, null), { text: "明天出", open: false, tone: null });
  assert.equal(verifyView(base({ usd: 1, rate: 0.1, state: "over" }), p, { ...ctx, currency: "CNY" }, 6).text, "多扣 ¥6.00，对不上");
});

test("运营总览的毛利一格（grossMetric）：今天、已固定、近 7 天各一套标题；收入 − 上游成本、毛利率、净利三行照旧", () => {
  const today = grossMetric(todayPage(), ctx);
  assert.deepEqual([today.title, today.value], ["今天到现在的毛利", "$39.19"]);
  assert.deepEqual(today.lines, ["收入 $103.70 − 上游成本 $64.51", "毛利率 37.8%", "扣今天的固定成本 $2.33 后，净利 $36.86"]);
  assert.equal(grossMetric(page(), ctx).lines[2], "扣固定成本 $2.33 后，净利 $36.86");
  assert.equal(grossMetric(weekPage(), ctx).title, "近 7 天毛利");
  assert.equal(grossMetric(page({ fixedCostUsd: null, netProfitUsd: null }), ctx).lines[2], "固定成本算不出，净利先不算");
  const cny = { currency: "CNY", tz: TZ, now: NOW };
  assert.equal(grossMetric(page({ rows: [row({ rates: { income: 7, cost: 6, costBasis: "usage" } })], financialSummary: { incomeCny: 102.2, upstreamCostCny: 55.2, grossProfitCny: 47, fixedCostCny: 16.31, netProfitCny: 30.69 } }), cny).lines[2], "扣固定成本 ¥16.31 后，净利 ¥30.69");
});

test("页顶一句：今天上游成本读不到的行整行没算进合计，单独一句「其中 N 个渠道上游成本读不到，没算进来」；不算在「成本可能少算了」那个数里；单天、多天、两种提示同时有、再加需处理都对", () => {
  const unread = chan("辛", null, null, { counted: false, incomeUsd: null, actualCostUsd: null, grossProfitUsd: null, channels: [{ channelId: 5, name: "辛" }],
    notice: { code: "UPSTREAM_COST_UNREAD_TODAY", text: "上游成本这会儿读不到", detail: null, action: null, diagnostic: "HTTP 524 · /api/log/self/stat" } });
  const less = row({ notice: { code: "COST_UNREAD_TODAY", text: "t", detail: null, action: null } });
  const idle = row({ notice: { code: "CHANNEL_KEY_IDLE_TODAY", text: "t", detail: null, action: null } });
  const out = chan("丙", null, null, { counted: false, incomeUsd: null, actualCostUsd: null, grossProfitUsd: null, excludedDays: 1, attention: { code: "OWN_BILLING_UNAVAILABLE", title: "t", detail: null, action: null, fromDay: null, moreCount: 0, shrunk: null } });
  assert.equal(attentionSuffix(page({ rows: [unread] })), "其中 1 个渠道上游成本读不到，没算进来", "单天");
  assert.equal(attentionSuffix(weekPage({ rows: [unread] })), "其中 1 个渠道上游成本读不到，没算进来", "多天");
  assert.equal(attentionSuffix(page({ rows: [unread, less, idle] })), "其中 1 个渠道上游成本读不到，没算进来 · 其中 2 个渠道成本可能少算了", "两种提示同时有：先写读不到的，成本可能少算了的数里不含它");
  assert.equal(attentionSuffix(page({ rows: [out, unread, less] })), "其中 1 个渠道需处理，没算进来 · 其中 1 个渠道上游成本读不到，没算进来 · 其中 1 个渠道成本可能少算了");
  assert.equal(attentionSuffix(page({ rows: [less] })), "其中 1 个渠道成本可能少算了");
});

test("感叹号气泡里的详细原因：有需处理就只用需处理自己的，需处理没有就不显示（不能显示提示里别的问题的原话）；没有需处理才用提示的", () => {
  const notice = { code: "UPSTREAM_COST_UNREAD_TODAY", text: "t", detail: null, action: null, diagnostic: "HTTP 524 · /api/log/self/stat · 上游回：timeout" };
  const attention = { code: "KEY_INVALID_OR_DENIED", title: "t", detail: null, action: null, fromDay: null, moreCount: 0, shrunk: null };
  assert.equal(bubbleDiagnostic(row({ notice })), "HTTP 524 · /api/log/self/stat · 上游回：timeout");
  assert.equal(bubbleDiagnostic(row({ notice, attention })), undefined, "需处理自己没有详细原因：不显示今天超时那份");
  assert.equal(bubbleDiagnostic(row({ notice, attention: { ...attention, diagnostic: "HTTP 403 · /api/x" } })), "HTTP 403 · /api/x");
  assert.equal(bubbleDiagnostic(row({})), undefined);
});

test("还在读取：页顶写「其中 N 个渠道还在读取」排在最前；格子写「还在读取」不写「—」；有数的行照常；和「读不到」「需处理」分开数", () => {
  const reading = row({ rowKey: "r1", reading: true, counted: false, incomeUsd: null, actualCostUsd: null, grossProfitUsd: null, notice: null, attention: null });
  const unread = row({ rowKey: "r2", counted: false, incomeUsd: null, notice: { code: "UPSTREAM_COST_UNREAD_TODAY", text: "t", detail: null, action: null } });
  assert.equal(attentionSuffix(page({ rows: [reading, row()] })), "其中 1 个渠道还在读取");
  assert.equal(attentionSuffix(page({ rows: [reading, reading, unread] })), "其中 2 个渠道还在读取 · 其中 1 个渠道上游成本读不到，没算进来");
  const out = row({ rowKey: "r3", counted: false, incomeUsd: null, attention: { code: "KEY_INVALID_OR_DENIED", title: "t", detail: null, action: null, fromDay: null, moreCount: 0, shrunk: null } });
  const less = row({ rowKey: "r4", notice: { code: "COST_UNREAD_TODAY", text: "t", detail: null, action: null } });
  assert.equal(attentionSuffix(page({ rows: [less, unread, reading, out] })),
    "其中 1 个渠道需处理，没算进来 · 其中 1 个渠道还在读取 · 其中 1 个渠道上游成本读不到，没算进来 · 其中 1 个渠道成本可能少算了", "顺序：需处理 → 还在读取 → 读不到 → 成本可能少算了");
  assert.equal(attentionSuffix(page({ rows: [row()] })), "", "没有还在读取的：没有这一句");
  assert.equal(readingText(reading), "还在读取");
  assert.equal(readingText(row()), null);
  assert.equal(readingText(unread), null, "读不到不是还在读取");
  // 多天范围里今天还在读取、已固定的日子有数：行已经算进来（counted），格子照常显示数
  assert.equal(readingText(row({ reading: true, counted: true })), null);
});

test("还在读取时页面 10 秒再要一次整页（服务端只读缓存），都读到了回到原来的节奏", () => {
  assert.equal(livePollMs({ preset: "today" }, NOW, TZ, false, true), ROWS_READING_POLL_MS);
  assert.equal(livePollMs({ preset: "yesterday" }, NOW, TZ, false, true), ROWS_READING_POLL_MS, "昨天不含今天，也不会有行还在读取；有就按 10 秒");
  assert.equal(livePollMs({ preset: "7d" }, NOW, TZ, false, true), ROWS_READING_POLL_MS, "近 7 天本来 5 分钟，还在读取时 10 秒");
  assert.equal(livePollMs({ preset: "today" }, NOW, TZ, false, false), LIVE_POLL_MS);
  assert.equal(livePollMs({ preset: "7d" }, NOW, TZ, false, false), LIVE_POLL_MS);
});

test("人民币：接口按天换好的数（incomeCny / actualCostCny）优先，没给的退回按这一行现在的汇率；Key 行、小格同理", () => {
  const base = row({ incomeUsd: 10, actualCostUsd: 6, grossProfitUsd: 4, rates: { income: 7, cost: 10, costBasis: "usage" } });
  const plain = rowMoney(base, "CNY");
  assert.deepEqual([plain.income, plain.actual, plain.gross], [70, 60, 10], "没给按这一行现在的汇率");
  const exact = rowMoney({ ...base, incomeCny: 70, actualCostCny: 51.6 }, "CNY");
  assert.deepEqual([exact.income, exact.actual, exact.gross], [70, 51.6, 70 - 51.6]);
  assert.equal(rowMoney({ ...base, incomeCny: 70, actualCostCny: 51.6 }, "USD").actual, 60 / 7, "主站单位不变，采购系数仍参与成本核算");
  const key = keyCells({ incomeUsd: 5, costUsd: 3, incomeCny: 35, costCny: 25.8 }, base, { currency: "CNY" });
  assert.deepEqual([key.income, key.actual], [35, 25.8]);
  assert.deepEqual([keyCells({ incomeUsd: 5, costUsd: 3 }, base, { currency: "CNY" }).actual], [30]);
});

test("看过去的一天页头：固定了写「已固定」；有渠道还在读取时只写日期加那一句，不连着写两次「还在读取」；没固定又没有渠道在读取时仍写「还在读取」", () => {
  const ctx = { tz: TZ, currency: "USD", now: NOW };
  const reading = row({ rowKey: "r1", reading: true, counted: false, incomeUsd: null, actualCostUsd: null, grossProfitUsd: null, notice: null, attention: null });
  const fixed = rangeCaption(page({ rows: [row()] }), ctx);
  assert.match(fixed, /^10月25日 .* · 已固定$/);
  const day = rangeCaption(page({ dayCounts: { fixed: 0, reading: 1, today: 0 }, rows: [row(), reading] }), ctx);
  assert.match(day, /^10月25日 周\S · 其中 1 个渠道还在读取$/, day);
  assert.equal(day.split("还在读取").length - 1, 1, "「还在读取」只出现一次");
  assert.match(rangeCaption(page({ dayCounts: { fixed: 0, reading: 1, today: 0 }, rows: [row()] }), ctx), /^10月25日 周\S · 还在读取$/);
});

test("Key 标签的日子：「现在」和起始日同月不带月份、跨月才带；月份按业务时区算（上海过了零点就是下个月，不看 UTC 的日期）", () => {
  const key = { state: "active", firstDay: "2026-10-06", lastDay: "2026-10-09" };
  const tag = (at) => keyTag(key, false, "2026-10-03", "Asia/Shanghai", Date.parse(at));
  assert.equal(tag("2026-10-09T03:00:00Z"), COPY.table.keyActiveSince("6日"), "同月：只写日子");
  assert.equal(tag("2026-10-31T15:59:00Z"), COPY.table.keyActiveSince("6日"), "上海 10-31 23:59 还是 10 月");
  assert.notEqual(tag("2026-10-31T16:01:00Z"), COPY.table.keyActiveSince("6日"), "上海已经是 11-01：跨月，带月份");
  assert.match(tag("2026-10-31T16:01:00Z"), /10月6日/);
});

test("数据截止时间未确认时，页顶说明不回退到当前时间", () => {
  const caption = rangeCaption(todayPage({ asOf: null }), ctx);
  assert.match(caption, /数据截止时间未确认/);
  assert.doesNotMatch(caption, /0:00–14:30/);
});

test("页顶和合计使用核心已舍入结果，不重新相减造成一分钱漂移", () => {
  const p = page({ rows: [row({ incomeUsd: 40883.893614, actualCostUsd: 35930.38743674,
    incomeCny: 40883.893614, actualCostCny: 35930.38743674 })],
    accountingTotals: { income: 40883.89, actual: 35930.39, gross: 4953.5, fixedCost: 0, net: 4953.5 },
    financialSummary: { incomeCny: 40883.89, upstreamCostCny: 35930.39, grossProfitCny: 4953.5, fixedCostCny: 0, netProfitCny: 4953.5 } });
  for (const currency of ["USD", "CNY"]) {
    assert.deepEqual([pageMoney(p, currency).income, pageMoney(p, currency).actual, pageMoney(p, currency).gross], [40883.89, 35930.39, 4953.5]);
    assert.match(totalsRow(p, { ...ctx, currency }).gross, /4,953\.50/);
  }
  const missing = pageMoney(page({ rows: p.rows }), "CNY");
  assert.deepEqual([missing.income, missing.actual, missing.gross], [null, null, null]);
});
