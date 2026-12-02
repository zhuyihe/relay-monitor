import { withAuth } from "../../../../lib/api.js";
import { handleChannelHealth } from "../handler.js";

export const GET = withAuth((request, rt, params) => handleChannelHealth(request, rt, "detail", params));
