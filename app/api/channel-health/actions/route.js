import { withAuth } from "../../../../lib/api.js";
import { handleChannelHealthActions } from "./handler.js";

export const GET = withAuth((request, rt, _params, session) => handleChannelHealthActions(request, rt, "list", session?.u || "admin"));
