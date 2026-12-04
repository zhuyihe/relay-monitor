// 合并重复上游时，对账仓库那几张表（rules、channel_monitor_links）和合并日志的改动。
// 每个函数都吃一个已经开着事务的连接：合并时它就是 Store 写上游文档的那个连接（db/store.js 的 mergeUpstreams），
// 上游文档、绑定、关联、日志三边一起提交或一起回滚；回滚（db/k-unmerge.js）自己开事务照日志改回。
import { refreshSegmentKeysSql } from "./segment-keys.js";
import { randomUUID } from "node:crypto";

export const MERGE_LOG_KIND = Object.freeze({
  STATION_RETAINED: "station_retained",
  STATION_MERGED: "station_merged",
  RULE: "rule",
  SEGMENT_KEY: "segment_key",
  KEY_ISSUE: "key_issue",
  LINK_MOVED: "link_moved",
  LINK_DROPPED: "link_dropped",
});

export const mergeError = (code, message) => Object.assign(new Error(message), { code });
export const MERGE_UNDO_DEPENDENCY = "这次合并涉及的上游还有后续合并，请先退回后续合并";
async function refreshSegmentKeys(conn, ruleId) {
  for (const { sql, params } of refreshSegmentKeysSql(ruleId)) await conn.query(sql, params);
}

const STALE = "UPSTREAM_MERGE_STALE";
const CONFLICT = "UPSTREAM_MERGE_CONFLICT";

export const newMergeId = () => `mg_${randomUUID().replaceAll("-", "").slice(0, 24)}`;

// 合并前对账仓库那一侧的样子（给 planUpstreamMerges 用）：rules 带它现在占着的键，links 只要三个主键列
export async function readMergeBasis(executor) {
  const [rules] = await executor.query("SELECT id, upstream_station_id, token_id, token_name, enabled, active_token_key, archived_at FROM reconciliation_rules");
  const [links] = await executor.query("SELECT own_station_id, channel_id, station_id FROM channel_monitor_links");
  return {
    rules: rules.map((row) => ({ id: row.id, upstreamStationId: row.upstream_station_id, tokenId: Number(row.token_id), tokenName: row.token_name, enabled: !!row.enabled,
      activeKey: row.active_token_key || null })),
    links: links.map((row) => ({ ownStationId: row.own_station_id, channelId: Number(row.channel_id), stationId: row.station_id })),
  };
}

const logRow = (mergeId, nowMs, group, mergedId, kind, detail) =>
  [mergeId, nowMs, group.retained.id, mergedId, kind, JSON.stringify(detail)];

async function writeLog(conn, rows) {
  if (!rows.length) return;
  await conn.query("INSERT INTO upstream_merge_log (merge_id, merged_at_ms, retained_id, merged_id, kind, detail) VALUES ?", [rows]);
}

// 在 Store 的事务里改绑定、关联、写日志。planned 是合并前算出的这一组（lib/upstream-merge.js planUpstreamMerges 的一组）；
// 这里先锁住要改的行，再核对和算计划时一样，不一样就整个回滚（请用户重新看一遍）。
export async function applyMergeRows(conn, group, { mergeId, nowMs, oldRetainedAliases }) {
  const mergedIds = group.merged.map((station) => station.id);
  const retainedId = group.retained.id;
  const added = group.costAliasesAfter.filter((alias) => !oldRetainedAliases.includes(alias));
  const logs = [
    logRow(mergeId, nowMs, group, null, MERGE_LOG_KIND.STATION_RETAINED,
      { id: retainedId, name: group.retained.name, costAliasesBefore: oldRetainedAliases, costAliasesAdded: added }),
    ...group.merged.map((station) => logRow(mergeId, nowMs, group, station.id, MERGE_LOG_KIND.STATION_MERGED, { id: station.id, name: station.name })),
  ];

  const [locked] = await conn.query(
    `SELECT id, upstream_station_id, token_id, enabled, active_token_key, canonical_key, archived_at, key_issue_detail
     FROM reconciliation_rules FORCE INDEX (PRIMARY) WHERE upstream_station_id IN (?)
       OR JSON_UNQUOTE(JSON_EXTRACT(key_issue_detail, '$.upstreamStationId')) IN (?)
       OR JSON_CONTAINS_PATH(key_issue_detail, 'one', '$.moves') ORDER BY id FOR UPDATE`,
    [[retainedId, ...mergedIds], mergedIds]);
  const occupied = new Set();
  for (const rule of locked.filter((item) => item.enabled && !item.archived_at
    && (item.upstream_station_id === retainedId || mergedIds.includes(item.upstream_station_id)))) {
    const tokenId = String(rule.token_id);
    if (occupied.has(tokenId)) throw mergeError(CONFLICT, "有一把 Key 在留下的上游里已经有一条绑定在用");
    occupied.add(tokenId);
  }
  const rules = locked.filter((rule) => mergedIds.includes(rule.upstream_station_id));
  if (JSON.stringify(rules.map((rule) => rule.id).sort()) !== JSON.stringify([...group.ruleIds].sort())) {
    throw mergeError(STALE, "合并之前绑定又变了，请重新看一遍清单");
  }
  for (const rule of rules) {
    const fallbackKey = `${rule.upstream_station_id}:${rule.token_id}`;
    const nextKey = rule.active_token_key && !rule.canonical_key && rule.active_token_key === fallbackKey ? `${retainedId}:${rule.token_id}` : rule.active_token_key;
    try {
      // updated_at = updated_at：不让这次改动把绑定顶到「最近改过」的最前面（列表按它排序）
      await conn.query("UPDATE reconciliation_rules SET upstream_station_id = ?, active_token_key = ?, updated_at = updated_at WHERE id = ?", [retainedId, nextKey, rule.id]);
    } catch (err) {
      if (err?.code === "ER_DUP_ENTRY") throw mergeError(CONFLICT, "有一把 Key 在留下的上游里已经有一条绑定在用");
      throw err;
    }
    logs.push(logRow(mergeId, nowMs, group, rule.upstream_station_id, MERGE_LOG_KIND.RULE,
      { id: rule.id, upstreamStationId: rule.upstream_station_id, activeTokenKey: rule.active_token_key, newActiveTokenKey: nextKey, segmentKeys: [] }));
  }

  // 一段的 Key 归属可能与它所在的规则不同，按 Key 自己的上游查。
  const [keyRows] = await conn.query(
    "SELECT segment_id, upstream_station_id, token_id, active_token_key FROM reconciliation_segment_keys WHERE upstream_station_id IN (?) ORDER BY segment_id, token_id FOR UPDATE", [mergedIds]);
  for (const key of keyRows) {
    const from = key.upstream_station_id;
    const activeAfter = key.active_token_key === `${from}:${key.token_id}` ? `${retainedId}:${key.token_id}` : key.active_token_key;
    try {
      await conn.query("UPDATE reconciliation_segment_keys SET upstream_station_id = ?, active_token_key = ? WHERE segment_id = ? AND token_id = ? AND upstream_station_id = ?",
        [retainedId, activeAfter, key.segment_id, key.token_id, from]);
    } catch (err) {
      if (err?.code === "ER_DUP_ENTRY") throw mergeError(CONFLICT, "合并后分段里有重复的 Key");
      throw err;
    }
    logs.push(logRow(mergeId, nowMs, group, from, MERGE_LOG_KIND.SEGMENT_KEY,
      { segmentId: key.segment_id, tokenId: Number(key.token_id), activeBefore: key.active_token_key, activeAfter }));
  }

  for (const row of locked.filter((rule) => rule.key_issue_detail != null)) {
    const before = typeof row.key_issue_detail === "string" ? JSON.parse(row.key_issue_detail) : row.key_issue_detail;
    const after = { ...before };
    if (mergedIds.includes(before.upstreamStationId)) after.upstreamStationId = retainedId;
    if (before.moves) after.moves = before.moves.map(([channel, station, token]) => [channel, mergedIds.includes(station) ? retainedId : station, token]);
    if (JSON.stringify(after) === JSON.stringify(before)) continue;
    await conn.query("UPDATE reconciliation_rules SET key_issue_detail = ?, updated_at = updated_at WHERE id = ?", [JSON.stringify(after), row.id]);
    logs.push(logRow(mergeId, nowMs, group, null, MERGE_LOG_KIND.KEY_ISSUE, { id: row.id, before, after }));
  }

  const [links] = await conn.query(
    "SELECT own_station_id, channel_id, station_id, channel_revision, confirmed_at_ms FROM channel_monitor_links WHERE station_id IN (?) ORDER BY own_station_id, channel_id, station_id FOR UPDATE",
    [[retainedId, ...mergedIds]]);
  const present = new Set(links.filter((link) => link.station_id === retainedId).map((link) => `${link.own_station_id}:${link.channel_id}`));
  const movingLinks = links.filter((link) => link.station_id !== retainedId);
  if (movingLinks.length !== group.linkCount) throw mergeError(STALE, "合并之前关联又变了，请重新看一遍清单");
  for (const link of movingLinks) {
    const id = `${link.own_station_id}:${link.channel_id}`;
    const key = [link.own_station_id, link.channel_id, link.station_id];
    if (present.has(id)) {
      await conn.query("DELETE FROM channel_monitor_links WHERE own_station_id = ? AND channel_id = ? AND station_id = ?", key);
      logs.push(logRow(mergeId, nowMs, group, link.station_id, MERGE_LOG_KIND.LINK_DROPPED,
        { ownStationId: link.own_station_id, channelId: Number(link.channel_id), stationId: link.station_id,
          channelRevision: link.channel_revision, confirmedAtMs: Number(link.confirmed_at_ms) }));
    } else {
      await conn.query("UPDATE channel_monitor_links SET station_id = ? WHERE own_station_id = ? AND channel_id = ? AND station_id = ?", [retainedId, ...key]);
      present.add(id);
      logs.push(logRow(mergeId, nowMs, group, link.station_id, MERGE_LOG_KIND.LINK_MOVED,
        { ownStationId: link.own_station_id, channelId: Number(link.channel_id), from: link.station_id }));
    }
  }
  await writeLog(conn, logs);
  return { rules: rules.length, linksMoved: logs.filter((row) => row[4] === MERGE_LOG_KIND.LINK_MOVED).length,
    linksDropped: logs.filter((row) => row[4] === MERGE_LOG_KIND.LINK_DROPPED).length };
}

// ---- 回滚 ----------------------------------------------------------------------

// 合并，按日志写入顺序从新到旧（相同时间也能按合并顺序退回）。
// 默认只列还没改回的；includeUndone 连改回过的一起列（页面上的合并记录要写「已退回」）
export async function listMerges(executor, { mergeId = null, includeUndone = false } = {}) {
  if (mergeId !== null && (typeof mergeId !== "string" || !mergeId)) throw mergeError("UPSTREAM_MERGE_INVALID", "合并编号不对");
  const filters = [];
  if (!includeUndone) filters.push("undone_at_ms IS NULL");
  if (mergeId) filters.push("merge_id = ?");
  const [rows] = await executor.query(
    `SELECT id, merge_id, merged_at_ms, retained_id, merged_id, kind, detail, undone_at_ms FROM upstream_merge_log
     ${filters.length ? `WHERE ${filters.join(" AND ")}` : ""} ORDER BY id`, mergeId ? [mergeId] : []);
  const merges = new Map();
  for (const row of rows) {
    if (!merges.has(row.merge_id)) {
      merges.set(row.merge_id, { mergeId: row.merge_id, mergedAtMs: Number(row.merged_at_ms), undoneAtMs: row.undone_at_ms == null ? null : Number(row.undone_at_ms),
        retainedId: row.retained_id, mergedIds: [], rows: [] });
    }
    const merge = merges.get(row.merge_id);
    const detail = typeof row.detail === "string" ? JSON.parse(row.detail) : row.detail;
    merge.rows.push({ id: Number(row.id), kind: row.kind, mergedId: row.merged_id, detail });
    if (row.kind === MERGE_LOG_KIND.STATION_MERGED) merge.mergedIds.push(row.merged_id);
  }
  return [...merges.values()].reverse();
}

// 退回时留下那个的别名：只去掉合并加进去的，合并以后用户自己在留下的上游上加的留着（老日志没有记加了哪些，就改回合并前的）
export function aliasesAfterUndo(current, detail) {
  if (!Array.isArray(detail.costAliasesAdded) || !Array.isArray(current)) return detail.costAliasesBefore;
  return current.filter((alias) => !detail.costAliasesAdded.includes(alias));
}

// 一共合过几次（含已退回的）：上游列表「⋯」里有没有「合并记录」那一项只看这个
export async function countMerges(executor) {
  const [[row]] = await executor.query("SELECT COUNT(DISTINCT merge_id) AS n FROM upstream_merge_log");
  return Number(row.n);
}

// 一次合并要改回的事，每条一句话（先列出来给人看）
export function describeUndo(merge) {
  const lines = [`合并 ${merge.mergeId}：把 ${merge.mergedIds.join("、")} 并进了 ${merge.retainedId}`];
  for (const row of merge.rows) {
    if (row.kind === MERGE_LOG_KIND.STATION_MERGED) lines.push(`  - 上游 ${row.mergedId}：去掉「已合并」标记，重新出现在列表里、重新轮询`);
    else if (row.kind === MERGE_LOG_KIND.STATION_RETAINED) lines.push(`  - 上游 ${row.detail.id}：成本匹配地址改回合并前的 ${row.detail.costAliasesBefore.length} 个`);
    else if (row.kind === MERGE_LOG_KIND.RULE) lines.push(`  - 绑定 ${row.detail.id}：上游改回 ${row.detail.upstreamStationId}`);
    else if (row.kind === MERGE_LOG_KIND.LINK_MOVED) lines.push(`  - 渠道 ${row.detail.channelId} 的看余额关联：改回 ${row.detail.from}`);
    else if (row.kind === MERGE_LOG_KIND.LINK_DROPPED) lines.push(`  - 渠道 ${row.detail.channelId} 的看余额关联：重新加回 ${row.detail.stationId}`);
  }
  return lines;
}

// 退回前先看留下的和被合掉的上游还在不在：删了就退回不了（退回会把绑定指回一个不存在的上游，留下孤儿绑定）。服务里退回和脚本退回共用这一道
export async function assertUndoable(conn, merge) {
  const ids = [merge.retainedId, ...merge.mergedIds];
  const [rows] = await conn.query(`SELECT id, NULLIF(JSON_UNQUOTE(JSON_EXTRACT(doc, '$.mergedInto')), 'null') AS merged_into
    FROM stations WHERE id IN (?) FOR UPDATE`, [ids]);
  const present = new Set(rows.map((row) => row.id));
  const nameOf = (id) => merge.rows.find((row) => row.detail?.id === id)?.detail.name ?? id;
  const gone = ids.find((id) => !present.has(id));
  if (gone) throw mergeError("UPSTREAM_MERGE_BLOCKED", `「${nameOf(gone)}」已经删了，退回不了`);
  const [later] = await conn.query(`SELECT id FROM upstream_merge_log
    WHERE id > ? AND merge_id <> ? AND undone_at_ms IS NULL AND kind IN (?)
      AND (retained_id IN (?) OR merged_id IN (?)) LIMIT 1 FOR UPDATE`,
    [merge.rows[0].id, merge.mergeId, [MERGE_LOG_KIND.STATION_RETAINED, MERGE_LOG_KIND.STATION_MERGED], ids, ids]);
  if (rows.find((row) => row.id === merge.retainedId).merged_into != null || later.length) {
    throw mergeError("UPSTREAM_MERGE_BLOCKED", MERGE_UNDO_DEPENDENCY);
  }
}

// 一次合并照日志改回。调用的人先开事务（apply 时才改）。上游文档只改合并时碰过的两个字段，别的（包括加密的登录信息）原样不动。
// stations: false 时不碰上游文档（服务在跑时由 Store 在同一个事务里改文档，db/store.js 的 unmergeUpstreams）；脚本离线跑，直接改文档
export async function undoMergeRows(conn, merge, { nowMs, stations = true }) {
  await assertUndoable(conn, merge);
  for (const row of merge.rows) {
    if (row.kind === MERGE_LOG_KIND.STATION_MERGED || row.kind === MERGE_LOG_KIND.STATION_RETAINED) {
      if (!stations) continue;
    }
    if (row.kind === MERGE_LOG_KIND.STATION_MERGED) {
      await conn.query("UPDATE stations SET doc = JSON_REMOVE(JSON_REMOVE(doc, '$.mergedInto'), '$.mergedAt') WHERE id = ?", [row.mergedId]);
    } else if (row.kind === MERGE_LOG_KIND.STATION_RETAINED) {
      const [[found]] = await conn.query("SELECT JSON_EXTRACT(doc, '$.costAliases') AS aliases FROM stations WHERE id = ?", [row.detail.id]);
      const current = found ? (typeof found.aliases === "string" ? JSON.parse(found.aliases) : found.aliases) : null;
      await conn.query("UPDATE stations SET doc = JSON_SET(doc, '$.costAliases', CAST(? AS JSON)) WHERE id = ?",
        [JSON.stringify(aliasesAfterUndo(current, row.detail)), row.detail.id]);
    } else if (row.kind === MERGE_LOG_KIND.RULE) {
      // 之后这条绑定又改过上游（比如用户改了绑定）就不动它：只改回还指着留下的那个的
      // 键只在还等于合并时写进去的那个值时才改回：合并以后这条绑定停用了、换了 Key，它的键已经不是那个值，不能被写回旧键
      const guarded = row.detail.newActiveTokenKey !== undefined;
      const [reverted] = await conn.query(`UPDATE reconciliation_rules SET upstream_station_id = ?, active_token_key = ${guarded ? "IF(active_token_key <=> ?, ?, active_token_key)" : "?"}, updated_at = updated_at WHERE id = ? AND upstream_station_id = ?`,
        [row.detail.upstreamStationId, ...(guarded ? [row.detail.newActiveTokenKey, row.detail.activeTokenKey] : [row.detail.activeTokenKey]), row.detail.id, merge.retainedId]);
      if (Array.isArray(row.detail.segmentKeys)) {
        // 合并时换了哪些 Key 行、换之前是什么，日志里都有：逐行改回去（绑定自己没被改回去，比如合并以后用户又改了绑定，就都不动）。
        // 行只在还指着留下的那个时才改回；active_token_key 只在还等于合并时写进去的那个值时才改回，合并以后停用了、换了 Key 的不能被写回旧值
        if (reverted.affectedRows) for (const moved of row.detail.segmentKeys) {
          await conn.query(`UPDATE reconciliation_segment_keys SET upstream_station_id = ?, active_token_key = IF(active_token_key <=> ?, ?, active_token_key)
            WHERE segment_id = ? AND token_id = ? AND upstream_station_id = ?`,
          [row.detail.upstreamStationId, moved.activeAfter, moved.activeBefore, moved.segmentId, moved.tokenId, merge.retainedId]);
        }
      } else {
        // 老日志（这个改动以前的合并）没记 Key 行：那时只有 initial 行，跟着 rules 重新对一遍
        await refreshSegmentKeys(conn, row.detail.id);
      }
    } else if (row.kind === MERGE_LOG_KIND.SEGMENT_KEY) {
      const { segmentId, tokenId, activeBefore, activeAfter } = row.detail;
      await conn.query(`UPDATE reconciliation_segment_keys SET upstream_station_id = ?, active_token_key = IF(active_token_key <=> ?, ?, active_token_key)
        WHERE segment_id = ? AND token_id = ? AND upstream_station_id = ?`,
        [row.mergedId, activeAfter, activeBefore, segmentId, tokenId, merge.retainedId]);
    } else if (row.kind === MERGE_LOG_KIND.KEY_ISSUE) {
      const { id, before, after } = row.detail;
      await conn.query("UPDATE reconciliation_rules SET key_issue_detail = ?, updated_at = updated_at WHERE id = ? AND key_issue_detail = CAST(? AS JSON)",
        [JSON.stringify(before), id, JSON.stringify(after)]);
    } else if (row.kind === MERGE_LOG_KIND.LINK_MOVED) {
      await conn.query("UPDATE channel_monitor_links SET station_id = ? WHERE own_station_id = ? AND channel_id = ? AND station_id = ?",
        [row.detail.from, row.detail.ownStationId, row.detail.channelId, merge.retainedId]);
    } else if (row.kind === MERGE_LOG_KIND.LINK_DROPPED) {
      await conn.query("INSERT IGNORE INTO channel_monitor_links (own_station_id, channel_id, station_id, channel_revision, confirmed_at_ms) VALUES (?, ?, ?, ?, ?)",
        [row.detail.ownStationId, row.detail.channelId, row.detail.stationId, row.detail.channelRevision, row.detail.confirmedAtMs]);
    }
  }
  await conn.query("UPDATE upstream_merge_log SET undone_at_ms = ? WHERE merge_id = ? AND undone_at_ms IS NULL", [nowMs, merge.mergeId]);
}
