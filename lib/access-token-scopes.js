// New API 新式访问令牌（nap_ 开头，rc.41 起）的权限清单和两个报错码，只写在这一处（own-revenue-plan 第三节）。
// 页面和服务端共用，不引 node: 模块。说明文字从这张表生成：以后加权限（R2 的 option:read、K 的读完整 Key）只在这里加一行。
// 清单对着 New API middleware/access_token_routes.go 核过（按新版再核过一遍，控制台读自营站点的每个接口要的权限都在表里）；
// /api/status 不用登录，/api/perf-metrics、/api/perf-metrics/summary、/api/pricing 是「任何有效令牌」（不要额外权限），都不列。
export const ACCESS_TOKEN_LEGACY_RETIRED = "ACCESS_TOKEN_LEGACY_RETIRED"; // 401：旧式令牌过了 30 天作废
export const ACCESS_TOKEN_SCOPE_DENIED = "ACCESS_TOKEN_SCOPE_DENIED"; // 403：令牌少了这条路要的权限，message 里点出少的是哪一项
export const ACCESS_TOKEN_ERROR_CODES = Object.freeze([ACCESS_TOKEN_LEGACY_RETIRED, ACCESS_TOKEN_SCOPE_DENIED]);

// side：own 自营站点（管理员令牌）、upstream 上游（账号令牌）；use 是控制台读哪些接口要它（给开发看，不写进界面）
export const ACCESS_TOKEN_SCOPES = Object.freeze({
  own: Object.freeze([
    { scope: "profile:read", use: "/api/user/self" },
    { scope: "channel:read", use: "/api/channel/" },
    { scope: "channel:operate", use: "主动测活 /api/channel/test/:id；停用故障渠道与恢复 POST /api/channel/:id/status（需主令牌）", optional: true },
    { scope: "log:read", use: "/api/log/（消费日志 type=2、错误日志 type=5）、/api/log/stat、/api/data/（按模型）、/api/data/users、/api/data/flow" },
    { scope: "user:read", use: "/api/user/" },
    { scope: "user:write", use: "定价管理切换用户所属分组 PUT /api/user/", optional: true },
    { scope: "usage:read", use: "/api/data/self" },
    { scope: "option:read", use: "/api/option/（只读 LogConsumeEnabled：自营站点记不记收费记录；RetryTimes、AutomaticRetryStatusCodes：模型供需算「最终没买到」；还要超级管理员）" },
    { scope: "option:write", use: "分组定价写回主站 /api/option/（GroupRatio、GroupGroupRatio；还要超级管理员）", optional: true },
  ]),
  upstream: Object.freeze([
    { scope: "profile:read", use: "/api/user/self、/api/user/self/groups" },
    { scope: "api_key:read", use: "/api/token/" },
    { scope: "usage:read", use: "/api/log/self/stat、/api/log/self（Key 改名后按 ID 核算）、/api/data/self" },
    // 渠道 Key 读取服务认出的打码对上不止一把候选时才用（K2a，k-plan §2.2，K-5 定：可选）；不装读取服务、或没撞码时都用不到，
    // 部署说明不要求加，所以不进「给令牌勾上这些权限」的通用提示（accessTokenScopeText 过滤掉 optional），只在上游真的因为
    // 少了它被拒时（ACCESS_TOKEN_SCOPE_DENIED，scope === "api_key:reveal"）单独按上游汇总一条
    { scope: "api_key:reveal", use: "/api/token/batch/keys", optional: true },
  ]),
});

// 新令牌要勾的权限，写进「访问令牌已经作废了」的说明里；side 不是 upstream 的都按自营站点。
// 可选的（optional）不列进来：不是所有上游令牌都要加，加了没用到也不提示
export function accessTokenScopeText(side) {
  return ACCESS_TOKEN_SCOPES[side === "upstream" ? "upstream" : "own"].filter((item) => !item.optional).map((item) => item.scope).join("、");
}

// New API 在 message 里点出少的那一项（The access token lacks the required permission: channel:read）：取最后一个「名字:动作」，认不出为空串
export function missingScopeOf(message) {
  const found = String(message || "").match(/[a-z][a-z_]*:[a-z_*]+/gi);
  return found ? found[found.length - 1] : "";
}

export const validAccessTokenScope = (scope) => typeof scope === "string" && /^[a-z0-9_]+:[a-z0-9_]+$/i.test(scope) ? scope : undefined;

export const isAccessTokenError = (code) => ACCESS_TOKEN_ERROR_CODES.includes(code);
