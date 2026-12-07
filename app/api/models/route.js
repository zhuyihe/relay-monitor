// GET /api/models —— 模型供需页（整页）：哪些模型缺货、每天少收多少、去哪找货。只在有人打开这一页时读自营站点，读完缓存 10 分钟（server/models-page.js）。
// 没设置自营站点是 400 OWN_STATION_UNSET（页面走设置引导）。
import { withAuth, json } from "../../../lib/api.js";
import { OWN_STATION_UNSET } from "../../../lib/format.js";
import { modelsPage } from "../../../server/models-page.js";
import { modelsModuleEnabled } from "../../../lib/features.js";

export const GET = withAuth(async (request, rt) => {
  // 模块隐藏中：当作没有这个接口
  if (!modelsModuleEnabled()) return json({ error: "not found" }, 404);
  const page = await modelsPage(rt, { refresh: request.method === "POST" });
  if (page.conflict) return json(page.conflict, 409);
  if (page.unset) return json({ error: OWN_STATION_UNSET, code: "OWN_STATION_UNSET" }, 400);
  return json(page);
});

export const POST = GET;
