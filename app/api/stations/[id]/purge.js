import { forgetOwnLog } from "../../../../server/own-log-store.js";
import { forgetUserOps } from "../../../../server/user-ops.js";
import { forgetUpstreamSpend } from "../../../../server/upstream-spend.js";
import { forgetGroupPricing } from "../../../../server/group-pricing-store.js";

// 历史必须先物理清除再移除资源文档。清除失败时资源仍在，管理员可以安全重试。
export async function purgeStation(rt, stationId) {
  if (!rt.store.get(stationId)) return { ok: false, alreadyPurged: false };
  const purging = (rt._purgingStations ||= new Map());
  purging.set(stationId, (purging.get(stationId) ?? 0) + 1);
  try {
    await rt.history.purge(stationId);
    await forgetOwnLog(rt, stationId); // 整站日志的进度和桶（应付成本 V1）
    await forgetUserOps(rt, stationId); // 用户运营的快照、用量、进度、提醒状态
    await forgetUpstreamSpend(rt, stationId); // 上游每天花费和读取状态
    await forgetGroupPricing(rt, stationId);
    return { ok: await rt.store.remove(stationId), alreadyPurged: false };
  } finally {
    const remaining = purging.get(stationId) - 1;
    if (remaining) purging.set(stationId, remaining);
    else purging.delete(stationId);
  }
}
