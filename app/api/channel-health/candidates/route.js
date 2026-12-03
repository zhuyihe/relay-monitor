import { withAuth } from "../../../../lib/api.js";
import { handleChannelHealth } from "../handler.js";

export const GET = withAuth((request, rt) => handleChannelHealth(request, rt, "candidates"));
