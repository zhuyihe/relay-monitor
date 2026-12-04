// 上游每天花了多少：从上游自己那边读、存进库、推给 db/history.js 的 predict 用（算法在 lib/upstream-spend.js，只此一份）。
// 什么时候读：
//   - 新上游第一次读余额成功以后，一次性读过去 30 个整天（业务时区）；
//   - 上线时库里还没有的已有上游也补这一次：一个补完再补下一个，之间隔开（UPSTREAM_SPEND.BACKFILL_GAP_MS）；
//   - 之后每天业务时区过了零点（再等一小会儿，对方的数据看板是定时写的），读一次昨天，每个上游 1 个请求；中间错过的几天一起补；
//   - 对方不给读（接口关了、没权限）：记下「不给读」，隔一周最多再问一次，期间这个上游照余额快照的老办法算；
//   - 读失败（连不上、超时、对方繁忙）：隔一会儿再读，每次翻倍，最长 6 小时。
// 只读上游，不读用户的站；每个请求都走 lib/providers.js 的 request()，它会把请求记进 lib/own-request-budget.js 的额度和断路：
// 这个上游断路了、或最近 180 秒请求已经多得快到限流，这轮就不读。
import { businessTimeZone, dayKeyInTz, dayStartInTz, shiftDayLabel } from "../lib/business-time.js";
import { queryUpstreamDailySpend, SPEND_DENIED_CODES } from "../lib/providers.js";
import { INGEST_RESERVE, OWN_RATE_LIMIT, ownRequestState } from "../lib/own-request-budget.js";
import { UPSTREAM_SPEND, spendReadable } from "../lib/upstream-spend.js";
import { UpstreamSpendStore } from "./upstream-spend-store.js";
import { stationBusinessVersion } from "../db/store.js";

const defaultSleep = (ms) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); });

export function createUpstreamSpend(rt, {
  store = (rt._upstreamSpendStore ||= new UpstreamSpendStore(rt.pool)),
  read = queryUpstreamDailySpend, now = () => Date.now(), sleep = defaultSleep, log = () => {},
} = {}) {
  const states = new Map(); // 站点 id → 库里那一行（status、source、readThrough、checkedAt）
  const retry = new Map(); // 站点 id → { fails, until }：读失败后什么时候再试（只放内存，重启就重新试）
  const revisions = new Map(); // 清理先作废在途任务，删站路由最后才移除资源文档
  let running = false;
  let timer = null, kickTimer = null;

  const keepFrom = (today) => shiftDayLabel(today, -UPSTREAM_SPEND.KEEP_DAYS);

  // 库里这些站点的天数推给 history.predict 用
  async function publish(stationIds, current = () => true) {
    const today = dayKeyInTz(now(), businessTimeZone());
    const rows = await store.listDays(stationIds, keepFrom(today), today);
    for (const id of stationIds) {
      if (!current()) return;
      if (rt._upstreamSpendPurging?.has(id)) continue;
      const mine = rows.filter((row) => row.stationId === id).map(({ day, usd }) => ({ day, usd }));
      rt.history.setDailySpend(id, mine, { denied: states.get(id)?.status === "denied" });
    }
  }

  // 这个上游这轮要读哪几天：{ from, through }（业务时区日期，含两头）；不用读返回 null
  function plan(station, at) {
    if (rt._upstreamSpendPurging?.has(station.id) || !spendReadable(station) || station.archivedAt || station.monitorEnabled === false) return null;
    if (!station.balance?.ok) return null; // 第一次读余额成功以后才读
    if ((retry.get(station.id)?.until ?? 0) > at) return null;
    const tz = businessTimeZone();
    const today = dayKeyInTz(at, tz);
    // 昨天最后一个小时对方的看板还没写全就先别读：过了零点一会儿才算昨天读得到
    const through = at >= dayStartInTz(today, tz) + UPSTREAM_SPEND.DAILY_READ_DELAY_MS ? shiftDayLabel(today, -1) : shiftDayLabel(today, -2);
    const state = states.get(station.id);
    let from;
    if (!state) from = shiftDayLabel(today, -UPSTREAM_SPEND.BACKFILL_DAYS);
    else if (state.status === "denied") {
      if (at - state.checkedAt < UPSTREAM_SPEND.DENIED_RETRY_MS) return null;
      from = shiftDayLabel(today, -UPSTREAM_SPEND.BACKFILL_DAYS);
    } else from = shiftDayLabel(state.readThrough, 1);
    const earliest = shiftDayLabel(today, -UPSTREAM_SPEND.BACKFILL_DAYS);
    if (from < earliest) from = earliest;
    return from > through ? null : { from, through };
  }

  function failed(station, error, at) {
    const fails = (retry.get(station.id)?.fails ?? 0) + 1;
    retry.set(station.id, { fails, until: at + Math.min(UPSTREAM_SPEND.RETRY_BASE_MS * 2 ** (fails - 1), UPSTREAM_SPEND.RETRY_MAX_MS) });
    log("upstream-spend read failed", station.id, error?.code || "", fails);
  }

  // 读一个上游。返回 "read" / "denied" / "failed" / "skipped"
  async function readOne(station, { from, through }, current) {
    const at = now();
    const budget = ownRequestState(station.baseUrl, at);
    if (budget.broken || budget.used > OWN_RATE_LIMIT - INGEST_RESERVE) return "skipped";
    const tz = businessTimeZone();
    const before = states.get(station.id);
    const locked = (write) => rt.store.withStationLocks ? rt.store.withStationLocks([station.id], write) : write();
    const session = station.type === "sub2api-password" || station.authMode === "password" ? (station.s2Tokens ||= {}) : station.s2Tokens;
    const connection = { ...station, s2Tokens: session };
    let result;
    try {
      result = await read(connection, {
        startMs: dayStartInTz(from, tz), endMs: dayStartInTz(shiftDayLabel(through, 1), tz), timezone: tz,
        sleep, gapMs: UPSTREAM_SPEND.STAT_GAP_MS, shouldPause: () => !current() || ownRequestState(station.baseUrl, now()).broken,
      });
    } catch (error) {
      result = { error };
    }
    // 拉取不持锁。提交和发布时与站点更换、删除串行，并复核本次拉取的凭据版本。
    return locked(async () => {
      if (!current()) return "skipped";
      if (station.type.startsWith("sub2api")) await rt.store.save(station.id).catch(() => {});
      if (!current()) return "skipped";
      const checkedAt = now();
      try {
        if (result.error) {
          // 读成功过的上游偶发失败只退避，维持已有的日用量状态。
          if (before?.readThrough || !SPEND_DENIED_CODES.includes(result.error.code)) throw result.error;
        } else await store.putDays(station.id, result.days);
        if (!current()) return "skipped";
        const state = result.error
          ? { status: "denied", source: null, readThrough: null, deniedCode: result.error.code, checkedAt }
          : { status: "ok", source: result.source, readThrough: through, deniedCode: null, checkedAt };
        await store.saveState(station.id, state);
        if (!current()) return "skipped";
        states.set(station.id, { stationId: station.id, ...state });
        retry.delete(station.id);
        if (!result.error) await store.prune(keepFrom(dayKeyInTz(checkedAt, tz)));
        await publish([station.id], current);
        return result.error ? "denied" : "read";
      } catch (error) {
        if (!current()) return "skipped";
        failed(station, error, checkedAt);
        return "failed";
      }
    });
  }

  // 看一遍有没有要读的；没有就不发任何请求。一个上游读完再读下一个，之间隔开
  async function tick() {
    if (running) return [];
    running = true;
    const done = [];
    try {
      let first = true;
      for (const station of rt.store.list({ includeArchived: false })) {
        const todo = plan(station, now());
        if (!todo) continue;
        const version = stationBusinessVersion(station);
        const revision = revisions.get(station.id);
        const current = () => {
          const saved = rt.store.get(station.id);
          return !rt._upstreamSpendPurging?.has(station.id) && !!saved && !saved.archivedAt && stationBusinessVersion(saved) === version && revisions.get(station.id) === revision;
        };
        if (!first) await sleep(UPSTREAM_SPEND.BACKFILL_GAP_MS);
        if (!current()) continue;
        first = false;
        done.push({ id: station.id, outcome: await readOne(rt.store.get(station.id), todo, current), ...todo });
      }
    } finally {
      running = false;
    }
    return done;
  }

  async function load() {
    for (const [id, state] of await store.listStates()) states.set(id, state);
    const ids = rt.store.list({ includeArchived: true }).map((station) => station.id);
    await publish(ids);
  }

  function kick(delayMs = 2000) {
    if (kickTimer || running) return;
    kickTimer = setTimeout(() => { kickTimer = null; tick().catch(() => {}); }, delayMs);
    kickTimer.unref?.();
  }

  function clearState(stationId) {
    states.delete(stationId);
    retry.delete(stationId);
  }
  return {
    tick, load, kick,
    // 刷新余额成功时问一声：这个上游还没读过，就尽快读（第一次读余额成功以后读过去 30 天）
    noteBalanceOk(station) { if (spendReadable(station) && !states.has(station.id)) kick(); },
    stateOf: (stationId) => states.get(stationId) ?? null,
    forget(stationId) { revisions.set(stationId, (revisions.get(stationId) || 0) + 1); clearState(stationId); },
    clearState,
    start() {
      if (timer) return;
      timer = setInterval(() => { tick().catch(() => {}); }, UPSTREAM_SPEND.TICK_MS);
      timer.unref?.();
      kick(60000); // 开机一分钟以后先看一遍：给已有的上游补 30 天，别和开机时的第一轮余额刷新挤在一起
    },
    stop() { if (timer) clearInterval(timer); if (kickTimer) clearTimeout(kickTimer); timer = kickTimer = null; },
  };
}

// 运行时挂载：连库里读过的状态和天数，启动后台
export async function startUpstreamSpend(rt) {
  const spend = createUpstreamSpend(rt);
  await spend.load();
  rt.upstreamSpend = spend;
  spend.start();
  return spend;
}

// 站点彻底删除、或上游换了地址（同一个 id 读另一个站，旧的天数不能留）时一起删
export async function forgetUpstreamSpend(rt, stationId) {
  if (!rt?.pool) return;
  rt.upstreamSpend?.forget(stationId);
  const clear = async () => {
    rt.upstreamSpend?.clearState(stationId);
    await (rt._upstreamSpendStore ||= new UpstreamSpendStore(rt.pool)).deleteStation(stationId);
    rt.history.setDailySpend(stationId, []);
  };
  return rt.store.withStationLocks ? rt.store.withStationLocks([stationId], clear) : clear();
}
