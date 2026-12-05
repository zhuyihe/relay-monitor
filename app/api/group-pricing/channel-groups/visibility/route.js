import { updateGroupPricingChannelGroupVisibility } from "../../../../../server/group-pricing.js";
import { groupPricingRoute } from "../../handler.js";

export const PATCH = groupPricingRoute(updateGroupPricingChannelGroupVisibility);
