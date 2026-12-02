import { withAuth } from "../../../../../lib/api.js";
import { handleChannelHealth } from "../../handler.js";

export const PATCH = withAuth((request, rt, params) => handleChannelHealth(request, rt, "config", params));
