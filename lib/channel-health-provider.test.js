import assert from "node:assert/strict";
import test from "node:test";
import { queryOwnChannels, readOwnChannelById, testOwnChannel, updateOwnChannelStatus } from "./providers.js";
import { INGEST_RESERVE, OWN_RATE_LIMIT, noteOwnRequest, ownRequestState, reserveOwnProbe, resetOwnRequestBudget } from "./own-request-budget.js";

const station = { baseUrl: "https://own.test", accessToken: "site-token", userId: 12 };
const expectedFailure = (reasonCode, latencyMs = null, reasonDetail = null) => ({ success: false, reasonCode, latencyMs, reasonDetail });
const probe = (options) => testOwnChannel(station, 7, { model: "gpt/mini+", ...options });

test("目录在同一请求投影测活字段并保留渠道禁用时间", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ success: true, data: { total: 1, items: [{
    id: 7, test_model: "gpt-4o-mini", auto_ban: 1, response_time: 332, test_time: 1790000000,
    status: 3, models: "gpt-4o-mini,gpt-4.1-nano", priority: 2, weight: 3,
    other_info: { status_reason: "reason", status_time: 1800000000 },
  }] } }));
  const [channel] = await queryOwnChannels(station);
  assert.equal(fetch.mock.callCount(), 1);
  const { testModel, autoBan, responseTimeMs, testTimeMs, models, priority, weight, statusReason, statusTime } = channel;
  assert.deepEqual([testModel, autoBan, responseTimeMs, testTimeMs, models, priority, weight, statusReason, statusTime],
    ["gpt-4o-mini", true, 332, 1790000000000, ["gpt-4o-mini", "gpt-4.1-nano"], 2, 3, "reason", 1800000000000]);
});

test("状态直读和单条启停固定走主令牌，按原版成功、缺项和权限响应解析", async (t) => {
  const replies = [
    [{ success: true, data: { id: 7, type: 1, status: 2, group: "甲,乙", models: "mini,large",
      model_mapping: '{"mini":"vendor-mini"}', tag: "普通", other_info: '{"status_reason":"manual operation","status_time":1800000000}' } }, 200],
    [{ success: true, data: null }, 200],
    [{ success: false, message: "record not found" }, 200],
    [{}, 404],
    [{ success: true, data: true }, 200],
    [{ success: true, data: false }, 200],
    [{ success: false, code: "ACCESS_TOKEN_SCOPE_DENIED", message: "missing channel:operate" }, 403],
    [{ success: false }, 401],
    [{ success: false, message: "Invalid parameters" }, 200],
    [{ success: true, data: 1 }, 200],
  ];
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    const [body, status] = replies.shift();
    return Response.json(body, { status });
  });
  const connection = { ...station, channelHealthProbeToken: "never-use-this-token" };
  const channel = await readOwnChannelById(connection, 7);
  assert.deepEqual([channel.rawGroup, channel.rawGroups, channel.rawModels, channel.groups, channel.models, channel.modelMapping,
    channel.tag, channel.statusReason, channel.statusTime, channel.routingAmbiguous],
  ["甲,乙", ["甲", "乙"], "mini,large", ["甲", "乙"], ["mini", "large"], { mini: "vendor-mini" },
    "普通", "manual operation", 1800000000000, false]);
  for (let i = 0; i < 3; i++) assert.equal(await readOwnChannelById(connection, 7), null);
  assert.deepEqual(await updateOwnChannelStatus(connection, 7, 2), { changed: true });
  assert.deepEqual(await updateOwnChannelStatus(connection, 7, 1), { changed: false });
  await assert.rejects(updateOwnChannelStatus(connection, 7, 1), { code: "ACCESS_TOKEN_SCOPE_DENIED", scope: "channel:operate" });
  await assert.rejects(updateOwnChannelStatus(connection, 7, 1), { code: "ADMIN_AUTH_DENIED" });
  await assert.rejects(updateOwnChannelStatus(connection, 7, 1), { code: "CHANNEL_STATUS_REJECTED" });
  await assert.rejects(updateOwnChannelStatus(connection, 7, 1), { code: "OWN_STATION_RESPONSE_INVALID" });
  await assert.rejects(updateOwnChannelStatus(connection, 7, 3), RangeError);
  await assert.rejects(updateOwnChannelStatus(connection, 7, "2"), RangeError);
  assert.equal(fetch.mock.callCount(), 10);
  for (const [index, { arguments: [url, init] }] of fetch.mock.calls.entries()) {
    assert.equal(new URL(url).pathname, index < 4 ? "/api/channel/7" : "/api/channel/7/status");
    assert.equal(init.method, index < 4 ? "GET" : "POST");
    assert.equal(init.headers.Authorization, "site-token");
    assert.equal(init.headers["New-Api-User"], "12");
    assert.equal(init.redirect, "manual");
    assert.equal(init.cache, "no-store");
    if (index >= 4) assert.deepEqual(JSON.parse(init.body), { status: index === 4 ? 2 : 1 });
  }
});

test("渠道清单保留原始路由，拒绝将通配符、空白和动态配置算作普通路由", async (t) => {
  const inputs = [{}, { models: "mini,*" }, { group: "甲, 乙" }, { models: "mini,,large" }, { models: "" },
    { type: 58 }, { type: 61 }, { model_mapping: "{" }, { setting: '{"task_plugin_key":"custom"}' },
    { setting: { task_extend_plugin_keys: ["plugin-p"] } }, { setting: { task_extend_plugin_key: "plugin-p" } },
    { setting: { extend_plugin_keys: ["plugin-p"] } }];
  const items = inputs.map((extra, i) => ({ id: i + 1, type: 1, status: 1, group: "甲,乙", models: "mini,large", ...extra }));
  t.mock.method(globalThis, "fetch", async () => Response.json({ success: true, data: { total: items.length, items } }));
  const channels = await queryOwnChannels(station, { fresh: true });
  assert.deepEqual(channels.map(({ routingAmbiguous }) => routingAmbiguous), [false, ...inputs.slice(1).map(() => true)]);
  assert.deepEqual(channels[2].groups, ["甲", "乙"]);
  assert.deepEqual(channels[2].rawGroups, ["甲", " 乙"]);
});

test("渠道配置摘要包含实际转发字段，忽略 JSON 顺序、状态原因和多 Key 轮询位置", async (t) => {
  const row = { id: 7, type: 1, status: 2, base_url: "https://UP.test/api/", group: "甲", models: "mini",
    setting: '{"proxy":"https://proxy-user:private-secret@proxy.test","force_format":true,"nested":{"b":2,"a":1}}',
    header_override: '{"Authorization":"another-private-secret"}', param_override: '{"temperature":0}',
    status_code_mapping: '{"400":"422"}', other: "connection-meta", openai_organization: "org-example",
    channel_info: { is_multi_key: true, multi_key_size: 2, multi_key_mode: "polling", multi_key_polling_index: 0 },
  };
  let current = row;
  t.mock.method(globalThis, "fetch", async () => Response.json({ success: true, data: current }));
  const read = () => readOwnChannelById(station, 7);
  const initial = await read();
  assert.equal(JSON.stringify(initial).includes("private-secret"), false);
  current = { ...row, base_url: "https://up.test/api",
    setting: { nested: { a: 1, b: 2 }, force_format: true, proxy: "https://proxy-user:private-secret@proxy.test" },
    header_override: { Authorization: "another-private-secret" }, other_info: { status_time: 12 },
    channel_info: { ...row.channel_info, multi_key_polling_index: 1, multi_key_status_list: { 1: 2 } } };
  assert.equal((await read()).configHash, initial.configHash);
  for (const change of [
    { base_url: "https://up.test/other" }, { type: 3 }, { setting: { proxy: "https://other.test" } },
    { header_override: '{"Authorization":"changed"}' }, { param_override: '{"temperature":1}' },
    { status_code_mapping: '{"400":"500"}' }, { other: "different" }, { openai_organization: "other-org" },
    { channel_info: { ...row.channel_info, multi_key_size: 3 } },
  ]) {
    current = { ...row, ...change };
    assert.notEqual((await read()).configHash, initial.configHash, Object.keys(change).join(","));
  }
});

test("主动测活固定路径、凭据可独立覆盖、秒转毫秒并限制原因枚举", async (t) => {
  resetOwnRequestBudget();
  let response = { success: true, time: 1.2347 };
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(response));
  assert.deepEqual(await probe({ probeToken: "probe-token" }), { success: true, reasonCode: null, reasonDetail: null, latencyMs: 1235 });
  const [url, init] = fetch.mock.calls[0].arguments;
  assert.equal(new URL(url).pathname, "/api/channel/test/7");
  assert.equal(new URL(url).searchParams.get("model"), "gpt/mini+");
  assert.deepEqual(init.headers, { Accept: "application/json", Authorization: "probe-token", "New-Api-User": "12" });
  assert.equal(init.method, "GET");
  response = { success: false, time: 0, error_code: "opaque-private-code", message: "the unredacted raw secret" };
  assert.deepEqual(await probe({ probeUserId: 99 }), expectedFailure("UPSTREAM_REJECTED", null, "the unredacted raw secret"));
  assert.equal(fetch.mock.calls[1].arguments[1].headers.Authorization, "site-token");
  assert.equal(fetch.mock.calls[1].arguments[1].headers["New-Api-User"], "99");
  for (const [code, reason] of [["ACCESS_TOKEN_SCOPE_DENIED", "ADMIN_AUTH_DENIED"], ["channel:no_available_key", "NO_USABLE_KEY"],
    ["model_not_found", "MODEL_CONFIG_ERROR"], ["TIMEOUT", "TIMEOUT"]]) {
    response = { success: false, time: 0.503, error_code: code, message: "sk-never-publish" };
    assert.deepEqual(await probe(), expectedFailure(reason, 503, "[已脱敏]"));
  }
});

test("32 KiB 按字节截断流，超限立即中止且不读取后续内容", async (t) => {
  resetOwnRequestBudget();
  const encoded = new TextEncoder();
  let reads = 0, cancelled = false, signal;
  t.mock.method(globalThis, "fetch", async (_, init) => {
    signal = init.signal;
    return new Response(new ReadableStream({
      pull(controller) {
        reads++;
        controller.enqueue(encoded.encode("密".repeat(5500)));
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 }));
  });
  assert.deepEqual(await probe(), expectedFailure("INVALID_RESPONSE"));
  assert.equal(reads, 2);
  assert.equal(cancelled, true);
  assert.equal(signal.aborted, true);
  const prefix = '{"success":true,"time":0,"message":"';
  const body = prefix + "a".repeat(32768 - prefix.length - 2) + '"}';
  globalThis.fetch.mock.mockImplementation(async () => new Response(body));
  assert.deepEqual(await probe(), { success: true, reasonCode: null, reasonDetail: null, latencyMs: 0 });
  globalThis.fetch.mock.mockImplementation(async () => new Response("unread", { headers: { "content-length": "32769" } }));
  assert.deepEqual(await probe(), expectedFailure("INVALID_RESPONSE"));
});

test("权限拒绝、站点限流和真实连接故障按固定原因处理", async (t) => {
  resetOwnRequestBudget();
  let status = 401;
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("secret", { status }));
  for (const code of [401, 403]) {
    status = code;
    assert.deepEqual(await probe(), expectedFailure("ADMIN_AUTH_DENIED"));
    assert.equal(ownRequestState(station.baseUrl).broken, false);
  }
  status = 429;
  assert.deepEqual(await probe(), expectedFailure("SITE_RATE_LIMITED"));
  const retryAt = ownRequestState(station.baseUrl).breakUntil;
  assert.deepEqual(await probe(), { ...expectedFailure("SITE_RATE_LIMITED"), retryAt });
  assert.equal(fetch.mock.callCount(), 3);
  resetOwnRequestBudget();
  status = 503;
  assert.deepEqual(await probe(), expectedFailure("INVALID_RESPONSE"));
  assert.equal(ownRequestState(station.baseUrl).broken, true);
  resetOwnRequestBudget();
  fetch.mock.mockImplementation(async () => { throw new Error("private driver details"); });
  assert.deepEqual(await probe(), expectedFailure("INVALID_RESPONSE"));
  assert.equal(ownRequestState(station.baseUrl).broken, true);
});

test("单渠道慢和自己的超时都计额度但不触发站点断路；在途占用额度", async (t) => {
  resetOwnRequestBudget();
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ success: true, time: 9 }));
  for (let i = 0; i < 4; i++) assert.equal((await probe()).latencyMs, 9000);
  fetch.mock.mockImplementation(async (_, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
  for (let i = 0; i < 3; i++) assert.deepEqual(await probe({ timeoutMs: 1 }), expectedFailure("TIMEOUT"));
  assert.deepEqual(ownRequestState(station.baseUrl), { broken: false, breakUntil: 0, used: 7 });
  const count = OWN_RATE_LIMIT - INGEST_RESERVE;
  for (let i = 7; i < count - 1; i++) noteOwnRequest(station.baseUrl, { status: 200 });
  const active = reserveOwnProbe(station.baseUrl);
  assert.equal(ownRequestState(station.baseUrl).used, count);
  assert.equal((await probe()).reasonCode, "SITE_RATE_LIMITED");
  active.finish({ status: 200 });
  assert.equal(ownRequestState(station.baseUrl).used, count);
});

test("无明确上游失败信号时，按结构化码或消息分类", async (t) => {
  let response;
  t.mock.method(globalThis, "fetch", async () => Response.json(response));
  const cases = [
    ["UPSTREAM_RATE_LIMITED", ["429", "rate_limit_exceeded", "too many requests"]],
    ["UPSTREAM_AUTH_FAILED", ["401", "403", "invalid_api_key", "unauthorized", "forbidden", "permission denied", "authentication failed"]],
    ["UPSTREAM_QUOTA_EXCEEDED", ["402", "insufficient_quota", "quota exhausted", "balance empty", "billing failed", "credit exhausted"]],
    ["UPSTREAM_SERVER_ERROR", ["500", "502", "503", "504", "524", "529", "overloaded", "bad gateway", "service unavailable", "server_error"]],
    ["MODEL_CONFIG_ERROR", ["404", "model_not_found", "model mapping failed", "model not found", "unsupported model"]],
  ];
  for (const [reason, messages] of cases) {
    for (const message of messages) {
      resetOwnRequestBudget();
      response = { success: false, message };
      assert.equal((await probe()).reasonCode, reason, message);
      resetOwnRequestBudget();
      response = { success: false, error_code: message, message: "unclassified message" };
      assert.equal((await probe()).reasonCode, reason, message);
    }
    resetOwnRequestBudget();
    response = { success: false, error_code: reason, message: "404 misleading status" };
    assert.equal((await probe()).reasonCode, reason, "已知码优先于消息");
  }
});

test("实际的上游失败消息优先于外层模型错误码", async (t) => {
  let response;
  t.mock.method(globalThis, "fetch", async () => Response.json(response));
  const cases = [
    ["model_not_found", "bad response status code 429, message: No available channel for model claude-sonnet-5-5 under group default (distributor)", "UPSTREAM_NO_CHANNEL"],
    ["model_not_found", "无可用渠道", "UPSTREAM_NO_CHANNEL"],
    ["model_not_found", "429", "UPSTREAM_RATE_LIMITED"],
    ["model_not_found", "rate_limit_exceeded", "UPSTREAM_RATE_LIMITED"],
    ["channel:model_mapping_failed", "too many requests", "UPSTREAM_RATE_LIMITED"],
    ["model_not_found", "bad response status code 401, message: rejected", "UPSTREAM_AUTH_FAILED"],
    ["model_not_found", "bad response status code 403, message: rejected", "UPSTREAM_AUTH_FAILED"],
    ["model_not_found", "bad response status code 402, message: rejected", "UPSTREAM_QUOTA_EXCEEDED"],
    ["model_not_found", "bad response status code 503, message: rejected", "UPSTREAM_SERVER_ERROR"],
    ["model_not_found", "bad response status code 520, message: rejected", "UPSTREAM_SERVER_ERROR"],
    ["upstream_error", "bad response status code 404, message: model_not_found", "MODEL_CONFIG_ERROR"],
    ["channel:model_mapping_failed", "映射失败", "MODEL_CONFIG_ERROR"],
    ["upstream_error", "模型映射失败", "MODEL_CONFIG_ERROR"],
    ["upstream_error", "route not found", "UPSTREAM_REJECTED"],
  ];
  for (const [code, message, reason] of cases) {
    for (const field of ["code", "error_code"]) {
      resetOwnRequestBudget();
      response = { success: false, [field]: code, message };
      assert.deepEqual(await probe(), expectedFailure(reason, null, message));
    }
  }
});

test("错误摘要先严格脱敏再截断，凭据不出现在 reasonDetail，成功清空摘要", async (t) => {
  let response;
  t.mock.method(globalThis, "fetch", async () => Response.json(response));
  const sensitive = ["sk-abcdefgh_12345", "nap_abcdefgh-12345", "Bearer tiny-key", "api_key=short-secret", "token:short-token", "secret = abcdef", "password: abcdef", "authorization=abcdef", '"api-key": "abcdef"', "ABC123def456GHI789jkl012mnop"];
  for (const secret of sensitive) {
    resetOwnRequestBudget();
    response = { success: false, message: `bad gateway\n  ${secret}\t 请求失败` };
    const result = await probe();
    assert.equal(result.reasonCode, "UPSTREAM_SERVER_ERROR");
    assert.match(result.reasonDetail, /\[已脱敏\]/);
    assert.doesNotMatch(result.reasonDetail, /sk-|nap_|Bearer|abcdef|short-token|ABC123/i);
    assert.doesNotMatch(result.reasonDetail, /\n|\t| {2}/);
  }
  resetOwnRequestBudget();
  response = { success: false, message: "sk-abcdef123456 " + "长".repeat(200) };
  const detail = (await probe()).reasonDetail;
  assert.equal(Array.from(detail).length, 160);
  assert.doesNotMatch(detail, /sk-/i);
  resetOwnRequestBudget();
  response = { success: true, time: 0.1, message: "sk-do-not-publish" };
  assert.equal((await probe()).reasonDetail, null);
});

test("组合鉴权头及裸露的本站和专用测活令牌均在截断前脱敏", async (t) => {
  resetOwnRequestBudget();
  const probeToken = "probe.fake!value";
  const embedded = "upstream.fake!value";
  const message = `Authorization: Bearer ${embedded}\n"authorization": "Bearer ${probeToken}"\n本站令牌 ${station.accessToken}，测活令牌 ${probeToken}`;
  t.mock.method(globalThis, "fetch", async () => Response.json({ success: false, message }));
  const { reasonDetail } = await probe({ probeToken });
  assert.match(reasonDetail, /\[已脱敏\]/);
  for (const secret of [probeToken, embedded, station.accessToken, "Bearer"]) assert.ok(!reasonDetail.includes(secret));
});
