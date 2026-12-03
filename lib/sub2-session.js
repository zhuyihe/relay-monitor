import { endpointKey } from "./endpoint.js";

// 只取续期调度时间，上游仍负责验证令牌。
export function jwtExpiryMs(token) {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) return null;
  try {
    const { exp } = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return typeof exp === "number" && exp > 0 && Number.isFinite(exp * 1000) ? exp * 1000 : null;
  } catch { return null; }
}

export function sub2SessionWithRefreshToken(baseUrl, accessToken, refreshToken) {
  const expiry = jwtExpiryMs(accessToken);
  return { site: endpointKey(baseUrl), accessToken, refreshToken: refreshToken.trim(),
    expiresAt: expiry > Date.now() ? expiry : 1 };
}
