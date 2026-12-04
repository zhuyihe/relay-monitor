import { rollbackGroupPricing } from "../../../../server/group-pricing.js";
import { groupPricingRoute } from "../handler.js";

export const POST = groupPricingRoute(rollbackGroupPricing);
