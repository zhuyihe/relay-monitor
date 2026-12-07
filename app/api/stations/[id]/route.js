// PUT /api/stations/:id（编辑）+ DELETE /api/stations/:id（删除）——对应 v1 server.js 同名路由
import { withAuth, json } from "../../../../lib/api.js";
import { STATION_TYPES } from "../../../../lib/providers.js";
import { redact, stationWriteError } from "../../../../server/stations.js";
import { saveStationWithCatalogue } from "../../../../server/channel-onboarding.js";
import { refreshStation } from "../../../../server/refresh.js";
import { purgeStation } from "./purge.js";
import { forgetUpstreamSpend } from "../../../../server/upstream-spend.js";
import { sameEndpoint } from "../../../../lib/endpoint.js";
import { consumeTestedSub2Session } from "../../../../server/tested-sub2-sessions.js";

function invalidateOwnSource(rt, id) {
  rt._keyAgentIdentifyGeneration = (rt._keyAgentIdentifyGeneration || 0) + 1;
  rt._keyAgentIdentifyCache?.delete(id);
  rt._keyAgentIdentifyInflight?.delete(id);
  rt._keyAgentReachability?.delete(id);
  delete rt._modelsPage;
  delete rt._modelsSeries;
  rt.reconciliation?.invalidateSources?.();
}

async function updateStation(request, rt, params) {
  const b = (await request.json().catch(() => null)) || {};
  delete b.consumeLogOffPeriods; // 关着的时间段只由监控写，页面和接口都不能改（GAP 那几天的依据）
  const options = { expectedAuthVersion: b.expectedAuthVersion, expectedResourceVersion: b.expectedResourceVersion };
  if ("type" in b && !STATION_TYPES.some((t) => t.value === b.type))
    return json({ error: "请选上游类型", code: "UNSUPPORTED_UPSTREAM_TYPE" }, 400);
  // 保存时原地改的是同一个对象，比较地址要先把旧地址记下来（审核 #123 第二轮中-2）
  const previous = rt.store.get(params.id);
  if (!previous) return json({ error: "找不到这个上游", code: "UPSTREAM_NOT_FOUND" }, 404);
  const before = { ...previous };
  let s, cataloguePublished;
  try {
    consumeTestedSub2Session(rt, b, { type: b.type ?? before.type, baseUrl: b.baseUrl ?? before.baseUrl, stationId: params.id });
    ({ station: s, cataloguePublished } = await saveStationWithCatalogue(rt, b, before, options));
  } catch (error) {
    const { body, status } = stationWriteError(error);
    return json(body, status);
  }
  if (!s) return json({ error: "找不到这个上游", code: "UPSTREAM_NOT_FOUND" }, 404);
  if (before.baseUrl !== s.baseUrl || before.type !== s.type || before.authVersion !== s.authVersion) {
    rt._upstreamPricing?.invalidate?.(params.id);
  }
  rt._ownAuditCache?.clear();
  if (s.isOwn && (before.archivedAt !== s.archivedAt || before.accessToken !== s.accessToken || before.userId !== s.userId
    || before.keyAgentUrl !== s.keyAgentUrl || before.keyAgentSecret !== s.keyAgentSecret)) {
    invalidateOwnSource(rt, s.id);
  }
  // 上游换了地址：旧站的每天花费不是新站的，清掉重读
  if (!before.isOwn && !s.isOwn && !sameEndpoint(before.baseUrl, s.baseUrl)) await forgetUpstreamSpend(rt, s.id);
  rt._ownCache?.clear();
  if (!cataloguePublished) delete rt._ownChannelsCache;
  delete rt._ownUsersCache;
  if (!s.isOwn || cataloguePublished) refreshStation(rt, s).catch(() => {});
  // 系统自己试读一次（身份、完整账单、时区），不让人去点「测试读取」
  rt.autoVerify?.verifySoon(s);
  return json({ station: redact(rt, s) });
}

export const PUT = withAuth(updateStation);

export const DELETE = withAuth(async (request, rt, params) => {
  const search = new URL(request.url).searchParams;
  const purge = search.get("purge") === "true";
  const body = await request.json().catch(() => ({}));
  if (purge && body?.confirm !== "DELETE")
    return json({ error: "彻底删除资源及历史需要确认" }, 400);

  if (purge) {
    const result = await purgeStation(rt, params.id);
    if (result.ok) {
      rt._upstreamPricing?.invalidate?.(params.id);
      rt._ownCache?.clear();
      rt._ownAuditCache?.clear();
      delete rt._ownChannelsCache;
      delete rt._ownUsersCache;
    }
    return json({ ok: result.ok, purged: result.ok, alreadyPurged: result.alreadyPurged });
  }

  const station = await rt.store.archive(params.id);
  const ok = !!station;
  if (station?.isOwn) invalidateOwnSource(rt, station.id);
  rt._ownCache?.clear();
  rt._ownAuditCache?.clear();
  delete rt._ownChannelsCache;
  delete rt._ownUsersCache;
  return json({ ok, archived: ok, station: station ? redact(rt, station) : null });
});
