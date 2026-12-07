export type ArchivedOwnStationSummary = {
  id: string;
  name?: string;
  baseUrl?: string;
  archivedAt?: string | null;
};

export type OwnStationState =
  | { status: "active"; station: any }
  | { status: "archived"; stations: any[] }
  | { status: "conflict"; stations: any[] }
  | { status: "empty" };

export function classifyOwnStations(stations: any[]): OwnStationState {
  const list = Array.isArray(stations) ? stations : [];
  // 先按全部在用自营站点判双活冲突，与服务端 selectOwnStation 保持一致
  const active = list.filter((s) => s?.isOwn && !s.archivedAt && s.monitorEnabled !== false);
  if (active.length > 1) return { status: "conflict", stations: active };
  if (active.length === 1 && active[0].type === "newapi") return { status: "active", station: active[0] };
  const archived = list.filter((s) => s?.isOwn && s.type === "newapi" && !!s.archivedAt);
  if (archived.length > 0) return { status: "archived", stations: archived };
  return { status: "empty" };
}

export async function fetchOwnStationState(
  readJson: (path: string) => Promise<any>,
): Promise<{ state: OwnStationState; stations: any[] }> {
  const res = await readJson("/api/stations?includeArchived=true&includeUnmonitored=true");
  const stations = Array.isArray(res?.stations) ? res.stations : Array.isArray(res) ? res : [];
  return { state: classifyOwnStations(stations), stations };
}

export function ownStationRestoreLabel(station: any, includeHost = false): string {
  const name = String(station?.name || "").trim() || "自营站点";
  if (!includeHost) return name;
  const raw = String(station?.baseUrl || "").trim();
  if (!raw) return name;
  try {
    const parsed = new URL(raw);
    const path = parsed.pathname.replace(/\/+$/, "");
    const location = path ? `${parsed.host}${path}` : parsed.host;
    return location ? `${name} · ${location}` : name;
  } catch {
    return name;
  }
}

export function formatOwnStationError(source: any): string | null {
  const code = source?.code;
  const details = source?.payload || source || {};
  if (code === "OWN_ACCOUNT_MISMATCH" && details.expectedAccountId && details.actualAccountId) {
    return `原管理员 ID ${details.expectedAccountId}，当前令牌管理员 ID ${details.actualAccountId}`;
  }
  if (typeof details.scope === "string" && details.scope) {
    return `缺少权限：${details.scope}`;
  }
  return null;
}
