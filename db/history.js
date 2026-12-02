// 余额历史快照 + 耗尽预测：算法与 v1（lib/history.js）逐字一致。
// 原始快照可长期保留；内存只保存独立的近期热窗口，日汇总用于长期分析。
// 日汇总按业务时区划日（lib/business-time.js），与经营分析、利润窗口同一日界线。
import { businessTimeZone, dayBoundsInTz, dayKeyInTz, shiftDayLabel } from "../lib/business-time.js";
import { SPEND_BASIS, dailyBurn, spendView } from "../lib/upstream-spend.js";
const MAX_POINTS = 5000; // 每站上限
const HOT_AGE_MS = 30 * 24 * 3600 * 1000; // 仅运行时热数据窗口
const MIN_GAP_MS = 30 * 1000; // 相邻快照最小间隔
const TOPUP_EPSILON = 0.05; // 余额上升超过该值视为充值，回归只取充值之后的段
const ROLLUP_META_KEY = "history_daily_usage_v1";
const CLEANUP_META_KEY = "history_cleanup";

const pad2 = (n) => String(n).padStart(2, "0");
const localDayKey = (t) => {
  const d = new Date(Number(t));
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};
const asIso = (t) => Number.isFinite(Number(t)) ? new Date(Number(t)).toISOString() : null;

function retentionDays(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function cleanupState(value) {
  const raw = typeof value === "string" ? JSON.parse(value) : value;
  return {
    lastRunAt: typeof raw?.lastRunAt === "string" ? raw.lastRunAt : null,
    lastDeletedCount: Number(raw?.lastDeletedCount) || 0,
    lastError: typeof raw?.lastError === "string" ? raw.lastError : null,
    lastRunDay: typeof raw?.lastRunDay === "string" ? raw.lastRunDay : null,
  };
}

// 窗口 [startMs, endMs) 里的原始快照，外加每个上游窗口开始前的最后一个点（基线）：同一站按 t 升序，基线在最前。
// 两条查询都走主键 (station_id, t)：窗口按主键顺序范围扫（不排序），基线按站取 MAX(t)（每站一行）；
// 不用 UNION 合成一条，免得几百万行再排一次序。在这里按站合并，基线排在这一站窗口里的点前面。
// 一行一行交给 onRow，不把窗口里的点全留在内存里（30 天两百多万行全留着要约 300 MB）：
// 真的 mysql2 连接池（pool.pool 是底层的回调连接池）走流式读；只有 query 的连接池（测试替身）一次读完再逐行交。
// 日汇总和经营分析的热力图都从这里读，消耗按 usageDrops 算。
export async function forEachPointWithBaseline(pool, stationIds, startMs, endMs, onRow) {
  const [baseline] = await pool.query(
    `SELECT h.station_id, h.t, h.remaining
     FROM history_points h
     INNER JOIN (
       SELECT station_id, MAX(t) AS t
       FROM history_points
       WHERE station_id IN (?) AND t < ?
       GROUP BY station_id
     ) previous ON previous.station_id = h.station_id AND previous.t = h.t`,
    [stationIds, startMs]
  );
  const before = new Map(baseline.map((row) => [String(row.station_id), row]));
  let station = null;
  const emit = (row) => {
    const id = String(row.station_id);
    if (id !== station) {
      station = id;
      if (before.has(id)) { onRow(before.get(id)); before.delete(id); }
    }
    onRow(row);
  };
  const sql = `SELECT station_id, t, remaining
     FROM history_points
     WHERE station_id IN (?) AND t >= ? AND t < ?
     ORDER BY station_id, t`;
  const params = [stationIds, startMs, endMs];
  if (typeof pool.pool?.query === "function") {
    for await (const row of pool.pool.query(sql, params).stream()) emit(row);
  } else {
    const [window] = await pool.query(sql, params);
    for (const row of window) emit(row);
  }
  // 窗口里没有点的上游只有基线，放在最后：usageDrops 只要求同一站按 t 升序，站和站之间的先后不影响结果
  for (const row of before.values()) onRow(row);
}

export async function readPointsWithBaseline(pool, stationIds, startMs, endMs = Number.MAX_SAFE_INTEGER) {
  const rows = [];
  await forEachPointWithBaseline(pool, stationIds, startMs, endMs, (row) => rows.push(row));
  return rows;
}

// 余额消耗：行必须同一站按 t 升序。相邻快照余额下降计入后一快照，上升（充值）忽略；
// 只计后一快照落在 [windowStart, windowEnd) 里的，按 bucketOf(t) 分组（bucketOf 随 t 不减）。
// 逐行 add，可以边读边算；相邻点多半同站同组，沿用上一个组，不逐点拼键查表。
// 不给 onBucket：各组留在 buckets（Map：key → { stationId, bucket, usd }）。
// 给了 onBucket：同一站的行连在一起时，一组算完（换了组或换了站）就交出去、不留，最后 finish() 交出最后一组，
// 内存只有当前这一组。交出的先后和 buckets 里的先后一样。
export function usageDropsAccumulator(windowStart, windowEnd, bucketOf, { onBucket = null } = {}) {
  const previous = new Map();
  const buckets = new Map();
  let entry = null;
  return {
    buckets,
    add(row) {
      const id = String(row.station_id ?? row.stationId);
      const t = Number(row.t);
      const remaining = Number(row.remaining);
      const before = previous.get(id);
      if (t >= windowStart && t < windowEnd) {
        const bucket = bucketOf(t);
        if (!entry || entry.stationId !== id || entry.bucket !== bucket) {
          if (onBucket) {
            if (entry) onBucket(entry);
            entry = { stationId: id, bucket, usd: 0 };
          } else {
            const key = `${id}\u0000${bucket}`;
            entry = buckets.get(key);
            if (!entry) buckets.set(key, entry = { stationId: id, bucket, usd: 0 });
          }
        }
        const drop = before == null ? 0 : before - remaining;
        if (drop > 0) entry.usd += drop;
      }
      previous.set(id, remaining);
    },
    finish() {
      if (onBucket && entry) onBucket(entry);
      entry = null;
    },
  };
}

export function usageDrops(rows, windowStart, windowEnd, bucketOf) {
  const drops = usageDropsAccumulator(windowStart, windowEnd, bucketOf);
  for (const row of rows) drops.add(row);
  return drops.buckets;
}

// 余额下降按后一快照在业务时区下的自然日计入。
export function dailyUsageRows(rows, windowStart, windowEnd, tz = businessTimeZone()) {
  return [...usageDrops(rows, windowStart, windowEnd, (t) => dayKeyInTz(t, tz)).values()]
    .map(({ stationId, bucket, usd }) => ({ stationId, date: bucket, usd: Math.round(usd * 10000) / 10000 }));
}

export class History {
  constructor(pool, getRetentionDays = () => null) {
    this.pool = pool;
    this.getRetentionDays = getRetentionDays;
    // { stationId: [[t, remaining, used], ...] } 按时间升序
    this.data = {};
    this._saveTimer = null;
    this._cleanupTimer = null;
    this._writeChain = Promise.resolve(); // 写入、重算与彻底删除必须串行，避免删除后旧批次回写
    this._pending = []; // 待写透的行 [stationId, t, remaining, used]
    this._removed = new Set(); // 待彻底删除的站点
    this._purged = new Set(); // 已彻底删除的站点不会被在途刷新或旧批次重新写回
    this.cleanup = cleanupState(null);
    // { stationId: { rows: [{ day, usd }, ...], denied } }：上游自己那边读到的每天花费（server/upstream-spend.js 读、存、推进来），predict 用；
    // denied：对方不给读以前的用量（没有 rows 时页面据此写「读不到」）
    this.dailySpend = new Map();
    this._balanceDays = new Map(); // 站点 → 最近 30 天的已落库日汇总
    this._firstDay = new Map();
  }

  // 一个上游每天花费的最新一份（按日期升序）；没读到就只记 denied，predict 退回余额快照的老办法
  setDailySpend(stationId, rows, { denied = false } = {}) {
    stationId = String(stationId);
    if (rows?.length || denied) this.dailySpend.set(stationId, { rows: (rows || []).map((row) => ({ day: row.day, usd: Number(row.usd) || 0 })), denied: !!denied });
    else this.dailySpend.delete(stationId);
  }

  // 接口给页面（余额趋势的柱状图）的：近 30 天每天花了多少。
  //   state：ok 读到了 / denied 对方不给读以前的用量 / pending 读不到（新上游正在读，或读失败后台会再试）
  //   days：[{ day, usd }] 按日期升序、业务时区；最后一个是今天（到现在，today 是调用方给的 { usd, estimate }；没有就不放）。
  //         ok 时是上游自己那边读到的整天；denied / pending 时是控制台自己的余额快照里每天下降的数（从开始监控那天起，没快照的天不出现），source 写 balance
  //   since：站点添加日期，老站缺创建时间时用全库最早的余额日汇总并标明来源。
  dailySpendView(stationId, today = null, createdAt = null) {
    stationId = String(stationId);
    const tz = businessTimeZone();
    const todayKey = dayKeyInTz(Date.now(), tz);
    const entry = this.dailySpend.get(stationId);
    const view = spendView(entry?.rows, { denied: entry?.denied, today: todayKey });
    const from = shiftDayLabel(todayKey, -30);
    const days = view.state === "ok" ? view.days : [...(this._balanceDays.get(stationId) || [])]
      .filter(([day]) => day >= from && day < todayKey).sort(([a], [b]) => a.localeCompare(b)).map(([day, usd]) => ({ day, usd }));
    if (today?.usd != null && Number.isFinite(Number(today.usd))) days.push({ day: todayKey, usd: Math.round(Number(today.usd) * 10000) / 10000 });
    const added = Date.parse(createdAt);
    const since = Number.isFinite(added) ? dayKeyInTz(added, tz) : this._firstDay.get(stationId) ?? null;
    return { state: view.state, source: view.state === "ok" ? "upstream" : "balance", days, since,
      sinceSource: Number.isFinite(added) ? "added" : since ? "record" : null, todayEstimate: !!today?.estimate };
  }

  async load() {
    // 永久留存不等于全量加载：预测和迷你趋势只读取近期热窗口。
    const cutoff = Date.now() - HOT_AGE_MS;
    const [rows] = await this.pool.query(
      "SELECT station_id, t, remaining, used FROM history_points WHERE t >= ? ORDER BY station_id, t",
      [cutoff]
    );
    this.data = {};
    for (const r of rows) {
      (this.data[r.station_id] ||= []).push([Number(r.t), r.remaining, r.used]);
    }
    // 每站只留最近 MAX_POINTS 个点；数据库原始快照不受此限制。
    for (const id of Object.keys(this.data)) {
      const arr = this.data[id];
      if (arr.length > MAX_POINTS) this.data[id] = arr.slice(arr.length - MAX_POINTS);
    }
    const [cleanupRows] = await this.pool.query("SELECT v FROM meta WHERE k = ?", [CLEANUP_META_KEY]);
    if (cleanupRows.length) this.cleanup = cleanupState(cleanupRows[0].v);
    await this.ensureDailyUsage();
    const from = shiftDayLabel(dayKeyInTz(Date.now(), businessTimeZone()), -30);
    this._balanceDays.clear();
    const [days] = await this.pool.query("SELECT station_id, DATE_FORMAT(date, '%Y-%m-%d') AS day, used_usd FROM station_daily_usage WHERE date >= ?", [from]);
    for (const row of days) {
      if (!this._balanceDays.has(row.station_id)) this._balanceDays.set(row.station_id, new Map());
      this._balanceDays.get(row.station_id).set(row.day, Number(row.used_usd));
    }
    const [first] = await this.pool.query("SELECT station_id, DATE_FORMAT(MIN(date), '%Y-%m-%d') AS day FROM station_daily_usage GROUP BY station_id");
    this._firstDay = new Map(first.map((row) => [row.station_id, row.day]));
    await this.runScheduledCleanup();
    return this;
  }

  async ensureDailyUsage() {
    const [markers] = await this.pool.query("SELECT k FROM meta WHERE k = ?", [ROLLUP_META_KEY]);
    if (markers.length) return;
    // 只在首次升级时全表回填一次；之后每批新快照只重算当天和前一天。
    // 回填按 MySQL 会话时区划日（部署统一为 Asia/Shanghai，与业务时区一致）；
    // 两者不一致时，当天和前一天会在下一批快照时按业务时区重算，更早的日子保持回填结果。
    await this.pool.query(`
      INSERT INTO station_daily_usage (station_id, date, used_usd)
      SELECT station_id,
             DATE(FROM_UNIXTIME(t / 1000)) AS date,
             SUM(CASE WHEN prev > remaining THEN prev - remaining ELSE 0 END) AS used_usd
      FROM (
        SELECT station_id, t, remaining,
               LAG(remaining) OVER (PARTITION BY station_id ORDER BY t) AS prev
        FROM history_points
      ) snapshots
      GROUP BY station_id, date
      ON DUPLICATE KEY UPDATE used_usd = VALUES(used_usd), updated_at = CURRENT_TIMESTAMP
    `);
    await this.pool.query(
      "INSERT INTO meta (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)",
      [ROLLUP_META_KEY, JSON.stringify({ completedAt: new Date().toISOString() })]
    );
  }

  async refreshDailyUsage(stationIds) {
    const ids = [...new Set(stationIds.map(String))];
    if (!ids.length) return;
    const tz = businessTimeZone();
    const today = dayBoundsInTz(Date.now(), tz);
    const windowStart = dayBoundsInTz(today.startMs - 1, tz).startMs;
    const windowEnd = today.endMs;
    // 取前一天之前的最后一个点作为基线，保证跨日下降归入后一快照所在日期。
    const rows = await readPointsWithBaseline(this.pool, ids, windowStart, windowEnd);
    const values = dailyUsageRows(rows, windowStart, windowEnd, tz);
    await this.pool.query(
      "DELETE FROM station_daily_usage WHERE station_id IN (?) AND date >= ? AND date < ?",
      [ids, dayKeyInTz(windowStart, tz), dayKeyInTz(windowEnd, tz)]
    );
    if (values.length) {
      await this.pool.query(
        "INSERT INTO station_daily_usage (station_id, date, used_usd) VALUES ? ON DUPLICATE KEY UPDATE used_usd = VALUES(used_usd), updated_at = CURRENT_TIMESTAMP",
        [values.map((row) => [row.stationId, row.date, row.usd])]
      );
    }
    const keepFrom = shiftDayLabel(dayKeyInTz(today.startMs, tz), -30);
    const rewriteFrom = dayKeyInTz(windowStart, tz);
    for (const id of ids) {
      const days = this._balanceDays.get(id) || new Map();
      for (const day of days.keys()) if (day < keepFrom || day >= rewriteFrom) days.delete(day);
      this._balanceDays.set(id, days);
    }
    for (const row of values) {
      this._balanceDays.get(row.stationId).set(row.date, row.usd);
      if (!this._firstDay.has(row.stationId)) this._firstDay.set(row.stationId, row.date);
    }
  }

  async persistCleanup() {
    await this.pool.query(
      "INSERT INTO meta (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)",
      [CLEANUP_META_KEY, JSON.stringify(this.cleanup)]
    );
  }

  async previewCleanup(days) {
    const retention = retentionDays(days);
    if (!retention) return { retentionDays: null, cutoffAt: null, pointCount: 0, earliestAt: null, latestAt: null };
    const cutoff = Date.now() - retention * 86400000;
    const [[row]] = await this.pool.query(
      "SELECT COUNT(*) AS pointCount, MIN(t) AS earliestAt, MAX(t) AS latestAt FROM history_points WHERE t < ?",
      [cutoff]
    );
    return {
      retentionDays: retention,
      cutoffAt: new Date(cutoff).toISOString(),
      pointCount: Number(row.pointCount) || 0,
      earliestAt: asIso(row.earliestAt),
      latestAt: asIso(row.latestAt),
    };
  }

  async runScheduledCleanup({ force = false } = {}) {
    const retention = retentionDays(this.getRetentionDays?.());
    this.syncCleanupSchedule(retention);
    if (!retention) return { skipped: "permanent" };
    const today = localDayKey(Date.now());
    if (!force && this.cleanup.lastRunDay === today) return { skipped: "already-run" };
    try {
      const [result] = await this.pool.query(
        "DELETE FROM history_points WHERE t < ?",
        [Date.now() - retention * 86400000]
      );
      this.cleanup = {
        lastRunAt: new Date().toISOString(),
        lastDeletedCount: Number(result.affectedRows) || 0,
        lastError: null,
        lastRunDay: today,
      };
      await this.persistCleanup();
      return { deletedCount: this.cleanup.lastDeletedCount };
    } catch (err) {
      this.cleanup = {
        ...this.cleanup,
        lastRunAt: new Date().toISOString(),
        lastError: err?.message || String(err),
        lastRunDay: today,
      };
      await this.persistCleanup().catch(() => {});
      console.error("历史清理失败:", this.cleanup.lastError);
      return { error: this.cleanup.lastError };
    }
  }

  syncCleanupSchedule(retention = retentionDays(this.getRetentionDays?.())) {
    if (!retention) {
      if (this._cleanupTimer) clearTimeout(this._cleanupTimer);
      this._cleanupTimer = null;
      return;
    }
    if (this._cleanupTimer) return;
    const now = new Date();
    const nextDay = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
    this._cleanupTimer = setTimeout(() => {
      this._cleanupTimer = null;
      this.runScheduledCleanup().catch((err) => console.error("历史定时清理失败:", err?.message));
    }, Math.max(1000, nextDay - Date.now() + 1000));
    if (this._cleanupTimer.unref) this._cleanupTimer.unref();
  }

  async getSummary() {
    const [[stats]] = await this.pool.query(
      "SELECT COUNT(*) AS pointCount, MIN(t) AS earliestAt, MAX(t) AS latestAt FROM history_points"
    );
    let tableBytes = null;
    try {
      const [[size]] = await this.pool.query(
        "SELECT data_length + index_length AS tableBytes FROM information_schema.TABLES WHERE table_schema = DATABASE() AND table_name = 'history_points'"
      );
      tableBytes = size?.tableBytes == null ? null : Number(size.tableBytes);
    } catch {
      // 某些受限数据库账号无 information_schema 权限，规模信息降级而不影响设置页。
    }
    return {
      retentionDays: retentionDays(this.getRetentionDays?.()),
      pointCount: Number(stats.pointCount) || 0,
      earliestAt: asIso(stats.earliestAt),
      latestAt: asIso(stats.latestAt),
      tableBytes,
      cleanup: {
        lastRunAt: this.cleanup.lastRunAt,
        lastDeletedCount: this.cleanup.lastDeletedCount,
        lastError: this.cleanup.lastError,
      },
    };
  }

  // 合并写透，避免每 60 秒逐行写多次；失败重试交给下一批（内存仍是权威热态）
  scheduleSave() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.flush();
    }, 1500);
  }

  flush({ throwOnError = false } = {}) {
    const work = async () => {
      const batch = this._pending; this._pending = [];
      const removed = [...this._removed]; this._removed.clear();
      try {
        if (removed.length) {
          await this.pool.query("DELETE FROM history_points WHERE station_id IN (?)", [removed]);
          await this.pool.query("DELETE FROM station_daily_usage WHERE station_id IN (?)", [removed]);
        }
        // purge 可能发生在前一批的异步写入期间；此处再次过滤，确保不会复活历史。
        const writable = batch.filter(([stationId]) => !this._purged.has(String(stationId)));
        if (writable.length) {
          await this.pool.query(
            "INSERT IGNORE INTO history_points (station_id, t, remaining, used) VALUES ?",
            [writable]
          );
        }
        if (writable.length) await this.refreshDailyUsage(writable.map((row) => row[0]));
        // 默认永久保留；有限期限也只在每天检查一次，避免采集路径反复扫表。
        await this.runScheduledCleanup();
      } catch (err) {
        // 写透失败：把批次放回队列，等下一次 scheduleSave 重试
        this._pending.unshift(...batch.filter(([stationId]) => !this._purged.has(String(stationId))));
        for (const id of removed) this._removed.add(id);
        // purge 的同步失败由 purge() 自己安排一次重试；后台定时重试失败时，
        // 继续按既有 1.5 秒批处理节奏重排，避免待删除历史永久滞留。
        if (removed.length && !throwOnError) this.scheduleSave();
        console.error("历史写库失败:", err?.message);
        if (throwOnError) throw err;
      }
    };
    this._writeChain = this._writeChain.then(work, work);
    return this._writeChain;
  }

  append(stationId, remaining, used) {
    if (!Number.isFinite(remaining)) return;
    stationId = String(stationId);
    if (this._purged.has(stationId)) return;
    const arr = (this.data[stationId] ||= []);
    const now = Date.now();
    const last = arr[arr.length - 1];
    if (last && now - last[0] < MIN_GAP_MS) return;
    const point = [now, Math.round(remaining * 10000) / 10000, Math.round((used || 0) * 10000) / 10000];
    arr.push(point);
    this._pending.push([stationId, point[0], point[1], point[2]]);
    // 热缓存有界，与数据库原始快照留存策略无关。
    const cutoff = now - HOT_AGE_MS;
    while (arr.length > MAX_POINTS || (arr.length && arr[0][0] < cutoff)) arr.shift();
    this.scheduleSave();
  }

  async purge(stationId) {
    stationId = String(stationId);
    this._purged.add(stationId);
    delete this.data[stationId];
    this.dailySpend.delete(stationId);
    this._balanceDays.delete(stationId);
    this._firstDay.delete(stationId);
    this._pending = this._pending.filter(([id]) => String(id) !== stationId);
    this._removed.add(stationId);
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    // 彻底删除接口只有在历史行已实际删除后才能返回成功。
    try {
      await this.flush({ throwOnError: true });
    } catch (err) {
      // 接口向调用方报告失败，但保留的删除任务仍要在后台重试，不能留下孤儿历史。
      this.scheduleSave();
      throw err;
    }
  }

  // 向后兼容旧调用；资源归档不会调用这个方法。
  remove(stationId) { return this.purge(stationId); }

  /**
   * 自某时刻起的实际消耗：累加相邻快照间的余额下降（上升视为充值，忽略）。
   * 基线取 since 之前的最后一个快照；面板离线期间的消耗会在下一个快照补上。
   */
  usedSince(stationId, sinceTs) {
    return this.usedBetween(stationId, sinceTs, Infinity);
  }

  // [sinceTs, untilTs) 内的实际消耗：余额下降按后一快照的时间归属，与日汇总（dailyUsageRows）同一边界，
  // 正好落在 untilTs 的快照算下一段，相邻两段不重不漏。
  // 日报算「昨天」时必须有终点，否则会把今天的消耗也算进昨天的成本。
  usedBetween(stationId, sinceTs, untilTs) {
    const arr = this.data[stationId] || [];
    if (arr.length < 2) return 0;
    let start = 0;
    for (let i = 0; i < arr.length; i++) if (arr[i][0] < sinceTs) start = i;
    let used = 0;
    for (let i = start + 1; i < arr.length && arr[i][0] < untilTs; i++) {
      const drop = arr[i - 1][1] - arr[i][1];
      if (drop > 0) used += drop;
    }
    return Math.round(used * 100) / 100;
  }

  // usedBetween 能不能算全 [sinceTs, untilTs)：起点之前要有基线快照，窗口内至少一个快照。
  // 新加的站点或超出热数据窗口时没有基线，推算出的消耗只是下限（甚至是 0）。
  covers(stationId, sinceTs, untilTs) {
    const arr = this.data[stationId] || [];
    return arr.some((p) => p[0] < sinceTs) && arr.some((p) => p[0] >= sinceTs && p[0] < untilTs);
  }

  // 站点卡片迷你走势图用：等距抽样到 maxPoints 个点，保留最后一个点
  sparkline(stationId, hours = 48, maxPoints = 40) {
    const pts = this.points(stationId, hours);
    if (pts.length <= maxPoints) return pts.map((p) => [p[0], p[1]]);
    const step = pts.length / maxPoints;
    const out = [];
    for (let i = 0; i < maxPoints; i++) {
      const p = pts[Math.floor(i * step)];
      out.push([p[0], p[1]]);
    }
    const last = pts[pts.length - 1];
    if (out[out.length - 1][0] !== last[0]) out.push([last[0], last[1]]);
    return out;
  }

  points(stationId, hours = 72) {
    const arr = this.data[stationId] || [];
    const cutoff = Date.now() - hours * 3600 * 1000;
    return arr.filter((p) => p[0] >= cutoff);
  }

  // 某窗口内的实际消耗速率（$/天）：余额下降求和 ÷ 实际跨度。
  // 上升视为充值自动忽略；跨度不足 minSpanH 或点太少返回 null
  burnRate(stationId, windowHours, minSpanH = 1, minPoints = 5) {
    const arr = this.data[stationId] || [];
    const cutoff = Date.now() - windowHours * 3600 * 1000;
    const seg = arr.filter((p) => p[0] >= cutoff);
    if (seg.length < minPoints) return null;
    const spanH = (seg[seg.length - 1][0] - seg[0][0]) / 3600000;
    if (spanH < minSpanH) return null;
    let drop = 0;
    for (let i = 1; i < seg.length; i++) {
      const d = seg[i - 1][1] - seg[i][1];
      if (d > 0) drop += d;
    }
    return { burnPerDay: (drop / spanH) * 24, samples: seg.length, spanHours: spanH };
  }

  /**
   * 日均花费、可用天数：只此一份（上游列表、运营总览、快用完提醒、日报都读这里）。
   * 有上游自己那边读到的每天花费时，日均花费 = max（近 7 个整天的平均，最近 24 小时实际花费）；最近 3 小时的速度超过它的 2 倍
   *（花费突然暴涨）才按最近 3 小时的速度算，见 lib/upstream-spend.js dailyBurn；
   * 一天的数都没有（对方不给读、又是新加的）退回下面 predictFromSnapshots 的老办法。
   * 最近 24 小时用余额快照算，只算下降的部分，不满 24 小时按读到的算、不放大。
   */
  predict(stationId, windowHours = 48) {
    const rows = this.dailySpend.get(String(stationId))?.rows;
    const all = this.data[stationId] || [];
    if (rows?.length && all.length) {
      const now = Date.now();
      const burn = dailyBurn({ rows, today: dayKeyInTz(now, businessTimeZone()), last24h: this.usedBetween(stationId, now - 24 * 3600000, Infinity),
        rate3h: this.burnRate(stationId, 3, 1, 5)?.burnPerDay ?? null });
      if (burn) return forecastFrom({ burnPerDay: burn.burnPerDay, samples: burn.days, spanHours: burn.days * 24 }, all[all.length - 1], burn.basis);
    }
    return this.predictFromSnapshots(stationId, windowHours);
  }

  /**
   * 耗尽预测的老办法（只看余额快照）——按「实时速率」分层估计：
   *   1. 近 3 小时实际消耗速率（提速/降速 3 小时内即反映到 ETA）
   *   2. 数据不足退近 12 小时
   *   3. 再不足退回充值截断后的 48 小时最小二乘回归（冷启动兜底）
   * 回测依据：合成提速场景下旧 48h 等权回归把 ¥48/天 稀释成 ¥5.4/天
   *（ETA 偏差 10 倍），近窗实际速率精确命中；真实数据上两者误差相当。
   * 返回 { burnPerDay, etaDays, etaAt, basis, samples, spanHours } 或 null。
   * 日均花费舍到分以后是 0（每天不到半分钱）就当近期没有花费：etaDays、etaAt 是 null，
   * 不拿没舍的速率算出天数——否则页面写「日均花费 ¥0.00」旁边又标「快用完」，各处说法对不上。
   */
  predictFromSnapshots(stationId, windowHours = 48) {
    const all = this.data[stationId] || [];
    if (all.length < 3) return null;
    const latest = all[all.length - 1];

    let est = this.burnRate(stationId, 3, 1, 5);
    if (!est) est = this.burnRate(stationId, 12, 2, 5);
    if (!est) {
      // 冷启动兜底：充值截断后的窗口回归
      const cutoff = Date.now() - windowHours * 3600 * 1000;
      let pts = all.filter((p) => p[0] >= cutoff);
      if (pts.length < 3) pts = all.slice(-50);
      let start = 0;
      for (let i = 1; i < pts.length; i++) {
        if (pts[i][1] > pts[i - 1][1] + TOPUP_EPSILON) start = i;
      }
      pts = pts.slice(start);
      if (pts.length < 3) return null;
      const spanMs = pts[pts.length - 1][0] - pts[0][0];
      if (spanMs < 10 * 60 * 1000) return null;
      const t0 = pts[0][0];
      let sx = 0, sy = 0, sxx = 0, sxy = 0;
      const n = pts.length;
      for (const [t, r] of pts) {
        const x = (t - t0) / 3600000;
        sx += x; sy += r; sxx += x * x; sxy += x * r;
      }
      const denom = n * sxx - sx * sx;
      if (Math.abs(denom) < 1e-9) return null;
      const slope = (n * sxy - sx * sy) / denom;
      est = { burnPerDay: slope < 0 ? -slope * 24 : 0, samples: n, spanHours: spanMs / 3600000 };
    }

    return forecastFrom(est, latest, SPEND_BASIS.fallback);
  }
}

// 日均花费 → 还能用几天：predict 的最后一步，抽出来给用户余额那一套共用（lib/user-balance.js）。
// est：{ burnPerDay, samples, spanHours }；latest：[t, 余额]。日均舍到分以后是 0 就当近期没有花费：etaDays、etaAt 是 null
export function forecastFrom(est, latest, basis = "") {
  const burnPerDay = est.burnPerDay;
  const shownBurn = Math.round(burnPerDay * 100) / 100;
  if (!(shownBurn > 0)) {
    return { burnPerDay: 0, etaDays: null, etaAt: null, basis, samples: est.samples, spanHours: Math.round(est.spanHours * 10) / 10 };
  }
  const etaDays = latest[1] / burnPerDay;
  return {
    burnPerDay: shownBurn,
    etaDays: Math.round(etaDays * 10) / 10,
    etaAt: new Date(latest[0] + etaDays * 86400000).toISOString(),
    basis,
    samples: est.samples,
    spanHours: Math.round(est.spanHours * 10) / 10,
  };
}
