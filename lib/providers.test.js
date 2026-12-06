import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import test, { beforeEach } from "node:test";
import { STOP_REASON_MAX, stopReasonOf, queryAccountIdentity, queryAdminTokens, queryOwnPerfSeries, queryOwnPerfSummary, queryKeyReconciliationStat, queryNewApiTokenStat, queryNewApiReconciliationMetadata, queryOwnChannels, queryOwnUsers, queryReconciliationMetadata, queryStation, queryStationUsage, OWN_LOG_SOURCE_TIMEOUT_MS, OWN_LOG_WINDOW_TIMEOUT_MS, queryOwnLogSource, queryOwnLogWindow, queryOwnRetrySettings, queryOwnConsumeLog, resetOwnOptionShare, resetOwnSelfShare } from "./providers.js";
import { dayKeyInTz } from "./business-time.js";
import { invalidateOwnOptionShare, queryNewApiKeyLogPage, queryOwnUserAssignmentVersion, readOwnGroupRatiosStrict, readOwnSubscriptionPlanGroups, readOwnUserForAssignment,
  updateOwnOption, updateOwnUserGroup } from "./providers.js";
import { sub2SessionWithRefreshToken } from "./sub2-session.js";
// 这些用例测的是渠道收费统计，不关心渠道测试日志：传一份空的，不去读 /api/log/ 列表（读渠道测试日志的用例在后面单独写）
const NO_TEST_LOGS = { byChannel: new Map() };

test("Key ID 账单的个人日志兼容新旧分页，账号核对统计不带名称、分组或伪 token_id 参数", async (t) => {
  const connection = { type: "newapi", baseUrl: "https://key-log.test", accessToken: "pat" };
  let shape = "items";
  const calls = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input); calls.push(url);
    assert.equal(init.headers["New-Api-User"], "7");
    for (const field of ["token_name", "group", "token_id"]) assert.equal(url.searchParams.has(field), false);
    assert.equal(url.searchParams.get("type"), "2");
    assert.equal(url.searchParams.get("start_timestamp"), "2");
    assert.equal(url.searchParams.get("end_timestamp"), "3");
    if (url.pathname === "/api/log/self/stat") return Response.json({ success: true, data: { quota: 100 } });
    assert.equal(url.pathname, "/api/log/self");
    return Response.json({ success: true, data: shape === "items" ? { total: 0, items: [] } : [] });
  });
  const options = { startMs: 1500, endMs: 4000, userId: 7 };
  for (const format of ["items", "array"]) {
    shape = format;
    const first = await queryNewApiKeyLogPage(connection, options);
    assert.equal(first.format, format);
    await queryNewApiKeyLogPage(connection, { ...options, page: 1, format });
    assert.deepEqual(calls.splice(0).map((url) => url.searchParams.get("p")), format === "items" ? ["0", "2"] : ["0", "1"]);
  }
  const total = await queryNewApiTokenStat(connection, { ...options, accountTotal: true, status: { quotaPerUnit: 100 } });
  assert.equal(total.quotaUnits, 100);
});
import { describeError } from "./error-copy.js";

function mockQuotaFetch(t, handler) {
  return t.mock.method(globalThis, "fetch", (input, init) => new URL(input).pathname === "/api/status"
    ? Response.json({ data: { quota_per_unit: 500000 } }) : handler(input, init));
}

const ownUser = (id) => ({ id, username: `user-${id}`, role: id === 1 ? 100 : 1, quota: 0, used_quota: 0 });
const ownUserStation = { baseUrl: "https://users.test", accessToken: "test" };

test("Sub2API 当前 Key 倍率优先用账号专属配置，保留零倍率；读不到专属接口不冒用公开价，也不改变账单分组", async (t) => {
  let mode = "ok";
  t.mock.method(globalThis, "fetch", async (input) => {
    const path = new URL(input).pathname;
    if (path === "/api/v1/auth/me") return Response.json({ code: 0, data: { id: 42 } });
    if (path === "/api/v1/keys") return Response.json({ code: 0, data: { total: 4, items: [1, 2, 3, 4].map((id) => ({ id, user_id: 42, status: "active", group_id: id, name: `key-${id}`, key: "hidden-secret" })) } });
    if (path === "/api/v1/groups/available") return Response.json({ code: 0, data: [1, 2, 3, 4].map((id) => ({ id, rate_multiplier: 1.5 })) });
    if (path === "/api/v1/groups/rates") return mode === "fail" ? Response.json({ code: 404 }, { status: 404 }) : Response.json({ code: 0, data: { 1: 0.9, 2: 0, 4: "bad" } });
    throw Error("Unexpected path: " + path);
  });
  const station = { type: "sub2api", baseUrl: "https://ratio.test", accessToken: "jwt" };
  const meta = await queryReconciliationMetadata(station);
  assert.deepEqual(meta.keyGroupRatios, { 1: 0.9, 2: 0, 3: 1.5 });
  assert.deepEqual(meta.groups, {}, "仅展示用的当前配置不进入历史成本分段");
  assert.ok(!JSON.stringify(meta).includes("hidden-secret"));
  mode = "fail";
  const unread = await queryReconciliationMetadata(station);
  assert.deepEqual(unread.keyGroupRatios, {});
  assert.equal(unread.tokens.length, 4, "倍率读取失败不妨碍账单目录");
});

test("Sub2API 授信增加可用额度，不抵减实际消费或变成充值收入", async (t) => {
  let credit = 50000;
  t.mock.method(globalThis, "fetch", async (input) => Response.json({ code: 0, data:
    new URL(input).pathname.endsWith('/auth/me')
      ? { balance: -4688.53, credit_limit: credit, total_recharged: 45100 }
      : { today_actual_cost: 10929.27 } }));
  const station = { type: "sub2api", baseUrl: "https://credit.test", accessToken: "jwt" };
  const { result } = await queryStation(station);
  assert.equal(result.remaining, 45311.47);
  assert.equal(result.accountBalance, -4688.53);
  assert.equal(result.creditLimit, 50000);
  assert.equal(result.used, 49788.53);
  assert.equal(result.todayUsed, 10929.27);
  credit = 0;
  const plain = (await queryStation(station)).result;
  assert.equal(plain.remaining, -4688.53);
  assert.equal(plain.used, result.used);
  assert.equal(plain.creditLimit, undefined);
});

for (const type of ["sub2api", "sub2api-password"]) test(`${type} 余额和账单共用一次续期，轮换后都用新授权且不重复登录`, async (t) => {
  let refreshes = 0;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const path = new URL(input).pathname;
    assert.doesNotMatch(path, /auth\/login/);
    if (path.endsWith('/auth/refresh')) {
      refreshes++;
      assert.deepEqual(JSON.parse(init.body), { refresh_token: "session-refresh" });
      return Response.json({ code: 0, data: { access_token: "renewed-jwt", refresh_token: "renewed-refresh", expires_in: 3600 } });
    }
    assert.equal(init.headers.Authorization, "Bearer renewed-jwt");
    return Response.json({ code: 0, data: path.endsWith('/auth/me') ? { id: 258, balance: 12 }
      : path.endsWith('/keys') ? { items: [], total: 0 } : {} });
  });
  const station = { type, baseUrl: "https://session.test", accessToken: "original-jwt", email: "a@example.test", password: "secret",
    s2Tokens: { site: "https://session.test:443", accessToken: "session-jwt", refreshToken: "session-refresh", expiresAt: 1 } };
  const [balance, identity, metadata] = await Promise.all([
    queryStation(station), queryAccountIdentity(station), queryReconciliationMetadata(station, { timezone: "Asia/Shanghai" }),
  ]);
  assert.equal(balance.result.ok, true);
  assert.equal(identity.accountId, "258");
  assert.equal(metadata.accountId, "258");
  assert.equal(refreshes, 1);
  assert.equal(station.s2Tokens.refreshToken, "renewed-refresh");
});

for (const status of [307, 308]) for (const action of ["login", "refresh"]) {
  test(`Sub2API ${action} 遇到 ${status} 不转发凭据`, async (t) => {
    const station = action === "login"
      ? { type: "sub2api-password", email: "operator@example.test", password: "password-sensitive" }
      : { type: "sub2api", s2Tokens: { site: "https://redirect-source.test:443", accessToken: "old-jwt", refreshToken: "refresh-sensitive", expiresAt: 1 } };
    station.baseUrl = "https://redirect-source.test";
    const credentialRequests = [];
    t.mock.method(globalThis, "fetch", async (input, init) => {
      const url = new URL(input);
      assert.equal(url.origin, station.baseUrl);
      if (url.pathname === "/api/v1/settings/public") return Response.json({ code: 0, data: {} });
      credentialRequests.push([url.pathname, init.redirect]);
      return Response.redirect("https://redirect-target.test/auth", status);
    });
    const { result } = await queryStation(station);
    assert.deepEqual(credentialRequests, [[`/api/v1/auth/${action}`, "manual"]]);
    assert.equal(result.ok, false);
    assert.equal(result.code, "ENDPOINT_MISMATCH");
    assert.match(result.error, /请配置最终站点地址/);
    assert.doesNotMatch(result.error, /password-sensitive|refresh-sensitive|redirect-target/);
  });
}

test("可续期会话跨过访问令牌的到期时间后，余额用轮换出的新令牌读取", async (t) => {
  let now = 1700000000000;
  t.mock.method(Date, "now", () => now);
  const expiresAt = now + 600_000;
  const jwt = `header.${Buffer.from(JSON.stringify({ exp: expiresAt / 1000 })).toString("base64url")}.signature`;
  const station = { type: "sub2api", baseUrl: "https://expiry.test", accessToken: jwt,
    s2Tokens: sub2SessionWithRefreshToken("https://expiry.test", jwt, "initial-refresh") };
  const calls = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const path = new URL(input).pathname;
    calls.push(path);
    if (path.endsWith("/auth/refresh")) {
      assert.equal(JSON.parse(init.body).refresh_token, "initial-refresh");
      return Response.json({ code: 0, data: { access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600 } });
    }
    assert.equal(init.headers.Authorization, `Bearer ${now < expiresAt ? jwt : "new-access"}`);
    return Response.json({ code: 0, data: { balance: 12 } });
  });
  assert.equal((await queryStation(station)).tokensChanged, false);
  assert.ok(!calls.includes("/api/v1/auth/refresh"));
  now = expiresAt + 1000;
  const balance = await queryStation(station);
  assert.equal(balance.result.ok, true);
  assert.equal(balance.tokensChanged, true);
  assert.equal(station.s2Tokens.refreshToken, "new-refresh");
  assert.equal(station.s2Tokens.expiresAt, now + 3600000);
  assert.equal(calls.filter((path) => path.endsWith("/auth/refresh")).length, 1);
});

test("人工授权续期失效时明确要求重新授权，不退回密码登录或使用旧令牌", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    calls.push(new URL(input).pathname);
    return Response.json({ code: 401, message: "invalid refresh" }, { status: 401 });
  });
  const { result } = await queryStation({ type: "sub2api", baseUrl: "https://session.test", accessToken: "old-jwt",
    s2Tokens: { accessToken: "old-jwt", refreshToken: "old-refresh", expiresAt: 1 } });
  assert.equal(result.ok, false);
  assert.equal(result.code, "AUTHENTICATION_FAILED");
  assert.match(result.error, /重新登录/);
  assert.deepEqual(calls, ['/api/v1/auth/refresh']);
});

test("密码模式旧地址返回 401 时，站点编辑后的凭据不会发送给旧地址", async (t) => {
  const started = Promise.withResolvers(), response = Promise.withResolvers(), requests = [];
  const station = { type: "sub2api-password", baseUrl: "https://old.test", authVersion: 1,
    email: "old@example.test", password: "old-password",
    s2Tokens: { site: "https://old.test:443", accessToken: "old-jwt", expiresAt: Date.now() + 3600000 } };
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    requests.push([url.host, url.pathname, init.body]);
    if (url.pathname.endsWith("/auth/me")) {
      started.resolve();
      return response.promise;
    }
    return Response.json({}, { status: 500 });
  });
  const reading = queryStation(station);
  await started.promise;
  const newTokens = { site: "https://new.test:443", accessToken: "new-jwt" };
  Object.assign(station, { baseUrl: "https://new.test", authVersion: 2,
    email: "new@example.test", password: "new-password", s2Tokens: newTokens });
  response.resolve(Response.json({}, { status: 401 }));
  const { result } = await reading;
  assert.equal(result.ok, false);
  assert.equal(result.code, "AUTHORIZATION_CHANGED");
  assert.deepEqual(requests, [["old.test", "/api/v1/auth/me", undefined]]);
  assert.deepEqual(station.s2Tokens, { site: "https://new.test:443", accessToken: "new-jwt" });
});

test("同地址更换授权后丢弃正在返回的 Sub2API 续期令牌", async (t) => {
  const started = Promise.withResolvers(), response = Promise.withResolvers();
  const tokens = { site: "https://session.test:443", accessToken: "old-jwt", refreshToken: "old-refresh", expiresAt: 1 };
  const station = { type: "sub2api-password", baseUrl: "https://session.test", authVersion: 1, s2Tokens: tokens };
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    started.resolve();
    return response.promise;
  });
  const reading = queryStation(station);
  await started.promise;
  station.authVersion = 2;
  response.resolve(Response.json({ code: 0, data: { access_token: "stale-jwt", refresh_token: "stale-refresh", expires_in: 3600 } }));
  const { result, tokensChanged } = await reading;
  assert.deepEqual([result.ok, result.code, tokensChanged, fetch.mock.callCount()], [false, "AUTHORIZATION_CHANGED", false, 1]);
  assert.equal(tokens.refreshToken, "old-refresh");
});

for (const type of ["sub2api", "sub2api-password"]) {
  for (const status of [429, 503]) {
    test(`${type} 续期 HTTP ${status} 保留原因和会话，不误报授权失效或改用密码登录`, async (t) => {
      const calls = [];
      t.mock.method(globalThis, "fetch", async (input) => {
        calls.push(new URL(input).pathname);
        return Response.json({ message: "temporarily unavailable" }, { status });
      });
      const station = { type, baseUrl: "https://session.test", email: "a@example.test", password: "secret",
        s2Tokens: { site: "https://session.test:443", accessToken: "old-jwt", refreshToken: "old-refresh", expiresAt: 1 } };
      const before = structuredClone(station.s2Tokens);
      const { result } = await queryStation(station);
      assert.equal(result.ok, false);
      assert.equal(result.code, "UPSTREAM_REQUEST_FAILED");
      assert.match(result.error, new RegExp(`HTTP ${status} /api/v1/auth/refresh`));
      assert.doesNotMatch(result.error, /重新登录|授权已失效/);
      assert.deepEqual(calls, ['/api/v1/auth/refresh']);
      assert.deepEqual(station.s2Tokens, before);
    });
  }
  test(`${type} 续期网络故障保留网络错误，不清除续期令牌`, async (t) => {
    t.mock.method(globalThis, "fetch", async () => { throw new TypeError("fetch failed"); });
    const station = { type, baseUrl: "https://session.test", email: "a@example.test", password: "secret",
      s2Tokens: { accessToken: "old-jwt", refreshToken: "old-refresh", expiresAt: 1 } };
    const { result } = await queryStation(station);
    assert.equal(result.code, "NETWORK_UNREACHABLE");
    assert.equal(station.s2Tokens.refreshToken, "old-refresh");
  });
}

test("密码模式仅在上游明确拒绝续期后重新登录并保存新会话", async (t) => {
  const paths = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    const path = new URL(input).pathname;
    paths.push(path);
    if (path.endsWith('/auth/refresh')) return Response.json({ message: "Refresh token expired" }, { status: 401 });
    return Response.json({ code: 0, data: path.endsWith('/auth/login')
      ? { access_token: "login-jwt", refresh_token: "login-refresh", expires_in: 3600 }
      : path.endsWith('/auth/me') ? { balance: 12 } : {} });
  });
  const station = { type: "sub2api-password", baseUrl: "https://session.test", email: "a@example.test", password: "secret",
    s2Tokens: { accessToken: "old-jwt", refreshToken: "old-refresh", expiresAt: 1 } };
  const { result } = await queryStation(station);
  assert.equal(result.ok, true);
  assert.equal(station.s2Tokens.accessToken, "login-jwt");
  assert.equal(station.s2Tokens.refreshToken, "login-refresh");
  assert.equal(paths.filter(path => path.endsWith('/auth/login')).length, 1);
});

test("密码模式续期被拒时，余额和账单共用一次重新登录", async (t) => {
  let logins = 0, refreshes = 0;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const path = new URL(input).pathname;
    if (path.endsWith('/auth/refresh')) {
      refreshes++;
      return Response.json({ message: "invalid refresh token" }, { status: 401 });
    }
    if (path.endsWith('/auth/login')) {
      logins++;
      return Response.json({ code: 0, data: { access_token: "login-jwt", refresh_token: "login-refresh", expires_in: 3600 } });
    }
    if (!path.endsWith('/settings/public')) assert.equal(init.headers.Authorization, 'Bearer login-jwt');
    return Response.json({ code: 0, data: path.endsWith('/auth/me') ? { id: 258, balance: 12 }
      : path.endsWith('/keys') ? { items: [], total: 0 } : {} });
  });
  const station = { type: "sub2api-password", baseUrl: "https://session.test", email: "a@example.test", password: "secret",
    s2Tokens: { accessToken: "old-jwt", refreshToken: "old-refresh", expiresAt: 1 } };
  const [balance, identity, metadata] = await Promise.all([queryStation(station), queryAccountIdentity(station), queryReconciliationMetadata(station)]);
  assert.equal(balance.result.ok, true);
  assert.equal(identity.accountId, metadata.accountId);
  assert.equal(logins, 1);
  assert.equal(refreshes, 1);
});

test("重新登录需要 Cloudflare 验证时明确提示人工验证，不把密码错误或临时故障混进去", async (t) => {
  const paths = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    const path = new URL(input).pathname;
    paths.push(path);
    if (path.endsWith('/auth/refresh')) return Response.json({ message: "invalid refresh token" }, { status: 401 });
    if (path.endsWith('/settings/public')) return Response.json({ code: 0, data: { turnstile_enabled: true } });
    assert.fail('等待人工验证码时不应提交登录');
  });
  const station = { type: "sub2api-password", baseUrl: "https://session.test", email: "a@example.test", password: "secret",
    s2Tokens: { accessToken: "old-jwt", refreshToken: "old-refresh", expiresAt: 1 } };
  const { result } = await queryStation(station);
  assert.equal(result.code, "CAPTCHA_REQUIRED");
  assert.match(result.error, /人机验证/);
  await assert.rejects(queryReconciliationMetadata(station), { code: "CAPTCHA_REQUIRED" });
  assert.equal(station.s2Tokens.refreshToken, "old-refresh");
  assert.ok(!paths.some(path => path.endsWith('/auth/login')));
});

test("Cloudflare 验证页单独归类，详细原因能定位接口和 Ray ID", async (t) => {
  const baseUrl = "https://challenge.test";
  const ray = "92bd132a1f2ac421-HKG";
  t.mock.method(globalThis, "fetch", async (input) => {
    const { pathname } = new URL(input);
    if (pathname === "/api/v1/settings/public") return Response.json({ code: 0, data: {} });
    if (pathname === "/dashboard/billing/subscription") return Response.json({ hard_limit_usd: 100 });
    return new Response("<html>challenge payload</html>", {
      status: 403, headers: { "cf-mitigated": "challenge", "cf-ray": ray },
    });
  });
  for (const [station, path] of [
    [{ type: "newapi", accessToken: "station-token" }, "/api/user/self"],
    [{ type: "sub2api", accessToken: "station-jwt" }, "/api/v1/auth/me"],
    [{ type: "sub2api-password", email: "user@example.test", password: "secret" }, "/api/v1/auth/login"],
    [{ type: "newapi-key", apiKey: "sk-token" }, "/dashboard/billing/usage"],
  ]) {
    const { result } = await queryStation({ ...station, baseUrl });
    assert.equal(result.ok, false, path);
    assert.equal(result.code, "UPSTREAM_CLOUDFLARE_CHALLENGE", path);
    assert.equal(result.error, `HTTP 403 · ${path} · 上游返回了安全验证页（Ray ID ${ray}）`);
    assert.equal(describeError(result).action, "view_detail");
  }
});

test("正常经过 Cloudflare 的上游权限错误仍按原错误处理", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ message: "Permission denied" }, {
    status: 403, headers: { "cf-ray": "92bd132a1f2ac421-HKG" },
  }));
  const { result } = await queryStation({ type: "newapi", baseUrl: "https://permission.test", accessToken: "station-token" });
  assert.deepEqual([result.code, result.error], ["UPSTREAM_AUTH_DENIED", "Permission denied"]);
});

for (const format of ["array", "items"]) {
  test(`用户目录读取完整分页（${format}），1101 人也能识别最后一页的 root`, async (t) => {
    const users = [...Array.from({ length: 1100 }, (_, i) => ownUser(i + 2)), ownUser(1)];
    const pages = [];
    mockQuotaFetch(t, async (input) => {
      const p = Number(new URL(input).searchParams.get("p"));
      pages.push(p);
      const start = format === "items" ? (Math.max(1, p) - 1) * 100 : p * 100;
      const rows = users.slice(start, start + 100);
      return Response.json({ success: true, data: format === "items" ? { items: rows, total: users.length } : rows });
    });
    const result = await queryOwnUsers(ownUserStation);
    assert.equal(result.length, 1101);
    assert.equal(result.at(-1).role, 100);
    assert.equal(new Set(result.map((u) => u.id)).size, 1101);
    assert.deepEqual(pages, format === "items" ? [0, ...Array.from({ length: 11 }, (_, i) => i + 2)] : Array.from({ length: 13 }, (_, i) => i));
  });
}

test("用户目录带上用户自己的分组、累计消费、注册时间；没有分组的是空字符串，没有注册时间是 null（用户运营的筛选和抽屉用）", async (t) => {
  mockQuotaFetch(t, async () => Response.json({ success: true, data: { total: 3, items: [
    { id: 1, username: "a", role: 1, quota: 500000, used_quota: 1000000, group: "vip", created_at: 1700000000 },
    { id: 2, username: "b", role: 1, quota: 0, used_quota: 0 },
    { id: 3, username: "c", role: 1, quota: 0, used_quota: 0, group: null, created_at: 0 },
  ] } }));
  const users = await queryOwnUsers(ownUserStation);
  assert.deepEqual(users.map((user) => [user.group, user.usedUsd, user.createdAtMs]), [["vip", 2, 1700000000000], ["", 0, null], ["", 0, null]]);
});

for (const scenario of ["repeated", "truncated", "changed-total", "invalid-role", "safety-limit"]) {
  test(`用户目录不完整时明确报错：${scenario}`, async (t) => {
    let calls = 0;
    mockQuotaFetch(t, async () => {
      const page = calls++;
      const total = scenario === "safety-limit" ? 10001 : scenario === "changed-total" && page > 0 ? 201 : 200;
      const items = scenario === "truncated" && page > 0 ? []
        : Array.from({ length: 100 }, (_, i) => ownUser((scenario === "repeated" ? 0 : page) * 100 + i + 1));
      if (scenario === "invalid-role") delete items[0].role;
      return Response.json({ success: true, data: { items, total } });
    });
    await assert.rejects(queryOwnUsers(ownUserStation), (error) => error.code === (scenario === "safety-limit"
      ? "UPSTREAM_LIST_TOO_LARGE" : scenario === "invalid-role" ? "UPSTREAM_RESPONSE_INVALID" : "UPSTREAM_LIST_CHANGED"));
    if (scenario === "safety-limit") assert.equal(calls, 100);
  });
}

test("用户角色拒绝空值、布尔、非整数和非有限数，不将缺失角色转换为客户", async (t) => {
  let role;
  mockQuotaFetch(t, async () => Response.json({ success: true,
    data: { items: [{ ...ownUser(1), role }], total: 1 } }));
  for (role of [undefined, null, "", " \t\n", false, true, 1.5, "1.5", NaN, Infinity, -Infinity, "Infinity", "NaN", {}, [], [100]]) {
    await assert.rejects(queryOwnUsers(ownUserStation), { code: "UPSTREAM_RESPONSE_INVALID" }, `role=${JSON.stringify(role)}`);
  }
});

test("用户角色接受整数和非空数字字符串，保留其他合法整数供收入策略分类", async (t) => {
  let role;
  mockQuotaFetch(t, async () => Response.json({ success: true,
    data: { items: [{ ...ownUser(1), role }], total: 1 } }));
  for (role of [0, 1, 10, 100, 7, 50, "0", "1", " 10 ", "100", "7", "50"]) {
    assert.equal((await queryOwnUsers(ownUserStation))[0].role, Number(role));
  }
});

test("账号身份核验不依赖 Key 权限，JWT/密码同身份且保存续期会话", async (t) => {
  const paths = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    const path = new URL(input).pathname;
    paths.push(path);
    const data = /\/auth\/(login|refresh)$/.test(path) ? { access_token: "generated-jwt", refresh_token: "generated-refresh", expires_in: 3600 }
      : path.endsWith("/api/user/self") || path.endsWith("/api/v1/auth/me") ? { id: 7 } : {};
    assert.doesNotMatch(path, /keys|token\/|usage/);
    return { status: 200, text: async () => JSON.stringify({ success: true, code: 0, data }) };
  });
  const station = { type: "sub2api-password", baseUrl: "https://identity.test/panel/", email: "a@example.test", password: "secret",
    s2Tokens: { accessToken: "shared-access", refreshToken: "shared-refresh", expiresAt: 1 } };
  const before = structuredClone(station);
  const password = await queryAccountIdentity(station);
  const jwt = await queryAccountIdentity({ type: "sub2api", baseUrl: station.baseUrl, accessToken: "current-jwt" });
  assert.deepEqual(password, { provider: "sub2api", baseUrl: "https://identity.test/panel", accountId: "7" });
  assert.deepEqual(jwt, password);
  assert.equal(station.password, before.password);
  assert.equal(station.s2Tokens.accessToken, "generated-jwt");
  assert.equal(station.s2Tokens.refreshToken, "generated-refresh");
  assert.ok(!paths.some(path => path.endsWith('/auth/login')));
  const own = await queryAccountIdentity({ type: "newapi", baseUrl: "https://identity.test", accessToken: "own-pat" });
  assert.deepEqual(own, { provider: "newapi", baseUrl: "https://identity.test", accountId: "7" });
  const count = paths.length;
  await assert.rejects(queryAccountIdentity({ type: "newapi-key", baseUrl: "https://identity.test", apiKey: "call-key" }),
    (error) => error.code === "UPSTREAM_IDENTITY_UNAVAILABLE");
  assert.equal(paths.length, count);
});

test("Sub2API 密码模式：缓存的登录令牌记着发它的站点，改了地址就作废、到新地址重新登录；只改路径照用", async (t) => {
  const sent = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(String(input));
    sent.push({ host: url.host, path: url.pathname, headers: init?.headers, body: init?.body });
    const data = url.pathname.endsWith("/api/v1/auth/login") ? { access_token: "new-site-jwt", refresh_token: "new-site-refresh", expires_in: 3600 }
      : url.pathname.endsWith("/api/v1/auth/me") ? { id: 7, balance: 1 } : {};
    return { status: 200, text: async () => JSON.stringify({ code: 0, data }) };
  });
  // 改地址时正在跑的查询用旧地址登录，把旧站点的令牌写了回来
  const station = { type: "sub2api-password", baseUrl: "https://new.example.test/panel", email: "a@example.test", password: "secret",
    s2Tokens: { site: "https://old.example.test:443", accessToken: "old-site-jwt", refreshToken: "old-site-refresh", expiresAt: Date.now() + 3_600_000 } };
  await queryStation(station);
  assert.doesNotMatch(JSON.stringify(sent), /old-site/);
  assert.ok(sent.some((r) => r.path.endsWith("/api/v1/auth/login") && r.host === "new.example.test"));
  assert.equal(station.s2Tokens.accessToken, "new-site-jwt");
  assert.equal(station.s2Tokens.site, "https://new.example.test:443");
  // 同一站点只改路径、或者老数据没记站点：缓存照用，不重新登录
  for (const s2Tokens of [{ ...station.s2Tokens }, { accessToken: "new-site-jwt", refreshToken: "new-site-refresh", expiresAt: Date.now() + 3_600_000 }]) {
    sent.length = 0;
    const same = { ...station, baseUrl: "https://NEW.example.test:443/other/", s2Tokens };
    await queryStation(same);
    assert.equal(sent.some((r) => r.path.endsWith("/api/v1/auth/login")), false);
    assert.ok(sent.some((r) => r.path.endsWith("/api/v1/auth/me")));
    assert.equal(same.s2Tokens.site, "https://new.example.test:443");
  }
});

test("Provider净化密码生成和轮换前后裸JWT，包括旧与当前refresh值", async (t) => {
  const secrets = ["old-access-jwt", "old-refresh-jwt", "generated-access-jwt", "generated-refresh-jwt"];
  t.mock.method(globalThis, "fetch", async (input) => {
    const path = new URL(input).pathname;
    if (path.endsWith("/auth/me")) return { status: 500,
      text: async () => JSON.stringify({ message: `request rejected for ${secrets.join(" ")}` }) };
    const data = /auth\/(login|refresh)$/.test(path)
      ? { access_token: secrets[2], refresh_token: secrets[3], expires_in: 3600 } : {};
    return { status: 200, text: async () => JSON.stringify({ code: 0, data }) };
  });
  for (const cached of [false, true]) {
    const station = { type: "sub2api-password", baseUrl: "https://redaction.test", email: "a@example.test", password: "secret",
      s2Tokens: cached ? { accessToken: secrets[0], refreshToken: secrets[1], expiresAt: 1 } : null };
    // A fresh login has no old token values; its upstream echoes the actual new credentials only.
    if (!cached) station.accessToken = secrets[0], station.apiKey = secrets[1];
    const result = await queryStation(station);
    assert.equal(result.result.ok, false);
    for (const secret of secrets) assert.equal(JSON.stringify(result).includes(secret), false);
    assert.match(result.result.error, /已隐藏/);
  }
});

test("用量Provider在JWT续期后也隐藏旧/current access和refresh错误回显", async (t) => {
  const secrets = ["usage-old-access", "usage-old-refresh", "usage-new-access", "usage-new-refresh"];
  t.mock.method(globalThis, "fetch", async (input) => {
    const path = new URL(input).pathname;
    if (path.endsWith("/auth/refresh")) return { status: 200, text: async () => JSON.stringify({ code: 0,
      data: { access_token: secrets[2], refresh_token: secrets[3], expires_in: 3600 } }) };
    return { status: 500, text: async () => JSON.stringify({ message: secrets.join(" ") }) };
  });
  const station = { type: "sub2api-password", baseUrl: "https://usage.test", email: "a@example", password: "secret",
    s2Tokens: { accessToken: secrets[0], refreshToken: secrets[1], expiresAt: 1 } };
  await assert.rejects(queryStationUsage(station, { startMs: 0, endMs: 86400000, granularity: "day", tz: "UTC" }),
    (error) => secrets.every((secret) => !error.message.includes(secret)) && /已隐藏/.test(error.message));
});

test("用量页 Sub2API 按天的图：切夏令时那天归到当天，不落到前一天", async (t) => {
  t.mock.method(globalThis, "fetch", async () => ({ status: 200, text: async () => JSON.stringify({ code: 0, data: {
    models: [], trend: ["2026-10-03", "2026-10-04", "2026-10-05"].map((date) => ({ date, total_tokens: 1, actual_cost: 1, requests: 1 })) } }) }));
  const station = { type: "sub2api", baseUrl: "https://usage-dst.test", accessToken: "jwt" };
  // 悉尼 10-04 02:00 拨到 03:00；原来按 UTC 零点那一刻的偏移（+11）换算，10-04 落成 10-03 23:00
  const sydney = await queryStationUsage(station, { startMs: Date.parse("2026-10-02T14:00:00Z"), endMs: Date.parse("2026-10-05T13:00:00Z"),
    granularity: "day", tz: "Australia/Sydney" });
  assert.deepEqual(sydney.trend.map((point) => point.t), ["2026-10-02T14:00:00Z", "2026-10-03T14:00:00Z", "2026-10-04T13:00:00Z"].map(Date.parse));
  assert.deepEqual(sydney.trend.map((point) => dayKeyInTz(point.t, "Australia/Sydney")), ["2026-10-03", "2026-10-04", "2026-10-05"]);
});

test("渠道目录 HTTP 和业务错误回显本次 PAT 时，凭证轮换后的公开拒绝仍脱敏", async (t) => {
  const secret = "fixture-own-pat";
  let station, status = 500;
  const server = createServer((request, response) => {
    assert.equal(request.headers.authorization, `Bearer ${secret}`);
    station.accessToken = "replacement-pat";
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ success: false, message: `request rejected for ${secret}` }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  for (status of [500, 200]) {
    station = { baseUrl: `http://127.0.0.1:${server.address().port}`, accessToken: `Bearer ${secret}` };
    await assert.rejects(queryOwnChannels(station), (error) => {
      assert.match(error.message, /已隐藏/);
      assert.equal(error.message.includes(secret), false);
      assert.equal(error.message.includes("replacement-pat"), false);
      return true;
    });
  }
});

test("渠道目录网络错误脱敏本次 PAT，并按连不上给码", async (t) => {
  const station = { baseUrl: "https://own.invalid", accessToken: "fixture-network-pat" };
  t.mock.method(globalThis, "fetch", async () => {
    const secret = station.accessToken;
    station.accessToken = "replacement-network-pat";
    throw Object.assign(new Error(`request failed for ${secret}`), { code: "ECONNRESET" });
  });
  await assert.rejects(queryOwnChannels(station), (error) => {
    assert.match(error.message, /已隐藏/);
    assert.equal(error.message.includes("fixture-network-pat"), false);
    assert.equal(error.code, "NETWORK_UNREACHABLE");
    return true;
  });
});

// 读余额失败时 result.code 给界面归类（§8.2），error 只是脱敏后的原文
test("读上游失败带上码：HTTP 状态、地址写错、超时、登录、数据看板", async (t) => {
  let reply = null;
  t.mock.method(globalThis, "fetch", async (input, init) => reply(String(input), init));
  const send = (status, body) => async () => ({ status, text: async () => JSON.stringify(body) });
  const station = { type: "newapi", baseUrl: "https://up.test", accessToken: "pat-secret", userId: "1" };
  const codeOf = async (s = station) => (await queryStation(s)).result;
  const table = { 401: "AUTHENTICATION_FAILED", 403: "UPSTREAM_AUTH_DENIED", 404: "ENDPOINT_MISMATCH", 429: "UPSTREAM_REQUEST_FAILED",
    500: "UPSTREAM_REQUEST_FAILED", 503: "UPSTREAM_REQUEST_FAILED", 400: null };
  for (const [status, code] of Object.entries(table)) {
    reply = send(Number(status), { message: "denied for pat-secret" });
    const result = await codeOf();
    assert.equal(result.ok, false);
    assert.equal(result.code, code, status);
    assert.doesNotMatch(result.error, /pat-secret/);
  }
  // 原文只有状态码、认不出时不给码，界面按「其他」说
  reply = send(400, {});
  assert.deepEqual([(await codeOf()).code, (await codeOf()).error], [null, "HTTP 400"]);
  // 新版 New API 对坏令牌回 200 + success:false：原文里说了 Unauthorized 就按登录信息不对
  reply = send(200, { success: false, message: "Unauthorized, access token invalid" });
  assert.equal((await codeOf()).code, "AUTHENTICATION_FAILED");
  reply = async () => { throw Object.assign(new TypeError("Failed to parse URL from not a url/api/user/self"), { cause: { code: "ERR_INVALID_URL" } }); };
  assert.equal((await codeOf()).code, "ENDPOINT_MISMATCH");
  reply = async () => { throw new DOMException("This operation was aborted", "AbortError"); };
  assert.equal((await codeOf()).code, "NETWORK_UNREACHABLE", "超时不再漏出数字码 20");
  reply = async () => { throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), { code: "ECONNREFUSED" }) }); };
  assert.equal((await codeOf()).code, "NETWORK_UNREACHABLE");
  // 请求根本没发出去（令牌里混进中文字符）不算连不上：不给码，按原文归到「其他」
  reply = async () => { throw new TypeError("Cannot convert argument to a ByteString because the character at index 7 has a value of 20320 which is greater than 255."); };
  assert.deepEqual([(await codeOf()).code, describeError(await codeOf()).category], [null, "other"]);
  assert.equal((await codeOf({ type: "newapi", baseUrl: "https://up.test" })).code, "MISSING_CONFIGURATION");
  assert.equal((await codeOf({ type: "mystery", baseUrl: "https://up.test" })).code, "UNSUPPORTED_UPSTREAM_TYPE");

  const login = { type: "sub2api-password", baseUrl: "https://s2.test", email: "a@example.test", password: "pw-secret" };
  const loginReply = (status, body) => async (url) => (url.endsWith("/api/v1/settings/public")
    ? { status: 200, text: async () => JSON.stringify({ code: 0, data: {} }) }
    : { status, text: async () => JSON.stringify(body) });
  reply = loginReply(401, { message: "bad" });
  assert.equal((await codeOf({ ...login })).code, "AUTHENTICATION_FAILED");
  // 登录被拒（403）多是账号停用，不说成「没有读取权限」
  reply = loginReply(403, { message: "account disabled" });
  const disabled = await codeOf({ ...login });
  assert.equal(disabled.code, null);
  assert.match(disabled.error, /^登录失败：account disabled/);
  reply = loginReply(200, { code: 0, data: { requires_2fa: true } });
  assert.equal((await codeOf({ ...login })).code, "TWO_FACTOR_ENABLED");

  // 数据看板没开：自营站点要自己去后台开，上游的是对方不支持
  reply = send(200, { success: true, data: null });
  const usage = { startMs: Date.UTC(2026, 9, 1), endMs: Date.UTC(2026, 9, 2), granularity: "day", tz: "UTC" };
  await assert.rejects(queryStationUsage({ ...station, isOwn: true }, usage), (error) => error.code === "OWN_FEATURE_DISABLED");
  await assert.rejects(queryStationUsage(station, usage), (error) => error.code === "UPSTREAM_FEATURE_UNSUPPORTED");
  await assert.rejects(queryStationUsage({ ...station, type: "newapi-key" }, usage), (error) => error.code === "UPSTREAM_FEATURE_UNSUPPORTED");
});

test("发现渠道保留本站分组，同时不返回渠道调用密钥", async (t) => {
  t.mock.method(globalThis, "fetch", async () => ({ status: 200, text: async () => JSON.stringify({ success: true,
    data: { total: 1, items: [{ id: 9, name: "supplier", base_url: "https://up.example", group: "sales-a, sales-b,sales-a,", key: "secret-call-key" }] },
  }) }));
  const [channel] = await queryOwnChannels({ baseUrl: "https://own.test", accessToken: "test-token" });
  assert.deepEqual(channel.groups, ["sales-a", "sales-b"]);
  assert.equal(channel.baseUrl, "https://up.example");
  assert.equal(JSON.stringify(channel).includes("secret-call-key"), false);
});

test("发现渠道带上这个渠道卖哪些模型、优先级和权重（同一个请求）", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls += 1; return { status: 200, text: async () => JSON.stringify({ success: true,
    data: { total: 2, items: [{ id: 1, name: "a", status: 1, models: "gpt-5, gpt-5-mini,gpt-5,", priority: 10, weight: 3 }, { id: 2, name: "b", status: 3 }] } }) }; });
  const channels = await queryOwnChannels({ baseUrl: "https://own.test", accessToken: "test-token" });
  assert.equal(calls, 1);
  assert.deepEqual([channels[0].models, channels[0].priority, channels[0].weight], [["gpt-5", "gpt-5-mini"], 10, 3]);
  assert.deepEqual([channels[1].models, channels[1].priority, channels[1].weight, channels[1].status], [[], 0, 0, 3], "没有填的写空和 0");
});

test("被自动停用的渠道带上停用原因和时间（只取 other_info 里这两个字段），原因太长截短，别的渠道和读不出来的不带", async (t) => {
  const info = (value) => (typeof value === "string" ? value : JSON.stringify(value));
  t.mock.method(globalThis, "fetch", async () => ({ status: 200, text: async () => JSON.stringify({ success: true, data: { total: 5, items: [
    { id: 1, name: "a", status: 3, other_info: info({ status_reason: "status code 401: Invalid token", status_time: 1790000000, secret: "keep-out" }) },
    { id: 2, name: "b", status: 1, other_info: info({ status_reason: "上次停用的原因", status_time: 1790000000 }) },
    { id: 3, name: "c", status: 3, other_info: "{not json" },
    { id: 4, name: "d", status: 3, other_info: info({ status_reason: "x".repeat(STOP_REASON_MAX + 50), status_time: "bad" }) },
    { id: 5, name: "e", status: 3 },
  ] } }) }));
  const channels = await queryOwnChannels({ baseUrl: "https://own.test", accessToken: "test-token" });
  assert.deepEqual([channels[0].statusReason, channels[0].statusTime], ["status code 401: Invalid token", 1790000000000]);
  assert.equal(JSON.stringify(channels).includes("keep-out"), false, "other_info 的别的字段不带出来");
  assert.deepEqual(["statusReason" in channels[1], "statusTime" in channels[1]], [false, false], "启用着的渠道不带（other_info 里是上一次的）");
  assert.deepEqual(["statusReason" in channels[2], "statusTime" in channels[2], "statusReason" in channels[4]], [false, false, false]);
  assert.equal(channels[3].statusReason.length, STOP_REASON_MAX);
  assert.equal("statusTime" in channels[3], false, "时间不是数字就不带");
  assert.deepEqual(stopReasonOf({ status_reason: " 余额不足 ", status_time: 5 }), { statusReason: "余额不足", statusTime: 5000 }, "other_info 也可能直接是对象");
  assert.deepEqual([stopReasonOf(null), stopReasonOf("[]"), stopReasonOf(""), stopReasonOf({ status_reason: 5 })], [{}, {}, {}, {}]);
});

test("性能统计：summary 按模型给成功率（接口不给请求数）；时间序列按分组给每个小时的成功率；带令牌和用户 ID；读不到、没有这个接口各有码", async (t) => {
  const seen = [];
  let mode = "ok";
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(String(input));
    seen.push({ path: `${url.pathname}${url.search}`, auth: init?.headers?.Authorization, user: init?.headers?.["New-Api-User"] });
    if (mode === "missing") return { status: 404, text: async () => "{}" };
    if (mode === "refused") return { status: 200, text: async () => JSON.stringify({ success: false, message: "boom" }) };
    if (url.pathname === "/api/perf-metrics/summary") return { status: 200, text: async () => JSON.stringify({ success: true, data: { models: [{ model_name: "gpt-5", avg_latency_ms: 90, success_rate: 97.8, avg_tps: 12, recent_success_rates: [97, 98, 98] }, { model_name: "", success_rate: 1 }] } }) };
    if (url.pathname === "/api/perf-metrics") return { status: 200, text: async () => JSON.stringify({ success: true, data: { model_name: "deepseek-ai/DeepSeek-V3", series_schema: "x", groups: [
      { group: "default", success_rate: 99, series: [{ ts: 1790000000, success_rate: 99.5, avg_latency_ms: 1 }, { ts: 1790003600, success_rate: 98 }] }, { group: "vip", series: [] }] } }) };
    return { status: 404, text: async () => "{}" };
  });
  const station = { baseUrl: "https://own.test", accessToken: "test-token", userId: "1" };
  assert.deepEqual(await queryOwnPerfSummary(station, 24), { models: [{ model: "gpt-5", successRate: 97.8 }] });
  const series = await queryOwnPerfSeries(station, "deepseek-ai/DeepSeek-V3", 24 * 30);
  assert.deepEqual(series.groups[0].points, [{ t: 1790000000000, successRate: 99.5 }, { t: 1790003600000, successRate: 98 }]);
  assert.deepEqual(series.groups.map((group) => [group.group, group.points.length]), [["default", 2], ["vip", 0]]);
  assert.deepEqual(seen.map((item) => item.path), ["/api/perf-metrics/summary?hours=24", "/api/perf-metrics?model=deepseek-ai%2FDeepSeek-V3&hours=720"]);
  assert.deepEqual([seen[0].auth, seen[0].user], ["test-token", "1"]);
  await queryOwnPerfSeries(station, "m", 99999);
  assert.match(seen.at(-1).path, /hours=720$/, "最多 720 小时（30 天）");
  mode = "missing";
  await assert.rejects(queryOwnPerfSummary(station), (error) => error.code === "UPSTREAM_FEATURE_UNSUPPORTED");
  mode = "refused";
  await assert.rejects(queryOwnPerfSeries(station, "m"), /boom/);
  await assert.rejects(queryOwnPerfSummary({ baseUrl: "https://own.test" }), (error) => error.code === "MISSING_CONFIGURATION");
});

test("本站渠道超过 500 条时仍能拉到最后一页的新渠道", async (t) => {
  const requestedPages = [];
  const idSorts = new Set();
  t.mock.method(globalThis, "fetch", async (url) => {
    const page = Number(new URL(url).searchParams.get("p"));
    requestedPages.push(page);
    idSorts.add(new URL(url).searchParams.get("id_sort"));
    // 新版 NewAPI 把 p<1 当成第 1 页。
    const start = (Math.max(page, 1) - 1) * 100;
    const items = Array.from({ length: Math.max(0, Math.min(100, 501 - start)) }, (_, index) => ({
      id: start + index + 1,
      name: start + index === 500 ? "小福星-awsb_3-2.9" : `渠道 ${start + index + 1}`,
      status: 1,
    }));
    return { status: 200, text: async () => JSON.stringify({ success: true, data: { total: 501, items } }) };
  });

  const channels = await queryOwnChannels({ baseUrl: "https://own.test", accessToken: "test-token" });
  assert.equal(channels.length, 501);
  assert.equal(channels.totalValidated, true);
  assert.equal(channels.catalogueTotal, 501);
  const { rawGroup, rawGroups, rawModels, modelMapping, tag, responsesWebSocket, routingAmbiguous, configHash, ...last } = channels.at(-1);
  assert.deepEqual(last, { id: 501, name: "小福星-awsb_3-2.9", type: 0, status: 1, baseUrl: "", groups: [], models: [], priority: 0, weight: 0, testModel: null, autoBan: false, responseTimeMs: 0, testTimeMs: 0 });
  assert.deepEqual([rawGroup, rawGroups, rawModels, modelMapping, tag, responsesWebSocket, routingAmbiguous], ["", [""], "", null, "", false, true]);
  assert.match(configHash, /^[a-f0-9]{64}$/);
  assert.deepEqual(channels.map((channel) => channel.id), Array.from({ length: 501 }, (_, index) => index + 1));
  assert.deepEqual(requestedPages, [0, 2, 3, 4, 5, 6], "新版 p=0 已是第 1 页，不能再请求重复的 p=1");
  assert.deepEqual([...idSorts], ["true"], "每一页都要按 id 排序，翻页期间调整渠道优先级不能漏页或重页");
});

test("本站渠道目录缺页或格式错误时明确报错，不把部分列表当成完整列表", async (t) => {
  let malformed = false;
  t.mock.method(globalThis, "fetch", async (url) => {
    const page = Number(new URL(url).searchParams.get("p"));
    const data = malformed ? {} : { total: 101, items: page <= 1
      ? Array.from({ length: 100 }, (_, index) => ({ id: index + 1, name: `渠道 ${index + 1}` }))
      : [] };
    return { status: 200, text: async () => JSON.stringify({ success: true, data }) };
  });
  const station = { baseUrl: "https://own.test", accessToken: "test-token" };

  await assert.rejects(() => queryOwnChannels(station), /分页不完整/);
  malformed = true;
  await assert.rejects(() => queryOwnChannels(station), /列表格式异常/);
});

test("旧版渠道目录没有 total 且每页不足 100 条时仍读完后续页", async (t) => {
  const requestedPages = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    const page = Number(new URL(url).searchParams.get("p"));
    requestedPages.push(page);
    // 旧版 NewAPI 的 p 从 0 开始，data 直接是数组。
    const data = page <= 1 ? [{ id: page + 1, name: `渠道 ${page + 1}`, status: 1 }] : [];
    return { status: 200, text: async () => JSON.stringify({ success: true, data }) };
  });

  const channels = await queryOwnChannels({ baseUrl: "https://own.test", accessToken: "test-token" });
  assert.deepEqual(channels.map((channel) => channel.id), [1, 2], "旧版第 0 页的渠道不能被跳过");
  assert.equal(channels.totalValidated, false, "无 total 的目录不能据一次缺项确认删除");
  assert.deepEqual(requestedPages, [0, 1, 2]);
});

test("渠道目录分页中途换了响应格式时报错，不拼接两种页码口径的结果", async (t) => {
  const requestedPages = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    const page = Number(new URL(url).searchParams.get("p"));
    requestedPages.push(page);
    const items = Array.from({ length: 100 }, (_, index) => ({ id: page * 100 + index + 1, name: `渠道 ${page * 100 + index + 1}` }));
    const data = page === 0 ? items : { total: 300, items };
    return { status: 200, text: async () => JSON.stringify({ success: true, data }) };
  });

  await assert.rejects(() => queryOwnChannels({ baseUrl: "https://own.test", accessToken: "test-token" }), /格式中途变化/);
  assert.deepEqual(requestedPages, [0, 1]);
});

test("渠道目录 total 缩减、重叠、坏 ID 或坏总量拒绝整批目录", async (t) => {
  let mode = "changed";
  t.mock.method(globalThis, "fetch", async (input) => {
    const first = new URL(String(input)).searchParams.get("p") === "0";
    const data = mode === "changed" ? first
      ? { total: 102, items: Array.from({ length: 100 }, (_, i) => ({ id: i + 1 })) }
      : { total: 101, items: [{ id: 102 }] }
      : mode === "duplicate" ? first
        ? { total: 3, items: [{ id: 1 }, { id: 2 }] }
        : { total: 3, items: [{ id: "2" }, { id: 3 }] }
        : mode === "bad-id" ? { total: 1, items: [{ id: null }] }
          : mode === "over-count" ? { total: 1, items: [{ id: 1 }, { id: 2 }] }
            : { total: "", items: [] };
    return { status: 200, text: async () => JSON.stringify({ success: true, data }) };
  });
  // 翻页期间变了的给「列表变了」（稍后再读），格式不对的给「目录格式不对」
  const expected = { changed: "UPSTREAM_LIST_CHANGED", duplicate: "UPSTREAM_LIST_CHANGED", "bad-id": "CHANNEL_CATALOGUE_INVALID",
    "over-count": "UPSTREAM_LIST_CHANGED", "bad-total": "CHANNEL_CATALOGUE_INVALID" };
  for (mode of Object.keys(expected)) {
    await assert.rejects(queryOwnChannels(ownStation), (error) => error.code === expected[mode]);
  }
});

// 上游 Key 列表的替身：tokenData(p) 给出该页 data，其余对账元数据接口固定应答。
function mockUpstreamTokenPages(t, tokenData) {
  const requestedPages = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(String(input));
    let data = null;
    if (url.pathname === "/api/status") data = { quota_per_unit: 100 };
    else if (url.pathname === "/api/user/self/groups") data = { g: { ratio: 1 } };
    else if (url.pathname === "/api/token/") {
      const page = Number(url.searchParams.get("p"));
      requestedPages.push(page);
      data = tokenData(page);
    }
    return data
      ? { status: 200, text: async () => JSON.stringify({ success: true, data }) }
      : { status: 404, text: async () => JSON.stringify({ success: false }) };
  });
  return requestedPages;
}

const upstreamStation = { baseUrl: "https://upstream.test", accessToken: "pat", userId: "42" };
const upstreamToken = (id) => ({ id, user_id: 42, name: `Key ${id}`, status: 1, group: "g" });

test("旧版上游 Key 列表从第 0 页读起，不漏掉第一页", async (t) => {
  // 旧版 NewAPI 的 p 从 0 开始，data 直接是数组，没有 total。
  const requestedPages = mockUpstreamTokenPages(t, (page) => (page <= 1 ? [upstreamToken(page + 1)] : []));

  const metadata = await queryNewApiReconciliationMetadata(upstreamStation);
  assert.deepEqual(metadata.tokens.map((token) => token.id), [1, 2], "旧版第 0 页的 Key 不能被跳过");
  assert.deepEqual(requestedPages, [0, 1, 2]);
});

test("新版上游 Key 列表超过一页时不重复请求与 p=0 相同的 p=1", async (t) => {
  const requestedPages = mockUpstreamTokenPages(t, (page) => {
    // 新版 NewAPI 把 p<1 当成第 1 页。
    const start = (Math.max(page, 1) - 1) * 100;
    return { total: 150, items: Array.from({ length: Math.max(0, Math.min(100, 150 - start)) }, (_, index) => upstreamToken(start + index + 1)) };
  });

  const metadata = await queryNewApiReconciliationMetadata(upstreamStation);
  assert.deepEqual(metadata.tokens.map((token) => token.id), Array.from({ length: 150 }, (_, index) => index + 1));
  assert.deepEqual(requestedPages, [0, 2]);
});

test("上游 Key 列表缺页、格式错误、中途换格式或翻页期间变化时明确报错，不把部分列表当成完整列表", async (t) => {
  let mode = "incomplete";
  mockUpstreamTokenPages(t, (page) => {
    if (mode === "malformed") return {};
    if (mode === "switch") return page === 0 ? [upstreamToken(1)] : { total: 2, items: [upstreamToken(2)] };
    // 共 101 把、按 id 倒序：读完第一页（101…2）后 id 60 被删，id 1 前移进第一页，第二页变空且 total 恰好等于已读数量。
    if (mode === "shrunk") return page <= 1
      ? { total: 101, items: Array.from({ length: 100 }, (_, index) => upstreamToken(101 - index)) }
      : { total: 100, items: [] };
    return { total: 101, items: page <= 1 ? Array.from({ length: 100 }, (_, index) => upstreamToken(index + 1)) : [] };
  });

  await assert.rejects(() => queryNewApiReconciliationMetadata(upstreamStation), /分页不完整/);
  mode = "malformed";
  await assert.rejects(() => queryNewApiReconciliationMetadata(upstreamStation), /列表格式异常/);
  mode = "switch";
  await assert.rejects(() => queryNewApiReconciliationMetadata(upstreamStation), /格式中途变化/);
  mode = "shrunk";
  await assert.rejects(() => queryNewApiReconciliationMetadata(upstreamStation), /翻页期间发生变化/, "漏读的 Key 可能与规则 Key 同名，不能当成完整列表");
});

test("queryRevealedTokenKeys：打码撞了取完整 Key（K2a）：POST /api/token/batch/keys 带 ids，去重，返回 { id: 完整Key }", async (t) => {
  const { queryRevealedTokenKeys } = await import("./providers.js");
  let seenBody = null;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/token/batch/keys") {
      seenBody = { method: init.method, body: JSON.parse(init.body) };
      return { status: 200, text: async () => JSON.stringify({ success: true, data: { keys: { 9: "sk-full-oai", 10: "sk-full-other" } } }) };
    }
    return { status: 404, text: async () => JSON.stringify({ success: false }) };
  });
  const keys = await queryRevealedTokenKeys(upstreamStation, [9, 10, 9]);
  assert.equal(seenBody.method, "POST");
  assert.deepEqual(keys, { 9: "sk-full-oai", 10: "sk-full-other" });
  assert.deepEqual(seenBody.body.ids, [9, 10], "去重");
});

test("queryRevealedTokenKeys（审核 #131 低项）：超过 100 个按 100 一批分批取，一次调用最多 3 批（守 20 分钟 20 次的限流）；超出的不发、不在返回里，不是悄悄截掉还当取全了", async (t) => {
  const { queryRevealedTokenKeys, REVEAL_MAX_BATCHES } = await import("./providers.js");
  const batches = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname !== "/api/token/batch/keys") return { status: 404, text: async () => JSON.stringify({ success: false }) };
    const ids = JSON.parse(init.body).ids;
    batches.push(ids);
    return { status: 200, text: async () => JSON.stringify({ success: true, data: { keys: Object.fromEntries(ids.map((id) => [id, `sk-full-${id}`])) } }) };
  });
  const many = Array.from({ length: 350 }, (_, i) => i + 1);
  const keys = await queryRevealedTokenKeys(upstreamStation, many);
  assert.equal(REVEAL_MAX_BATCHES, 3);
  assert.deepEqual(batches.map((batch) => batch.length), [100, 100, 100], "100 一批，最多 3 批");
  assert.equal(Object.keys(keys).length, 300);
  assert.equal(keys[300], "sk-full-300");
  assert.equal(301 in keys, false, "超出上限的 id 这一轮没取，不在返回里——调用方据此当没读全");
});

test("queryRevealedTokenKeys：没有 api_key:reveal 权限时抛带码的错，和别的权限检查同一条路", async (t) => {
  const { queryRevealedTokenKeys } = await import("./providers.js");
  t.mock.method(globalThis, "fetch", async () =>
    ({ status: 403, text: async () => JSON.stringify({ success: false, message: "The access token lacks the required permission: api_key:reveal", code: "ACCESS_TOKEN_SCOPE_DENIED" }) }));
  const error = await queryRevealedTokenKeys(upstreamStation, [9]).then(() => assert.fail("应该抛错"), (error) => error);
  assert.deepEqual([error.code, error.scope], ["ACCESS_TOKEN_SCOPE_DENIED", "api_key:reveal"]);
});

test("queryRevealedTokenKeys：被限流（429）归成普通的 UPSTREAM_REQUEST_FAILED，不是权限问题——这一轮认不出，下一轮再试，不特殊处理", async (t) => {
  const { queryRevealedTokenKeys } = await import("./providers.js");
  t.mock.method(globalThis, "fetch", async () => ({ status: 429, text: async () => JSON.stringify({ success: false, message: "too many requests" }) }));
  const error = await queryRevealedTokenKeys(upstreamStation, [9]).then(() => assert.fail("应该抛错"), (error) => error);
  assert.equal(error.code, "UPSTREAM_REQUEST_FAILED");
  assert.equal(error.scope, undefined);
});

function mockSub2Billing(t, baseName) {
  const state = { mode: "supported", requests: [], cost: 3.25 };
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(String(input));
    state.requests.push({ url, headers: init?.headers });
    let status = 200;
    let data;
    if (url.pathname === "/api/v1/settings/public") data = { turnstile_enabled: false };
    else if (/\/auth\/(login|refresh)$/.test(url.pathname)) data = { access_token: state.loginToken || "fresh-jwt", refresh_token: "fresh-refresh", expires_in: 3600 };
    else if (url.pathname === "/api/v1/auth/me") {
      if (state.onMe) await state.onMe(url);
      data = { id: state.mode === "changed-identity" ? 43 : state.accountId || 42, email: "user@example.test" };
    }
    else if (url.pathname === "/api/v1/keys") {
      data = { total: 1, items: [{ id: 9, user_id: state.mode === "foreign-key" ? 43 : state.accountId || 42,
        name: "upstream-key", status: "active", group_id: null, key: "raw-call-secret" }] };
    } else if (url.pathname.startsWith("/api/v1/keys/")) { status = 404; data = null; }
    else if (url.pathname === "/api/v1/usage/stats") {
      if (state.onStat) await state.onStat(url);
      if (state.mode === "auth-error") {
        return { status: 403, text: async () => JSON.stringify({ code: 403, message: "denied Bearer raw-secret" }) };
      }
      if (state.mode === "no-stat") { status = 404; data = null; }
      else if (state.mode === "missing-actual") data = { total_cost: 19 };
      else {
        const missingKey = url.searchParams.get("api_key_id") !== "9";
        const future = Date.parse(url.searchParams.get("start_date")) > Date.now();
        if (state.mode === "control-network" && future) throw new Error("temporary failure raw-secret");
        if (missingKey && state.mode !== "ignore-key") { status = 404; data = null; }
        else data = { total_cost: 19, total_actual_cost: future && state.mode !== "ignore-date" ? 0 : state.costFor ? state.costFor(url) : state.cost };
      }
    } else { status = 404; data = null; }
    return { status, text: async () => JSON.stringify({ code: status >= 300 ? status : 0, data }) };
  });
  state.station = { type: "sub2api", baseUrl: `https://${baseName}.test`, accessToken: "jwt" };
  return state;
}

const sub2Day = { startMs: Date.parse("2026-09-29T16:00:00Z"), endMs: Date.parse("2026-09-30T16:00:00Z"), timezone: "Asia/Shanghai" };

test("混合上游元数据以真实 New API 稳定账号验证，不信任配置中的不同用户 ID", async (t) => {
  t.mock.method(globalThis, "fetch", async (input) => {
    const path = new URL(String(input)).pathname;
    const data = path === "/api/user/self" ? { id: 42, quota: 1 }
      : path === "/api/status" ? { quota_per_unit: 100 }
        : path === "/api/user/self/groups" ? { g: { ratio: 1 } }
          : { total: 1, items: [upstreamToken(9)] };
    return { status: 200, text: async () => JSON.stringify({ success: true, data }) };
  });
  const metadata = await queryReconciliationMetadata({ ...upstreamStation, type: "newapi" });
  assert.equal(metadata.accountId, "42");
  assert.equal(metadata.platform, "newapi");
  assert.equal(metadata.capability.state, "supported");
  await assert.rejects(queryReconciliationMetadata({ ...upstreamStation, type: "newapi", userId: "43" }),
    (error) => error.code === "UPSTREAM_IDENTITY_CHANGED");
});

test("调用方给了不久前读到的身份和 /api/status（known），New API 只读分组和 Key 目录；配置的用户 ID 不同照旧报错", async (t) => {
  const paths = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    const data = path === "/api/user/self" ? { id: 42 } : path === "/api/status" ? { quota_per_unit: 100 }
      : path === "/api/user/self/groups" ? { g: { ratio: 1 } } : { total: 1, items: [upstreamToken(9)] };
    return { status: 200, text: async () => JSON.stringify({ success: true, data }) };
  });
  const metadata = await queryReconciliationMetadata({ ...upstreamStation, type: "newapi" }, { known: { accountId: "42", status: { quotaPerUnit: 500000, version: "v1" } } });
  assert.deepEqual([metadata.accountId, metadata.quotaPerUnit, metadata.version], ["42", 500000, "v1"]);
  assert.deepEqual([...new Set(paths)].sort(), ["/api/token/", "/api/user/self/groups"]);
  await assert.rejects(queryReconciliationMetadata({ ...upstreamStation, type: "newapi", userId: "43" }, { known: { accountId: "42", status: { quotaPerUnit: 1, version: "" } } }),
    (error) => error.code === "UPSTREAM_IDENTITY_CHANGED");
  // 沿用的 /api/status 照样按真实响应的规则校验
  await assert.rejects(queryReconciliationMetadata({ ...upstreamStation, type: "newapi" }, { known: { accountId: "42", status: { quotaPerUnit: 0 } } }));
});

test("New API Key 目录里每把 Key 都要属于这个账号：沿用身份、现读身份都核对，对不上就报目录不对", async (t) => {
  let owner = 42;
  t.mock.method(globalThis, "fetch", async (input) => {
    const path = new URL(String(input)).pathname;
    const data = path === "/api/user/self" ? { id: 42 } : path === "/api/status" ? { quota_per_unit: 100 }
      : path === "/api/user/self/groups" ? { g: { ratio: 1 } } : { total: 2, items: [upstreamToken(9), { ...upstreamToken(10), user_id: owner }] };
    return { status: 200, text: async () => JSON.stringify({ success: true, data }) };
  });
  const station = { ...upstreamStation, type: "newapi" };
  const known = { accountId: "42", status: { quotaPerUnit: 100, version: "v" } };
  assert.deepEqual((await queryReconciliationMetadata(station, { known })).tokens.map((token) => token.id), [9, 10]);
  // 不校验 New-Api-User 的分支把别人的 Key 混进来：Key id 撞上也不能当成这个账号的
  owner = 43;
  for (const options of [{ known }, {}]) {
    await assert.rejects(queryReconciliationMetadata(station, options), (error) => error.code === "UPSTREAM_KEY_CATALOGUE_INVALID");
  }
  // 没带 user_id 的也认不出归属：那个版本少了这一项，报「对方的版本不支持」，不当成会自己好的读取问题
  owner = undefined;
  await assert.rejects(queryReconciliationMetadata(station, { known }), (error) => error.code === "UPSTREAM_FEATURE_UNSUPPORTED");
});

test("Sub2API 给了 known 身份：读目录前后都不再读 /api/v1/auth/me", async (t) => {
  const state = mockSub2Billing(t, "sub2-known");
  const metadata = await queryReconciliationMetadata(state.station, { known: { accountId: "42", status: null } });
  const calls = globalThis.fetch.mock.calls.map((call) => new URL(String(call.arguments[0])).pathname);
  assert.equal(metadata.accountId, "42");
  assert.equal(calls.filter((path) => path === "/api/v1/auth/me").length, 0);
  assert.ok(calls.includes("/api/v1/keys"));
});

test("Sub2API JWT 与密码读取相同稳定账号，目录不含密钥且有效会话不重复登录", async (t) => {
  const state = mockSub2Billing(t, "sub2-identity");
  const jwt = await queryReconciliationMetadata(state.station);
  const password = { ...state.station, type: "sub2api-password", email: "user@example.test", password: "test-password",
    s2Tokens: { site: "https://sub2-identity.test:443", accessToken: "shared-old-jwt", refreshToken: "shared-old-refresh", expiresAt: Date.now() + 3600000 } };
  const oldTokens = structuredClone(password.s2Tokens);
  const login = await queryReconciliationMetadata(password);
  assert.equal(jwt.accountId, login.accountId);
  assert.equal(jwt.accountId, "42");
  assert.deepEqual(password.s2Tokens, oldTokens);
  assert.equal(jwt.tokens[0].group, "");
  assert.equal(jwt.tokens[0].status, 1);
  assert.doesNotMatch(JSON.stringify(jwt), /raw-call-secret|test-password|shared-old/);
  state.mode = "foreign-key";
  await assert.rejects(queryReconciliationMetadata(state.station), (error) => error.code === "UPSTREAM_KEY_CATALOGUE_INVALID");
});

test("Sub2API Key 目录 total 中途变化/重复/格式变化不返回部分列表", async (t) => {
  let mode = "changed-total";
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(String(input));
    const item = (id) => ({ id, name: `Key ${id}`, user_id: 42, status: "active", group_id: null });
    const first = url.searchParams.get("page") === "1";
    const data = url.pathname === "/api/v1/auth/me" ? { id: 42 }
      : mode === "changed-total" ? first ? { total: 3, items: [item(1), item(2)] } : { total: 2, items: [] }
        : mode === "duplicate" ? first ? { total: 3, items: [item(1), item(2)] } : { total: 3, items: [item(2)] }
          : { total: 1, items: null };
    return { status: 200, text: async () => JSON.stringify({ code: 0, data }) };
  });
  for (mode of ["changed-total", "duplicate", "malformed"]) {
    await assert.rejects(queryReconciliationMetadata({ type: "sub2api", baseUrl: "https://sub2-pages.test", accessToken: "jwt" }),
      (error) => error.code === "UPSTREAM_KEY_CATALOGUE_INVALID");
  }
});

test("Sub2API 正向非零和 Key/date 负控制通过后可精确取账，真实零保留，授权变化失效能力", async (t) => {
  const state = mockSub2Billing(t, "sub2-verified");
  const metadata = await queryReconciliationMetadata(state.station);
  const input = { token: metadata.tokens[0], metadata, ...sub2Day };
  const first = await queryKeyReconciliationStat(state.station, input);
  assert.equal(first.state, "complete");
  assert.equal(first.amountUsd, 3.25, "不能使用 total_cost 标准计费");
  assert.deepEqual(first.window, sub2Day);
  const main = state.requests.find((item) => item.url.pathname === "/api/v1/usage/stats");
  assert.equal(main.url.searchParams.get("api_key_id"), "9");
  assert.equal(main.url.searchParams.get("start_date"), "2026-09-30");
  assert.equal(main.url.searchParams.get("end_date"), "2026-09-30");
  assert.equal(main.url.searchParams.get("timezone"), "Asia/Shanghai");
  assert.equal((await queryReconciliationMetadata(state.station)).capability.state, "supported");
  const controlCount = state.requests.filter((item) => item.url.pathname.startsWith("/api/v1/keys/")).length;
  state.cost = 0;
  const zero = await queryKeyReconciliationStat(state.station, input);
  assert.equal(zero.amountUsd, 0);
  assert.equal(zero.state, "complete");
  assert.equal(state.requests.filter((item) => item.url.pathname.startsWith("/api/v1/keys/")).length, controlCount);
  const changed = { ...state.station, accessToken: "changed-jwt" };
  const changedMetadata = await queryReconciliationMetadata(changed);
  assert.equal(changedMetadata.capability.state, "unverified");
  const unverifiedZero = await queryKeyReconciliationStat(changed, { ...input, metadata: changedMetadata });
  assert.equal(unverifiedZero.state, "partial");
  assert.equal(unverifiedZero.knownAmountUsd, 0);
  assert.equal(unverifiedZero.amountUsd, null);
  state.mode = "missing-actual";
  await queryKeyReconciliationStat(state.station, input);
  assert.equal((await queryReconciliationMetadata(state.station)).capability.state, "unverified", "接口字段变化必须失效已验证能力");
});

test("Sub2API 忽略 Key/date 过滤或全零样本不会确认完整账单", async (t) => {
  const state = mockSub2Billing(t, "sub2-invalid-filters");
  for (const mode of ["ignore-key", "ignore-date", "supported"]) {
    state.mode = mode;
    if (mode === "supported") state.cost = 0;
    const station = { ...state.station, accessToken: mode };
    const metadata = await queryReconciliationMetadata(station);
    const bill = await queryKeyReconciliationStat(station, { token: metadata.tokens[0], metadata, ...sub2Day });
    assert.equal(bill.state, "partial");
    assert.equal(bill.complete, false);
    assert.equal(bill.amountUsd, null);
    assert.equal(bill.knownAmountUsd, state.cost);
  }
});

test("Sub2API 在途授权更新不能把旧能力证据缓存到新授权", async (t) => {
  const state = mockSub2Billing(t, "sub2-inflight-auth");
  const metadata = await queryReconciliationMetadata(state.station);
  let changed = false;
  state.onStat = () => {
    if (!changed) { changed = true; state.station.accessToken = "edited-jwt"; }
  };
  const first = await queryKeyReconciliationStat(state.station, { token: metadata.tokens[0], metadata, ...sub2Day });
  assert.equal(first.complete, true, "单次临时连接按调用开始时的授权完成；调用模块另行核验在途提交版本");
  const current = await queryReconciliationMetadata(state.station);
  assert.equal(current.capability.state, "unverified");
  state.cost = 0;
  const bill = await queryKeyReconciliationStat(state.station, { token: current.tokens[0], metadata: current, ...sub2Day });
  assert.equal(bill.complete, false);
  assert.equal(bill.knownAmountUsd, 0);
});

test("Sub2API 字段缺失/接口缺失不造零，暂时验证失败保留金额，鉴权错误脱敏", async (t) => {
  const state = mockSub2Billing(t, "sub2-errors");
  const metadata = await queryReconciliationMetadata(state.station);
  const input = { token: metadata.tokens[0], metadata, ...sub2Day };
  for (const mode of ["missing-actual", "no-stat"]) {
    state.mode = mode;
    const bill = await queryKeyReconciliationStat(state.station, input);
    assert.equal(bill.state, "unavailable");
    assert.equal(bill.knownAmountUsd, null);
    assert.equal(bill.capability.state, "unsupported");
  }
  state.mode = "control-network";
  const failedControl = await queryKeyReconciliationStat(state.station, input);
  assert.equal(failedControl.knownAmountUsd, 3.25);
  assert.equal(failedControl.capability.reason, "CAPABILITY_CHECK_FAILED");
  state.mode = "auth-error";
  await assert.rejects(queryKeyReconciliationStat(state.station, input),
    (error) => error.code === "UPSTREAM_AUTH_DENIED" && !error.message.includes("raw-secret"));
  state.mode = "changed-identity";
  await assert.rejects(queryKeyReconciliationStat(state.station, input), (error) => error.code === "UPSTREAM_IDENTITY_CHANGED");
});

test("Sub2API 今日区间截至当前可查，截止点过旧、超前或非零点的历史区间仍拒绝", async (t) => {
  const now = Date.parse("2026-09-30T04:00:00Z"); // 上海 09-30 12:00
  t.mock.method(Date, "now", () => now);
  const state = mockSub2Billing(t, "sub2-live-today");
  const metadata = await queryReconciliationMetadata(state.station);
  const today = { token: metadata.tokens[0], metadata, startMs: Date.parse("2026-09-29T16:00:00Z"), endMs: now, timezone: "Asia/Shanghai" };
  const live = await queryKeyReconciliationStat(state.station, today);
  assert.equal(live.complete, true); assert.equal(live.amountUsd, 3.25);
  assert.deepEqual(live.billingTimezone, { state: "verified", timezone: "Asia/Shanghai" });
  const stats = () => state.requests.filter((item) => item.url.pathname === "/api/v1/usage/stats" && item.url.searchParams.get("api_key_id") === "9");
  assert.deepEqual([stats().at(0).url.searchParams.get("start_date"), stats().at(0).url.searchParams.get("end_date")], ["2026-09-30", "2026-09-30"]);
  assert.equal((await queryKeyReconciliationStat(state.station, { ...today, endMs: now - 5 * 60000 })).complete, true, "截止点落后恰好 5 分钟仍算当前");
  for (const endMs of [now - 5 * 60000 - 1, now + 1000]) {
    await assert.rejects(queryKeyReconciliationStat(state.station, { ...today, endMs }), (error) => error.code === "UPSTREAM_WINDOW_UNSUPPORTED");
  }
  await assert.rejects(queryKeyReconciliationStat(state.station, { ...today, startMs: Date.parse("2026-09-27T16:00:00Z"), endMs: Date.parse("2026-09-28T10:00:00Z") }),
    (error) => error.code === "UPSTREAM_WINDOW_UNSUPPORTED");
  const week = await queryKeyReconciliationStat(state.station, { ...today, startMs: Date.parse("2026-09-23T16:00:00Z") });
  assert.equal(week.complete, true);
  assert.deepEqual([stats().at(-1).url.searchParams.get("start_date"), stats().at(-1).url.searchParams.get("end_date")], ["2026-09-24", "2026-09-30"]);
});

test("Sub2API 账单：午夜切夏令时的那天也算整天（B-T1）；0 点出现两次时只认第一次（B-T1b）", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-11-05T12:00:00Z"));
  const state = mockSub2Billing(t, "sub2-midnight-dst");
  const metadata = await queryReconciliationMetadata(state.station);
  // 返回这次取账是否完整，以及取这把 Key 账单时带的日期和时区（后面还有核验能力的请求，只看第一条）
  const stat = async (window) => {
    const from = state.requests.length;
    const bill = await queryKeyReconciliationStat(state.station, { token: metadata.tokens[0], metadata, ...window });
    const url = state.requests.slice(from).find((item) => item.url.pathname === "/api/v1/usage/stats" && item.url.searchParams.get("api_key_id") === "9").url;
    return [bill.complete, url.searchParams.get("start_date"), url.searchParams.get("end_date"), url.searchParams.get("timezone")];
  };
  // 哈瓦那 03-08 0:00 跳到 1:00，这天从 01:00 −04 开始；原来看钟点是不是 00:00:00，这天和前一天都读不了
  assert.deepEqual(await stat({ startMs: Date.parse("2026-03-08T05:00:00Z"), endMs: Date.parse("2026-03-09T04:00:00Z"), timezone: "America/Havana" }),
    [true, "2026-03-08", "2026-03-08", "America/Havana"]);
  assert.deepEqual(await stat({ startMs: Date.parse("2026-03-07T05:00:00Z"), endMs: Date.parse("2026-03-08T05:00:00Z"), timezone: "America/Havana" }),
    [true, "2026-03-07", "2026-03-07", "America/Havana"]);
  // 亚速尔 10-25 1:00 拨回 0:00：0:00 出现在 00:00Z 和 01:00Z，这天从第一次算
  const azores = { startMs: Date.parse("2026-10-25T00:00:00Z"), endMs: Date.parse("2026-10-26T01:00:00Z"), timezone: "Atlantic/Azores" };
  assert.deepEqual(await stat(azores), [true, "2026-10-25", "2026-10-25", "Atlantic/Azores"]);
  await assert.rejects(stat({ ...azores, startMs: Date.parse("2026-10-25T01:00:00Z") }), (error) => error.code === "UPSTREAM_WINDOW_UNSUPPORTED");
  // 终点落在第二次 0:00：不是一天的开始，当成「截至当前」，早就过了，拒绝（原来当整天照取）
  await assert.rejects(stat({ startMs: Date.parse("2026-10-24T00:00:00Z"), endMs: Date.parse("2026-10-25T01:00:00Z"), timezone: "Atlantic/Azores" }),
    (error) => error.code === "UPSTREAM_WINDOW_UNSUPPORTED");
  // 哈瓦那 11-01 1:00 拨回 0:00：两次 0:00 在 04:00Z 和 05:00Z。B-T1b：起点或终点落在第二次 0:00 都拒绝，第一次的照取
  assert.deepEqual(await stat({ startMs: Date.parse("2026-11-01T04:00:00Z"), endMs: Date.parse("2026-11-02T05:00:00Z"), timezone: "America/Havana" }),
    [true, "2026-11-01", "2026-11-01", "America/Havana"]);
  await assert.rejects(stat({ startMs: Date.parse("2026-11-01T05:00:00Z"), endMs: Date.parse("2026-11-02T05:00:00Z"), timezone: "America/Havana" }),
    (error) => error.code === "UPSTREAM_WINDOW_UNSUPPORTED");
  await assert.rejects(stat({ startMs: Date.parse("2026-10-31T04:00:00Z"), endMs: Date.parse("2026-11-01T05:00:00Z"), timezone: "America/Havana" }),
    (error) => error.code === "UPSTREAM_WINDOW_UNSUPPORTED");
});

test("Sub2API 能力存储：有存储时以存储为准，readOnly 不核验也不改存储，满 7 天重新核验，字段消失时作废", async (t) => {
  let now = Date.parse("2026-10-01T04:00:00Z");
  t.mock.method(Date, "now", () => now);
  const state = mockSub2Billing(t, "sub2-capability-store"), rows = new Map(), writes = [];
  const store = { get: async (identity) => rows.get(identity) ?? null,
    set: async (identity, value) => { writes.push("set"); rows.set(identity, structuredClone(value)); },
    delete: async (identity) => { writes.push("delete"); rows.delete(identity); } };
  const controls = () => state.requests.filter((item) => item.url.pathname.startsWith("/api/v1/keys/")).length;
  const metadata = await queryReconciliationMetadata(state.station, { capabilityStore: store });
  assert.equal(metadata.capability.state, "unverified");
  const input = { token: metadata.tokens[0], metadata, ...sub2Day, capabilityStore: store };
  const readOnly = await queryKeyReconciliationStat(state.station, { ...input, readOnly: true });
  assert.deepEqual([readOnly.state, readOnly.knownAmountUsd, readOnly.amountUsd], ["partial", 3.25, null]);
  assert.equal(controls(), 0); assert.deepEqual(writes, []);
  const verified = await queryKeyReconciliationStat(state.station, input);
  assert.equal(verified.complete, true); assert.equal(controls(), 1); assert.deepEqual(writes, ["set"]);
  assert.equal([...rows.values()][0].verifiedAt, now);
  assert.doesNotMatch(JSON.stringify([...rows]), /jwt|raw-/, "存储只有身份摘要和能力结论");
  assert.equal((await queryReconciliationMetadata(state.station, { capabilityStore: store })).capability.state, "supported");
  // 不带存储核验一次，进程内缓存里就有了同一身份的结果；带着空存储时仍不能借用它。
  await queryKeyReconciliationStat(state.station, { ...input, capabilityStore: undefined }); assert.equal(controls(), 2);
  assert.equal((await queryReconciliationMetadata(state.station)).capability.state, "supported");
  const empty = { get: async () => null, set: async () => {}, delete: async () => {} };
  assert.equal((await queryReconciliationMetadata(state.station, { capabilityStore: empty })).capability.state, "unverified", "空存储不借用进程内缓存");
  const emptyBill = await queryKeyReconciliationStat(state.station, { ...input, capabilityStore: empty, readOnly: true });
  assert.deepEqual([emptyBill.state, emptyBill.amountUsd], ["partial", null]);
  now += 7 * 86400000 - 1;
  await queryKeyReconciliationStat(state.station, input); assert.equal(controls(), 2, "7 天内沿用");
  now += 1;
  await queryKeyReconciliationStat(state.station, { ...input, readOnly: true }); assert.equal(controls(), 2, "readOnly 到期也不核验");
  await queryKeyReconciliationStat(state.station, input); assert.equal(controls(), 3, "满 7 天重新核验");
  assert.equal([...rows.values()][0].verifiedAt, now);
  state.mode = "missing-actual";
  await queryKeyReconciliationStat(state.station, { ...input, readOnly: true }); assert.equal(rows.size, 1, "readOnly 不删除");
  const missing = await queryKeyReconciliationStat(state.station, input);
  assert.equal(missing.capability.state, "unsupported"); assert.equal(rows.size, 0); assert.deepEqual(writes, ["set", "set", "delete"]);
  state.mode = "supported";
  const broken = { get: async () => { throw new Error("db down"); }, set: async () => { throw new Error("db down"); }, delete: async () => { throw new Error("db down"); } };
  const degraded = await queryKeyReconciliationStat(state.station, { ...input, capabilityStore: broken });
  assert.equal(degraded.complete, true, "存储读写失败不影响本次核验结果");
});

test("Sub2API 能力存储收到的是进程内的 sha256 身份：存储对象上多出来的字段（例如 S3 的 identityKey）不改变身份，库里怎么存由存储自己管", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-10-01T04:00:00Z"));
  const state = mockSub2Billing(t, "sub2-hmac-identity"), rows = new Map();
  const store = (identityKey) => ({ identityKey, get: async (identity) => rows.get(identity) ?? null,
    set: async (identity, value) => { rows.set(identity, structuredClone(value)); }, delete: async (identity) => { rows.delete(identity); } });
  const metadata = await queryReconciliationMetadata(state.station, { capabilityStore: store("billing-key-A") });
  await queryKeyReconciliationStat(state.station, { token: metadata.tokens[0], metadata, ...sub2Day, capabilityStore: store("billing-key-A") });
  const digest = createHash("sha256").update(JSON.stringify(["https://sub2-hmac-identity.test", "42", "Asia/Shanghai", "token", "jwt", null])).digest("hex");
  assert.deepEqual([...rows.keys()], [digest]);
  assert.equal((await queryReconciliationMetadata(state.station, { capabilityStore: store("billing-key-B") })).capability.state, "supported");
});

// 内存能力存储：rows 是存储内容，writes 记录保存/删除顺序；测试可直接替换 get/set/delete 模拟故障。
function memoryCapabilityStore() {
  const rows = new Map(), writes = [];
  return { rows, writes, get: async (identity) => rows.get(identity) ?? null,
    set: async (identity, value) => { writes.push("set"); rows.set(identity, structuredClone(value)); },
    delete: async (identity) => { writes.push("delete"); rows.delete(identity); } };
}

test("Sub2API 到期重新核验未通过时作废并 1 小时内不再核验，核验请求出错时沿用旧结果并 10 分钟内不再核验", async (t) => {
  let now = Date.parse("2026-11-02T04:00:00Z");
  t.mock.method(Date, "now", () => now);
  const state = mockSub2Billing(t, "sub2-reverify-backoff"), store = memoryCapabilityStore();
  const controls = () => state.requests.filter((item) => item.url.pathname.startsWith("/api/v1/keys/")).length;
  const bill = async (station) => {
    const metadata = await queryReconciliationMetadata(station, { capabilityStore: store });
    return queryKeyReconciliationStat(station, { token: metadata.tokens[0], metadata, ...sub2Day, capabilityStore: store });
  };
  const rejected = { ...state.station, accessToken: "rejected-jwt" }, failing = { ...state.station, accessToken: "failing-jwt" };
  assert.equal((await bill(rejected)).complete, true); assert.equal((await bill(failing)).complete, true);
  assert.equal(controls(), 2); assert.equal(store.rows.size, 2);

  now += 7 * 86400000;
  state.mode = "ignore-date";
  const forgotten = await bill(rejected);
  assert.deepEqual([forgotten.state, forgotten.amountUsd, forgotten.capability.state], ["partial", null, "unverified"]);
  assert.equal(controls(), 3); assert.equal(store.rows.size, 1, "上游不再按日期过滤时作废已存的核验结果");
  state.mode = "supported";
  now += 60 * 60000 - 1;
  assert.equal((await bill(rejected)).complete, false); assert.equal(controls(), 3, "未通过后 1 小时内不再发对照请求");
  now += 1;
  assert.equal((await bill(rejected)).complete, true); assert.equal(controls(), 4, "退避结束后重新核验");

  state.mode = "control-network";
  const kept = await bill(failing);
  assert.deepEqual([kept.complete, kept.amountUsd, kept.capability.state], [true, 3.25, "supported"], "核验请求出错时沿用到期前的结果");
  assert.equal(controls(), 5); assert.equal(store.rows.size, 2, "出错不删除已存结果");
  state.mode = "supported";
  now += 10 * 60000 - 1;
  assert.equal((await bill(failing)).complete, true); assert.equal(controls(), 5, "出错后 10 分钟内不再发对照请求");
  now += 1;
  await bill(failing); assert.equal(controls(), 6);
  assert.deepEqual(store.writes, ["set", "set", "delete", "set", "set"]);
});

test("Sub2API 同一身份并发观测只发一组对照请求", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-11-04T04:00:00Z"));
  const state = mockSub2Billing(t, "sub2-verify-inflight"), store = memoryCapabilityStore();
  const metadata = await queryReconciliationMetadata(state.station, { capabilityStore: store });
  const input = { token: metadata.tokens[0], metadata, ...sub2Day, capabilityStore: store };
  let entered, release, secondRead;
  const reached = new Promise((resolve) => { entered = resolve; }), held = new Promise((resolve) => { release = resolve; });
  state.onStat = async (url) => {
    if (url.searchParams.get("api_key_id") === String(Number.MAX_SAFE_INTEGER)) { entered(); await held; }
  };
  const first = queryKeyReconciliationStat(state.station, input);
  await reached;
  // 第一组对照请求挂起期间，第二次观测读到存储为空，也要去核验。
  const read = new Promise((resolve) => { secondRead = resolve; }), get = store.get;
  store.get = async (identity) => { secondRead(); return get(identity); };
  const second = queryKeyReconciliationStat(state.station, input);
  await read; await new Promise(setImmediate);
  release();
  const bills = await Promise.all([first, second]);
  assert.deepEqual(bills.map((bill) => bill.complete), [true, true]);
  assert.equal(state.requests.filter((item) => item.url.pathname.startsWith("/api/v1/keys/")).length, 1);
  assert.equal(state.requests.filter((item) => item.url.searchParams.get("api_key_id") === String(Number.MAX_SAFE_INTEGER)).length, 1);
});

test("Sub2API 能力存储删除失败时进程内记下作废，只读查询不再按存储里残留的结果确认，下次观测重试删除", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-11-06T04:00:00Z"));
  const warn = t.mock.method(console, "warn", () => {});
  const state = mockSub2Billing(t, "sub2-revoke-pending"), store = memoryCapabilityStore();
  const metadata = await queryReconciliationMetadata(state.station, { capabilityStore: store });
  const input = { token: metadata.tokens[0], metadata, ...sub2Day, capabilityStore: store };
  assert.equal((await queryKeyReconciliationStat(state.station, input)).complete, true);
  const remove = store.delete;
  store.delete = async () => { throw new Error("db down"); };
  state.mode = "missing-actual";
  await queryKeyReconciliationStat(state.station, input);
  assert.equal(store.rows.size, 1, "删除失败，存储里还留着旧结果");
  assert.match(warn.mock.calls.at(-1).arguments[0], /删除失败/);
  state.mode = "supported";
  const readOnly = await queryKeyReconciliationStat(state.station, { ...input, readOnly: true });
  assert.deepEqual([readOnly.state, readOnly.amountUsd], ["partial", null], "作废标记优先于存储里残留的结果");
  assert.equal((await queryReconciliationMetadata(state.station, { capabilityStore: store })).capability.state, "unverified");
  store.delete = remove; state.mode = "missing-actual";
  await queryKeyReconciliationStat(state.station, input);
  assert.equal(store.rows.size, 0); assert.deepEqual(store.writes, ["set", "delete"]);
  state.mode = "supported";
  assert.equal((await queryKeyReconciliationStat(state.station, input)).complete, true, "重新核验通过后恢复");
  assert.equal((await queryKeyReconciliationStat(state.station, { ...input, readOnly: true })).complete, true);
});

test("Sub2API 能力作废没删成以后，零消费、核验没通过、核验退避期间的观测也再删一次，重启后不会复活", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-11-07T04:00:00Z"));
  t.mock.method(console, "warn", () => {});
  const state = mockSub2Billing(t, "sub2-revoke-retry"), store = memoryCapabilityStore();
  const metadata = await queryReconciliationMetadata(state.station, { capabilityStore: store });
  const input = { token: metadata.tokens[0], metadata, ...sub2Day, capabilityStore: store };
  // 上游不再给实际扣费时作废，删除失败：进程内记着作废，存储里还留着
  const failRevoke = async () => {
    const remove = store.delete;
    store.delete = async () => { throw new Error("db down"); };
    state.mode = "missing-actual";
    await queryKeyReconciliationStat(state.station, input);
    assert.equal(store.rows.size, 1, "删除失败，存储里还留着旧结果");
    store.delete = remove;
  };
  assert.equal((await queryKeyReconciliationStat(state.station, input)).complete, true);
  const [[identity, saved]] = store.rows;
  // 这次核验通过、要记下新结果：存下新的，不补删
  await failRevoke();
  state.mode = "supported";
  assert.equal((await queryKeyReconciliationStat(state.station, input)).complete, true);
  assert.equal(store.rows.size, 1);
  assert.equal(store.writes.at(-1), "set", "要记下新结果时不补删");
  await failRevoke();
  // 零消费：不核验，也再删一次
  state.mode = "supported"; state.cost = 0;
  await queryKeyReconciliationStat(state.station, input);
  assert.equal(store.rows.size, 0, "零消费时也重试删除");
  // 核验没通过（上游不按日期过滤）：再删一次
  store.rows.set(identity, structuredClone(saved));
  await failRevoke();
  state.mode = "ignore-date"; state.cost = 3.25;
  await queryKeyReconciliationStat(state.station, input);
  assert.equal(store.rows.size, 0, "核验没通过时也重试删除");
  // 核验退避期间（上一步没通过，1 小时内不再核验）：再删一次
  store.rows.set(identity, structuredClone(saved));
  await failRevoke();
  state.mode = "supported";
  assert.equal((await queryKeyReconciliationStat(state.station, input)).complete, false);
  assert.equal(store.rows.size, 0, "退避期间也重试删除");
});

test("Sub2API 作废补删不会删掉并发观测刚存下的新结果", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-11-07T04:00:00Z"));
  t.mock.method(console, "warn", () => {});
  const state = mockSub2Billing(t, "sub2-revoke-race"), store = memoryCapabilityStore();
  const metadata = await queryReconciliationMetadata(state.station, { capabilityStore: store });
  const input = { token: metadata.tokens[0], metadata, ...sub2Day, capabilityStore: store };
  assert.equal((await queryKeyReconciliationStat(state.station, input)).complete, true);
  // 作废时删除失败：进程内记着作废，存储里还留着
  const remove = store.delete;
  store.delete = async () => { throw new Error("db down"); };
  state.mode = "missing-actual";
  await queryKeyReconciliationStat(state.station, input);
  store.delete = remove; state.mode = "supported";
  // B 当天零消费；它等账号复核的时候，A 核验通过、存下新结果
  let meCalls = 0, ranA = false;
  state.onMe = async () => {
    meCalls += 1;
    if (meCalls !== 2 || ranA) return;
    ranA = true; state.cost = 3.25;
    assert.equal((await queryKeyReconciliationStat(state.station, input)).complete, true);
    state.cost = 0;
  };
  state.cost = 0;
  await queryKeyReconciliationStat(state.station, input);
  assert.equal(ranA, true);
  assert.equal(store.rows.size, 1, "B 没把 A 刚存下的新结果删掉");
  assert.equal(store.writes.at(-1), "set");
});

// 作废删除失败一次（进程内记着作废，存储里还留着），给下面三个交错用例用
async function revokeWithFailedDelete(t, baseName) {
  t.mock.method(Date, "now", () => Date.parse("2026-11-07T04:00:00Z"));
  t.mock.method(console, "warn", () => {});
  const state = mockSub2Billing(t, baseName), store = memoryCapabilityStore();
  const metadata = await queryReconciliationMetadata(state.station, { capabilityStore: store });
  const input = { token: metadata.tokens[0], metadata, ...sub2Day, capabilityStore: store };
  assert.equal((await queryKeyReconciliationStat(state.station, input)).complete, true);
  const remove = store.delete;
  store.delete = async () => { throw new Error("db down"); };
  state.mode = "missing-actual";
  await queryKeyReconciliationStat(state.station, input);
  store.delete = remove; state.mode = "supported";
  assert.equal(store.rows.size, 1);
  return { state, store, input };
}

test("Sub2API 保存新结果前就清掉作废标记：保存已经写进库、回包还没到时，并发的零消费观测不补删", async (t) => {
  const { state, store, input } = await revokeWithFailedDelete(t, "sub2-save-inflight");
  const save = store.set;
  let release, written;
  const gate = new Promise((resolve) => { release = resolve; });
  const wrote = new Promise((resolve) => { written = resolve; });
  store.set = async (identity, value) => { await save(identity, value); written(); await gate; };
  const a = queryKeyReconciliationStat(state.station, input);
  await wrote;
  state.cost = 0;
  await queryKeyReconciliationStat(state.station, input);
  release();
  assert.equal((await a).complete, true);
  assert.equal(store.rows.size, 1, "零消费那条没删掉已经写进库的新结果");
});

test("Sub2API 核验通过但保存没成：作废标记不放回，之后零消费的观测不删库里那条", async (t) => {
  const { state, store, input } = await revokeWithFailedDelete(t, "sub2-save-failed");
  const save = store.set;
  store.set = async () => { throw new Error("db down"); };
  assert.equal((await queryKeyReconciliationStat(state.station, input)).complete, true);
  store.set = save; state.cost = 0;
  await queryKeyReconciliationStat(state.station, input);
  assert.equal(store.rows.size, 1, "这次核验推翻了作废，库里那条（结论一样、时间早一些）留着");
  assert.equal(store.writes.at(-1), "set");
});

test("Sub2API 补删没成时，别的观测的保存还在路上：不再记作废，之后零消费的观测不删它存下的新结果", async (t) => {
  const { state, store, input } = await revokeWithFailedDelete(t, "sub2-delete-before-save");
  const remove = store.delete, save = store.set;
  let failDelete, deleting, releaseSave, saving;
  const deleteGate = new Promise((resolve) => { failDelete = resolve; });
  const deleteStarted = new Promise((resolve) => { deleting = resolve; });
  const saveGate = new Promise((resolve) => { releaseSave = resolve; });
  const saveStarted = new Promise((resolve) => { saving = resolve; });
  store.delete = async () => { deleting(); await deleteGate; throw new Error("db down"); };
  store.set = async (identity, value) => { saving(); await saveGate; await save(identity, value); };
  // B（零消费）补删卡在路上；A 核验通过、开始保存（还没回来）；B 的删除先报错；再放 A 的保存回来
  state.cost = 0;
  const b = queryKeyReconciliationStat(state.station, input);
  await deleteStarted;
  state.cost = 3.25;
  const a = queryKeyReconciliationStat(state.station, input);
  await saveStarted;
  failDelete();
  await b;
  releaseSave();
  assert.equal((await a).complete, true);
  store.delete = remove; store.set = save; state.cost = 0;
  await queryKeyReconciliationStat(state.station, input);
  assert.equal(store.rows.size, 1, "A 存下的新结果还在");
  assert.equal(store.writes.at(-1), "set");
});

test("Sub2API 补删没成、而期间别的观测已经存下新结果：不再记作废，之后零消费的观测不删新结果", async (t) => {
  const { state, store, input } = await revokeWithFailedDelete(t, "sub2-delete-late");
  const remove = store.delete;
  let fail, deleting;
  const failing = new Promise((resolve) => { fail = resolve; });
  const started = new Promise((resolve) => { deleting = resolve; });
  store.delete = async () => { deleting(); await failing; throw new Error("db down"); };
  // B（零消费）补删，删除卡在路上；这期间 A 核验通过、存下新结果；然后 B 的删除报错
  state.cost = 0;
  const b = queryKeyReconciliationStat(state.station, input);
  await started;
  state.cost = 3.25;
  assert.equal((await queryKeyReconciliationStat(state.station, input)).complete, true);
  fail();
  await b;
  store.delete = remove; state.cost = 0;
  await queryKeyReconciliationStat(state.station, input);
  assert.equal(store.rows.size, 1, "A 存下的新结果还在");
  assert.equal(store.writes.at(-1), "set");
});

test("Sub2API 能力存储读写失败按未核验处理，并按操作 10 分钟记一次告警", async (t) => {
  let now = Date.parse("2026-11-08T04:00:00Z");
  t.mock.method(Date, "now", () => now);
  const warn = t.mock.method(console, "warn", () => {});
  const state = mockSub2Billing(t, "sub2-store-warn");
  const broken = { get: async () => { throw new Error("db down"); }, set: async () => { throw new Error("db down"); }, delete: async () => {} };
  const metadata = await queryReconciliationMetadata(state.station, { capabilityStore: broken });
  assert.equal(metadata.capability.state, "unverified");
  const input = { token: metadata.tokens[0], metadata, ...sub2Day, capabilityStore: broken };
  assert.equal((await queryKeyReconciliationStat(state.station, input)).complete, true, "本次核验通过，金额照常确认");
  const logged = () => warn.mock.calls.map((call) => call.arguments[0]);
  assert.ok(logged().some((message) => message.includes("读取失败")) && logged().some((message) => message.includes("保存失败")));
  assert.ok(logged().every((message) => !/jwt|raw-/.test(message)));
  const count = warn.mock.callCount();
  now += 10 * 60000 - 1;
  await queryKeyReconciliationStat(state.station, input); assert.equal(warn.mock.callCount(), count, "同类错误 10 分钟内只记一次");
  now += 1;
  await queryKeyReconciliationStat(state.station, input); assert.equal(warn.mock.callCount(), count + 2);
});

test("Sub2API 读取期间账号变化：只读查询不动能力存储，观测才删除", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-11-10T04:00:00Z"));
  const state = mockSub2Billing(t, "sub2-readonly-identity"), store = memoryCapabilityStore();
  const metadata = await queryReconciliationMetadata(state.station, { capabilityStore: store });
  const input = { token: metadata.tokens[0], metadata, ...sub2Day, capabilityStore: store };
  await queryKeyReconciliationStat(state.station, input); assert.equal(store.rows.size, 1);
  state.onStat = () => { state.accountId = 43; };
  await assert.rejects(queryKeyReconciliationStat(state.station, { ...input, readOnly: true }), { code: "UPSTREAM_IDENTITY_CHANGED" });
  assert.equal(store.rows.size, 1); assert.deepEqual(store.writes, ["set"]);
  state.accountId = 42;
  await assert.rejects(queryKeyReconciliationStat(state.station, input), { code: "UPSTREAM_IDENTITY_CHANGED" });
  assert.equal(store.rows.size, 0); assert.deepEqual(store.writes, ["set", "delete"]);
});

test("Sub2API 仅自然日，拒绝滚动窗口/未结束日，夏令时 23 小时日仍完整", async (t) => {
  const state = mockSub2Billing(t, "sub2-natural-days");
  const metadata = await queryReconciliationMetadata(state.station);
  const input = { token: metadata.tokens[0], metadata, ...sub2Day };
  await assert.rejects(queryKeyReconciliationStat(state.station, { ...input, startMs: input.startMs + 3600000 }),
    (error) => error.code === "UPSTREAM_WINDOW_UNSUPPORTED");
  await assert.rejects(queryKeyReconciliationStat(state.station, { ...input, startMs: Date.parse("2099-01-01T00:00:00Z"),
    endMs: Date.parse("2099-01-02T00:00:00Z"), timezone: "UTC" }), (error) => error.code === "UPSTREAM_WINDOW_PENDING");
  const dst = await queryKeyReconciliationStat(state.station, { ...input, startMs: Date.parse("2026-03-08T05:00:00Z"),
    endMs: Date.parse("2026-03-09T04:00:00Z"), timezone: "America/New_York" });
  assert.equal(dst.state, "complete");
  const query = state.requests.filter((item) => item.url.pathname === "/api/v1/usage/stats").at(-3).url;
  assert.equal(query.searchParams.get("start_date"), "2026-03-08");
  assert.equal(query.searchParams.get("end_date"), "2026-03-08");
});

test("U05 Sub2API Key/date能力保留，账单时区按业务时区视为已核验", async (t) => {
  const state = mockSub2Billing(t, "u05-billing-timezone");
  // 不探测上游是否真按 timezone 参数切日：Sub2API 部署统一按上海时区计费，按约定直接视为已核验。
  state.costFor = (url) => url.searchParams.get("timezone") === "Asia/Shanghai" ? 3.25 : 0;
  const metadata = await queryReconciliationMetadata(state.station, { timezone: sub2Day.timezone });
  assert.deepEqual(metadata.billingTimezone, { state: "verified", timezone: "Asia/Shanghai" });
  const bill = await queryKeyReconciliationStat(state.station, { token: metadata.tokens[0], metadata, ...sub2Day });
  assert.equal(bill.capability.state, "supported"); assert.equal(bill.amountUsd, 3.25); assert.equal(bill.actualCostUsd, 3.25);
  assert.deepEqual(bill.window, sub2Day); assert.deepEqual(bill.billingTimezone, metadata.billingTimezone);
  assert.equal((await queryReconciliationMetadata(state.station)).capability.state, "supported", "Key/date capability survives in the process cache");
  assert.doesNotMatch(JSON.stringify([metadata, bill]), /raw-call-secret|fresh-jwt|fresh-refresh/);
});

test("U05 Sub2API sequential两时区零值不借证据，canonical zone别名复用同一实际证据", async (t) => {
  const state = mockSub2Billing(t, "u05-sequential-zone"), shanghai = await queryReconciliationMetadata(state.station);
  await queryKeyReconciliationStat(state.station, { token: shanghai.tokens[0], metadata: shanghai, ...sub2Day });
  const utcWindow = { startMs: Date.parse("2026-09-30T00:00:00Z"), endMs: Date.parse("2026-10-01T00:00:00Z"), timezone: "UTC" };
  const utc = await queryReconciliationMetadata(state.station, { timezone: "Etc/UTC" }); assert.equal(utc.capability.state, "unverified");
  assert.equal(utc.billingTimezone.timezone, "UTC"); state.cost = 0;
  const zero = await queryKeyReconciliationStat(state.station, { token: utc.tokens[0], metadata: utc, ...utcWindow });
  assert.equal(zero.complete, false); assert.equal(zero.amountUsd, null); assert.equal(zero.knownAmountUsd, 0); assert.equal(zero.actualCostUsd, 0);
  assert.equal((await queryReconciliationMetadata(state.station)).capability.state, "supported");
  state.cost = 3.25; await queryKeyReconciliationStat(state.station, { token: utc.tokens[0], metadata: utc, ...utcWindow, timezone: "Etc/UTC" });
  const verifiedUTC = await queryReconciliationMetadata(state.station, { timezone: "UTC" }); assert.equal(verifiedUTC.capability.state, "supported");
  const controlCount = state.requests.filter((item) => item.url.pathname.startsWith("/api/v1/keys/")).length;
  state.cost = 0;
  const provenZero = await queryKeyReconciliationStat(state.station, { token: utc.tokens[0], metadata: verifiedUTC, ...utcWindow });
  assert.equal(provenZero.amountUsd, 0); assert.deepEqual(provenZero.billingTimezone, { state: "verified", timezone: "UTC" });
  assert.equal(state.requests.filter((item) => item.url.pathname.startsWith("/api/v1/keys/")).length, controlCount);
});

test("U05 Sub2API concurrent两时区pending正样本不能使另一时区真实零变成已核验", async (t) => {
  const state = mockSub2Billing(t, "u05-concurrent-zone");
  const shanghai = await queryReconciliationMetadata(state.station), utc = await queryReconciliationMetadata(state.station, { timezone: "UTC" });
  let entered, release, held = false; const reached = new Promise((resolve) => { entered = resolve; });
  state.costFor = (url) => url.searchParams.get("timezone") === "Asia/Shanghai" ? 3.25 : 0;
  state.onStat = async (url) => {
    if (!held && url.searchParams.get("timezone") === "Asia/Shanghai") {
      held = true; entered(); await new Promise((resolve) => { release = resolve; });
    }
  };
  const pending = queryKeyReconciliationStat(state.station, { token: shanghai.tokens[0], metadata: shanghai, ...sub2Day }); await reached;
  const utcInput = { token: utc.tokens[0], metadata: utc, startMs: Date.parse("2026-09-30T00:00:00Z"), endMs: Date.parse("2026-10-01T00:00:00Z"), timezone: "UTC" };
  const before = await queryKeyReconciliationStat(state.station, utcInput); assert.equal(before.complete, false); assert.equal(before.knownAmountUsd, 0);
  release(); assert.equal((await pending).capability.state, "supported");
  const after = await queryKeyReconciliationStat(state.station, utcInput); assert.equal(after.complete, false); assert.equal(after.knownAmountUsd, 0);
  assert.equal((await queryReconciliationMetadata(state.station, { timezone: "UTC" })).capability.state, "unverified");
});

test("U05 Sub2API在途账号变化不污染旧或新账号zone缓存，自动密码JWT不作新授权", async (t) => {
  const state = mockSub2Billing(t, "u05-account-cache"), metadata = await queryReconciliationMetadata(state.station, { timezone: "UTC" });
  const window = { startMs: Date.parse("2026-09-30T00:00:00Z"), endMs: Date.parse("2026-10-01T00:00:00Z"), timezone: "UTC" };
  state.onStat = () => { state.accountId = 43; };
  await assert.rejects(queryKeyReconciliationStat(state.station, { token: metadata.tokens[0], metadata, ...window }), { code: "UPSTREAM_IDENTITY_CHANGED" });
  state.onStat = null; state.cost = 0;
  const changed = await queryReconciliationMetadata(state.station, { timezone: "UTC" }); assert.equal(changed.accountId, "43"); assert.equal(changed.capability.state, "unverified");
  state.accountId = 42;
  const original = await queryReconciliationMetadata(state.station, { timezone: "UTC" }); assert.equal(original.capability.state, "unverified");
  const zero = await queryKeyReconciliationStat(state.station, { token: original.tokens[0], metadata: original, ...window }); assert.equal(zero.complete, false); assert.equal(zero.knownAmountUsd, 0);
  const password = { ...state.station, type: "sub2api-password", email: "user@example.test", password: "saved-password", authVersion: 1,
    s2Tokens: { site: "https://u05-account-cache.test:443", accessToken: "stored-auto-jwt", refreshToken: "stored-auto-refresh", expiresAt: Date.now() + 3600000 } };
  state.cost = 3.25; const pw = await queryReconciliationMetadata(password, { timezone: "UTC" });
  await queryKeyReconciliationStat(password, { token: pw.tokens[0], metadata: pw, ...window });
  state.loginToken = "rotated-auto-jwt";
  assert.equal((await queryReconciliationMetadata(password, { timezone: "UTC" })).capability.state, "supported");
  // 凭据不变的重新授权仍是同一部署同一账号，沿用核验结果；换了密码就是新身份，要重新核验。
  assert.equal((await queryReconciliationMetadata({ ...password, authVersion: 2 }, { timezone: "UTC" })).capability.state, "supported");
  assert.equal((await queryReconciliationMetadata({ ...password, password: "changed-password" }, { timezone: "UTC" })).capability.state, "unverified");
});

test("U05 Sub2API能力缓存使用捕获的实际账号，调用方metadata在途变化不能写入另一个账号", async (t) => {
  const state = mockSub2Billing(t, "u05-captured-account"), metadata = await queryReconciliationMetadata(state.station);
  state.onStat = () => { metadata.accountId = "43"; metadata.tokens[0].id = 10; };
  const bill = await queryKeyReconciliationStat(state.station, { token: { ...metadata.tokens[0] }, metadata, ...sub2Day });
  assert.equal(bill.amountUsd, 3.25); assert.equal((await queryReconciliationMetadata(state.station)).capability.state, "supported");
  state.onStat = null; state.accountId = 43;
  assert.equal((await queryReconciliationMetadata(state.station)).capability.state, "unverified");
});

test("U05 NewAPI上海/UTC同absolute窗口和DST23/25h两侧epoch过滤保持verified及原窗口", async (t) => {
  const { queryOwnChannelRevenue } = await import("./providers.js"), requests = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(String(input)); requests.push(url);
    const data = url.pathname === "/api/user/self" ? { id: 42 }
      : url.pathname === "/api/status" ? { quota_per_unit: 100 }
        : url.pathname === "/api/user/self/groups" ? { g: { ratio: 1 } }
          : url.pathname === "/api/token/" ? { total: 1, items: [upstreamToken(9)] } : { quota: 325 };
    return { status: 200, text: async () => JSON.stringify({ success: true, data }) };
  });
  const station = { ...upstreamStation, type: "newapi" }, windows = [
    { ...sub2Day }, { ...sub2Day, timezone: "UTC" },
    { startMs: Date.parse("2026-03-08T05:00:00Z"), endMs: Date.parse("2026-03-09T04:00:00Z"), timezone: "America/New_York" },
    { startMs: Date.parse("2026-11-01T04:00:00Z"), endMs: Date.parse("2026-11-02T05:00:00Z"), timezone: "America/New_York" },
  ];
  for (const window of windows) {
    const metadata = await queryReconciliationMetadata(station, { timezone: window.timezone });
    const bill = await queryKeyReconciliationStat(station, { token: metadata.tokens[0], metadata, ...window });
    const own = await queryOwnChannelRevenue(station, { exclusion: NO_TEST_LOGS, channelIds: [1], ...window });
    for (const evidence of [metadata, bill, own]) assert.deepEqual(evidence.billingTimezone, { state: "verified", timezone: window.timezone });
    assert.deepEqual(bill.window, window); assert.deepEqual(own.window, window); assert.equal(bill.amountUsd, 3.25); assert.equal(own.amountUsd, 3.25);
    for (const url of requests.filter((item) => ["/api/log/self/stat", "/api/log/stat"].includes(item.pathname)).slice(-2)) {
      assert.equal(url.searchParams.get("start_timestamp"), String(window.startMs / 1000));
      assert.equal(url.searchParams.get("end_timestamp"), String(window.endMs / 1000 - 1)); assert.equal(url.searchParams.get("type"), "2");
      assert.equal(url.searchParams.has("timezone"), false);
    }
  }
  assert.equal((windows[2].endMs - windows[2].startMs) / 3600000, 23); assert.equal((windows[3].endMs - windows[3].startMs) / 3600000, 25);
  await assert.rejects(queryReconciliationMetadata(station, { timezone: "invalid/zone" }), { code: "UPSTREAM_WINDOW_UNSUPPORTED" });
});

test("U05 NewAPI metadata捕获起始授权，self在途编辑不会混入新PAT目录", async (t) => {
  const station = { ...upstreamStation, type: "newapi" }, tokens = [];
  t.mock.method(globalThis, "fetch", async (input, options) => {
    const path = new URL(input).pathname; if (path !== "/api/status") tokens.push(options.headers.Authorization);
    if (path === "/api/user/self") station.accessToken = "edited-pat";
    const data = path === "/api/user/self" ? { id: 42 } : path === "/api/status" ? { quota_per_unit: 100 }
      : path === "/api/user/self/groups" ? { g: { ratio: 1 } } : { total: 1, items: [upstreamToken(9)] };
    return { status: 200, text: async () => JSON.stringify({ success: true, data }) };
  });
  const metadata = await queryReconciliationMetadata(station, { timezone: "UTC" });
  assert.equal(metadata.accountId, "42"); assert.ok(tokens.every((token) => token === "Bearer pat"));
  assert.deepEqual(metadata.billingTimezone, { state: "verified", timezone: "UTC" });
});

// 本站管理端 Key 列表的替身：tokenData(p) 给出该页 data，并记录每次请求的页码与 New-Api-User 头。
function mockAdminTokenPages(t, tokenData) {
  const requestedPages = [];
  const userHeaders = new Set();
  mockQuotaFetch(t, async (input, init) => {
    const page = Number(new URL(String(input)).searchParams.get("p"));
    requestedPages.push(page);
    userHeaders.add(init?.headers?.["New-Api-User"]);
    return { status: 200, text: async () => JSON.stringify({ success: true, data: tokenData(page) }) };
  });
  return { requestedPages, userHeaders };
}

const ownStation = { baseUrl: "https://own.test", accessToken: "test-token" };
// 带上明文 key，用来确认返回值不会把它带出去。
const adminToken = (id) => ({ id, name: `Key ${id}`, status: 1, used_quota: 500000, remain_quota: 250000, key: `sk-secret-${id}` });

test("旧版管理端 Key 列表从第 0 页读起，不漏掉第一页", async (t) => {
  // 旧版 NewAPI 的 p 从 0 开始，data 直接是数组，没有 total。
  const { requestedPages, userHeaders } = mockAdminTokenPages(t, (page) => (page <= 1 ? [adminToken(page + 1)] : []));

  const tokens = await queryAdminTokens(ownStation, 7);
  assert.deepEqual(tokens.map((token) => token.id), [1, 2], "旧版第 0 页的 Key 不能被跳过");
  assert.deepEqual(tokens[0], { id: 1, name: "Key 1", status: 1, usedUsd: 1, remainUsd: 0.5 });
  assert.ok(!JSON.stringify(tokens).includes("sk-secret"), "返回值不能带明文 Key");
  assert.deepEqual(requestedPages, [0, 1, 2]);
  assert.deepEqual([...userHeaders], ["7"], "每一页都要带目标账号的 New-Api-User 头");
});

test("新版管理端 Key 列表超过一页时不重复请求与 p=0 相同的 p=1", async (t) => {
  const { requestedPages } = mockAdminTokenPages(t, (page) => {
    // 新版 NewAPI 把 p<1 当成第 1 页。
    const start = (Math.max(page, 1) - 1) * 100;
    return { total: 150, items: Array.from({ length: Math.max(0, Math.min(100, 150 - start)) }, (_, index) => adminToken(start + index + 1)) };
  });

  const tokens = await queryAdminTokens(ownStation, 7);
  assert.deepEqual(tokens.map((token) => token.id), Array.from({ length: 150 }, (_, index) => index + 1));
  assert.deepEqual(requestedPages, [0, 2]);
});

test("管理端 Key 列表仍最多读 5 页，读满后返回已读到的部分", async (t) => {
  const { requestedPages } = mockAdminTokenPages(t, (page) => {
    const start = (Math.max(page, 1) - 1) * 100;
    return { total: 700, items: Array.from({ length: Math.max(0, Math.min(100, 700 - start)) }, (_, index) => adminToken(start + index + 1)) };
  });

  const tokens = await queryAdminTokens(ownStation, 7);
  assert.equal(tokens.length, 500);
  assert.deepEqual(requestedPages, [0, 2, 3, 4, 5]);
});

test("管理端 Key 列表缺页、格式错误、中途换格式或整页重复时明确报错，不把部分列表当成完整列表", async (t) => {
  let mode = "incomplete";
  mockAdminTokenPages(t, (page) => {
    if (mode === "malformed") return {};
    if (mode === "switch") return page === 0 ? [adminToken(1)] : { total: 2, items: [adminToken(2)] };
    if (mode === "duplicate") return { total: 300, items: Array.from({ length: 100 }, (_, index) => adminToken(index + 1)) };
    return { total: 101, items: page <= 1 ? Array.from({ length: 100 }, (_, index) => adminToken(index + 1)) : [] };
  });

  await assert.rejects(() => queryAdminTokens(ownStation, 7), /分页不完整/);
  mode = "malformed";
  await assert.rejects(() => queryAdminTokens(ownStation, 7), /列表格式异常/);
  mode = "switch";
  await assert.rejects(() => queryAdminTokens(ownStation, 7), /格式中途变化/);
  mode = "duplicate";
  await assert.rejects(() => queryAdminTokens(ownStation, 7), /分页重复/);
});

function seededHex(seed, length) {
  let state = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    state ^= seed.charCodeAt(i);
    state += (state << 1) + (state << 4) + (state << 7) + (state << 8) + (state << 24);
  }
  state >>>= 0;
  let out = "";
  while (out.length < length) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    out += (state >>> 0).toString(16).padStart(8, "0");
  }
  return out.slice(0, length);
}

async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

function sendJson(response, body, status = 200) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

test("Sub2API password login solves a Cap challenge and sends turnstile_token", async (t) => {
  const challengeToken = "local-challenge";
  const challengeSpec = { c: 2, s: 8, d: 1 };
  let origin;
  let loginBody;

  const server = createServer(async (request, response) => {
    if (request.url === "/api/v1/settings/public") {
      return sendJson(response, {
        code: 0,
        data: {
          turnstile_enabled: true,
          captcha_provider: "cap",
          cap_api_endpoint: `${origin}/cap`,
          cap_site_key: "local-site",
        },
      });
    }
    if (request.url === "/cap/local-site/challenge" && request.method === "POST") {
      return sendJson(response, { challenge: challengeSpec, token: challengeToken });
    }
    if (request.url === "/cap/local-site/redeem" && request.method === "POST") {
      const body = await readJson(request);
      assert.equal(body.token, challengeToken);
      assert.equal(body.solutions.length, challengeSpec.c);
      for (let i = 0; i < body.solutions.length; i++) {
        const n = i + 1;
        const salt = seededHex(`${challengeToken}${n}`, challengeSpec.s);
        const target = seededHex(`${challengeToken}${n}d`, challengeSpec.d);
        const hash = createHash("sha256").update(`${salt}${body.solutions[i]}`).digest("hex");
        assert.ok(hash.startsWith(target));
      }
      return sendJson(response, { success: true, token: "local-cap-token", expires: Date.now() + 60000 });
    }
    if (request.url === "/api/v1/auth/login" && request.method === "POST") {
      loginBody = await readJson(request);
      return sendJson(response, {
        code: 0,
        data: {
          access_token: "access-token",
          refresh_token: "refresh-token",
          expires_in: 3600,
          user: { email: "user@example.com" },
        },
      });
    }
    if (request.url === "/api/v1/auth/me") {
      assert.equal(request.headers.authorization, "Bearer access-token");
      return sendJson(response, {
        code: 0,
        data: { email: "user@example.com", balance: 12.5, total_recharged: 20 },
      });
    }
    if (request.url === "/api/v1/usage/dashboard/stats") {
      return sendJson(response, {
        code: 0,
        data: { today_actual_cost: 1.25, today_requests: 3, today_tokens: 4000 },
      });
    }
    sendJson(response, { error: "not found" }, 404);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  origin = `http://127.0.0.1:${address.port}`;

  const station = {
    type: "sub2api-password",
    baseUrl: origin,
    email: "user@example.com",
    password: "secret123",
  };
  const { result, tokensChanged } = await queryStation(station);

  assert.equal(result.ok, true);
  assert.equal(result.remaining, 12.5);
  assert.equal(result.used, 7.5);
  assert.equal(result.todayUsed, 1.25);
  assert.equal(tokensChanged, true);
  assert.deepEqual(loginBody, {
    email: "user@example.com",
    password: "secret123",
    turnstile_token: "local-cap-token",
  });
  assert.equal(station.s2Tokens.refreshToken, "refresh-token");
});

test("流向数据把用户/分组/模型/渠道口径归一化", async (t) => {
  const server = createServer((request, response) => {
    if (request.url === "/api/status") return sendJson(response, { data: { quota_per_unit: 500000 } });
    const url = new URL(request.url, "http://x");
    assert.equal(url.pathname, "/api/data/flow");
    assert.equal(request.headers.authorization, "adm");
    assert.equal(request.headers["new-api-user"], "6");
    assert.equal(url.searchParams.get("start_timestamp"), "1000");
    assert.equal(url.searchParams.get("end_timestamp"), "1059"); // 结束值包含式，减到窗内最后一秒
    sendJson(response, {
      success: true,
      data: [
        { username: "a", use_group: "grok", model_name: "grok-4.6", channel_id: 7, channel_name: "sol", token_used: 400, count: 596, quota: 76000000 },
        { username: "b", use_group: "", model_name: "gpt-4o", channel_id: 1, token_used: 100, count: 3, quota: 500000 },
      ],
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const { queryOwnFlow } = await import("./providers.js");

  const rows = await queryOwnFlow({ baseUrl: origin, accessToken: "adm", userId: "6" }, 1000000, 1060000);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    user: "a", group: "grok", model: "grok-4.6", channelId: 7, channelName: "sol",
    tokenName: "", tokens: 400, cost: 152, requests: 596,
  });
  assert.equal(rows[1].channelName, ""); // 没有 channel_name 时留空，由调用方兜底
});

test("渠道对账用固定 Key 名称查询分段统计，不用当前分组过滤旧日志", async (t) => {
  let selfCalls = 0;
  let expectedUserId = "42";
  let flowCalls = 0;
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://x");
    if (url.pathname === "/api/status") {
      return sendJson(response, { success: true, data: { version: "test", quota_per_unit: 100 } });
    }
    if (url.pathname === "/api/user/self") {
      selfCalls += 1;
      assert.equal(request.headers.authorization, "Bearer pat");
      assert.equal(request.headers["new-api-user"], undefined);
      return sendJson(response, { success: true, data: { id: 42 } });
    }
    if (["/api/token/", "/api/user/self/groups", "/api/log/self/stat"].includes(url.pathname)) {
      assert.equal(request.headers.authorization, "Bearer pat");
      assert.equal(request.headers["new-api-user"], expectedUserId);
    }
    if (url.pathname === "/api/token/") {
      return sendJson(response, { success: true, data: { total: 1, items: [
        { id: 9, user_id: request.headers["new-api-user"], name: "oai", status: 1, group: "oai", cross_group_retry: false, key: "sk-masked" },
      ] } });
    }
    if (url.pathname === "/api/user/self/groups") {
      return sendJson(response, { success: true, data: { oai: { ratio: 2.3, desc: "OpenAI" } } });
    }
    if (url.pathname === "/api/log/self/stat") {
      assert.equal(url.searchParams.get("type"), "2");
      assert.equal(url.searchParams.get("token_name"), "oai");
      assert.equal(url.searchParams.has("group"), false);
      assert.equal(url.searchParams.get("start_timestamp"), "1000");
      assert.equal(url.searchParams.get("end_timestamp"), "1059");
      assert.equal(url.searchParams.has("p"), false);
      assert.equal(url.searchParams.has("page_size"), false);
      // A compatible fork may include non-consumption quota when type=0.
      const rows = [{ type: 2, quota: 400 }, { type: 1, quota: 1000 }];
      const type = Number(url.searchParams.get("type") || 0);
      const quota = rows.filter((row) => !type || row.type === type).reduce((sum, row) => sum + row.quota, 0);
      return sendJson(response, { success: true, data: { quota, rpm: 2, tpm: 3 } });
    }
    if (url.pathname === "/api/log/stat") {
      assert.equal(url.searchParams.get("type"), "2");
      assert.equal(url.searchParams.get("channel"), "1");
      assert.equal(url.searchParams.has("channel_id"), false);
      assert.equal(url.searchParams.get("start_timestamp"), "1000");
      assert.equal(url.searchParams.get("end_timestamp"), "1059");
      return sendJson(response, { success: true, data: { quota: 500 } });
    }
    if (url.pathname === "/api/data/flow") {
      flowCalls += 1;
      return sendJson(response, { success: true, data: [
        { channel_id: 1, channel_name: "渠道 A", quota: 500, token_used: 2, count: 1 },
        { channel_id: 2, channel_name: "渠道 B", quota: 300, token_used: 1, count: 1 },
      ] });
    }
    if (url.pathname === "/api/data/") {
      return sendJson(response, { success: true, data: [
        { model_name: "gpt", created_at: 1000, quota: 800, token_used: 3, count: 2 },
      ] });
    }
    return sendJson(response, { error: "not found" }, 404);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const { queryNewApiReconciliationMetadata, queryNewApiTokenStat, queryOwnChannelRevenue } = await import("./providers.js");
  const station = { baseUrl: origin, accessToken: "pat" };

  const metadata = await queryNewApiReconciliationMetadata(station);
  assert.equal(selfCalls, 1);
  assert.deepEqual(metadata.groups.oai, { ratio: 2.3, description: "OpenAI" });
  assert.equal(metadata.tokens[0].id, 9);
  assert.equal(metadata.tokens[0].maskedKey, "sk-masked");
  assert.equal(metadata.userId, "42", "元数据要带出已解析的 PAT 身份，供分段统计复用");

  const upstream = await queryNewApiTokenStat(station, { tokenName: "oai", startMs: 1000000, endMs: 1060000 });
  assert.equal(selfCalls, 2);
  assert.equal(upstream.quotaUnits, 400);
  assert.equal(upstream.quotaPerUnit, 100);
  assert.equal(upstream.quotaUnits / upstream.quotaPerUnit, 4);

  expectedUserId = "configured-user";
  const configuredStation = { baseUrl: origin, accessToken: "pat", userId: expectedUserId };
  assert.equal((await queryNewApiReconciliationMetadata(configuredStation)).userId, "configured-user");
  assert.equal(selfCalls, 2);
  await queryNewApiTokenStat(configuredStation, { tokenName: "oai", startMs: 1000000, endMs: 1060000 });
  assert.equal(selfCalls, 2);

  const downstream = await queryOwnChannelRevenue(station, { exclusion: NO_TEST_LOGS, channelIds: [1], startMs: 1000000, endMs: 1060000 });
  assert.equal(downstream.quotaUnits, 500);
  assert.equal(downstream.channels[0].amountUsd, 5);
  assert.equal(downstream.successfulCount, 1);
  assert.equal(downstream.billingSource, "channel-log-stat");
  assert.equal(downstream.calculationVersion, 3);
  assert.equal(flowCalls, 0, "财务收费不得请求 /api/data/flow");
});

test("对账分段复用已读到的 PAT 身份与 /api/status，复用值无效时照样报错", async (t) => {
  const paths = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://x");
    paths.push(url.pathname);
    if (url.pathname === "/api/log/self/stat") {
      assert.equal(request.headers["new-api-user"], "42");
      return sendJson(response, { success: true, data: { quota: 400 } });
    }
    if (url.pathname === "/api/log/stat") return sendJson(response, { success: true, data: { quota: 500 } });
    return sendJson(response, { error: "not found" }, 404);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { queryNewApiTokenStat, queryOwnChannelRevenue } = await import("./providers.js");
  const station = { baseUrl: `http://127.0.0.1:${server.address().port}`, accessToken: "pat" };
  const window = { startMs: 1000000, endMs: 1060000 };

  const upstream = await queryNewApiTokenStat(station, { tokenName: "oai", ...window, userId: "42", status: { quotaPerUnit: 100, version: "v" } });
  assert.equal(upstream.quotaUnits / upstream.quotaPerUnit, 4);
  assert.equal(upstream.version, "v");
  let loads = 0;
  const loadStatus = async () => { loads += 1; return { quotaPerUnit: 100, version: "own" }; };
  const downstream = await queryOwnChannelRevenue(station, { exclusion: NO_TEST_LOGS, channelIds: [1, 2], ...window, loadStatus });
  assert.equal(downstream.amountUsd, 10);
  assert.equal(loads, 1);
  assert.deepEqual(paths.filter((path) => path === "/api/status" || path === "/api/user/self"), [], "复用时不得再探测身份或站点状态");

  await assert.rejects(
    () => queryNewApiTokenStat(station, { tokenName: "oai", ...window, userId: "42", status: { quotaPerUnit: 0, version: "v" } }),
    /quota_per_unit/
  );
  const unavailable = await queryOwnChannelRevenue(station, { exclusion: NO_TEST_LOGS, channelIds: [1], ...window, loadStatus: async () => ({ version: "own" }) });
  assert.equal(unavailable.state, "partial");
  assert.equal(unavailable.knownAmountUsd, null);
  const empty = await queryOwnChannelRevenue(station, { exclusion: NO_TEST_LOGS, channelIds: [1], startMs: 1500, endMs: 1999, loadStatus: () => assert.fail("空秒窗口不应读取站点状态") });
  assert.equal(empty.emptySecondWindow, true);
});

test("演示站点的对账统计只包含请求的消费日志类型", async () => {
  const { mockNewApiSelfLogStat, mockNewApiLogStat } = await import("../server/demo.js");
  const headers = { Authorization: "Bearer pat" };
  const query = "start_timestamp=1000&end_timestamp=2000";
  const selfConsume = mockNewApiSelfLogStat(new Request(`http://demo/api/log/self/stat?${query}&type=2`, { headers }));
  const selfOther = mockNewApiSelfLogStat(new Request(`http://demo/api/log/self/stat?${query}&type=1`, { headers }));
  const ownConsume = mockNewApiLogStat(new Request(`http://demo/api/log/stat?${query}&type=2`, { headers }));
  const ownOther = mockNewApiLogStat(new Request(`http://demo/api/log/stat?${query}&type=1`, { headers }));
  assert.ok(selfConsume.body.data.quota > 0);
  assert.equal(selfOther.body.data.quota, 0);
  assert.ok(ownConsume.body.data.quota > 0);
  assert.equal(ownOther.body.data.quota, 0);
});

test("渠道对账以渠道账单 stat 为收费事实源，不使用偏低的 flow 聚合", async (t) => {
  let flowCalls = 0;
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://x");
    if (url.pathname === "/api/status") {
      return sendJson(response, { success: true, data: { quota_per_unit: 500000 } });
    }
    if (url.pathname === "/api/log/stat") {
      assert.equal(url.searchParams.get("type"), "2");
      assert.equal(url.searchParams.get("channel"), "312");
      assert.equal(url.searchParams.has("channel_id"), false);
      return sendJson(response, { success: true, data: { quota: 4821634 } });
    }
    if (url.pathname === "/api/data/flow") {
      flowCalls += 1;
      return sendJson(response, { success: true, data: [{ channel_id: 312, quota: 3355887 }] });
    }
    return sendJson(response, { success: false }, 404);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const { queryOwnChannelRevenue } = await import("./providers.js");

  const result = await queryOwnChannelRevenue(
    { baseUrl: origin, accessToken: "admin" },
    { exclusion: NO_TEST_LOGS, channelIds: [312], startMs: 1000000, endMs: 1060000 }
  );

  assert.equal(result.quotaUnits, 4821634);
  assert.equal(result.amountUsd, 9.643268);
  assert.equal(result.channels[0].quotaUnits, 4821634);
  assert.equal(flowCalls, 0, "财务收费不得回退到 /api/data/flow");
});

test("多渠道账单按去重渠道并行查询并只汇总一次", async (t) => {
  const requestedChannels = [];
  let active = 0;
  let maxActive = 0;
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://x");
    if (url.pathname === "/api/status") {
      return sendJson(response, { success: true, data: { quota_per_unit: 100 } });
    }
    if (url.pathname === "/api/log/stat") {
      const channelId = Number(url.searchParams.get("channel"));
      requestedChannels.push(channelId);
      active += 1;
      maxActive = Math.max(maxActive, active);
      return setTimeout(() => {
        active -= 1;
        sendJson(response, { success: true, data: { quota: channelId === 1 ? 250 : 350 } });
      }, 15);
    }
    return sendJson(response, { success: false }, 404);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { queryOwnChannelRevenue } = await import("./providers.js");
  const result = await queryOwnChannelRevenue(
    { baseUrl: `http://127.0.0.1:${server.address().port}`, accessToken: "admin" },
    { exclusion: NO_TEST_LOGS, channelIds: [1, 1, 2], startMs: 1000000, endMs: 1060000 }
  );

  assert.deepEqual(requestedChannels.sort((a, b) => a - b), [1, 2]);
  assert.ok(maxActive > 1, "不同渠道应并行读取账单统计");
  assert.equal(result.quotaUnits, 600);
  assert.equal(result.amountUsd, 6);
  assert.deepEqual(result.channels.map((channel) => [channel.channelId, channel.quotaUnits, channel.amountUsd]), [
    [1, 250, 2.5],
    [2, 350, 3.5],
  ]);
});

// 减压 PR（用户 10-26 定）：skipChannels 里的渠道不发 /api/log/stat，直接用给的净额度；没在里面的照旧问
test("skipChannels 里的渠道不问 stat，直接用沿用的净额度；没在里面的照旧问、用这一轮的换算", async (t) => {
  const requestedChannels = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://x");
    if (url.pathname === "/api/status") return sendJson(response, { success: true, data: { quota_per_unit: 100 } });
    if (url.pathname === "/api/log/stat") { requestedChannels.push(Number(url.searchParams.get("channel"))); return sendJson(response, { success: true, data: { quota: 350 } }); }
    return sendJson(response, { success: false }, 404);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { queryOwnChannelRevenue } = await import("./providers.js");
  const skipChannels = new Map([[1, { quotaUnits: 250, adminUsageQuotaUnits: 10 }]]);
  const result = await queryOwnChannelRevenue(
    { baseUrl: `http://127.0.0.1:${server.address().port}`, accessToken: "admin" },
    { exclusion: NO_TEST_LOGS, channelIds: [1, 2], startMs: 1000000, endMs: 1060000, skipChannels }
  );
  assert.deepEqual(requestedChannels, [2], "只问渠道 2，渠道 1 沿用、不发请求");
  assert.deepEqual(result.channels.map((channel) => [channel.channelId, channel.billingState, channel.quotaUnits, channel.adminUsageQuotaUnits, channel.amountUsd]), [
    [1, "complete", 250, 10, 2.5],
    [2, "complete", 350, 0, 3.5],
  ]);
  assert.equal(result.quotaUnits, 600);
  assert.equal(result.amountUsd, 6, "沿用的渠道照样按这一轮的换算算美元，不是拿旧的美元数");
  assert.equal(result.state, "complete");
});

test("渠道账单失败或 quota 缺失保留成功明细，完整金额仍失败关闭，quota=0 仍有效", async (t) => {
  let mode = "zero";
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://x");
    if (url.pathname === "/api/status") {
      return sendJson(response, { success: true, data: { quota_per_unit: 100 } });
    }
    if (url.pathname === "/api/log/stat") {
      const channelId = Number(url.searchParams.get("channel"));
      if (channelId === 2 && mode === "http-error") return sendJson(response, { success: false }, 500);
      if (channelId === 2 && mode === "missing") return sendJson(response, { success: true, data: {} });
      if (channelId === 2 && mode === "null") return sendJson(response, { success: true, data: { quota: null } });
      if (channelId === 2 && mode === "blank") return sendJson(response, { success: true, data: { quota: "  " } });
      if (channelId === 2 && mode === "boolean") return sendJson(response, { success: true, data: { quota: false } });
      if (channelId === 2 && mode === "negative") return sendJson(response, { success: true, data: { quota: -1 } });
      if (channelId === 2 && mode === "array") return sendJson(response, { success: true, data: { quota: [] } });
      if (channelId === 2 && mode === "object") return sendJson(response, { success: true, data: { quota: {} } });
      if (mode === "overflow") return sendJson(response, { success: true, data: { quota: Number.MAX_VALUE } });
      return sendJson(response, { success: true, data: { quota: channelId === 1 ? 0 : 100 } });
    }
    return sendJson(response, { success: false }, 404);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { queryOwnChannelRevenue } = await import("./providers.js");
  const station = { baseUrl: `http://127.0.0.1:${server.address().port}`, accessToken: "admin" };
  const window = { channelIds: [1], startMs: 1000000, endMs: 1060000 };

  const zero = await queryOwnChannelRevenue(station, { ...window, exclusion: NO_TEST_LOGS });
  assert.equal(zero.quotaUnits, 0);
  assert.equal(zero.channels[0].amountUsd, 0);

  mode = "http-error";
  let partial = await queryOwnChannelRevenue(station, { exclusion: NO_TEST_LOGS, ...window, channelIds: [1, 2] });
  assert.equal(partial.state, "partial");
  assert.equal(partial.amountUsd, null);
  mode = "missing";
  partial = await queryOwnChannelRevenue(station, { exclusion: NO_TEST_LOGS, ...window, channelIds: [1, 2] });
  assert.equal(partial.state, "partial");
  for (const invalidMode of ["null", "blank", "boolean", "negative", "array", "object", "overflow"]) {
    mode = invalidMode;
    partial = await queryOwnChannelRevenue(station, { exclusion: NO_TEST_LOGS, ...window, channelIds: [1, 2] });
    assert.equal(partial.state, "partial", invalidMode);
    assert.equal(partial.amountUsd, null, invalidMode);
  }
});

test("无效 quota_per_unit、未知倍率与负上游 quota 不会被隐式换算为零", async (t) => {
  let quotaPerUnit = 100;
  let upstreamQuota = 100;
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(String(input));
    const body = url.pathname === "/api/status" ? { success: true, data: { quota_per_unit: quotaPerUnit } }
      : url.pathname === "/api/user/self" ? { success: true, data: { id: 7 } }
        : url.pathname === "/api/user/self/groups" ? { success: true, data: { g: { ratio: null } } }
          : url.pathname === "/api/token/" ? { success: true, data: { total: 1, items: [{ id: 9, user_id: 7, name: "stable", status: 1, group: "g", cross_group_retry: false }] } }
            : url.pathname === "/api/log/self/stat" ? { success: true, data: { quota: upstreamQuota } }
              : { success: false };
    return { status: body.success ? 200 : 404, text: async () => JSON.stringify(body) };
  });
  const { queryNewApiStatus, queryNewApiReconciliationMetadata, queryNewApiTokenStat } = await import("./providers.js");
  const station = { baseUrl: "https://numeric.test", accessToken: "pat" };
  for (const invalid of [null, "", false]) {
    quotaPerUnit = invalid;
    await assert.rejects(() => queryNewApiStatus(station), /quota_per_unit/);
  }
  quotaPerUnit = 100;
  const metadata = await queryNewApiReconciliationMetadata(station);
  assert.equal(metadata.groups.g.ratio, null);
  for (const invalid of [null, "", true, -1]) {
    upstreamQuota = invalid;
    await assert.rejects(
      () => queryNewApiTokenStat(station, { tokenName: "stable", startMs: 1000000, endMs: 1060000 }),
      (error) => error.code === "UPSTREAM_STAT_UNAVAILABLE"
    );
  }
  for (const validZero of [0, "0"]) {
    upstreamQuota = validZero;
    assert.equal((await queryNewApiTokenStat(station, { tokenName: "stable", startMs: 1000000, endMs: 1060000 })).quotaUnits, 0);
  }
});

test("渠道账单部分失败仍保留成功渠道的原始 quota 与已获取小计", async (t) => {
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://x");
    if (url.pathname === "/api/status") {
      return sendJson(response, { success: true, data: { quota_per_unit: 100 } });
    }
    if (url.pathname === "/api/log/stat") {
      const channelId = Number(url.searchParams.get("channel"));
      if (channelId === 2) return sendJson(response, { success: false, message: "denied" }, 403);
      return sendJson(response, { success: true, data: { quota: 250 } });
    }
    return sendJson(response, { success: false }, 404);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { queryOwnChannelRevenue } = await import("./providers.js");

  const result = await queryOwnChannelRevenue(
    { baseUrl: `http://127.0.0.1:${server.address().port}`, accessToken: "admin" },
    { exclusion: NO_TEST_LOGS, channelIds: [1, 2], startMs: 1000000, endMs: 1060000 }
  );

  assert.equal(result.state, "partial");
  assert.equal(result.amountUsd, null);
  assert.equal(result.knownAmountUsd, 2.5);
  assert.equal(result.successfulCount, 1);
  assert.equal(result.expectedCount, 2);
  assert.deepEqual(result.channels.map((channel) => [channel.channelId, channel.billingState, channel.quotaUnits, channel.amountUsd]), [
    [1, "complete", 250, 2.5],
    [2, "unavailable", null, null],
  ]);
});

test("非整秒窗口只归属完全落在窗口内的 NewAPI 秒，和分段位置无关", async () => {
  const { unixSecondWindow } = await import("./providers.js");
  assert.deepEqual(unixSecondWindow(1000, 1500), { start: 1, end: 0, empty: true });
  assert.deepEqual(unixSecondWindow(1500, 3000), { start: 2, end: 2 });
  assert.deepEqual(unixSecondWindow(1500, 1999), { start: 2, end: 0, empty: true });
});

test("空秒窗口不会请求上下游 API，并明确返回无可核算秒", async (t) => {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
    sendJson(response, { success: true, data: {} });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const station = { baseUrl: `http://127.0.0.1:${server.address().port}`, accessToken: "pat" };
  const { queryOwnData, queryOwnFlow, queryOwnChannelRevenue, queryNewApiTokenStat } = await import("./providers.js");

  const ownData = await queryOwnData(station, 1500, 1999, "model");
  const ownFlow = await queryOwnFlow(station, 1500, 1999);
  const ownRevenue = await queryOwnChannelRevenue(station, { exclusion: NO_TEST_LOGS, channelIds: [1], startMs: 1500, endMs: 1999 });
  const upstream = await queryNewApiTokenStat(station, { tokenName: "fixed-key", startMs: 1500, endMs: 1999 });

  assert.equal(requests, 0);
  assert.equal(ownData.emptySecondWindow, true);
  assert.equal(ownFlow.emptySecondWindow, true);
  assert.equal(ownRevenue.emptySecondWindow, true);
  assert.equal(upstream.emptySecondWindow, true);
});

test("其余秒级用量与日志查询在空窗口不发 HTTP，并保留空数据返回形状", async (t) => {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
    sendJson(response, { success: true, data: {} });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const station = { type: "newapi", baseUrl: `http://127.0.0.1:${server.address().port}`, accessToken: "pat" };
  const { queryStationUsage, queryOwnLogAudit, queryLogStat } = await import("./providers.js");

  const usage = await queryStationUsage(station, { startMs: 1500, endMs: 1999 });
  const audit = await queryOwnLogAudit(station, { startMs: 1500, endMs: 1999 });
  const stat = await queryLogStat(station, { username: "admin", tokenName: "resold", startMs: 1500, endMs: 1999 });

  assert.equal(requests, 0);
  assert.equal(usage.emptySecondWindow, true);
  assert.deepEqual(usage.models, []);
  assert.deepEqual(usage.trend, []);
  assert.equal(audit.emptySecondWindow, true);
  assert.equal(audit.scanned, 0);
  assert.equal(audit.totals, null);
  assert.equal(stat, 0);
});

test("演示 NewAPI 的 PAT 身份响应包含稳定用户 ID", async () => {
  const { mockNewApiUserSelf } = await import("../server/demo.js");
  const result = mockNewApiUserSelf(new Request("http://demo", { headers: { Authorization: "Bearer pat" } }), "demo");
  assert.equal(result.status, 200);
  assert.equal(Number.isInteger(result.body.data.id) && result.body.data.id > 0, true);
});

test("渠道对账不会透传上游错误中的凭证内容", async (t) => {
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://x");
    if (url.pathname === "/api/status") {
      return sendJson(response, { success: true, data: { quota_per_unit: 100 } });
    }
    if (url.pathname === "/api/user/self") {
      return sendJson(response, { success: true, data: { id: 42 } });
    }
    if (url.pathname === "/api/user/self/groups") {
      return sendJson(response, { success: false, message: "permission denied: Authorization Bearer pat_secret" });
    }
    if (url.pathname === "/api/token/") {
      return sendJson(response, { success: true, data: { total: 0, items: [] } });
    }
    return sendJson(response, { error: "not found" }, 404);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;

  const metadata = await queryNewApiReconciliationMetadata({ baseUrl: origin, accessToken: "pat" });
  assert.equal(metadata.groupsAvailable, false);
  assert.equal(metadata.groupError, "读不到上游分组目录");
  assert.doesNotMatch(metadata.groupError, /pat_secret/);
});

test("上游统计使用已有 Bearer PAT 且认证失败不会泄露凭证", async (t) => {
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://x");
    if (url.pathname === "/api/status") {
      return sendJson(response, { success: true, data: { quota_per_unit: 100 } });
    }
    assert.equal(request.headers.authorization, "Bearer already-prefixed");
    return sendJson(response, { success: false, message: "permission denied: Bearer secret-value" }, 403);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const { queryNewApiTokenStat } = await import("./providers.js");

  await assert.rejects(
    queryNewApiTokenStat({ baseUrl: origin, accessToken: "Bearer already-prefixed" }, {
      tokenName: "fixed-key", startMs: 1000000, endMs: 1060000,
    }),
    (err) => err.code === "UPSTREAM_AUTH_DENIED" && !/secret-value|already-prefixed/.test(err.message)
  );
});

test("日志精算把缓存读写算进真实 token，并按语义避免重复计数", async (t) => {
  // Claude 语义：prompt_tokens 只是未命中缓存的输入，缓存读写额外计费（看板漏计的就是这块）
  const claudeRow = (i) => ({
    id: i, created_at: 1700000000 + i, model_name: "claude-sonnet-4-5", username: "u1",
    prompt_tokens: 1000, completion_tokens: 2000, quota: 500000, channel: 3, channel_name: "Claude-Max", group: "claude",
    other: JSON.stringify({
      usage_semantic: "anthropic", claude: true, cache_tokens: 300000, cache_write_tokens: 20000,
      model_ratio: 5, group_ratio: 1, completion_ratio: 5,
    }),
  });
  // OpenAI 语义：缓存 token 本就含在 prompt_tokens 里，真实 token 不能再加一遍
  const gptRow = {
    id: 99, created_at: 1700000500, model_name: "gpt-4o", username: "u2",
    prompt_tokens: 250000, completion_tokens: 1000, quota: 1000000, channel: 1, channel_name: "luna", group: "default",
    other: JSON.stringify({ cache_tokens: 100000, model_ratio: 2.5, group_ratio: 1, completion_ratio: 4, matched_tier: ">200k" }),
  };
  const pages = [];
  const server = createServer((request, response) => {
    if (request.url === "/api/status") return sendJson(response, { data: { quota_per_unit: 500000 } });
    const url = new URL(request.url, "http://x");
    assert.equal(url.pathname, "/api/log/");
    assert.equal(url.searchParams.get("type"), "2");
    assert.equal(url.searchParams.get("page_size"), "100");
    const p = Number(url.searchParams.get("p"));
    pages.push(p);
    const items = p === 1 ? Array.from({ length: 100 }, (_, i) => claudeRow(i + 1)) : p === 2 ? [gptRow] : [];
    sendJson(response, { success: true, data: { page: p, page_size: 100, total: 101, items } });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const { queryOwnLogAudit } = await import("./providers.js");

  const r = await queryOwnLogAudit({ baseUrl: origin, accessToken: "adm" }, {
    startMs: 1700000000000, endMs: 1700001000000, maxRows: 4000,
  });
  assert.equal(r.scanned, 101);
  assert.equal(r.total, 101);
  assert.equal(r.truncated, false);
  assert.deepEqual(pages.slice(0, 2), [1, 2]);

  const claude = r.byModel.find((m) => m.model === "claude-sonnet-4-5");
  assert.equal(claude.billedTokens, 100 * 3000); // 看板口径
  assert.equal(claude.cacheReadTokens, 100 * 300000);
  assert.equal(claude.cacheWriteTokens, 100 * 20000);
  assert.equal(claude.trueTokens, 100 * (3000 + 300000 + 20000)); // 真实口径
  assert.equal(claude.anthropicPct, 100);
  assert.equal(claude.longRequests, 100); // 输入 321000 ≥ 20 万，属长上下文
  assert.deepEqual(claude.avgModelRatio, 5);

  const gpt = r.byModel.find((m) => m.model === "gpt-4o");
  assert.equal(gpt.billedTokens, 251000);
  assert.equal(gpt.trueTokens, 251000); // 缓存 token 已在 prompt 内，不再叠加
  assert.equal(gpt.cacheReadTokens, 100000);
  assert.equal(gpt.longRequests, 1);
  assert.deepEqual(gpt.tiers, [{ name: ">200k", requests: 1 }]);

  assert.equal(r.totals.requests, 101);
  assert.equal(r.byChannel.map((c) => c.channel).sort().join(","), "Claude-Max,luna");
  assert.equal(r.byGroup.length, 2);
});

test("日志精算按条数上限截断并如实报告覆盖范围", async (t) => {
  const server = createServer((request, response) => {
    if (request.url === "/api/status") return sendJson(response, { data: { quota_per_unit: 500000 } });
    const p = Number(new URL(request.url, "http://x").searchParams.get("p"));
    sendJson(response, {
      success: true,
      data: {
        total: 5000,
        items: Array.from({ length: 100 }, (_, i) => ({
          id: p * 1000 + i, created_at: 1700000000 - (p - 1) * 100 - i,
          model_name: "m", username: "u", prompt_tokens: 1, completion_tokens: 1, quota: 500, other: "",
        })),
      },
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { queryOwnLogAudit } = await import("./providers.js");

  const r = await queryOwnLogAudit(
    { baseUrl: `http://127.0.0.1:${server.address().port}`, accessToken: "adm" },
    { startMs: 1600000000000, endMs: 1700001000000, maxRows: 300 }
  );
  assert.equal(r.scanned, 300);
  assert.equal(r.truncated, true);
  assert.equal(r.toMs, 1700000000000);
  assert.equal(r.fromMs, (1700000000 - 2 * 100 - 99) * 1000); // 只覆盖最近 3 页
});

test("自营站点从起点以后的消费日志：只看 type=2、带起点收小范围、p=0（新老版本都是第一页）；取排第一的那条（时刻最新）和条数，格式不对就报错", async (t) => {
  const { queryOwnLatestLog } = await import("./providers.js");
  const station = { baseUrl: "https://own.test", accessToken: "admin", userId: "1" };
  // New API 按「时刻倒序、再按编号倒序」排：排第一的是时刻最新的那条，不一定编号最大
  let reply = { success: true, data: { total: 2, items: [{ id: 7, created_at: 1700000000 }] } };
  const urls = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    urls.push(new URL(String(input)));
    return { status: 200, text: async () => JSON.stringify(reply) };
  });
  assert.deepEqual(await queryOwnLatestLog(station, { sinceSec: 1699999880.7 }), { latest: { id: 7, createdAtSec: 1700000000 }, total: 2 });
  const url = urls.at(-1);
  assert.equal(url.pathname, "/api/log/");
  assert.deepEqual(Object.fromEntries(url.searchParams), { p: "0", page_size: "1", type: "2", start_timestamp: "1699999880" });
  reply = { success: true, data: [{ id: 3, created_at: 1 }] };
  assert.deepEqual(await queryOwnLatestLog(station, { sinceSec: 0 }), { latest: { id: 3, createdAtSec: 1 }, total: null }, "老版 data 直接是数组，没有条数");
  reply = { success: true, data: { total: 0, items: [] } };
  assert.deepEqual(await queryOwnLatestLog(station, { sinceSec: 0 }), { latest: null, total: 0 }, "这段时间没有日志");
  reply = { success: true, data: { total: "x", items: [] } };
  assert.deepEqual(await queryOwnLatestLog(station, { sinceSec: 0 }), { latest: null, total: null }, "条数读不懂按没有条数");
  reply = { success: true, data: { items: [{ id: "x", created_at: 1 }] } };
  await assert.rejects(queryOwnLatestLog(station, { sinceSec: 0 }), (error) => error.code === "UPSTREAM_RESPONSE_INVALID");
  reply = { success: false, message: "无权进行此操作" };
  await assert.rejects(queryOwnLatestLog(station, { sinceSec: 0 }));
});

// ---- R1 每日利润的收入扣掉管理员自用（own-revenue-plan 第一节） ----

// 管理端日志列表的替身：按 token_name 或 username 筛（不分大小写，和 MySQL 默认排序规则一样）、起止秒、created_at 与 id 倒序、page_size 上限 100
function logServer(logs, requests = []) {
  return async (request, response) => {
    const url = new URL(request.url, "http://x");
    requests.push(url.pathname + url.search);
    const send = (body) => { response.writeHead(200, { "Content-Type": "application/json" }); response.end(JSON.stringify(body)); };
    const name = url.searchParams.get("token_name"), user = url.searchParams.get("username");
    const start = Number(url.searchParams.get("start_timestamp") || 0), end = Number(url.searchParams.get("end_timestamp") || 0) || Infinity;
    const matched = logs.filter((log) => (name == null || String(log.token_name).toLowerCase() === String(name).toLowerCase())
      && (user == null || String(log.username).toLowerCase() === String(user).toLowerCase()) && log.created_at >= start && log.created_at <= end)
      .sort((a, b) => b.created_at - a.created_at || b.id - a.id);
    if (url.pathname === "/api/log/stat") return send({ success: true, data: { quota: matched.reduce((sum, log) => sum + log.quota, 0) } });
    if (url.pathname === "/api/log/") {
      const size = Math.min(100, Number(url.searchParams.get("page_size") || 10)), page = Math.max(1, Number(url.searchParams.get("p") || 1));
      return send({ success: true, data: { total: matched.length, items: matched.slice((page - 1) * size, page * size).map((log) => ({ type: 2, token_id: 0, ...log })) } });
    }
    send({ success: false });
  };
}
const startServer = async (t, handler) => {
  const { createServer } = await import("node:http");
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, accessToken: "admin" };
};

test("R1 用户来源：只留这个用户名下的 type 2；按渠道、按令牌名加；窗口外、不是消费日志、别的用户不算", async (t) => {
  const { queryOwnLogSource } = await import("./providers.js");
  const logs = [
    { id: 1, channel: 1, quota: 30, created_at: 1010, token_name: "k1", username: "root" },
    { id: 2, channel: 1, quota: 20, created_at: 1020, token_name: "k2", username: "root" },
    { id: 3, channel: 2, quota: 5, created_at: 1030, token_name: "k1", username: "root" },
    { id: 4, channel: 1, quota: 999, created_at: 1040, token_name: "k1", username: "alice" },
    { id: 5, channel: 1, quota: 777, created_at: 1060, token_name: "k1", username: "root", type: 5 }, // 不是消费日志
    { id: 6, channel: 1, quota: 666, created_at: 5000, token_name: "k1", username: "root" }, // 窗口以外
  ];
  const station = await startServer(t, logServer(logs));
  const part = await queryOwnLogSource(station, { kind: "user", name: "root", startMs: 1000000, endMs: 2000000 });
  assert.deepEqual([...part.byChannel].sort(), [[1, 50], [2, 5]]);
  assert.deepEqual([...part.byToken].map(([token, channels]) => [token, [...channels].sort()]).sort(), [["k1", [[1, 30], [2, 5]]], ["k2", [[1, 20]]]]);
  assert.equal(part.seen, 55, "seen 是读到的行的额度合计（不含 type 不对的、窗口外的），和 stat 同口径");
  assert.equal(part.maxId, 3);
});

test("R1 渠道测试来源（兜底）：只认 token_id 0、名字逐字相等；用户自己的 Key 起了同名、大小写不同的名字不算，但都算进 seen；按用户名分开记", async (t) => {
  const { queryOwnLogSource } = await import("./providers.js");
  const logs = [
    { id: 1, channel: 1, quota: 30, created_at: 1010, token_name: "Model test", username: "root" },
    { id: 2, channel: 1, quota: 20, created_at: 1020, token_name: "Model test", username: "alice" },
    { id: 3, channel: 1, quota: 999, created_at: 1040, token_name: "Model test", username: "alice", token_id: 7 }, // 用户自己的 Key 起了同名
    { id: 4, channel: 1, quota: 888, created_at: 1050, token_name: "model test", username: "root" }, // 接口按不分大小写筛回来的，逐字比不相等
  ];
  const station = await startServer(t, logServer(logs));
  const part = await queryOwnLogSource(station, { kind: "token", name: "Model test", startMs: 1000000, endMs: 2000000 });
  assert.deepEqual([...part.byChannel], [[1, 50]]);
  assert.deepEqual([...part.byUser].map(([user, channels]) => [user, [...channels]]).sort(), [["alice", [[1, 20]]], ["root", [[1, 30]]]]);
  assert.equal(part.seen, 30 + 20 + 999 + 888, "和 stat（不分大小写、不分 token_id）同口径，对账才对得上");
});

test("R1 一页 100 条，翻到头；按上次的编号接着翻只加新的；全站总额度和读到的行额度合计对得上", async (t) => {
  const { queryOwnLogSource, queryOwnLogSourceTotal } = await import("./providers.js");
  const logs = Array.from({ length: 250 }, (_, index) => ({ id: index + 1, channel: 1 + (index % 2), quota: 1, created_at: 1000 + index, token_name: "k", username: "root" }));
  const requests = [];
  const station = await startServer(t, logServer(logs, requests));
  const window = { kind: "user", name: "root", startMs: 1000000, endMs: 2000000 };
  const full = await queryOwnLogSource(station, window);
  assert.deepEqual([...full.byChannel].sort(), [[1, 125], [2, 125]]);
  assert.equal(requests.filter((item) => item.startsWith("/api/log/?")).length, 3, "250 条：三页");
  assert.equal(await queryOwnLogSourceTotal(station, window), full.seen);
  logs.push(...[251, 252, 253].map((id) => ({ id, channel: 1, quota: 10, created_at: 1000 + id, token_name: "k", username: "root" })));
  requests.length = 0;
  const next = await queryOwnLogSource(station, { ...window, previous: full });
  assert.deepEqual([...next.byChannel].sort(), [[1, 155], [2, 125]]);
  assert.equal(requests.filter((item) => item.startsWith("/api/log/?")).length, 1, "只翻了第一页就碰到上次的编号，停了");
  assert.equal(next.maxId, 253);
  assert.equal(await queryOwnLogSourceTotal(station, window), next.seen, "累计和全站总额度还对得上");
  assert.equal(full.byChannel.get(1), 125, "接着翻不改上一份");
});

test("R1 渠道收入减掉不算收入的额度：按渠道减，带上减掉的美元；读不到时整段按读不到，不拿没减的数当收入", async (t) => {
  const { queryOwnChannelRevenue } = await import("./providers.js");
  const station = await startServer(t, (request, response) => {
    const url = new URL(request.url, "http://x");
    const send = (body) => { response.writeHead(200, { "Content-Type": "application/json" }); response.end(JSON.stringify(body)); };
    if (url.pathname === "/api/status") return send({ success: true, data: { quota_per_unit: 100 } });
    if (url.pathname === "/api/log/stat") return send({ success: true, data: { quota: url.searchParams.get("channel") === "1" ? 1000 : 400 } });
    send({ success: false });
  });
  const base = { channelIds: [1, 2], startMs: 1000000, endMs: 1060000 };
  const result = await queryOwnChannelRevenue(station, { ...base, exclusion: { byChannel: new Map([[1, 300]]) } });
  assert.deepEqual(result.channels.map((row) => [row.channelId, row.quotaUnits, row.amountUsd, row.adminUsageQuotaUnits, row.adminUsageAmountUsd]), [[1, 700, 7, 300, 3], [2, 400, 4, 0, 0]]);
  assert.deepEqual([result.quotaUnits, result.amountUsd, result.adminUsageQuotaUnits, result.adminUsageAmountUsd, result.state], [1100, 11, 300, 3, "complete"]);
  const none = await queryOwnChannelRevenue(station, { ...base, exclusion: { byChannel: new Map() } });
  assert.deepEqual([none.quotaUnits, none.adminUsageQuotaUnits, none.adminUsageAmountUsd], [1400, 0, 0]);
  const odd = await queryOwnChannelRevenue(station, { ...base, exclusion: { byChannel: new Map([[2, 401]]) } });
  assert.deepEqual([odd.state, odd.channels.map((row) => row.billingState)], ["partial", ["complete", "unavailable"]]);
  const failed = await queryOwnChannelRevenue(station, { ...base, exclusion: async () => { throw new Error("日志读不到"); } });
  assert.deepEqual([failed.state, failed.amountUsd, failed.channels.map((row) => row.billingState)], ["unavailable", null, ["unavailable", "unavailable"]]);
  await assert.rejects(queryOwnChannelRevenue(station, base), /缺少不算收入的消费/, "不传就报错，不会悄悄不减");
});

test("R1 限流：碰到 429 照 Retry-After 等一等再发同一页；一直限流就带着进度抛出去，交回 resume 从下一页接着翻，不重数", async (t) => {
  const { queryOwnLogSource } = await import("./providers.js");
  const logs = Array.from({ length: 250 }, (_, index) => ({ id: index + 1, channel: 1, quota: 1, created_at: 1000 + index, token_name: "k", username: "root" }));
  let limited = 0, pageTwoRequests = 0, pageOneRequests = 0;
  const station = await startServer(t, (request, response) => {
    const url = new URL(request.url, "http://x");
    const page = Number(url.searchParams.get("p"));
    if (page === 1) pageOneRequests += 1;
    if (page === 2) {
      pageTwoRequests += 1;
      if (limited > 0) { limited -= 1; response.writeHead(429, { "Retry-After": "7", "Content-Type": "application/json" }); return response.end("{}"); }
    }
    return logServer(logs)(request, response);
  });
  const waits = [], sleep = async (ms) => { waits.push(ms); };
  const window = { kind: "user", name: "root", startMs: 1000000, endMs: 2000000, sleep };
  // 限流两次，照它给的 7 秒等，第三次发出去就成了
  limited = 2;
  const ok = await queryOwnLogSource(station, window);
  assert.deepEqual(waits, [7000, 7000]);
  assert.equal(ok.seen, 250);
  // 一直限流：等满总时间以后抛出去，错上带着进度
  waits.length = 0; limited = 1000; pageTwoRequests = 0;
  let failure;
  await queryOwnLogSource(station, window).catch((err) => { failure = err; });
  assert.equal(failure?.code, "UPSTREAM_REQUEST_FAILED");
  assert.ok(waits.reduce((a, b) => a + b, 0) <= 91000, "等的总时间有上限");
  assert.equal(failure.resume.nextPage, 2, "第一页已经翻完，从第 2 页接着");
  assert.equal(failure.resume.part.seen, 100);
  // 不限流了：交回 resume，从第 2 页接着翻，第一页那 100 条不重数
  limited = 0; pageTwoRequests = 0; pageOneRequests = 0;
  const done = await queryOwnLogSource(station, { ...window, resume: failure.resume });
  assert.equal(done.seen, 250);
  assert.equal(done.byChannel.get(1), 250);
  assert.equal(pageTwoRequests, 1, "第 2 页只发了一次");
  assert.equal(pageOneRequests, 0, "没有从头翻：第 1 页那 100 条不再读");
});

test("缺少或留空的专属倍率仍保留有效的主站默认分组倍率", async (t) => {
  const { queryOwnGroupRatios } = await import("./providers.js");
  let overrides;
  t.mock.method(globalThis, "fetch", async () => Response.json({ success: true, data: [
    { key: "GroupRatio", value: '{"coding":3.8,"free":0}' },
    ...(overrides === undefined ? [] : [{ key: "GroupGroupRatio", value: overrides }]),
  ] }));
  const station = { type: "newapi", baseUrl: "https://ratios.test", accessToken: "test" };
  for (overrides of [undefined, null, "", " ", "{}"]) {
    assert.deepEqual(await queryOwnGroupRatios(station), { base: { coding: 3.8, free: 0 }, overrides: {} });
  }
  overrides = "[]";
  await assert.rejects(queryOwnGroupRatios(station), { code: "UPSTREAM_RESPONSE_INVALID" });
});

test("用户分组倍率只返回默认和专属配置，不泄漏其他主站设置，缺失与非法值不当作1倍", async t => {
  const { queryOwnGroupRatios } = await import("./providers.js");
  let reply = { success: true, data: [
    { key: "SMTPToken", value: "private-option" },
    { key: "GroupRatio", value: JSON.stringify({ coding: 3.8, free: 0, bad: null, empty: "", string: "2.75", negative: -1 }) },
    { key: "GroupGroupRatio", value: JSON.stringify({ vip: { coding: 2.8, free: 0 }, malformed: null }) },
  ] };
  const station = await startServer(t, (request, response) => {
    assert.equal(new URL(request.url, "http://x").pathname, "/api/option/");
    response.writeHead(200, { "Content-Type": "application/json" }); response.end(JSON.stringify(reply));
  });
  const result = await queryOwnGroupRatios(station);
  assert.deepEqual(result, { base: { coding: 3.8, free: 0, bad: null, empty: null, string: 2.75, negative: null }, overrides: { vip: { coding: 2.8, free: 0 }, malformed: {} } });
  assert.ok(!JSON.stringify(result).includes("private-option"));
  reply = { success: true, data: [{ key: "GroupRatio", value: "{bad" }] };
  await assert.rejects(queryOwnGroupRatios(station), { code: "UPSTREAM_RESPONSE_INVALID" });
  reply = { success: false, message: "root privilege required" };
  await assert.rejects(queryOwnGroupRatios(station), { code: "OWN_GROUP_RATIOS_UNAVAILABLE" });
});

test("R2 读自营站点记不记收费记录：只取 LogConsumeEnabled，其余设置不进返回值；没权限分两种；读不到抛错；令牌作废抛带码的错（own-revenue-plan 第二节）", async (t) => {
  const { queryOwnConsumeLog } = await import("./providers.js");
  let reply = null;
  const station = await startServer(t, (request, response) => {
    assert.equal(new URL(request.url, "http://x").pathname, "/api/option/");
    response.writeHead(reply.status, { "Content-Type": "application/json" });
    response.end(JSON.stringify(reply.body));
  });
  const options = (value) => ({ success: true, data: [{ key: "SMTPToken", value: "秘密-不能出现" }, { key: "LogConsumeEnabled", value }, { key: "Notice", value: "公告" }] });
  reply = { status: 200, body: options("true") };
  const on = await queryOwnConsumeLog(station);
  assert.deepEqual(on, { state: "on" }, "只有状态，其余设置读完就扔");
  reply = { status: 200, body: options("false") };
  assert.deepEqual(await queryOwnConsumeLog(station), { state: "off" });
  reply = { status: 200, body: options(false) };
  assert.deepEqual(await queryOwnConsumeLog(station), { state: "off" }, "有的版本值是布尔");
  // 令牌少了 option:read（新式令牌，403 带码）
  reply = { status: 403, body: { success: false, code: "ACCESS_TOKEN_SCOPE_DENIED", message: "The access token lacks the required permission: option:read" } };
  assert.deepEqual(await queryOwnConsumeLog(station), { state: "denied", reason: "scope" });
  // 账号不是超级管理员：200 + success:false，或 403
  reply = { status: 200, body: { success: false, message: "无权进行此操作，权限不足" } };
  assert.deepEqual(await queryOwnConsumeLog(station), { state: "denied", reason: "not_root" });
  reply = { status: 403, body: { success: false, message: "forbidden" } };
  assert.deepEqual(await queryOwnConsumeLog(station), { state: "denied", reason: "not_root" });
  // 401（令牌无效、过期）是登录的事：读不到，不说成「不是超级管理员」
  reply = { status: 401, body: { success: false, message: "unauthorized" } };
  await assert.rejects(queryOwnConsumeLog(station), (error) => error.code === "AUTHENTICATION_FAILED");
  // 旧令牌作废：抛带码的错，不当成没权限
  reply = { status: 401, body: { success: false, code: "ACCESS_TOKEN_LEGACY_RETIRED", message: "retired" } };
  await assert.rejects(queryOwnConsumeLog(station), (error) => error.code === "ACCESS_TOKEN_LEGACY_RETIRED");
  // 读不到：5xx、认不出开关；报错里不带别的设置的内容
  reply = { status: 502, body: { success: false, message: "bad gateway" } };
  await assert.rejects(queryOwnConsumeLog(station), (error) => error.code === "UPSTREAM_REQUEST_FAILED");
  reply = { status: 200, body: { success: true, data: [{ key: "SMTPToken", value: "秘密-不能出现" }] } };
  await assert.rejects(queryOwnConsumeLog(station), (error) => error.code === "UPSTREAM_RESPONSE_INVALID" && !/秘密/.test(error.message));
  reply = { status: 200, body: options("maybe") };
  assert.deepEqual(await queryOwnConsumeLog(station), { state: "off" }, "跟 New API 一样：只有 \"true\" 算开");

});

test("R1 翻页没有往前走（对方不认页码，每页都是同样的一整页）：不翻 2000 页，翻到第二页发现全是见过的行就带着进度抛出去（审核 CI：三个接口 60 秒超时）", async (t) => {
  const { queryOwnLogSource } = await import("./providers.js");
  const rows = Array.from({ length: 100 }, (_, index) => ({ id: 1000 - index, channel: 1, quota: 1, created_at: 2000 - index, token_name: "k", username: "root", type: 2, token_id: 0 }));
  let requests = 0;
  const station = await startServer(t, (request, response) => {
    requests += 1;
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ success: true, data: { total: 100000, items: rows } }));
  });
  let failure;
  await queryOwnLogSource(station, { kind: "user", name: "root", startMs: 1000000, endMs: 3000000 }).catch((err) => { failure = err; });
  assert.equal(failure?.code, "UPSTREAM_RESPONSE_INVALID");
  assert.ok(requests <= 3, `请求数：${requests}`);
  assert.ok(failure.resume, "带着进度抛出去");
});

test("R1 用户来源：用户名大小写不分（接口按名字筛选就是这样，和 stat 同口径），seen 和 stat 对得上", async (t) => {
  const { queryOwnLogSource } = await import("./providers.js");
  const logs = [{ id: 1, channel: 1, quota: 30, created_at: 1010, token_name: "k1", username: "Root" }, { id: 2, channel: 1, quota: 20, created_at: 1020, token_name: "k1", username: "root" }];
  const station = await startServer(t, logServer(logs));
  const part = await queryOwnLogSource(station, { kind: "user", name: "root", startMs: 1000000, endMs: 2000000 });
  assert.equal(part.byChannel.get(1), 50);
});

test("R1 限流：429 不带 Retry-After 也不能立刻重发到天荒地老——按默认时间等，等满总时间就带着进度抛出去（审核 R1 中-1）", async (t) => {
  const { queryOwnLogSource } = await import("./providers.js");
  let requests = 0;
  const station = await startServer(t, (request, response) => {
    requests += 1;
    response.writeHead(429, { "Content-Type": "application/json" });
    response.end("{}");
  });
  const waits = [], sleep = async (ms) => { waits.push(ms); };
  let failure;
  await queryOwnLogSource(station, { kind: "user", name: "root", startMs: 1000000, endMs: 2000000, sleep }).catch((err) => { failure = err; });
  assert.equal(failure?.code, "UPSTREAM_REQUEST_FAILED");
  assert.ok(waits.length > 0 && waits.every((ms) => ms >= 1000), "每次至少等 1 秒");
  assert.ok(requests <= 12, `请求数有上限：${requests}`);
  assert.ok(failure.resume, "带着进度抛出去");
  // Retry-After: 0 同样至少等 1 秒
  waits.length = 0;
  const zero = await startServer(t, (request, response) => { response.writeHead(429, { "Retry-After": "0", "Content-Type": "application/json" }); response.end("{}"); });
  await queryOwnLogSource(zero, { kind: "user", name: "root", startMs: 1000000, endMs: 2000000, sleep }).catch(() => {});
  assert.ok(waits.length <= 91 && waits.every((ms) => ms >= 1000));
});

test("R1 翻页时有新记录写进来、页边上那条再出现一次：按编号去重，只数一次", async (t) => {
  const { queryOwnLogSource } = await import("./providers.js");
  const rows = Array.from({ length: 150 }, (_, index) => ({ id: 150 - index, channel: 1, quota: 1, created_at: 2000 - index, token_name: "k", username: "root", type: 2, token_id: 0 }));
  // 第一页读完以后又写进来一条新的，整个列表往后挪一位：第二页的头一条正好是第一页的最后一条
  const station = await startServer(t, (request, response) => {
    const url = new URL(request.url, "http://x");
    const page = Number(url.searchParams.get("p"));
    const items = page === 1 ? rows.slice(0, 100) : page === 2 ? rows.slice(99) : [];
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ success: true, data: { total: 150, items } }));
  });
  const part = await queryOwnLogSource(station, { kind: "user", name: "root", startMs: 1000000, endMs: 3000000 });
  assert.equal(part.seen, 150, "重复出现的那一条只数一次");
  assert.equal(part.byChannel.get(1), 150);
});

// ---- 新式访问令牌的两个报错（own-revenue-plan 第三节） ----

function tokenErrorServer(respond) {
  return async (request, response) => {
    const url = new URL(request.url, "http://x");
    const reply = respond(url) || { status: 404, body: { success: false } };
    response.writeHead(reply.status, { "Content-Type": "application/json" });
    response.end(JSON.stringify(reply.body));
  };
}

test("令牌作废、少了权限：响应体里带 code 就认出来，带上 New API 点出的那一项权限；没带码的 401、403 照旧", async (t) => {
  const { createServer } = await import("node:http");
  const { queryOwnChannels, queryOwnChannelRevenue } = await import("./providers.js");
  let mode = "retired";
  const server = createServer(tokenErrorServer((url) => {
    if (url.pathname === "/api/status") return { status: 200, body: { success: true, data: { quota_per_unit: 100 } } };
    const replies = {
      retired: { status: 401, body: { success: false, message: "Legacy access tokens have been retired. Create a new access token in security settings", code: "ACCESS_TOKEN_LEGACY_RETIRED" } },
      scope: { status: 403, body: { success: false, message: "The access token lacks the required permission: channel:read", code: "ACCESS_TOKEN_SCOPE_DENIED" } },
      scope200: { status: 200, body: { success: false, message: "The access token lacks the required permission: log:read", code: "ACCESS_TOKEN_SCOPE_DENIED" } },
      // 这一项的名字本身撞了脱敏规则要盖的「api_key: 实际值」（都是 api_key 后面一个冒号）：要在脱敏之前抓，不然 reveal 那半截会被当成密钥值抹掉
      scopeApiKey: { status: 403, body: { success: false, message: "The access token lacks the required permission: api_key:reveal", code: "ACCESS_TOKEN_SCOPE_DENIED" } },
      plain401: { status: 401, body: { success: false, message: "无权进行此操作，未提供 access token" } },
      plain403: { status: 403, body: { success: false, message: "无权进行此操作，权限不足" } },
    };
    return replies[mode];
  }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const station = { baseUrl: `http://127.0.0.1:${server.address().port}`, accessToken: "admin" };
  const fail = async (call) => call().then(() => assert.fail("应该抛错"), (error) => error);
  // 401 + 码：旧令牌作废（渠道列表：HTTP 状态 ≥ 300 走 httpError）
  let error = await fail(() => queryOwnChannels(station));
  assert.equal(error.code, "ACCESS_TOKEN_LEGACY_RETIRED");
  assert.equal(error.scope, undefined);
  // 403 + 码：少了权限，scope 是 New API 点出来的那一项
  mode = "scope";
  error = await fail(() => queryOwnChannels(station));
  assert.deepEqual([error.code, error.scope], ["ACCESS_TOKEN_SCOPE_DENIED", "channel:read"]);
  // 200 + success:false + 码：也认（渠道列表走 success:false 那一支）
  mode = "scope200";
  error = await fail(() => queryOwnChannels(station));
  assert.deepEqual([error.code, error.scope], ["ACCESS_TOKEN_SCOPE_DENIED", "log:read"]);
  // 权限名本身带 api_key: 前缀（K2a 的 api_key:reveal）：和脱敏规则撞字面也要抓对，不能被脱敏抹成空的
  mode = "scopeApiKey";
  error = await fail(() => queryOwnChannels(station));
  assert.deepEqual([error.code, error.scope], ["ACCESS_TOKEN_SCOPE_DENIED", "api_key:reveal"]);
  // 收入：渠道收费统计被拒，整段抛带码的错，不是「这个渠道读不到」；两个码都一样
  for (const [name, code] of [["retired", "ACCESS_TOKEN_LEGACY_RETIRED"], ["scope", "ACCESS_TOKEN_SCOPE_DENIED"]]) {
    mode = name;
    error = await fail(() => queryOwnChannelRevenue(station, { channelIds: [1, 2], startMs: 1000000, endMs: 1060000, exclusion: { byChannel: new Map() } }));
    assert.equal(error.code, code, `${name} 一路抛出来`);
  }
  // 读渠道测试日志时被拒：同样抛带码的错，不是按「读不到」降级
  mode = "scope";
  error = await fail(() => queryOwnChannelRevenue(station, { channelIds: [1], startMs: 1000000, endMs: 1060000,
    exclusion: async () => ({ byChannel: (await (await import("./providers.js")).queryOwnLogSource(station, { kind: "user", name: "root", startMs: 1000000, endMs: 1060000 })).byChannel }) }));
  assert.equal(error.code, "ACCESS_TOKEN_SCOPE_DENIED");
  // 没带这两个码的 401、403 照旧：渠道列表还是原来的码；渠道收入还是「这个渠道读不到」，不抛
  mode = "plain401";
  error = await fail(() => queryOwnChannels(station));
  assert.equal(error.code, "AUTHENTICATION_FAILED");
  mode = "plain403";
  error = await fail(() => queryOwnChannels(station));
  assert.equal(error.code, "UPSTREAM_AUTH_DENIED");
  const unavailable = await queryOwnChannelRevenue(station, { channelIds: [1], startMs: 1000000, endMs: 1060000, exclusion: { byChannel: new Map() } });
  assert.equal(unavailable.state, "unavailable");
});

test("Sub2API 已删的 Key（K1c）：账号这一天的总量减去目录里别的 Key 的量，请求数 = 1 次总量 + 别的每把 1 次；能力没核验过只作参考，不写能力", async (t) => {
  const state = mockSub2Billing(t, "sub2-deleted-key");
  const metadata = await queryReconciliationMetadata(state.station);
  // 先在正常模式下用 Key 9 核验过账单能力
  await queryKeyReconciliationStat(state.station, { token: metadata.tokens[0], metadata, ...sub2Day });
  assert.equal((await queryReconciliationMetadata(state.station)).capability.state, "supported");
  state.mode = "ignore-key";
  state.costFor = (url) => (url.searchParams.get("api_key_id") == null ? 5 : 3.25);
  const before = state.requests.length;
  const deleted = await queryKeyReconciliationStat(state.station, { token: { id: 7, name: "old-key", deleted: true }, metadata, ...sub2Day });
  const stats = state.requests.slice(before).filter((item) => item.url.pathname === "/api/v1/usage/stats");
  assert.deepEqual(stats.map((item) => item.url.searchParams.get("api_key_id")), [null, "9"], "1 次总量 + 目录里别的那把 1 次");
  assert.deepEqual([deleted.state, deleted.amountUsd, deleted.knownAmountUsd, deleted.deletedKey], ["complete", 1.75, 1.75, true]);
  assert.equal(state.requests.slice(before).filter((item) => item.url.pathname.startsWith("/api/v1/keys/")).length, 0, "不核验、不探测");
  // 别的 Key 加起来比总量还大（读的先后之间又有新用量）：数不可信，不当完整——
  // knownAmountUsd/actualCostUsd 也不能是 Math.max(0, …) 夹出来的 0，否则 sumKeyStats 会把它当真的 0 吸收进合计（审核 #129 第一轮 H2）
  state.costFor = (url) => (url.searchParams.get("api_key_id") == null ? 3 : 3.25);
  const noisy = await queryKeyReconciliationStat(state.station, { token: { id: 7, name: "old-key", deleted: true }, metadata, ...sub2Day });
  assert.deepEqual([noisy.complete, noisy.amountUsd, noisy.knownAmountUsd, noisy.actualCostUsd], [false, null, null, null]);
  // 没带 deleted 的、目录里没有的 Key 照旧报身份对不上
  await assert.rejects(queryKeyReconciliationStat(state.station, { token: { id: 7, name: "old-key" }, metadata, ...sub2Day }), (error) => error.code === "UPSTREAM_KEY_UNVERIFIED");
});

test("两条读自营站点日志的路各自的超时（审核 #123 第二轮）：整站读 queryOwnLogWindow 10 秒就放弃；R1 读管理员日志 queryOwnLogSource 照旧 25 秒", async (t) => {
  assert.deepEqual([OWN_LOG_WINDOW_TIMEOUT_MS, OWN_LOG_SOURCE_TIMEOUT_MS], [10000, 25000]);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const signals = [];
  // 站点一直不回：只有超时的 abort 才让 fetch 结束
  t.mock.method(globalThis, "fetch", (input, init) => { signals.push({ url: String(input), signal: init.signal }); return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))); });
  const own = { type: "newapi", isOwn: true, baseUrl: "https://own.test", accessToken: "t", userId: "1" };
  const window = queryOwnLogWindow(own, { startMs: 0, endMs: 60000, page: 1 }).catch((error) => error);
  const source = queryOwnLogSource(own, { kind: "token", name: "k", startMs: 0, endMs: 60000 }).catch((error) => error);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(signals.length, 2, "两条路各发了一个请求");
  const windowSignal = signals.find((item) => !item.url.includes("token_name")).signal, sourceSignal = signals.find((item) => item.url.includes("token_name")).signal;
  t.mock.timers.tick(10000);
  assert.deepEqual([windowSignal.aborted, sourceSignal.aborted], [true, false], "10 秒：整站读放弃，R1 那条还在等");
  t.mock.timers.tick(15000);
  assert.equal(sourceSignal.aborted, true, "25 秒：R1 那条才放弃");
  const settled = await Promise.race([Promise.all([window, source]), new Promise((resolve) => setImmediate(() => setImmediate(() => resolve("pending"))))]);
  assert.notEqual(settled, "pending", "两条路都结束了（都是超时的错）");
});

test("queryOwnLogWindow 的 type：默认 2（消费日志）；错误日志读 5；窗口两头都带；格式不对的错误日志响应报带码的错", async (t) => {
  const urls = [];
  let body = { success: true, data: { total: 1, items: [{ id: 1, type: 5 }] } };
  t.mock.method(globalThis, "fetch", async (input) => { urls.push(new URL(String(input))); return Response.json(body); });
  const own = { type: "newapi", isOwn: true, baseUrl: "https://own.test", accessToken: "t", userId: "1" };
  await queryOwnLogWindow(own, { startMs: 0, endMs: 60000, page: 1 });
  const errors = await queryOwnLogWindow(own, { startMs: 0, endMs: 60000, page: 2, type: 5 });
  assert.deepEqual(urls.map((url) => [url.searchParams.get("type"), url.searchParams.get("p"), url.searchParams.get("page_size"), url.searchParams.has("start_timestamp"), url.searchParams.has("end_timestamp")]), [["2", "1", "100", true, true], ["5", "2", "100", true, true]]);
  assert.deepEqual(errors, { items: [{ id: 1, type: 5 }], total: 1 });
  body = { success: true, data: { total: 0, items: [] } };
  assert.deepEqual(await queryOwnLogWindow(own, { startMs: 0, endMs: 60000, type: 5 }), { items: [], total: 0 }, "用户站没打开错误日志：0 条");
  body = { success: true, data: "bad" };
  await assert.rejects(queryOwnLogWindow(own, { startMs: 0, endMs: 60000, type: 5 }), { code: "UPSTREAM_RESPONSE_INVALID" });
});

beforeEach(() => { resetOwnOptionShare(); resetOwnSelfShare(); });

test("定价强读取保留零倍率、拒绝不完整结构，只返回目标设置与别名名称", async (t) => {
  const station = { baseUrl: "https://pricing-adapter.test", accessToken: "fixture", userId: "12" };
  const base = { key: "GroupRatio", value: '{"gold":1,"free":0}' };
  const overrides = { key: "GroupGroupRatio", value: '{"user":{"gold":0}}' };
  const usable = { key: "UserUsableGroups", value: '{"gold":" 主力黄金分组 ","free":""}' };
  const groupAlias = { key: "group_ratio_setting.group_ratio", value: '{"free":0,"gold":1.0}' };
  const overrideAlias = { key: "group_ratio_setting.group_group_ratio", value: { user: { gold: 0 } } };
  let response = Response.json({ success: true, data: [base, overrides, usable, { key: "OtherPassword", value: "never-share" },
    groupAlias, overrideAlias] });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, `${station.baseUrl}/api/option/`);
    assert.deepEqual([init.method, init.redirect, init.cache, init.headers.Authorization, init.headers["New-Api-User"]],
      ["GET", "manual", "no-store", "Bearer fixture", "12"]);
    return response;
  });
  const expected = { groupRatio: { gold: 1, free: 0 }, groupGroupRatio: { user: { gold: 0 } },
    userUsableGroups: { gold: "主力黄金分组", free: "" }, userUsableGroupsRaw: { gold: " 主力黄金分组 ", free: "" },
    autoGroups: [], specialUsableGroups: {}, aliasKeysPresent: ["group_ratio_setting.group_group_ratio", "group_ratio_setting.group_ratio"],
    customizedAliasKeys: ["group_ratio_setting.group_group_ratio", "group_ratio_setting.group_ratio"], aliasGroupRatioKeys: ["free", "gold"] };
  assert.deepEqual(await readOwnGroupRatiosStrict(station), expected);
  // New API v1.0.0-rc.51 出厂默认占位别名不应阻断真实倍率读取
  response = Response.json({ success: true, data: [
    base, overrides, usable,
    { key: "group_ratio_setting.group_ratio", value: '{"default":1,"svip":1,"vip":1}' },
    { key: "group_ratio_setting.group_group_ratio", value: '{"vip":{"edit_this":0.9}}' },
  ] });
  assert.deepEqual(await readOwnGroupRatiosStrict(station), { ...expected, customizedAliasKeys: [], aliasGroupRatioKeys: ["default", "svip", "vip"] });
  for (const alias of [{ ...groupAlias, value: '{"free":0,"gold":2}' }, { ...overrideAlias, value: { user: { gold: 1 } } },
    { ...groupAlias, value: "invalid" }]) {
    response = Response.json({ success: true, data: [base, overrides, alias] });
    await assert.rejects(readOwnGroupRatiosStrict(station), { code: "GROUP_RATIO_MALFORMED" });
  }
  response = Response.json({ success: true, data: [base, overrides, { key: "UserUsableGroups", value: "{bad-json" }] });
  assert.deepEqual(await readOwnGroupRatiosStrict(station), { ...expected, userUsableGroups: {}, userUsableGroupsRaw: null,
    aliasKeysPresent: [], customizedAliasKeys: [], aliasGroupRatioKeys: [] });
  for (const list of [[], [usable, usable], [{ ...usable, value: "" }], [{ ...usable, value: "[]" }], [{ ...usable, value: '{"gold":1}' }]]) {
    response = Response.json({ success: true, data: [base, overrides, ...list] });
    await assert.rejects(readOwnGroupRatiosStrict(station, { requireUsableGroups: true }), { code: "GROUP_RATIO_MALFORMED" });
  }
  response = Response.json({ success: true, data: [base, overrides, usable] });
  assert.deepEqual((await readOwnGroupRatiosStrict(station, { requireUsableGroups: true })).userUsableGroups, { gold: "主力黄金分组", free: "" });
  const specialKey = "group_ratio_setting.group_special_usable_group";
  const readExtra = async (special, auto, requireUsableGroups = true) => {
    response = Response.json({ success: true, data: [base, overrides, usable,
      { key: specialKey, value: special }, { key: "AutoGroups", value: auto }] });
    return readOwnGroupRatiosStrict(station, { requireUsableGroups });
  };
  for (const [special, auto] of [[" ", ""], ["{}", "[]"]]) {
    const result = await readExtra(special, auto);
    assert.deepEqual([result.specialUsableGroups, result.autoGroups], [{}, []]);
  }
  const rules = { vip: { "+:gold": "特别说明", "-:free": "" }, other: ["+:gold"] };
  const result = await readExtra(JSON.stringify(rules), ["gold", "free"]);
  assert.deepEqual([result.specialUsableGroups, result.autoGroups, result.aliasKeysPresent, result.customizedAliasKeys],
    [rules, ["gold", "free"], [specialKey], []]);
  for (const [special, auto] of [["bad-json", []], [{ a: [1] }, []], [{ a: { gold: false } }, []], [{}, "bad-json"], [{}, [0]], [{}, {}]]) {
    await assert.rejects(readExtra(special, auto), { code: "GROUP_RATIO_MALFORMED" });
    const relaxed = await readExtra(special, auto, false);
    assert.deepEqual([relaxed.specialUsableGroups, relaxed.autoGroups], [{}, []]);
  }
  for (const data of [[base], [base, base, overrides], [base, { ...overrides, value: '{"user":[]}' }],
    [{ ...base, value: '{"gold":"1"}' }, overrides], [{ ...base, value: '{"gold":-1}' }, overrides], [base, { ...overrides, value: "" }]]) {
    response = Response.json({ success: true, data });
    await assert.rejects(readOwnGroupRatiosStrict(station), { code: "GROUP_RATIO_MALFORMED" });
  }
  response = Response.json({ success: false, code: "ACCESS_TOKEN_SCOPE_DENIED", message: "Missing permission option:read" }, { status: 403 });
  assert.deepEqual(await readOwnGroupRatiosStrict(station), { denied: "scope", scope: "option:read" });
  response = Response.json({ success: false, message: "Forbidden" }, { status: 403 });
  assert.deepEqual(await readOwnGroupRatiosStrict(station), { denied: "not_root" });
});

test("删除引用只从一次定价请求读取，严格解析三项设置且只返回插件分组", async (t) => {
  const station = { baseUrl: "https://pricing-delete-adapter.test", accessToken: "fixture" };
  const keys = ["TopupGroupRatio", "ModelRequestRateLimitGroup", "request_plugin_setting"];
  const prices = [{ key: "GroupRatio", value: '{"gold":1}' }, { key: "GroupGroupRatio", value: "{}" }];
  let extra = [];
  const fetchOption = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, `${station.baseUrl}/api/option/`);
    assert.deepEqual([init.method, init.redirect, init.cache], ["GET", "manual", "no-store"]);
    return Response.json({ success: true, data: [...prices, ...extra] });
  });
  const legacy = await readOwnGroupRatiosStrict(station);
  const empty = { ...legacy, topupGroupRatio: {}, rateLimitGroups: {}, requestPluginGroups: [] };
  for (const value of [undefined, "", "  ", "{}"]) {
    extra = value === undefined ? [] : keys.map(key => ({ key, value }));
    assert.deepEqual(await readOwnGroupRatiosStrict(station, { requireDeleteRefs: true }), empty);
  }
  extra = [
    { key: keys[0], value: '{"gold":0}' },
    { key: keys[1], value: { gold: [5, 10] } },
    { key: keys[2], value: JSON.stringify({ instances: [
      { enabled: true, groups: ["silver", "gold"], config: { secret: "never-return" } },
      { enabled: false, groups: ["gold"], config: { other: "never-return" } },
    ] }) },
  ];
  const callsBefore = fetchOption.mock.callCount();
  assert.deepEqual(await readOwnGroupRatiosStrict(station, { requireDeleteRefs: true }), {
    ...legacy, topupGroupRatio: { gold: 0 }, rateLimitGroups: { gold: [5, 10] }, requestPluginGroups: ["silver", "gold", "gold"],
  });
  assert.equal(fetchOption.mock.callCount(), callsBefore + 1);
  extra = [
    { key: keys[1], value: "null" },
    { key: keys[2], value: '{"Instances":[{"Groups":["silver"]},{"Groups":["ignore"],"groups":null},{"groups":["vip"],"Groups":["ignore"]}]}' },
    { key: "request_plugin_setting.instances", value: '[{"global":true},{"enabled":false,"Groups":["gold"],"config":{"token":"never-return"}}]' },
  ];
  assert.deepEqual(await readOwnGroupRatiosStrict(station, { requireDeleteRefs: true }), { ...empty, requestPluginGroups: ["silver", "vip", "gold"] });
  extra[1].value = '{"Instances":[{"Groups":["ignore"]}],"instances":[]}';
  assert.deepEqual(await readOwnGroupRatiosStrict(station, { requireDeleteRefs: true }), { ...empty, requestPluginGroups: ["gold"] });
  for (const [key, value] of [...keys.flatMap(key => [[key, "bad-json"], [key, "[]"]]), [keys[0], "null"], [keys[2], "null"],
    [keys[2], '{"instances":{}}'], [keys[2], '{"instances":[{"groups":[1]}]}'], [keys[2], '{"config":{}}'],
    ["request_plugin_setting.instances", '{"groups":[] }'], ["request_plugin_setting.instances", '[{"Groups":1}]']]) {
    extra = [{ key, value }];
    await assert.rejects(readOwnGroupRatiosStrict(station, { requireDeleteRefs: true }), { code: "GROUP_RATIO_MALFORMED" });
    assert.deepEqual(await readOwnGroupRatiosStrict(station), legacy);
  }
});

test("订阅引用只返回分组，兼容套餐结构和空列表，异常返回失败原因", async (t) => {
  const station = { baseUrl: "https://pricing-plan-adapter.test", accessToken: "fixture", userId: "3" };
  let respond;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, `${station.baseUrl}/api/subscription/admin/plans`);
    assert.deepEqual([init.method, init.redirect, init.cache, init.headers.Authorization, init.headers["New-Api-User"]],
      ["GET", "manual", "no-store", "Bearer fixture", "3"]);
    return respond();
  });
  const rows = [{ plan: { enabled: false, upgrade_group: "gold", downgrade_group: "silver", other: "never-return" } },
    { enabled: true, upgrade_group: "", downgrade_group: "gold" }];
  for (const data of [rows, { items: rows, total: rows.length }, { items: [], total: 0 }, [], null]) {
    respond = () => Response.json({ success: true, data });
    assert.deepEqual(await readOwnSubscriptionPlanGroups(station), { ok: true, groups: data === rows || data?.items === rows ? ["gold", "silver", "gold"] : [] });
  }
  for (const data of [{ items: rows.slice(0, 1), total: 2 }, { items: rows, total: "2" }, { items: rows }, { items: null, total: 0 }, {}, { items: {} }]) {
    respond = () => Response.json({ success: true, data });
    assert.deepEqual(await readOwnSubscriptionPlanGroups(station), { ok: false, reason: "incomplete" });
  }
  for (const data of [undefined, [null], [{ plan: [] }], [{ downgrade_group: 1 }]]) {
    respond = () => Response.json({ success: true, data });
    assert.deepEqual(await readOwnSubscriptionPlanGroups(station), { ok: false, reason: "malformed" });
  }
  for (const [status, reason] of [[401, "access_denied"], [403, "role"], [404, "not_found"], [503, "request_failed"], [200, "request_failed"]]) {
    respond = () => Response.json({ success: false, message: "never-return" }, { status });
    assert.deepEqual(await readOwnSubscriptionPlanGroups(station), { ok: false, reason });
  }
  for (const scope of [undefined, "billing:read"]) {
    respond = () => Response.json({ success: false, code: "ACCESS_TOKEN_SCOPE_DENIED", scope }, { status: 403 });
    assert.deepEqual(await readOwnSubscriptionPlanGroups(station), { ok: false, reason: "scope", scope: "billing:read" });
  }
  respond = () => new Response(null, { status: 307, headers: { Location: "https://never-follow.test" } });
  assert.deepEqual(await readOwnSubscriptionPlanGroups(station), { ok: false, reason: "request_failed" });
  respond = () => { throw new Error("network"); };
  assert.deepEqual(await readOwnSubscriptionPlanGroups(station), { ok: false, reason: "request_failed" });
});

test("换组独立读取公开版本和安全用户字段，写入严格白名单且拒绝跳转", async (t) => {
  const station = { baseUrl: "https://assignment-adapter.test", accessToken: "fixture", userId: "12" };
  const calls = [];
  let putStatus = 200, userStatus = 200;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const { pathname } = new URL(url);
    calls.push([pathname, init]);
    if (pathname === "/api/status") return Response.json({ success: true, data: { version: " v1.0.0-rc.51 " } });
    if (pathname === "/api/user/7") {
      return Response.json({ success: userStatus === 200, data: { id: 7, username: "alice", display_name: "客户甲", group: "default",
        role: 1, status: 1, quota: 1234, password: "fixture", admin_permissions: {}, email: "hidden@example.test" } }, { status: userStatus });
    }
    assert.equal(pathname, "/api/user/");
    return putStatus === 307 ? new Response(null, { status: 307, headers: { Location: "https://never-follow.test" } }) :
      Response.json({ success: putStatus === 200 }, { status: putStatus });
  });
  assert.equal(await queryOwnUserAssignmentVersion(station), "1.0.0-rc.51");
  assert.equal(calls[0][1].headers.Authorization, undefined);
  const user = await readOwnUserForAssignment(station, 7);
  assert.deepEqual(calls.slice(0, 2).map(([, init]) => [init.redirect, init.cache]), [["manual", "no-store"], ["manual", "no-store"]]);
  assert.deepEqual(user, { id: 7, username: "alice", displayName: "客户甲", remark: "", currentGroup: "default", status: 1, role: 1 });
  await updateOwnUserGroup(station, { ...user, quota: 1234, password: "fixture", admin_permissions: {} }, "Gold");
  const init = calls[2][1];
  assert.deepEqual([init.method, init.redirect, init.headers.Authorization, init.headers["New-Api-User"]], ["PUT", "manual", "Bearer fixture", "12"]);
  assert.deepEqual(JSON.parse(init.body), { id: 7, username: "alice", display_name: "客户甲", remark: "", group: "Gold" });
  userStatus = 404;
  assert.equal(await readOwnUserForAssignment(station, 7), null);
  userStatus = 401;
  await assert.rejects(readOwnUserForAssignment(station, 7), { code: "OWN_USER_TOKEN_INVALID" });
  putStatus = 307;
  await assert.rejects(updateOwnUserGroup(station, user, "Gold"), { code: "ENDPOINT_MISMATCH" });
  assert.equal(calls.length, 6);
});

test("定价写回只允许三种设置，单层请求体内的值是 JSON 字符串，拒绝跳转和假成功", async (t) => {
  const station = { baseUrl: "https://pricing-put.test", accessToken: "Bearer fixture", userId: "22" };
  let reply = () => Response.json({ success: true });
  let expected = { key: "GroupRatio", value: '{"gold":2,"free":0}' };
  const fetch = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, `${station.baseUrl}/api/option/`);
    assert.deepEqual([init.method, init.redirect, init.headers.Authorization, init.headers["New-Api-User"], init.headers["Content-Type"]],
      ["PUT", "manual", "Bearer fixture", "22", "application/json"]);
    assert.deepEqual(JSON.parse(init.body), expected);
    return reply();
  });
  const table = { gold: 2, free: 0 };
  await assert.rejects(updateOwnOption(station, "OtherOption", table), { code: "PRICING_INVALID_INPUT" });
  assert.equal(fetch.mock.callCount(), 0);
  await updateOwnOption(station, "GroupRatio", table);
  expected = { key: "UserUsableGroups", value: '{"gold":" 说明 "}' };
  await updateOwnOption(station, "UserUsableGroups", { gold: " 说明 " });
  expected = { key: "GroupGroupRatio", value: '{"user":{"gold":2}}' };
  await updateOwnOption(station, "GroupGroupRatio", { user: { gold: 2 } });
  expected = { key: "GroupRatio", value: '{"gold":2,"free":0}' };
  reply = () => new Response(null, { status: 307, headers: { Location: "https://somewhere.test" } });
  await assert.rejects(updateOwnOption(station, "GroupRatio", table), { code: "ENDPOINT_MISMATCH" });
  reply = () => Response.json({ data: "not an acknowledgement" });
  await assert.rejects(updateOwnOption(station, "GroupRatio", table), { code: "OWN_OPTION_WRITE_FAILED" });
  reply = () => Response.json({ success: false, code: "ACCESS_TOKEN_SCOPE_DENIED", message: "Missing permission option:write" }, { status: 403 });
  await assert.rejects(updateOwnOption(station, "GroupRatio", table), { code: "ACCESS_TOKEN_SCOPE_DENIED", scope: "option:write" });
  reply = () => Response.json({ success: false }, { status: 403 });
  await assert.rejects(updateOwnOption(station, "GroupRatio", table), { code: "OWN_OPTION_WRITE_DENIED", reason: "not_root" });
  reply = () => Response.json({ success: false }, { status: 401 });
  await assert.rejects(updateOwnOption(station, "GroupRatio", table), { code: "OWN_OPTION_TOKEN_INVALID" });
});

test("定价失效设置缓存只影响同站同账号的令牌条目", async (t) => {
  const station = { baseUrl: "https://pricing-cache.test", accessToken: "fixture", userId: "2" };
  const other = { ...station, userId: "3" };
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => Response.json({ success: true, data: [{ key: "RetryTimes", value: String(++calls) }] }));
  assert.equal((await queryOwnRetrySettings(station)).retryTimes, 1);
  assert.equal((await queryOwnRetrySettings(other)).retryTimes, 2);
  invalidateOwnOptionShare(station);
  assert.equal((await queryOwnRetrySettings(other)).retryTimes, 2);
  assert.equal((await queryOwnRetrySettings(station)).retryTimes, 3);
});

test("给用户站减负：重试设置搭收费记录开关那次读取的便车（10 分钟内不另发请求），收费记录开关永远真读；读不到的不记；10 分钟后重试设置自己再读", async (t) => {
  let calls = 0, fail = false;
  t.mock.method(globalThis, "fetch", async () => { calls += 1; return fail ? Response.json({ success: false }, { status: 500 }) : Response.json({ success: true, data: [{ key: "RetryTimes", value: "2" }, { key: "LogConsumeEnabled", value: "true" }] }); });
  const own = { type: "newapi", isOwn: true, baseUrl: "https://own.test", accessToken: "t", userId: "1" };
  let at = 1000000;
  t.mock.method(Date, "now", () => at);
  assert.deepEqual(await queryOwnConsumeLog(own), { state: "on" });
  assert.equal(calls, 1);
  at += 5 * 60000;
  assert.equal((await queryOwnRetrySettings(own)).retryTimes, 2, "用刚读到的");
  assert.equal(calls, 1, "重试设置没有另发请求");
  assert.deepEqual(await queryOwnConsumeLog(own), { state: "on" });
  assert.equal(calls, 2, "收费记录开关永远真读");
  at += 11 * 60000;
  assert.equal((await queryOwnRetrySettings(own)).retryTimes, 2);
  assert.equal(calls, 3, "留的结果超过 10 分钟：重试设置自己读");
  resetOwnOptionShare(); fail = true;
  await assert.rejects(queryOwnRetrySettings(own));
  fail = false; at += 1000;
  assert.equal((await queryOwnRetrySettings(own)).retryTimes, 2);
  assert.equal(calls, 5, "读失败的不记，下一次照读");
  // 换了令牌是另一份
  resetOwnOptionShare();
  await queryOwnConsumeLog(own);
  const before = calls;
  await queryOwnRetrySettings({ ...own, accessToken: "other" });
  assert.equal(calls, before + 1);
});

test("给用户站减负：自营站点的后台轮询、渠道目录同步、账号身份共用一次 /api/user/self（4 分钟内）；手动刷新、测试连接永远真读；读失败的不留；换令牌或账号是另一份", async (t) => {
  let calls = 0, ok = true;
  mockQuotaFetch(t, async () => { calls += 1; return ok ? Response.json({ success: true, data: { id: 1, username: "root", quota: 5000000, used_quota: 0 } }) : Response.json({ success: false, message: "bad" }, { status: 401 }); });
  const own = { type: "newapi", isOwn: true, baseUrl: "https://own.test", accessToken: "t", userId: "1" };
  let at = 1000000;
  t.mock.method(Date, "now", () => at);
  const shared = { shareOwnSelf: true };
  assert.equal((await queryStation(own, shared)).result.ok, true);
  assert.deepEqual(await queryAccountIdentity(own, shared), { provider: "newapi", baseUrl: "https://own.test", accountId: "1" });
  assert.equal(calls, 1, "后台轮询和账号身份共用一次");
  assert.equal((await queryStation(own)).result.ok, true);
  assert.equal(calls, 2, "手动刷新（不 share）真读");
  await queryAccountIdentity(own, { shareOwnSelf: false });
  assert.equal(calls, 3);
  at += 3 * 60000;
  await queryAccountIdentity(own, shared);
  assert.equal(calls, 3, "4 分钟之内还共用");
  at += 2 * 60000;
  await queryAccountIdentity(own, shared);
  assert.equal(calls, 4, "过了 4 分钟：重读");
  // 只有自营站点才 share：上游站点照旧每次真读
  await queryAccountIdentity({ ...own, isOwn: false }, shared); await queryAccountIdentity({ ...own, isOwn: false }, shared);
  assert.equal(calls, 6);
  // 读失败的不留
  resetOwnSelfShare(); ok = false;
  assert.equal((await queryStation(own, shared)).result.ok, false);
  ok = true;
  assert.equal((await queryStation(own, shared)).result.ok, true);
  assert.equal(calls, 8, "失败的不留，下一次照读");
  // 换了令牌、账号是另一份
  await queryStation({ ...own, accessToken: "new" }, shared);
  await queryStation({ ...own, userId: "2" }, shared);
  assert.equal(calls, 10);
});

test("queryOwnRetrySettings：从 GET /api/option/ 只取 RetryTimes 和 AutomaticRetryStatusCodes（其余扔掉）；没权限给 denied；设置里没有的字段是 null；读不到抛错；和收费记录开关共用同一个读法", async (t) => {
  let reply = { status: 200, body: { success: true, data: [{ key: "RetryTimes", value: "3" }, { key: "AutomaticRetryStatusCodes", value: "429，500-503" }, { key: "LogConsumeEnabled", value: "true" }, { key: "SomethingSecretToken", value: "x" }] } };
  const urls = [];
  t.mock.method(globalThis, "fetch", async (input) => { urls.push(String(input)); return Response.json(reply.body, { status: reply.status }); });
  const own = { type: "newapi", isOwn: true, baseUrl: "https://own.test", accessToken: "t", userId: "1" };
  assert.deepEqual(await queryOwnRetrySettings(own), { state: "ok", retryTimes: 3, retryRanges: [[429, 429], [500, 503]] });
  assert.deepEqual(await queryOwnConsumeLog(own), { state: "on" }, "收费记录开关还是读得出来");
  assert.deepEqual(urls, ["https://own.test/api/option/", "https://own.test/api/option/"]);
  reply = { status: 200, body: { success: true, data: [{ key: "Other", value: "1" }] } };
  resetOwnOptionShare();
  assert.deepEqual(await queryOwnRetrySettings(own), { state: "ok", retryTimes: null, retryRanges: null }, "版本太老没有这两项");
  reply = { status: 200, body: { success: true, data: [{ key: "RetryTimes", value: "abc" }, { key: "AutomaticRetryStatusCodes", value: "" }] } };
  resetOwnOptionShare();
  assert.deepEqual(await queryOwnRetrySettings(own), { state: "ok", retryTimes: null, retryRanges: [] }, "写得不对的次数当没有；空范围就是空");
  reply = { status: 403, body: { success: false, message: "无权进行此操作" } };
  resetOwnOptionShare();
  assert.deepEqual(await queryOwnRetrySettings(own), { state: "denied", reason: "not_root" });
  reply = { status: 200, body: { success: false, message: "权限不足" } };
  resetOwnOptionShare();
  assert.deepEqual(await queryOwnRetrySettings(own), { state: "denied", reason: "not_root" });
  reply = { status: 500, body: { success: false } };
  resetOwnOptionShare();
  await assert.rejects(queryOwnRetrySettings(own));
});

test("Sub2API 目录给了 fingerprintOf：每把 Key 就地算成指纹（token.fingerprint），完整 Key 不进返回值；不给就和以前一样没有指纹", async (t) => {
  const state = mockSub2Billing(t, "sub2-fingerprint");
  const seen = [];
  const withFp = await queryReconciliationMetadata(state.station, { fingerprintOf: (raw) => { seen.push(raw); return `fp:${raw.length}`; } });
  assert.deepEqual(seen, ["raw-call-secret"], "只在读目录这一处碰到完整 Key，每把一次");
  assert.equal(withFp.tokens[0].fingerprint, "fp:15");
  assert.equal(withFp.tokens[0].maskedKey, "", "完整 Key 不放进 maskedKey");
  assert.doesNotMatch(JSON.stringify(withFp), /raw-call-secret/, "返回值里没有完整 Key");
  const without = await queryReconciliationMetadata(state.station);
  assert.equal("fingerprint" in without.tokens[0], false);
  assert.doesNotMatch(JSON.stringify(without), /raw-call-secret/);
});

// 用量统计的等待时间：默认 25 秒（用户在页面前等着），后台读的传 statTimeoutMs 更长；两个面板同一个规矩
function hangingStat(t, pathname) {
  const inner = globalThis.fetch, seen = [];
  t.mock.method(globalThis, "fetch", async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname !== pathname) return inner(input, init);
    const entry = { aborted: false };
    seen.push(entry);
    return new Promise((resolve, reject) => init.signal?.addEventListener("abort", () => { entry.aborted = true; reject(Object.assign(new Error("aborted"), { name: "AbortError" })); }));
  });
  return seen;
}
const turns = async () => { for (let i = 0; i < 30; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

test("New API 用量统计：默认 25 秒掐断；传 statTimeoutMs 120 秒的，60 秒还在等、120 秒才掐", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const seen = hangingStat(t, "/api/log/self/stat");
  const station = { type: "newapi", baseUrl: "https://stat-timeout.test", accessToken: "pat" };
  const input = { tokenName: "k", startMs: 1_700_000_000_000, endMs: 1_700_003_600_000, userId: 42, status: { quotaPerUnit: 500000, version: "v1" } };
  const defaulted = queryNewApiTokenStat(station, input).catch((error) => error);
  const longer = queryNewApiTokenStat(station, { ...input, statTimeoutMs: 120000 }).catch((error) => error);
  await turns();
  assert.equal(seen.length, 2);
  t.mock.timers.tick(24000); await turns();
  assert.deepEqual(seen.map((item) => item.aborted), [false, false]);
  t.mock.timers.tick(2000); await turns();
  assert.deepEqual(seen.map((item) => item.aborted), [true, false], "默认 25 秒掐，传了 120 秒的还在等");
  t.mock.timers.tick(60000); await turns();
  assert.equal(seen[1].aborted, false, "86 秒还在等");
  t.mock.timers.tick(35000); await turns();
  assert.equal(seen[1].aborted, true, "120 秒到了才掐");
  assert.ok((await defaulted) instanceof Error && (await longer) instanceof Error);
});

test("Sub2API 用量统计：默认 25 秒掐断；传 statTimeoutMs 120 秒的，60 秒还在等、120 秒才掐", async (t) => {
  const state = mockSub2Billing(t, "sub2-stat-timeout");
  const metadata = await queryReconciliationMetadata(state.station);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const seen = hangingStat(t, "/api/v1/usage/stats");
  const input = { token: metadata.tokens[0], metadata, ...sub2Day };
  const defaulted = queryKeyReconciliationStat(state.station, input).catch((error) => error);
  const longer = queryKeyReconciliationStat(state.station, { ...input, statTimeoutMs: 120000 }).catch((error) => error);
  await turns();
  assert.equal(seen.length, 2);
  t.mock.timers.tick(26000); await turns();
  assert.deepEqual(seen.map((item) => item.aborted), [true, false]);
  t.mock.timers.tick(60000); await turns();
  assert.equal(seen[1].aborted, false);
  t.mock.timers.tick(35000); await turns();
  assert.equal(seen[1].aborted, true);
  await defaulted; await longer;
});

test("同站余额、用量、下游用户与管理 Key 共用站点单位，不同站点隔离；短暂缺失时保留原金额和时间", async (t) => {
  const { queryOwnData, queryOwnFlow, queryUpstreamDailySpend } = await import("./providers.js");
  const first = { id: "a", type: "newapi", baseUrl: "https://units-a.test", accessToken: "pat", userId: "3" };
  const second = { ...first, id: "b", baseUrl: "https://units-b.test" };
  let now = Date.parse("2026-10-02T00:00:00Z"), unavailable = false;
  const statusCalls = [];
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    if (url.pathname === "/api/status") {
      statusCalls.push(url.host);
      return unavailable ? Response.json({}, { status: 503 })
        : Response.json({ data: { quota_per_unit: url.host === "units-a.test" ? 1000000 : 500000 } });
    }
    let data;
    const row = { quota: 5000000, created_at: (now - 1800000) / 1000, model_name: "m", username: "u" };
    switch (url.pathname) {
      case "/api/log/self/stat": data = { quota: row.quota }; break;
      case "/api/user/self": data = { quota: row.quota, used_quota: row.quota }; break;
      case "/api/user/": data = { total: 1, items: [{ id: 3, role: 1, ...row, used_quota: row.quota }] }; break;
      case "/api/token/": data = { total: 1, items: [{ id: 5, used_quota: row.quota, remain_quota: row.quota }] }; break;
      default: data = [row];
    }
    return Response.json({ success: true, data });
  });
  for (const [station, usd] of [[first, 5], [second, 10]]) {
    const [result, users, tokens, usage, flow, spend] = await Promise.all([
      queryStation(station), queryOwnUsers(station), queryAdminTokens(station, 3),
      queryOwnData(station, now - 3600000, now, "user", { includeQuotaUnits: true }),
      queryOwnFlow(station, now - 3600000, now),
      queryUpstreamDailySpend(station, { startMs: now - 86400000, endMs: now, timezone: "UTC" }),
    ]);
    station.balance = result.result;
    assert.deepEqual([station.balance.remaining, users[0].usedUsd, tokens[0].remainUsd, usage[0].cost, flow[0].cost, spend.days[0].usd], Array(6).fill(usd));
    const bill = await queryNewApiTokenStat(station, { tokenName: "k", startMs: now - 3600000, endMs: now,
      status: { quotaPerUnit: station.balance.quotaUnit.value } });
    assert.equal(bill.quotaUnits / bill.quotaPerUnit, usd);
    assert.equal(usage[0].quotaUnits, 5000000);
  }
  assert.deepEqual(statusCalls.sort(), ["units-a.test", "units-b.test"]);
  unavailable = true;
  now += 61000;
  const previousAt = first.balance.checkedAt;
  first.balance = (await queryStation(first)).result;
  assert.deepEqual([first.balance.ok, first.balance.remaining, first.balance.lastSuccessfulAt], [false, 5, previousAt]);
  assert.equal(first.balance.raw.quota, 5000000);
  assert.equal((await queryStation({ ...first, authVersion: 2 })).result.remaining, undefined);
  assert.equal((await queryStation({ ...first, balance: null })).result.remaining, undefined);
});

test("自营看板和流向收到 HTTP 200 维护页或非数组报错，合法空数组可以使用", async (t) => {
  const { queryOwnData, queryOwnFlow } = await import("./providers.js");
  const station = { id: "own", baseUrl: "https://bad-row.test", accessToken: "pat" };
  let reply;
  t.mock.method(globalThis, "fetch", async (input) => {
    assert.notEqual(new URL(input).pathname, "/api/status", "没有金额的空行不必查询单位");
    return new Response(reply, { status: 200 });
  });
  const range = [3600000, 7200000];
  for (reply of ["<html>维护</html>", "{}", '{"success":true,"data":{"items":[]}}']) {
    await assert.rejects(queryOwnData(station, ...range, "user"), { code: "UPSTREAM_RESPONSE_INVALID" });
    await assert.rejects(queryOwnFlow(station, ...range), { code: "UPSTREAM_RESPONSE_INVALID" });
  }
  reply = '{"success":true,"data":[]}';
  assert.deepEqual(await queryOwnData(station, ...range, "user"), []);
  assert.deepEqual(await queryOwnFlow(station, ...range), []);
});

test("余额读取在 Sub2API 续期后失败也标记新会话待保存", async (t) => {
  t.mock.method(globalThis, "fetch", async (input) => new URL(input).pathname.endsWith("/auth/refresh")
    ? Response.json({ code: 0, data: { access_token: "new", refresh_token: "new-refresh", expires_in: 3600 } })
    : Response.json({}, { status: 503 }));
  const station = { type: "sub2api", baseUrl: "https://read-after-rotate.test", accessToken: "old",
    s2Tokens: { accessToken: "old", refreshToken: "old-refresh", expiresAt: 1 } };
  const { result, tokensChanged } = await queryStation(station);
  assert.equal(result.ok, false);
  assert.equal(tokensChanged, true);
  assert.equal(station.s2Tokens.refreshToken, "new-refresh");
});
