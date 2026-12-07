import test from "node:test";
import assert from "node:assert/strict";
import {
  aggregateFlow, computeFlowBreakdown, computeProfit, joinPrev, matchCostStations, normalizeCostUrl,
  getOwnUsers, resolveOwnWindow, selectCostUpstreams,
  ownUsersKey, sharedOwnUsers, seedOwnChannelList, resoldAdminKeysOf, dedupeResoldKeys, readOwnAdminDirectory,
} from "./own-helpers.js";
import { History } from "../db/history.js";
import { dayStartInTz } from "../lib/business-time.js";
import { accountIdentityNamespaceKey } from "../lib/providers.js";

function incomeFixture() {
  const own = { id: "own", name: "自营", type: "newapi", baseUrl: "https://own.test", accessToken: "test", cnyPerUsd: 7 };
  const users = [{ id: 1, username: "root", role: 100 }, { id: 2, username: "customer", role: 1 }];
  // 缓存是 1 秒前发出的那次读取（比这次请求早），对不上时会重读
  const rt = { _ownUsersCache: { key: ownUsersKey(own), startedAt: Date.now() - 1000, list: users, unknown: new Map() } };
  const startMs = dayStartInTz("2026-10-13", "Asia/Shanghai");
  const window = { startMs, endMs: startMs + 2 * 86400000, tz: "Asia/Shanghai" };
  const rows = [{ key: "root", t: startMs + 3600000, cost: 100 }, { key: "customer", t: startMs + 86400000 + 3600000, cost: 10 }];
  return { own, users, rt, window, rows };
}

// 用户列表接口：返回 list 里的用户，记下读了几次
function mockUserList(t, list) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    if (url.pathname === "/api/status") return Response.json({ data: { quota_per_unit: 500000 } });
    calls.push(url.pathname);
    if (url.pathname === "/api/user/") return Response.json({ success: true, data: { items: list, total: list.length } });
    throw new Error(`unexpected path ${url.pathname}`);
  });
  return calls;
}

// 用户列表接口，每次读取都等 gate 放行；lists 按读取的先后给（不够时用最后一个），host 给别的站点时用 other
function gatedUserList(t, lists, other = []) {
  const state = { calls: 0, release: null };
  let gate = new Promise((resolve) => { state.release = resolve; });
  state.open = () => { state.release(); gate = Promise.resolve(); };
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    if (url.pathname === "/api/status") return Response.json({ data: { quota_per_unit: 500000 } });
    assert.equal(url.pathname, "/api/user/");
    const list = url.host === "own.test" ? lists[Math.min(state.calls, lists.length - 1)] : other;
    state.calls += 1;
    await gate;
    return Response.json({ success: true, data: { items: list, total: list.length } });
  });
  return state;
}

test("用户列表：同一份配置并发的读取共用一次；要更晚发出的读取时，等进行中的那次读完再发一次，错开到达的几个请求都跟这一次", async (t) => {
  const f = incomeFixture();
  let now = Date.parse("2026-10-14T00:00:00Z");
  t.mock.method(Date, "now", () => now);
  const newbie = { id: 3, username: "newbie", role: 1 };
  const users = gatedUserList(t, [f.users, [...f.users, newbie]]);
  const rt = {};
  const first = getOwnUsers(rt, f.own), second = getOwnUsers(rt, f.own);
  const later = [];
  for (let i = 0; i < 3; i += 1) { now += 5; later.push(getOwnUsers(rt, f.own, { since: now })); }
  assert.equal(users.calls, 1, "进行中的那次还没读完，先等它");
  users.open();
  const lists = await Promise.all([first, second, ...later]);
  assert.equal(users.calls, 2, "错开到达的三个请求合成一次");
  assert.deepEqual(lists.map((list) => list.length), [2, 2, 3, 3, 3], "后到的拿到的是那之后发出的读取");
});

test("限预算的目录翻页失败不影响并发的完整目录，限预算调用可以搭车完整读取", async (t) => {
  const { own } = incomeFixture(), rt = {};
  const users = Array.from({ length: 101 }, (_, i) => ({ id: i + 1, username: `user-${i}`, role: 1 }));
  const firstPage = Promise.withResolvers(), release = Promise.withResolvers();
  let now = Date.parse("2026-12-01T00:00:00Z");
  t.mock.method(Date, "now", () => now);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    if (url.pathname === "/api/status") return Response.json({ data: { quota_per_unit: 500000 } });
    if (++calls === 1) { firstPage.resolve(); await release.promise; }
    return Response.json({ success: true, data: { items: Number(url.searchParams.get("p")) === 2 ? users.slice(100) : users.slice(0, 100), total: users.length } });
  });
  let pages = 0;
  const limited = getOwnUsers(rt, own, { beforePage() {
    if (++pages === 2) throw Object.assign(new Error("busy"), { code: "USER_DATA_BUSY" });
  } });
  const failure = assert.rejects(limited, { code: "USER_DATA_BUSY" });
  await firstPage.promise;
  now += 1;
  const queued = getOwnUsers(rt, own, { since: now, beforePage() { assert.fail("排队后应复用完整目录"); } });
  const full = getOwnUsers(rt, own, { since: now });
  const shared = getOwnUsers(rt, own, { beforePage() { assert.fail("应复用完整目录"); } });
  release.resolve();
  assert.equal((await full).length, 101);
  assert.equal(await shared, await full);
  assert.equal(await queued, await full);
  await failure;
  assert.equal((await getOwnUsers(rt, own)).length, 101);
  assert.equal(calls, 3);
});

// 写错时（缓存只按站点 id 认）这里会一直等着旧地址那次读取：给个超时，让它失败而不是卡住
test("用户列表：自营站点换了地址，不跟着旧地址那次读取；旧的那次后读完也不写进缓存", { timeout: 5000 }, async (t) => {
  const f = incomeFixture();
  let releaseOld;
  const oldGate = new Promise((resolve) => { releaseOld = resolve; });
  const hosts = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    const { host, pathname } = new URL(input);
    if (pathname === "/api/status") return Response.json({ data: { quota_per_unit: 500000 } });
    hosts.push(host);
    if (host === "own.test") { await oldGate; return Response.json({ success: true, data: { items: f.users, total: 2 } }); }
    return Response.json({ success: true, data: { items: [{ id: 9, username: "other", role: 100 }], total: 1 } });
  });
  const rt = {}, moved = { ...f.own, baseUrl: "https://moved.test" };
  const old = getOwnUsers(rt, f.own);
  assert.deepEqual((await getOwnUsers(rt, moved)).map((u) => u.username), ["other"]);
  releaseOld();
  assert.deepEqual((await old).map((u) => u.username), ["root", "customer"]);
  assert.equal(rt._ownUsersCache.key, ownUsersKey(moved), "旧地址那次后读完，不覆盖新地址的缓存");
  await getOwnUsers(rt, moved);
  assert.deepEqual(hosts, ["own.test", "moved.test"], "新地址的缓存照常用");
});

test("定价用户目录先确认身份、逐页拒绝跳转，换源时即使没有新请求也不发布旧目录", async (t) => {
  const { own: original } = incomeFixture();
  const own = { ...original, isOwn: true };
  let current = own, redirectPage = false, switchSource = false, normalRead = false, now = Date.now();
  t.mock.method(Date, "now", () => now);
  const rt = { store: { list: () => [current] } };
  const users = Array.from({ length: 101 }, (_, i) => ({ id: i + 1, username: `user-${i}`, role: i ? 1 : 100, group: i ? "default" : "admin-only" }));
  const calls = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    if (url.pathname === "/api/status") return Response.json({ data: { quota_per_unit: 500000 } });
    calls.push(url.pathname);
    assert.equal(init.redirect, "manual");
    if (url.pathname === "/api/user/self") return Response.json({ success: true, data: { id: 19 } });
    assert.equal(init.headers["New-Api-User"], normalRead ? undefined : "19");
    if (url.searchParams.get("p") === "2") {
      if (switchSource) current = { ...own, accessToken: "replaced" };
      if (redirectPage) return new Response(null, { status: 307, headers: { Location: "https://unexpected.test/api/user/" } });
      return Response.json({ success: true, data: { total: users.length, items: users.slice(100) } });
    }
    return Response.json({ success: true, data: { total: users.length, items: users.slice(0, 100) } });
  });
  const namespaceKey = accountIdentityNamespaceKey({ provider: "newapi", baseUrl: own.baseUrl, accountId: "19" });
  redirectPage = true;
  await assert.rejects(getOwnUsers(rt, own), { code: "ENDPOINT_MISMATCH" });
  assert.equal(sharedOwnUsers(rt, own, namespaceKey), null);
  redirectPage = false;
  switchSource = true;
  await getOwnUsers(rt, own);
  assert.equal(rt._ownUsersCache, undefined);
  switchSource = false;
  current = own;
  await getOwnUsers(rt, own);
  assert.equal(sharedOwnUsers(rt, own, namespaceKey)[0].group, "admin-only");
  assert.equal(sharedOwnUsers(rt, own, "b".repeat(64)), null);
  assert.deepEqual(calls, Array(3).fill(["/api/user/self", "/api/user/", "/api/user/"]).flat());
  const verified = sharedOwnUsers(rt, own, namespaceKey);
  normalRead = true;
  now++;
  calls.length = 0;
  await readOwnAdminDirectory(rt, own, { fresh: true });
  assert.deepEqual(calls, ["/api/user/", "/api/user/"]);
  assert.equal(sharedOwnUsers(rt, own, namespaceKey), verified);
});

test("成本渠道支持主地址、api 后缀和显式别名匹配", () => {
  const publicStation = { id: "public", baseUrl: "https://relay.example.com/" };
  const internalStation = {
    id: "internal",
    baseUrl: "https://public.example.com",
    costAliases: ["sub2api-internal", "http://10.0.0.8:8080/api/"],
  };

  assert.equal(normalizeCostUrl(" HTTPS://Relay.Example.com/ "), "relay.example.com");
  assert.deepEqual(matchCostStations([publicStation], "https://relay.example.com/api"), [publicStation]);
  assert.deepEqual(matchCostStations([internalStation], "http://sub2api-internal/v1"), [internalStation]);
  assert.deepEqual(matchCostStations([internalStation], "http://10.0.0.8:8080"), [internalStation]);
  assert.deepEqual(matchCostStations([publicStation], "https://other.example.com"), []);
});

test("同一个网站上两个账号：渠道地址对上几个就都算候选，得分低的不算", () => {
  const first = { id: "a1", baseUrl: "https://relay.example.com" };
  const second = { id: "a2", baseUrl: "https://relay.example.com/" };
  const viaApi = { id: "a3", baseUrl: "https://relay.example.com/api" };
  const other = { id: "b1", baseUrl: "https://other.example.com" };
  assert.deepEqual(matchCostStations([first, second, other], "https://relay.example.com").map((s) => s.id), ["a1", "a2"]);
  // 地址完全一样（3 分）比只差一个 /api 后缀（2 分）高，后者不进候选
  assert.deepEqual(matchCostStations([viaApi, first, second], "https://relay.example.com").map((s) => s.id), ["a1", "a2"]);
});

test("未出现在 New API 渠道中的监控上游仍计入成本", () => {
  const own = { id: "own", isOwn: true };
  const visible = { id: "visible", baseUrl: "https://visible.example.com" };
  const behindSub2Api = { id: "hidden", baseUrl: "https://hidden.example.com" };
  const excluded = { id: "observe", baseUrl: "https://observe.example.com", includeInProfit: false };
  const channels = [{ name: "Sub2API 统一入口", baseUrl: "http://sub2api-internal", status: 1, type: 1 }];

  const selected = selectCostUpstreams([own, visible, behindSub2Api, excluded], own.id);
  assert.deepEqual(selected.included.map((s) => s.id), [visible.id, behindSub2Api.id]);
  assert.deepEqual(selected.excluded.map((s) => s.id), [excluded.id]);

});

test("账单专用授权硬排除成本，不能被 includeInProfit 覆盖", () => {
  const own = { id: "own", isOwn: true };
  const grant = { id: "grant", monitorEnabled: false, includeInProfit: true };
  const monitored = { id: "monitored", includeInProfit: true };
  const oldOwn = { id: "old-own", isOwn: true, includeInProfit: true };
  const result = selectCostUpstreams([own, oldOwn, grant, monitored], own.id);
  assert.deepEqual(result.included, [monitored]);
  assert.deepEqual(result.excluded, []);
});

test("流向数据按维度聚合并与上一等长窗口对比", () => {
  const cur = [
    { user: "a", group: "grok", model: "grok-4.6", channelId: 7, channelName: "sol", tokens: 100, cost: 152, requests: 596 },
    { user: "b", group: "default", model: "gpt-4o", channelId: 1, channelName: "luna", tokens: 900, cost: 20, requests: 30 },
  ];
  const prev = [
    { user: "a", group: "grok", model: "grok-4.6", channelId: 7, channelName: "sol", tokens: 90, cost: 11, requests: 49 },
  ];
  const byGroup = joinPrev(
    aggregateFlow(cur, (r) => r.group, "group"),
    aggregateFlow(prev, (r) => r.group, "group"),
    "group"
  );
  assert.deepEqual(byGroup.map((r) => [r.group, r.cost, r.prevCost, r.deltaPct, r.isNew]), [
    ["grok", 152, 11, 1281.8, false],
    ["default", 20, 0, null, true],
  ]);

  // 空维度值（没有分组的行）不参与聚合，否则会多出一行「」
  assert.equal(aggregateFlow([{ group: "", tokens: 1, cost: 1, requests: 1 }], (r) => r.group, "group").length, 0);
});

test("展示窗口的上一窗与当窗等长且左移整窗", () => {
  const sp = new URLSearchParams({ range: "7d", tz: "Asia/Shanghai" });
  const w = resolveOwnWindow(sp);
  assert.equal(w.range, "7d");
  assert.equal(w.spanDays, 7);
  assert.equal(w.startMs - w.prevStart, 7 * 86400000);
  assert.equal(w.now - w.startMs, w.prevEnd - w.prevStart);

  const today = resolveOwnWindow(new URLSearchParams({ range: "today", tz: "Asia/Shanghai" }));
  assert.equal(today.startMs - today.prevStart, 86400000); // 今天 → 昨天同一时刻为止
});

test("展示窗口统一按业务时区划日，不跟随浏览器传来的 tz", () => {
  const now = Date.UTC(2026, 9, 14, 2, 30); // 北京时间 10 月 14 日 10:30，洛杉矶仍是 13 日
  const fromBrowser = resolveOwnWindow(new URLSearchParams({ range: "today", tz: "America/Los_Angeles" }), now);
  const plain = resolveOwnWindow(new URLSearchParams({ range: "today" }), now);
  assert.equal(fromBrowser.tz, "Asia/Shanghai");
  assert.equal(fromBrowser.startMs, Date.UTC(2026, 9, 13, 16));
  assert.deepEqual(fromBrowser, plain);
  assert.equal(resolveOwnWindow(new URLSearchParams({ range: "nope" }), now).range, "7d");
});

test("转售 Key 同一个账号下同名只算一把（大小写不分）：存了两条也只扣回一次（审核 R1 中-1、低-5）", () => {
  const keys = [{ username: "root", tokenName: "sale" }, { username: "root", tokenName: "sale" }, { username: "Root", tokenName: "SALE" }, { username: "root", tokenName: "other" }, { username: "alice", tokenName: "sale" }];
  assert.deepEqual(resoldAdminKeysOf({ resoldAdminKeys: keys }).map((key) => [key.username, key.tokenName]), [["root", "sale"], ["root", "other"], ["alice", "sale"]]);
  assert.deepEqual(dedupeResoldKeys(null), []);
});

test("转售 Key 的主人不是管理员：重读过还对不上，1 分钟内不再为它重读整份用户列表（审核 R1 中-2）", async (t) => {
  const f = incomeFixture();
  f.own.resoldAdminKeys = [{ username: "customer", tokenName: "sale" }];
  let userReads = 0;
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    if (url.pathname === "/api/status") return Response.json({ data: { quota_per_unit: 500000 } });
    assert.equal(url.pathname, "/api/user/");
    userReads += 1;
    return Response.json({ success: true, data: { items: f.users, total: f.users.length } });
  });
  for (let i = 0; i < 5; i += 1) await readOwnAdminDirectory(f.rt, f.own);
  assert.ok(userReads <= 1, `5 次只读了 ${userReads} 次用户列表`);
});

test("结账（带 fresh）读用户列表：转售 Key 的主人不是管理员时，每次只读一份新的，不为同一个名字再重读一遍（审核 R1 第三轮中-2）", async (t) => {
  const f = incomeFixture();
  f.own.resoldAdminKeys = [{ username: "customer", tokenName: "sale" }];
  let userReads = 0;
  t.mock.method(globalThis, "fetch", async (input) => { if (new URL(input).pathname === "/api/status") return Response.json({ data: { quota_per_unit: 500000 } }); userReads += 1; return Response.json({ success: true, data: { items: f.users, total: f.users.length } }); });
  for (let i = 0; i < 5; i += 1) await readOwnAdminDirectory(f.rt, f.own, { fresh: true });
  assert.ok(userReads <= 5, `5 次各读一份新的，一共不超过 5 次（以前是 10 次）：${userReads}`);
});

test("财务适配与首页、每日利润读取同一份今日结果，不另取实时金额", async (t) => {
  const summary = { incomeCny: 123, upstreamCostCny: 41, netProfitCny: 77 }, calls = [];
  const rt = { reconciliation: { profitPage: async (...args) => { calls.push(args); return { financialSummary: summary }; } },
    history: { usedBetween() { throw new Error("不能退回余额估算"); } } };
  t.mock.method(globalThis, "fetch", () => { throw new Error("适配层不能额外取数"); });
  assert.equal(await computeProfit(rt, { id: "own", cnyPerUsd: 999 }, { startMs: 1, now: 2, refreshToday: true }), summary);
  assert.deepEqual(calls, [[{ preset: "custom", startMs: 1, endMs: 2, noCap: true }, { cacheOnly: true, refreshToday: true, ownStationId: "own" }]]);
});

test("统一核算缺金额时原样保留未知，不能用消费金额或余额补数", async () => {
  const summary = { incomeCny: null, upstreamCostCny: null, netProfitCny: null, incomeUnconfirmed: { errorCode: "WAITING_FOR_BILL" } };
  const rt = { reconciliation: { profitPage: async () => ({ financialSummary: summary }) }, history: { usedBetween: () => 1000 } };
  assert.deepEqual(await computeProfit(rt, { id: "own" }, { startMs: 1, now: 2 }), summary);
});

test("统一核算读取失败时返回错误，不退回旧核算路径", async () => {
  const rt = { reconciliation: { profitPage: async () => { throw Object.assign(new Error("unavailable"), { code: "HISTORY_UNAVAILABLE" }); } } };
  const value = await computeProfit(rt, { id: "own" }, { startMs: 1, now: 2 });
  assert.ok(value.error);
  assert.equal(value.incomeCny, undefined);
});

test("限预算的目录请求排在旧完整读取后仍执行自己的翻页预算校验", async (t) => {
  const { own, users } = incomeFixture(), rt = {};
  const first = Promise.withResolvers(), resume = Promise.withResolvers();
  let now = Date.parse("2026-12-01T00:00:00Z"), requests = 0, checks = 0;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async (input) => {
    if (new URL(input).pathname === "/api/status") return Response.json({ data: { quota_per_unit: 500000 } });
    requests += 1;
    first.resolve();
    await resume.promise;
    return Response.json({ success: true, data: { items: users, total: users.length } });
  });
  const full = getOwnUsers(rt, own);
  await first.promise;
  now += 1;
  const limited = getOwnUsers(rt, own, { since: now, beforePage() {
    checks += 1;
    throw Object.assign(new Error("busy"), { code: "USER_DATA_BUSY" });
  } });
  const rejected = assert.rejects(limited, { code: "USER_DATA_BUSY" });
  resume.resolve();
  await Promise.all([full, rejected]);
  assert.deepEqual([checks, requests], [1, 1]);
});
