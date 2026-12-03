// 模型供需「高峰余量」要的输入：只读库里已经存好的计数（错误日志小时桶、整站消费日志小时桶）和 server/models-page.js 已经读到的数据，不新增对自营站点的读取。
// 读好以后交给 lib/models-headroom.js 的纯函数算；整页和抽屉共用这一份结果（跟着整页一起缓存 10 分钟）。
import { channelUpstreamMap, queryErrorSupply, queryRejectedUsers } from "./own-error-supply.js";
import { HEADROOM, buildHeadroom } from "../lib/models-headroom.js";
import { userOpsOf } from "./user-ops.js";
import { currentUserSelection, userDirectoryOf } from "./user-ops-selection.js";

const HOUR_MS = 3600000, DAY_MS = 86400000;

// 动作链接要去的地方只给公开地址：只要 http / https（别的协议，比如 javascript:，给 null）；去掉地址里的用户名密码（user:pass@）、查询串和 #；去掉末尾的斜杠。
// 令牌、Key 从来不进这里（只读站点配置里的 baseUrl 这一个字段）
export function publicBaseUrl(raw) {
  let url;
  try { url = new URL(String(raw ?? "").trim()); } catch { return null; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  url.username = ""; url.password = ""; url.search = ""; url.hash = "";
  return url.toString().replace(/\/+$/, "");
}

// ctx：{ own, now, tz, modelRows（数据看板按模型的小时行）, channels（自营渠道列表）, rules（这个自营站点现在在算的绑定）, upstreams（Map，见 models-page.js）, weekUsd（Map）, small（Set）}
// 返回基于已读数据的用户标记投影，错误日志和模型供需数据随模型页缓存。
export async function readHeadroom(rt, ctx) {
  const errors = rt._ownErrorStore, consume = rt._ownLogStore;
  if (!rt.pool || !errors || !consume) return null;
  const { own, now, tz } = ctx;
  try {
    const settings = rt.store?.settings || {};
    const channelUpstream = channelUpstreamMap(ctx.rules, own.id);
    const [supply, rejectedUsers, errorCursor, consumeCursor, latest] = await Promise.all([
      queryErrorSupply({ errors, consume, stationId: own.id, fromMs: now - HEADROOM.WINDOW_DAYS * DAY_MS, toMs: now, channelUpstream, tz, retry: rt.reconciliation?.ownRetrySettings?.(own) ?? null, maxRows: HEADROOM.MAX_BUCKET_ROWS }),
      queryRejectedUsers({ errors, stationId: own.id, fromMs: now - 24 * HOUR_MS, toMs: now }),
      errors.getCursor(own.id), consume.getCursor(own.id), errors.latestSlot(own.id),
    ]);
    const channels = ctx.channels.map((channel) => {
      const info = channelUpstream.get(Number(channel.id));
      return { channelId: Number(channel.id), name: channel.name, state: ({ 1: "on", 3: "auto" })[channel.status] || "off", models: channel.models || [], upstreamId: info?.upstreamStationId != null ? String(info.upstreamStationId) : null, ruleId: info?.ruleId ?? null };
    });
    const result = buildHeadroom({
      now, tz,
      errorLog: { switchOn: settings.ownErrorLog !== false, cursor: errorCursor, hasRecords: latest != null },
      consume: { on: settings.expectedCost === true && !!consumeCursor, cursor: consumeCursor },
      modelHours: ctx.modelRows.map((row) => ({ model: row.key, t: row.t, requests: row.requests || 0, cost: row.cost || 0 })),
      cells: supply.cells, byModelHour: supply.byModelHour, rejectedUsers, channels, upstreams: ctx.upstreams, weekUsd: ctx.weekUsd, small: ctx.small, outModels: ctx.outModels,
    });
    // 动作链接要去的地方：公开地址，不给令牌和账号
    const links = { own: publicBaseUrl(own.baseUrl), upstreams: {} };
    for (const card of result.page.upstreams) {
      if (card.upstreamId == null) continue;
      const up = ctx.upstreams.get(card.upstreamId), baseUrl = publicBaseUrl(up?.baseUrl);
      links.upstreams[card.upstreamId] = baseUrl ? { baseUrl, type: String(up.type) } : null;
    }
    let cached;
    return async (at) => {
      const { store } = userOpsOf(rt);
      const directory = await userDirectoryOf(rt, store, own.id);
      const selection = await currentUserSelection(rt, store, own.id, at, directory);
      const key = `${directory?.at ?? 0}|${selection.revision}|${selection.big.map(({ id }) => id).join(",")}`;
      if (cached?.key === key) return cached.value;
      const ids = new Set(selection.big.map(({ id }) => id));
      const users = new Map((directory?.users || []).map((user) => [Number(user.id), { name: user.username, key: ids.has(Number(user.id)) }]));
      const value = result.withUsers(users);
      value.page.links = links;
      cached = { key, value };
      return value;
    };
  } catch (error) {
    console.debug("models-headroom", error?.code || error?.message || "failed"); // TOO_MANY_BUCKETS：桶太多这次不算
    return null;
  }
}
