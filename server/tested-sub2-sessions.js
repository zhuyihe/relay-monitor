import { randomUUID } from "node:crypto";
import { endpointKey } from "../lib/endpoint.js";

const TTL_MS = 10 * 60_000;
const LIMIT = 64;

export function rememberTestedSub2Session(rt, stationId, { site, accessToken, refreshToken, expiresAt }) {
  const sessions = (rt._testedSub2Sessions ||= new Map());
  const now = Date.now();
  for (const [id, entry] of sessions) if (entry.validUntil <= now) sessions.delete(id);
  if (sessions.size >= LIMIT) sessions.delete(sessions.keys().next().value);
  const id = randomUUID();
  sessions.set(id, { stationId, validUntil: now + TTL_MS, session: { site, accessToken, refreshToken, expiresAt } });
  return id;
}

export function consumeTestedSub2Session(rt, input, { type, baseUrl, stationId = null }) {
  if (!Object.hasOwn(input, "testedSessionId") || type !== "sub2api") return;
  const sessions = rt._testedSub2Sessions;
  const entry = sessions?.get(input.testedSessionId);
  if (!entry || entry.validUntil <= Date.now() || entry.stationId !== stationId || entry.session.site !== endpointKey(baseUrl)) {
    throw Object.assign(new Error("测试会话已过期，请重新测试读取后再保存"), { code: "INVALID_SUB2_SESSION" });
  }
  sessions.delete(input.testedSessionId);
  input.session = entry.session;
  input.accessToken = entry.session.accessToken;
}
