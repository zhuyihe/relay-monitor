import { applyGroupPricing } from "../../../../server/group-pricing.js";
import { groupPricingRoute } from "../handler.js";

export const POST = groupPricingRoute(applyGroupPricing);
