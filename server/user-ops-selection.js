import { businessTimeZone } from "../lib/business-time.js";
import { dayGrid, weekReadyOf } from "../lib/user-ops-view.js";
import { ownStationOf } from "./user-ops.js";
import { DEFAULT_USER_SELECTION } from "./user-ops-store.js";

// 采集落库、名单保存、告警写入和删除共用写入顺序。源站读取、页面读取和外部投递不占用队列。
export function queueUserOpsWrite(rt, write) {
  const result = (rt._userOpsWrite || Promise.resolve()).then(write);
  rt._userOpsWrite = result.catch(() => {});
  return result;
}

export async function userDirectoryOf(rt, store, stationId) {
  if (rt._userOpsDirectory?.stationId === stationId) return rt._userOpsDirectory;
  const gen = rt._userOpsGen;
  const saved = await store?.getDirectory(stationId);
  const cached = rt._userOpsDirectory;
  if (saved && rt._userOpsGen === gen && ownStationOf(rt)?.id === stationId
    && (cached?.stationId !== stationId || (cached.at ?? 0) < saved.at)) {
    rt._userOpsDirectory = saved;
  }
  return rt._userOpsDirectory?.stationId === stationId ? rt._userOpsDirectory : saved;
}

export async function userSelectionOf(rt, store, stationId) {
  const value = await store?.getSelection(stationId) ?? DEFAULT_USER_SELECTION;
  const saved = rt._userOpsSelection;
  return saved?.stationId === stationId && saved.value.revision > value.revision ? saved.value : value;
}

export function resolveUserSelection(stationId, selection, directory, view, now) {
  const { mode, revision, userIds } = selection;
  const stats = view?.stationId === stationId ? view : null;
  const ready = mode === "manual" || !!stats && weekReadyOf(dayGrid(now, businessTimeZone()), stats.backfill, now);
  const byId = new Map((directory?.users || []).map((user) => [Number(user.id), user]));
  const big = [], inactiveSaved = [];
  const ids = mode === "manual" ? userIds : ready ? stats.autoBigIds : [];
  for (const id of ids) {
    const user = byId.get(id);
    const reason = !user ? "missing" : user.role >= 10 ? "admin" : user.status !== 1 ? "disabled" : null;
    if (!reason) big.push({ id, username: user.username });
    else if (mode === "manual") inactiveSaved.push({ id, username: user?.username ?? null, reason });
  }
  big.sort((a, b) => (stats?.users.get(b.id)?.dailyAvg || 0) - (stats?.users.get(a.id)?.dailyAvg || 0) || a.id - b.id);
  return { ready, stationId, mode, revision, userIds, big, inactiveSaved };
}

export async function currentUserSelection(rt, store, stationId, now, savedDirectory) {
  const selection = await userSelectionOf(rt, store, stationId);
  const directory = savedDirectory === undefined ? await userDirectoryOf(rt, store, stationId) : savedDirectory;
  const saved = rt._userOpsSelection;
  const current = saved?.stationId === stationId && saved.value.revision > selection.revision ? saved.value : selection;
  return resolveUserSelection(stationId, current, rt._userOpsDirectory?.stationId === stationId ? rt._userOpsDirectory : directory, rt._userOpsView, now);
}

export function applyUserSelection(view, selection) {
  const bigIds = selection.big.map(({ id }) => id);
  const assigned = new Set(bigIds);
  const users = new Map([...view.users].map(([id, user]) => [id, { ...user, big: assigned.has(id) }]));
  return { ...view, users, bigIds, bigMode: selection.mode, bigRevision: selection.revision };
}

export function saveUserSelection(rt, store, own, input, now = Date.now()) {
  const gen = rt._userOpsGen;
  const stationId = own.id;
  const sameStation = () => gen === rt._userOpsGen && ownStationOf(rt)?.id === stationId;
  return queueUserOpsWrite(rt, async () => {
    if (!sameStation()) return { code: "STATION_CHANGED" };
    const saved = await userDirectoryOf(rt, store, stationId);
    const selection = await store.saveSelection(stationId, input.revision, (previous) => {
      if (!sameStation()) return { code: "STATION_CHANGED" };
      const directory = rt._userOpsDirectory?.stationId === stationId ? rt._userOpsDirectory : saved;
      const { mode, userIds } = input;
      const previousIds = new Set(previous.userIds);
      const added = userIds.filter((id) => !previousIds.has(id));
      if (added.length) {
        if (!directory) return { code: "DIRECTORY_NOT_READY" };
        const known = new Set(directory.users.filter((user) => user.role < 10).map((user) => Number(user.id)));
        if (added.some((id) => !known.has(id))) return { code: "INVALID_PARAMS" };
      }
      const view = rt._userOpsView;
      const before = resolveUserSelection(stationId, previous, directory, view, now);
      const after = resolveUserSelection(stationId, { mode, userIds, revision: input.revision + 1 }, directory, view, now);
      const active = new Set(after.big.map(({ id }) => id));
      // 目录可能已更新，而上一轮告警仍记着这份视图中的用户。
      const oldIds = new Set([...before.big.map(({ id }) => id), ...previous.userIds, ...(view?.stationId === stationId ? view.bigIds : [])]);
      // 重启后自动名单尚未重算时，库里可能还有上一轮的提醒计时。
      const keepTimersFor = previous.mode === "auto" && mode === "manual" && !before.ready ? [...active] : null;
      return { mode, userIds, removed: [...oldIds].filter((id) => !active.has(id)), keepTimersFor };
    });
    if (selection.code || !sameStation()) return selection.code ? selection : { code: "STATION_CHANGED" };
    rt._userOpsSelection = { stationId, value: selection };
    const directory = rt._userOpsDirectory?.stationId === stationId ? rt._userOpsDirectory : saved;
    const view = rt._userOpsView;
    const result = resolveUserSelection(stationId, selection, directory, view, now);
    if (view?.stationId === stationId) rt._userOpsView = applyUserSelection(view, result);
    return result;
  });
}
