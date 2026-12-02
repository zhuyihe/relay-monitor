import { withAuth } from "../../../../../lib/api.js";
import { handleChannelHealth } from "../../handler.js";

export const POST = withAuth((request, rt, params) => handleChannelHealth(request, rt, "submit", params));
export const GET = withAuth((request, rt, params) => handleChannelHealth(request, rt, "job", params));
