import { selectOwnStation } from "../../../../../server/stations.js";
import { withAuth, json } from "../../../../../lib/api.js";
import { createReconciliationModule, reconciliationErrorResponse } from "../../../../../server/reconciliation.js";

export const PUT = withAuth(async (request, rt, params) => {
  const { conflict } = selectOwnStation(rt);
  if (conflict) return json(conflict, 409);
  const body = await request.json().catch(() => ({}));
  try {
    let previewGuard = null;
    if (body.previewId && body.groupId) {
      try { previewGuard = rt.onboardingSource?.getPreviewGuard(body.previewId, body.groupId); }
      catch (error) { if (error.code !== "PREVIEW_REQUIRED") throw error; }
    }
    const rule = await (rt.reconciliation ||= createReconciliationModule(rt)).updateRule(params.id, body, { previewGuard });
    return json({ rule });
  }
  catch (error) {
    const failure = reconciliationErrorResponse(error);
    if (!failure) throw error;
    return json(failure.body, failure.status);
  }
});

export const DELETE = withAuth(async (_request, rt, params) => {
  try { return json({ ok: true, release: await (rt.reconciliation ||= createReconciliationModule(rt)).archiveRule(params.id) }); }
  catch (error) {
    const failure = reconciliationErrorResponse(error);
    if (!failure) throw error;
    return json(failure.body, failure.status);
  }
});
