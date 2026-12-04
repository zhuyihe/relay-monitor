import { searchGroupPricingCustomers } from "../../../../server/group-pricing.js";
import { groupPricingRoute } from "../handler.js";

export const GET = groupPricingRoute(searchGroupPricingCustomers);
