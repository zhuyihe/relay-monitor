// POST /api/stations/:id/refresh（单站手动刷新）——对应 v1 server.js 同名路由
import { withAuth, json } from "../../../../../lib/api.js";
import { redact, selectOwnStation } from "../../../../../server/stations.js";
import { refreshStation } from "../../../../../server/refresh.js";

export const POST = withAuth(async (request, rt, params) => {
  const s = rt.store.get(params.id);
  if (!s) return json({ error: "找不到这个上游", code: "UPSTREAM_NOT_FOUND" }, 404);
  if (s.isOwn) {
    const { conflict } = selectOwnStation(rt);
    if (conflict) return json(conflict, 409);
  }
  const balance = await refreshStation(rt, s);
  return json({ balance, station: redact(rt, s) });
});
