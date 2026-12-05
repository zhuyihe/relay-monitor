import { previewGroupPricingUserAssignment } from "../../../../../server/group-pricing.js";
import { groupPricingRoute } from "../../handler.js";

export const POST = groupPricingRoute(previewGroupPricingUserAssignment);
