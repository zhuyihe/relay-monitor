import { withAuth, json } from "../../../lib/api.js";
import { pricingInputError } from "../../../lib/group-pricing.js";
import { groupPricingErrorResponse } from "../../../server/group-pricing.js";

export function groupPricingRoute(handler) {
  return withAuth(async (request, rt, _params, payload) => {
    try {
      const input = request.method === "GET" ? Object.fromEntries(new URL(request.url).searchParams) : await request.json().catch(() => {
        throw pricingInputError("改价请求的格式不正确");
      });
      return json(await handler(rt, input, { actor: payload?.u || "admin" }));
    } catch (error) {
      const response = groupPricingErrorResponse(error);
      if (!response) throw error;
      return json(response.body, response.status);
    }
  });
}
