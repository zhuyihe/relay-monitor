// 建表 + v1 数据一次性迁移（stations.json / history.json / secret.key → MySQL）。
// 幂等：仅当库里还没有数据时才导入，绝不覆盖已有数据。
// 用法：npm run db:migrate。Docker 启动时同样执行本脚本。
import { pathToFileURL } from "node:url";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getPool, ensureSchema } from "./pool.js";
import { errorLogLine } from "../lib/log.js";

async function optionalFile(dir, name) {
  try {
    return await readFile(join(dir, name), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function parseLegacyJson(text, name) {
  try { return JSON.parse(text); }
  catch { throw new Error(`${name} 不是有效的 JSON`); }
}

export async function importV1IfEmpty(pool) {
  // 显式配置才导入：避免误把构建产物同目录下的任何 data/ 当迁移源，
  // 也让 Next 构建追踪不会把真实凭证目录拷进 standalone 产物
  const dir = process.env.V1_DATA_DIR;
  if (!dir) return { imported: false, reason: "未配置 V1_DATA_DIR，跳过 v1 导入" };
  const [[{ occupied }]] = await pool.query(`SELECT EXISTS (SELECT 1 FROM stations)
    OR EXISTS (SELECT 1 FROM meta WHERE k NOT IN ('reconciliation_ledger_backfill_v1', 'channel_health_monitored_v1'))
    OR EXISTS (SELECT 1 FROM history_points) AS occupied`);
  if (occupied) return { imported: false, reason: "库中已有数据" };

  const source = await optionalFile(dir, "stations.json");
  if (source === null) return { imported: false, reason: `未找到 v1 数据（${dir}/stations.json），跳过导入` };
  const v1 = parseLegacyJson(source, "stations.json");
  if (!v1 || typeof v1 !== "object" || Array.isArray(v1) || (v1.stations != null && !Array.isArray(v1.stations))) {
    throw new Error("stations.json 格式不对");
  }
  const secret = (await optionalFile(dir, "secret.key"))?.trim();
  const historySource = await optionalFile(dir, "history.json");
  const history = historySource === null ? {} : parseLegacyJson(historySource, "history.json");
  if (!history || typeof history !== "object" || Array.isArray(history)) throw new Error("history.json 格式不对");

  const conn = await pool.getConnection();
  const result = { imported: true, stations: 0, points: 0, secret: false };
  try {
    await conn.beginTransaction();
    // 站点文档原样入库
    const stations = v1.stations ?? [];
    if (stations.length) {
      await conn.query("INSERT INTO stations (id, pos, doc) VALUES ?", [
        stations.map((s, i) => [s.id, i, JSON.stringify(s)]),
      ]);
      result.stations = stations.length;
    }
    const metas = [["v1_imported", "true"]];
    if (v1.settings) metas.push(["settings", JSON.stringify(v1.settings)]);
    if (v1.auth) metas.push(["auth", JSON.stringify(v1.auth)]);
    if (v1.notifications) metas.push(["notifications", JSON.stringify(v1.notifications)]);
    // 会话密钥沿用 v1（已有登录态不失效）
    if (secret) { metas.push(["session_secret", JSON.stringify(secret)]); result.secret = true; }
    await conn.query("INSERT INTO meta (k, v) VALUES ?", [metas]);

    let rows = [];
    const insert = "INSERT INTO history_points (station_id, t, remaining, used) VALUES ? ON DUPLICATE KEY UPDATE t = history_points.t";
    for (const [stationId, points] of Object.entries(history)) {
      if (!Array.isArray(points)) throw new Error("history.json 中的站点历史不是数组");
      for (const point of points) {
        if (!Array.isArray(point) || !Number.isSafeInteger(point[0]) || !Number.isFinite(point[1]) || !Number.isFinite(point[2] ?? 0)) {
          throw new Error("history.json 中的快照格式不对");
        }
        rows.push([stationId, point[0], point[1], point[2] ?? 0]);
        if (rows.length === 5000) {
          await conn.query(insert, [rows]);
          rows = [];
        }
      }
    }
    if (rows.length) await conn.query(insert, [rows]);
    const [[{ n }]] = await conn.query("SELECT COUNT(*) AS n FROM history_points");
    result.points = Number(n);
    await conn.commit();
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
  return result;
}

// 独立运行：node db/migrate.js
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { process.loadEnvFile(".env"); } catch {}
  try { process.loadEnvFile(".env.local"); } catch {}
  const pool = getPool();
  try {
    await ensureSchema(pool);
    const r = await importV1IfEmpty(pool);
    console.log(r.imported
      ? `导入完成：${r.stations} 个站点，${r.points} 个历史点${r.secret ? "，会话密钥已沿用" : ""}`
      : `未导入：${r.reason}`);
  } catch (error) {
    console.error("数据库初始化或 v1 导入失败", errorLogLine(error));
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
