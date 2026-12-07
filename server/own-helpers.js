// 「我的站点」分析共用辅助：用户/渠道缓存、转售 Key 消费重归、利润计算。
// 供 /api/own/analytics、/api/own/admin-keys 与每日日报共用。
// 约定：不在顶层 import lib/runtime.js；跨请求状态（缓存）一律挂在 rt 字段上。
import {
  accountIdentityNamespaceKey, queryAccountIdentity, queryOwnUsers, queryOwnChannels,
} from "../lib/providers.js";
import { isAccessTokenError } from "../lib/access-token-scopes.js";
import { businessTimeZone, resolveBusinessWindow } from "../lib/business-time.js";
import { errorCodeOf, errorDetail, ownStationErrorCode } from "../lib/error-copy.js";
import { readOwnRows } from "./own-raw-rows.js";
import { ownStationOf } from "./user-ops.js";

// 分析结果缓存（admin-keys PUT 改利润口径时要清掉，挂 rt 上跨路由共享）
export function ownCache(rt) {
  return (rt._ownCache ||= new Map());
}

// 用户列表拉取开销不小（超过 1000 个用户要翻页），缓存 10 分钟。缓存和进行中的读取按自营站点的配置认（地址、账号、令牌改了就是另一份），
// 记着这次读取是什么时候发出的。同一份配置同一时刻只读一次：并发的请求共用进行中的那次；要更新的列表、进行中的那次又发得太早时，
// 等它读完再发一次，这期间来的请求都跟这一次
const OWN_USERS_TTL_MS = 600000;
// 重读过还对不上的用户名（改名、删用户、刚降级）1 分钟内不再为它们重读：一直对不上时不每次都整份重读，
// 在 New API 那边改好后点「刷新」，最多等 1 分钟就能读到
const UNKNOWN_USER_TTL_MS = 60000;

// 名单里对不上的名字（刚注册、刚提成管理员、转售 Key 的主人已经不是管理员）：先看手里这份最近有没有为它们重读过，没有才重读一份
// 这一刻以后发出的；重读过还对不上的名字记下读取发出的时间，1 分钟内不再为它们重读。共用身份目录的读取状态
async function confirmUserNames(entry, namesOf, reread, since) {
  const known = (current, name) => Date.now() - (current.unknown.get(name) ?? -Infinity) < UNKNOWN_USER_TTL_MS;
  let current = entry;
  if (namesOf(current.list).some((name) => !known(current, name))) current = await reread(since);
  for (const name of namesOf(current.list)) if (!known(current, name)) current.unknown.set(name, current.startedAt);
  return current;
}

// 缓存认的那份配置（测试也用它造缓存）
export const ownUsersKey = (own) => JSON.stringify([own.id, own.type, own.baseUrl, own.userId, own.accessToken, own.authVersion]);

function cachedOwnUsers(entry, key, since = 0) {
  return entry?.key === key && entry.startedAt >= since && Date.now() - entry.startedAt <= OWN_USERS_TTL_MS ? entry : null;
}

const verifiedOwnUsers = (entry) => entry?.namespaceKey ? entry : entry?.verified;

export function sharedOwnUsers(rt, own, namespaceKey) {
  const entry = cachedOwnUsers(verifiedOwnUsers(rt._ownUsersCache), ownUsersKey(own));
  return entry && entry.namespaceKey === namespaceKey ? entry.list : null;
}

// 管理员（role ≥ 10）和转售的管理员 Key 怎么判，只在这里写一份：运营总览、自营业务和每日利润
// （server/reconciliation.js 的每个渠道收入）都用它——管理员自己花的钱不算收入，标成转售的管理员 Key 照样算收入
export const adminUsernamesOf = (users) => new Set((users || []).filter((u) => u.role >= 10).map((u) => u.username));
// 同一个账号下同名的 Key 只算一把：存了两条也只扣回一次，不然收入多算一份转售额（审核 R1 中-1）
export const dedupeResoldKeys = (keys) => {
  const seen = new Set();
  return (Array.isArray(keys) ? keys : []).filter((key) => {
    const id = JSON.stringify([String(key?.username).toLowerCase(), String(key?.tokenName).toLowerCase()]); // 名字不分大小写（接口筛选就是这样）
    return !seen.has(id) && seen.add(id);
  });
};
export const resoldAdminKeysOf = (own) => dedupeResoldKeys(own?.resoldAdminKeys);
// 转售标记只对现在还是管理员的账号起作用：账号后来不是管理员了，它的消费本来就算收入，标记忽略（总指挥 10-25），不报「读不到」、不卡账本
export const activeResoldKeysOf = (own, adminSet) => resoldAdminKeysOf(own).filter((key) => adminSet.has(key.username));

// since：只要这个时刻以后发出的读取，缓存和进行中的读取发出得更早就再读一次。返回 { key, startedAt, list, unknown }，
// unknown 是重读过还对不上的名字和那次读取发出的时间
async function readOwnUsers(rt, own, since = 0, beforePage, verifySource = false) {
  const key = ownUsersKey(own);
  const c = rt._ownUsersCache;
  const cached = cachedOwnUsers(verifySource ? verifiedOwnUsers(c) : c, key, since);
  if (cached) return cached;
  // 完整读取可供两类调用共用；预算中断只能影响限预算的调用。
  const reads = (rt._ownUsersReads ||= {});
  const lane = beforePage ? "limited" : "full";
  const full = reads.full?.key === key ? reads.full : null;
  const limited = beforePage && reads.limited?.key === key ? reads.limited : null;
  const current = [full, limited].find((read) => read && read.startedAt >= since && (!verifySource || read.verifySource));
  if (current) return current.promise;
  const inflight = full ?? limited;
  if (inflight) {
    // 进行中的那次发得太早：等它读完再发一次（那时发出的一定不早于这里要的），这期间来的请求都跟这一次
    const queued = (inflight.queued ||= {});
    const next = (queued[lane] ||= { since, verifySource, promise: inflight.promise.catch(() => {}).then(() =>
      readOwnUsers(rt, own, queued[lane].since, beforePage, queued[lane].verifySource)) });
    next.since = Math.max(next.since, since);
    next.verifySource ||= verifySource;
    return next.promise;
  }
  const startedAt = Date.now(), prev = c?.key === key ? c.unknown : null;
  const version = reads.version = (reads.version ?? 0) + 1;
  const flight = { key, startedAt, verifySource };
  const promise = (async () => {
    // 没确认账号时仍可给既有普通读路径供数，定价只能使用带来源的目录。
    let identity = null;
    if (verifySource) {
      beforePage?.(1);
      identity = await queryAccountIdentity(own, { redirect: "manual" }).catch(() => null);
    }
    const list = await queryOwnUsers(own, { beforePage, accountId: identity?.accountId });
    // 上一份里记着、还没过期、这次仍然没有的名字带过来，按这次发出的时间记（这次读取也确认了它们还对不上）
    const names = new Set(list.map((u) => u.username));
    const unknown = new Map([...(prev || [])].filter(([name, at]) => !names.has(name) && startedAt - at < UNKNOWN_USER_TTL_MS)
      .map(([name]) => [name, startedAt]));
    const entry = { key, namespaceKey: identity ? accountIdentityNamespaceKey(identity) : null, startedAt, list, unknown };
    const currentOwn = rt.store?.list ? ownStationOf(rt) : own;
    if (reads.version === version && currentOwn && ownUsersKey(currentOwn) === key) {
      // 普通读取不额外探测身份，也不会覆盖仍有效的定价目录。
      const verified = cachedOwnUsers(verifiedOwnUsers(rt._ownUsersCache), key);
      if (!identity && verified) entry.verified = verified;
      rt._ownUsersCache = entry;
    }
    return entry;
  })().finally(() => { if (reads[lane] === flight) reads[lane] = null; });
  flight.promise = promise;
  reads[lane] = flight;
  return promise;
}

export async function getOwnUsers(rt, own, { since = 0, beforePage } = {}) {
  return (await readOwnUsers(rt, own, since, beforePage, Boolean(rt.store?.list))).list;
}

export async function refreshVerifiedOwnUsers(rt, own, namespaceKey) {
  // 同一毫秒发出的旧请求也不能作为新建分组的目录。
  const entry = await readOwnUsers(rt, own, Date.now() + 1, undefined, true);
  return entry.namespaceKey === namespaceKey ? entry.list : null;
}

export function normalizeCostUrl(url) {
  return String(url || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "");
}

function costMatchScore(stUrl, chUrl) {
  if (!stUrl || !chUrl) return 0;
  if (stUrl === chUrl) return 3;
  if (stUrl === chUrl + "/api" || chUrl === stUrl + "/api") return 2;
  const hostOf = (u) => u.split("/")[0].split(":")[0];
  const isBareHost = (u) => !!u && !u.includes("/") && !u.includes(":");
  return isBareHost(stUrl) && hostOf(chUrl) === stUrl ? 1 : 0;
}

// 返回与渠道地址得分最高的所有监控站（没有对上的是空数组）；显式别名与站点主地址采用相同打分规则。
// 同一个网站上有两个账号时，渠道地址对上几个就都算候选，具体是哪一个交给 Key 去分（K2a）
export function matchCostStations(upstreams, channelUrl) {
  const chUrl = normalizeCostUrl(channelUrl);
  let stations = [], best = 0;
  for (const s of upstreams) {
    const urls = [s.baseUrl, ...(Array.isArray(s.costAliases) ? s.costAliases : [])];
    const score = Math.max(0, ...urls.map((url) => costMatchScore(normalizeCostUrl(url), chUrl)));
    if (score > best) { best = score; stations = [s]; }
    else if (score === best && score > 0) stations.push(s);
  }
  return stations;
}

// 成本纳入与 New API 渠道匹配解耦：列表中的监控上游默认全部计入。
export function selectCostUpstreams(stations, ownId) {
  const candidates = stations.filter((s) => s.id !== ownId && !s.isOwn && s.monitorEnabled !== false);
  return {
    included: candidates.filter((s) => s.includeInProfit !== false),
    excluded: candidates.filter((s) => s.includeInProfit === false),
  };
}

// 用户分析只读取身份目录，不再从用户消费另算财务收入。
export async function readOwnAnalysisDirectory(rt, own, options = {}) {
  try {
    return { ...await readOwnAdminDirectory(rt, own, options), usersUnavailable: null, unconfirmed: null };
  } catch (err) {
    const users = err.users ?? null;
    return { users, adminSet: adminUsernamesOf(users), usersUnavailable: users ? null : ownStationError(err.cause || err), unconfirmed: err };
  }
}

// 给前端的报错（和 computeProfit 读不到时同一个形状）：error 是原文加上底层原因，只进「查看详细原因」；errorCode 用来归类
function resultError(err, code = errorCodeOf(err)) {
  return { error: errorDetail(err), errorCode: code };
}

// 读自营站点（渠道列表、用户列表、转售记录、分组和渠道数据）没成时的报错：码由 lib/error-copy.js 的 ownStationErrorCode 给，
// 出问题的是自营站点，不说成上游的问题；有自己那句话的码（登录信息过期、对方的版本不支持……）照旧
function ownStationError(err) {
  return resultError(err, ownStationErrorCode(err));
}



// users：保留本次已读到的身份目录，分析页不重复读取；
// resoldErrors：转售记录没读全时没读到的那几把 Key（「利润怎么算」里标出来）
function incomeUnconfirmed(message, cause, users = null, resoldErrors = null) {
  return Object.assign(new Error(message, cause ? { cause } : undefined), { code: "OWN_INCOME_UNCONFIRMED", users, resoldErrors });
}

/**
 * 管理员名单（用户列表里 role ≥ 10，缓存 10 分钟，和运营总览共用同一份缓存）。fresh：要一份现在发出的（结账那一轮用，
 * 刚提成管理员的人不能漏到固定账里）。转售 Key 所属的用户在列表里不是管理员：多半是刚提成管理员，再读一份新的；
 * 还是对不上就报读不到（收入确认不了），不拿没确认的名单去扣收入。读不到用户列表也一样抛。
 */
// fresh：结账要新的（现在读）；freshSince：这一轮结账开始以后读过的就算新的（同一轮各条绑定共用一份，不每条绑定各读一遍用户列表，审核 #127 增量 中-2）
export async function readOwnAdminDirectory(rt, own, { fresh = false, freshSince = null } = {}) {
  const resold = resoldAdminKeysOf(own);
  const read = async (since) => {
    try { return await readOwnUsers(rt, own, since); }
    // 令牌作废、少了权限：照原样抛带码的错，要人换令牌，不包成「收入确认不了」（审核 #107 中-1）
    catch (cause) { throw isAccessTokenError(cause?.code) ? cause : incomeUnconfirmed("用户身份没读全，收入和利润暂时算不出", cause); }
  };
  let entry = await read(freshSince != null ? freshSince : fresh ? Date.now() : 0);
  fresh = fresh || freshSince != null;
  const unconfirmed = (list) => { const admins = adminUsernamesOf(list); return [...new Set(resold.filter((key) => !admins.has(key.username)).map((key) => key.username))]; };
  // 重读过还对不上的名字 1 分钟内不再为它们重读（审核 R1 中-2：转售 Key 的主人不是管理员时每次都重读整份用户列表）
  // 结账（fresh）读回来的这份本来就是新发出的，不用再为对不上的名字重读一遍；轮询用的那份缓存才看「1 分钟内重读过没有」
  entry = fresh ? entry : await confirmUserNames(entry, unconfirmed, (since) => read(since), Date.now());
  // 重读还对不上的转售 Key 所属用户：忽略这条标记（不扣、不报读不到），照常算
  return { users: entry.list, adminSet: adminUsernamesOf(entry.list) };
}

// 自营站点的渠道列表，缓存 10 分钟（拉取开销不小）：利润、模型供需、对账、渠道目录同步共用这一份，不各读各的
// （渠道目录同步每 5 分钟读一次，读完直接写进这里：seedOwnChannelList，别的读取基本不用再发请求）
// beforeRead：缓存过期、真的要发请求之前问一下（额度紧、断路时抛错就不发）；命中缓存不问
const OWN_CHANNELS_TTL_MS = 10 * 60000;
export const ownChannelsKey = (own) => [own.id, own.baseUrl, own.userId || "", own.authVersion ?? ""].join("|");
export function seedOwnChannelList(rt, own, list) {
  rt._ownChannelsCache = { at: Date.now(), stationId: own.id, key: ownChannelsKey(own), list };
}
// 缓存里还新鲜的列表（站点、地址、令牌版本都对得上）；没有是 null
export function sharedOwnChannelList(rt, own, { requireSource = false } = {}) {
  const cc = rt._ownChannelsCache;
  return cc?.list && cc.stationId === own.id && (cc.key === ownChannelsKey(own) || !requireSource && cc.key == null) &&
    Date.now() - cc.at <= OWN_CHANNELS_TTL_MS ? cc.list : null;
}
export async function ownChannelList(rt, own, { beforeRead = null, refresh = false } = {}) {
  const shared = sharedOwnChannelList(rt, own);
  if (shared && !refresh) return shared;
  beforeRead?.();
  const list = await queryOwnChannels(own, { fresh: refresh });
  seedOwnChannelList(rt, own, list);
  return list;
}

// 财务金额仅取统一核算结果；用户消费分析不再作为另一套利润输入。
export async function computeProfit(rt, own, { preset, startMs, now, refreshToday = false }) {
  try {
    const input = preset ? { preset } : { preset: "custom", startMs, endMs: now, noCap: true };
    const page = await rt.reconciliation.profitPage(input, { cacheOnly: true, refreshToday, ownStationId: own?.id, ...(preset ? { nowMs: now } : {}) });
    return page.financialSummary;
  } catch (err) {
    return ownStationError(err);
  }
}

// ---- 展示窗口解析（analytics 与 audit 共用）--------------------------------
/**
 * 解析 range 查询参数 → 按业务时区自然日切出的展示窗口与上一等长窗口。
 * 统一用业务时区（lib/business-time.js），不再跟随浏览器传来的 tz：
 * 同一时刻不同时区的浏览器看到的「今天」必须是同一个窗口，才能和日报、成本页对得上。
 */
export function resolveOwnWindow(sp, now = Date.now()) {
  return resolveBusinessWindow(sp.get("range"), now, businessTimeZone());
}

// ---- 分组 / 渠道口径（/api/data/flow）与环比 --------------------------------
// 看板只有模型维度，消费突变（分组倍率、换上游渠道）在模型行里看不出来；
// 流向数据补上这两个维度，并与上一等长窗口对比出跳变。

export function aggregateFlow(rows, keyOf, field) {
  const m = new Map();
  for (const r of rows) {
    const key = keyOf(r);
    if (!key) continue;
    const acc = m.get(key) || { [field]: key, tokens: 0, cost: 0, requests: 0 };
    acc.tokens += r.tokens; acc.cost += r.cost; acc.requests += r.requests;
    m.set(key, acc);
  }
  return [...m.values()].sort((a, b) => b.cost - a.cost);
}

/**
 * 与上一等长窗口对齐：给每行补 prevCost / prevTokens / deltaPct。
 * 上窗为 0 的行算不出百分比（记 null），用 isNew 标注「本窗新出现」。
 */
export function joinPrev(cur, prev, field) {
  const r4 = (v) => Math.round(v * 10000) / 10000;
  const pm = new Map(prev.map((r) => [r[field], r]));
  return cur.map((r) => {
    const p = pm.get(r[field]);
    const prevCost = p ? r4(p.cost) : 0;
    return {
      ...r,
      cost: r4(r.cost),
      prevCost,
      prevTokens: p ? p.tokens : 0,
      deltaPct: prevCost > 0 ? Math.round(((r.cost - prevCost) / prevCost) * 1000) / 10 : null,
      isNew: !p && r.cost > 0,
    };
  });
}

/**
 * 拉两个窗口的流向数据，产出分组 / 渠道 / (用户×分组) 三张带环比的表。
 * totalCostUsd 传窗内模型口径合计，用来算覆盖率：new-api 的 flow 查询带
 * use_group <> '' 过滤，没有分组字段的历史行不在内，合计会偏小。
 */
export async function computeFlowBreakdown(rt, own, { startMs, endMs, prevStartMs, prevEndMs, totalCostUsd }) {
  try {
    const [cur, prev] = await Promise.all([
      readOwnRows(rt, own, "flow", startMs, endMs),
      readOwnRows(rt, own, "flow", prevStartMs, prevEndMs).catch(() => []),
    ]);
    const chKey = (r) => r.channelName || (r.channelId ? `渠道 ${r.channelId}` : "");
    const ugKey = (r) => (r.user && r.group ? `${r.user} · ${r.group}` : "");
    const coveredUsd = cur.reduce((a, r) => a + r.cost, 0);
    return {
      byGroup: joinPrev(aggregateFlow(cur, (r) => r.group, "group"), aggregateFlow(prev, (r) => r.group, "group"), "group"),
      byChannel: joinPrev(aggregateFlow(cur, chKey, "channel"), aggregateFlow(prev, chKey, "channel"), "channel"),
      byUserGroup: joinPrev(aggregateFlow(cur, ugKey, "key"), aggregateFlow(prev, ugKey, "key"), "key").slice(0, 15),
      coveredUsd: Math.round(coveredUsd * 10000) / 10000,
      coveragePct: totalCostUsd > 0 ? Math.round((coveredUsd / totalCostUsd) * 1000) / 10 : null,
      prevWindow: { startMs: prevStartMs, endMs: prevEndMs },
    };
  } catch (err) {
    // error 是原文加上底层原因，只给「查看详细原因」；归类看 errorCode（lib/error-copy.js）
    return ownStationError(err);
  }
}
