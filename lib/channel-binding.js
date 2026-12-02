// 渠道绑在上游下面（上游资源的抽屉和「绑定渠道」小窗口）用的小函数，纯函数，不依赖 React。
import { tzOffsetMs } from "./business-time.js";

export function rotationWallTime(at, tz) {
  return new Date(at + tzOffsetMs(tz, at)).toISOString().slice(0, 23).replace(/\.000$/, "");
}

// datetime-local 不带时区。夏令时回拨时返回两个实际时刻供选择，跳过的钟点没有取值。
export function rotationInstants(value, tz) {
  if (!value) return [];
  const wall = Date.parse(`${value}Z`);
  if (!Number.isFinite(wall)) return [];
  const offsets = new Set([-86400000, 0, 86400000].map((shift) => tzOffsetMs(tz, wall + shift)));
  return [...offsets].map((offset) => wall - offset).filter((at) => at + tzOffsetMs(tz, at) === wall).sort((a, b) => a - b);
}

// 能挂渠道的上游类型（New API、Sub2API 两种登录方式）；别的类型（只用 Key、固定成本）渠道那一列写「—」，也不能点
export const BINDABLE_UPSTREAM_TYPES = Object.freeze(["newapi", "sub2api", "sub2api-password"]);

// 地址只写主机（带端口）：「https://api.example.com/v1」→「api.example.com」
export function hostOf(url) {
  const text = String(url ?? "").trim();
  if (!text) return "";
  try { return new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`).host; } catch { return text; }
}

export function hasSupportedKeyGroup(platform, token) {
  return (platform !== "newapi" || Boolean(token.group)) && token.group !== "auto" && !token.crossGroupRetry;
}

// 已在使用的 Key 可用于合组，其余条件与保存绑定相同。
export function keyChoices(tokens, { platform = null, exceptTokenId = null } = {}) {
  const all = Array.isArray(tokens) ? tokens : [];
  const list = all.filter(token => exceptTokenId == null || Number(token.id) !== Number(exceptTokenId));
  const usable = [], blocked = [];
  for (const token of list) {
    const same = all.filter(item => item.name === token.name).length;
    if (token.status !== 1) blocked.push({ token, reason: { code: platform === "sub2api" ? "DISABLED" : ({ 3: "EXPIRED", 4: "EXHAUSTED" })[token.status] || "DISABLED" } });
    else if (platform !== "sub2api" && same > 1) blocked.push({ token, reason: { code: "DUPLICATE", count: same, name: token.name } });
    else if (!hasSupportedKeyGroup(platform, token)) blocked.push({ token, reason: { code: "KEY_GROUP_UNSUPPORTED" } });
    else usable.push(token);
  }
  return { usable, blocked };
}

// 「绑定渠道」小窗口里渠道怎么列。只列还没绑的渠道；address 是主机，启用 / 禁用来自你站渠道目录的 status（1 启用，别的算禁用，options 里的 enabled）。
// 搜：渠道名或地址包含搜的字（不分大小写）。已禁用的默认不列，showDisabled 时排在最后。
// 分组：没在搜、又有地址对得上这个上游（suggestedUpstreamId）的渠道时，分「地址对得上这个上游」和「其他渠道」两组；别的情况只有一组，不写标题。
export function channelChoices(channels, upstreamId, { query = "", showDisabled = false } = {}) {
  const word = String(query ?? "").trim().toLowerCase();
  const unbound = (Array.isArray(channels) ? channels : []).filter((item) => item.ruleId == null);
  const found = word ? unbound.filter((item) => `${item.name ?? ""}\n${item.address ?? ""}`.toLowerCase().includes(word)) : unbound;
  const disabledCount = found.filter((item) => item.enabled === false).length;
  const shown = found.filter((item) => item.enabled !== false || showDisabled);
  const order = (list) => [...list.filter((item) => item.enabled !== false), ...list.filter((item) => item.enabled === false)];
  const isMatch = (item) => item.suggestedUpstreamId === upstreamId;
  // 「没有对得上的」只看不受搜索影响、列得出来的渠道
  const noMatch = !unbound.some((item) => isMatch(item) && (item.enabled !== false || showDisabled));
  const matched = order(shown.filter(isMatch)), others = order(shown.filter((item) => !isMatch(item)));
  let groups;
  if (word) groups = [{ title: null, channels: [...matched, ...others] }];
  else if (matched.length) groups = [{ title: "match", channels: matched }, ...(others.length ? [{ title: "other", channels: others }] : [])];
  else groups = [{ title: null, channels: others }];
  return { groups, visible: groups.flatMap((group) => group.channels), disabledCount, noMatch };
}

// 默认选哪个渠道：只有一个启用的渠道地址对得上这个上游才替用户选好；对得上好几个或一个都对不上，什么都不选
export function defaultChannelId(channels, upstreamId) {
  const matched = (Array.isArray(channels) ? channels : []).filter((item) => item.ruleId == null && item.enabled !== false && item.suggestedUpstreamId === upstreamId);
  return matched.length === 1 ? matched[0].channelId : null;
}
