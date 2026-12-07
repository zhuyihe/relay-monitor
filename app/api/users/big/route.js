// 重点用户名单及管理。只读本地目录和已有统计。
import { selectOwnStation } from "../../../../server/stations.js";
import { withAuth, json } from "../../../../lib/api.js";
import { OWN_STATION_UNSET } from "../../../../lib/format.js";
import { userOpsOf } from "../../../../server/user-ops.js";
import { currentUserSelection, saveUserSelection } from "../../../../server/user-ops-selection.js";

const unset = () => json({ error: OWN_STATION_UNSET, code: "OWN_STATION_UNSET" }, 400);
const errors = {
  STATION_CHANGED: "自营站点已变更，请刷新后重试",
  INVALID_PARAMS: "包含无效的用户",
  DIRECTORY_NOT_READY: "用户目录尚未同步，请稍后再试",
  REVISION_CONFLICT: "重点用户名单已被其他页面更新，请刷新后重试",
};

export const GET = withAuth(async (request, rt) => {
  const { station: own, conflict } = selectOwnStation(rt);
  if (conflict) return json(conflict, 409);
  if (!own) return unset();
  return json(await currentUserSelection(rt, userOpsOf(rt).store, own.id, Date.now()));
});

export const PUT = withAuth(async (request, rt) => {
  const { station: own, conflict } = selectOwnStation(rt);
  if (conflict) return json(conflict, 409);
  if (!own) return unset();
  const { stationId, revision, mode, userIds } = await request.json().catch(() => null) ?? {};
  if (!["auto", "manual"].includes(mode) || !Number.isSafeInteger(revision) || revision < 0
    || (mode === "manual" && (!Array.isArray(userIds) || userIds.some((id) => !Number.isSafeInteger(id) || id <= 0)))) {
    return json({ error: "参数无效", code: "INVALID_PARAMS" }, 400);
  }
  if (stationId !== own.id) return json({ error: errors.STATION_CHANGED, code: "STATION_CHANGED" }, 409);
  const { store } = userOpsOf(rt);
  if (!store) return json({ error: "用户数据暂时读不到", code: "USER_DATA_UNAVAILABLE" }, 503);
  const ids = mode === "manual" ? [...new Set(userIds)].sort((a, b) => a - b) : [];
  const result = await saveUserSelection(rt, store, own, { revision, mode, userIds: ids });
  if (result.code) return json({ error: errors[result.code], code: result.code }, result.code === "INVALID_PARAMS" ? 400 : 409);
  return json(result);
});
