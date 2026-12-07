import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { CATALOGUE_STALE_MS, CATALOGUE_SYNC_INTERVAL_MS, connectNewApiUpstream, createChannelOnboardingModule, startChannelOnboarding } from "./channel-onboarding.js";
import { Store, stationBusinessVersion } from "../db/store.js";
import { applyScopePolicy, nextBillingEffectiveFrom, canonicalBillingKey, reconciliationBillingSchedule } from "../lib/reconciliation-scope-policy.js";
import { queryAccountIdentity, queryOwnChannels, queryReconciliationMetadata } from "../lib/providers.js";
import { createReconciliationModule as createVerifiedReconciliationModule } from "./reconciliation.js";
import { handleChannelOnboardingRequest } from "../app/api/channel-onboarding/handler.js";
import { ChannelOnboardingRepository } from "./channel-onboarding-repository.js";

// 此处的账单/向导夹具假设渠道 Key 已核实；真实读取、错选和整组约束由 key-binding.test.js 覆盖。
const createReconciliationModule = (rt, options = {}) => createVerifiedReconciliationModule(rt, { verifyKeyScope: async () => null, ...options });

function fixture(stations = []) {
  let writes = 0;
  let failNext = false;
  const rt = { store: {
    list: () => stations,
    get: (id) => stations.find((station) => station.id === id),
    async add(input) {
      writes += 1;
      await Promise.resolve();
      if (failNext) { failNext = false; throw new Error("保存失败，请稍后重试"); }
      const station = { ...input, id: `station-${writes}` };
      stations.push(station);
      return station;
    },
  } };
  return { rt, stations, writes: () => writes, fail: () => { failNext = true; } };
}
const input = { name: "Supplier", baseUrl: "https://up.example/", accessToken: "secret-pat" };
const metadata = async () => ({ userId: "7", tokens: [], groups: {} });
const legacyIdentity = async (station) => ({ provider: "newapi", baseUrl: station.baseUrl, accountId: station.userId || "7" });

async function legacyUpstreamFixture(t) {
  const state = { writes: 0, requests: [], requestHook: null, failCandidate: false };
  const pool = { getConnection: async () => ({ beginTransaction: async () => {},
    query: async () => { state.writes += 1; return [[]]; }, commit: async () => {}, rollback: async () => {}, release() {} }) };
  const store = new Store(pool), identity = { provider: "newapi", baseUrl: "https://legacy.test", accountId: "1" };
  const station = await store.add({ name: "Retained A", type: "newapi", baseUrl: identity.baseUrl, userId: "1",
    accessToken: "legacy-A", cnyPerUsd: 0.7, lowBalanceUsd: 33, noRenewal: true, includeInProfit: false }, { verifiedIdentity: identity });
  t.mock.method(globalThis, "fetch", async (input, options = {}) => {
    const url = new URL(input), token = options.headers?.Authorization, userId = options.headers?.["New-Api-User"];
    assert.equal(url.host, "legacy.test"); state.requests.push({ path: url.pathname, token, userId });
    await state.requestHook?.(url, options);
    const accountId = token === "Bearer legacy-B" ? 2 : 1;
    if (token === "Bearer legacy-A" && (state.failCandidate || userId && String(userId) !== String(accountId))) {
      return Response.json({ success: false, message: `denied ${token}` }, { status: 401 });
    }
    const data = url.pathname === "/api/user/self" ? { id: accountId }
      : url.pathname === "/api/status" ? { quota_per_unit: 100 }
        : url.pathname === "/api/user/self/groups" ? { g1: 1 } : { total: 0, items: [] };
    return Response.json({ success: true, data });
  });
  state.writes = 0;
  return { state, store, station, identity, rt: { store }, input: { baseUrl: identity.baseUrl, accessToken: "replacement-A", name: "New name" } };
}

test("F02 legacy helper rejects unknown hint reuse after a normal Store identity-clearing edit", async (t) => {
  const f = await legacyUpstreamFixture(t);
  await f.store.update(f.station.id, { userId: "2" }); assert.equal(f.station.verifiedIdentity, null);
  const before = structuredClone(f.store.data), writes = f.state.writes;
  await assert.rejects(connectNewApiUpstream(f.rt, { ...f.input, accessToken: "legacy-B" }), { code: "IDENTITY_CONFLICT" });
  assert.ok(f.state.requests.some((request) => request.token === "Bearer legacy-A"));
  assert.deepEqual(f.store.data, before); assert.equal(f.state.writes, writes);
});

test("F02 legacy helper verifies actual same identity and preserves the original ID credentials and settings", async (t) => {
  const f = await legacyUpstreamFixture(t), before = structuredClone(f.station);
  const result = await connectNewApiUpstream(f.rt, f.input);
  assert.equal(result.created, false); assert.equal(result.station.id, f.station.id);
  assert.ok(f.state.requests.some((request) => request.token === "Bearer legacy-A" && request.path === "/api/user/self"));
  assert.deepEqual(f.station, before); assert.equal(f.state.writes, 0);
});

test("F02 legacy helper can reuse a normally cleared unknown resource after its actual identity verifies", async (t) => {
  const f = await legacyUpstreamFixture(t); await f.store.update(f.station.id, { userId: "" });
  assert.equal(f.station.verifiedIdentity, null); const before = structuredClone(f.station), writes = f.state.writes;
  const result = await connectNewApiUpstream(f.rt, f.input);
  assert.equal(result.created, false); assert.equal(result.station.id, f.station.id);
  assert.deepEqual(f.station, before); assert.equal(f.state.writes, writes);
});

test("F02 legacy helper keeps same-panel different actual accounts separate", async (t) => {
  const f = await legacyUpstreamFixture(t), before = structuredClone(f.station);
  const result = await connectNewApiUpstream(f.rt, { ...f.input, accessToken: "legacy-B" });
  assert.equal(result.created, true); assert.notEqual(result.station.id, f.station.id);
  assert.equal(f.store.get(result.station.id).verifiedIdentity.accountId, "2");
  assert.deepEqual(f.station, before); assert.equal(f.store.data.stations.length, 2);
});

test("F02 legacy helper cannot reuse stored verified identity when current credentials fail", async (t) => {
  const f = await legacyUpstreamFixture(t), before = structuredClone(f.store.data); f.state.failCandidate = true;
  await assert.rejects(connectNewApiUpstream(f.rt, f.input), { code: "IDENTITY_CONFLICT" });
  assert.deepEqual(f.store.data, before); assert.equal(f.state.writes, 0);
});

for (const patch of [{ accessToken: "edited-A" }, { monitorEnabled: false }]) {
  test(`F02 legacy candidate ${Object.keys(patch)[0]} drift during verification rejects without onboarding writes`, async (t) => {
    const f = await legacyUpstreamFixture(t); let afterEdit, writes;
    f.state.requestHook = async (url, options) => {
      if (url.pathname === "/api/user/self" && options.headers?.Authorization === "Bearer legacy-A") {
        f.state.requestHook = null; await f.store.update(f.station.id, patch);
        afterEdit = structuredClone(f.store.data); writes = f.state.writes;
      }
    };
    await assert.rejects(connectNewApiUpstream(f.rt, f.input), { code: "AUTHORIZATION_CHANGED" });
    assert.deepEqual(f.store.data, afterEdit); assert.equal(f.state.writes, writes);
  });
}

async function accountReadFixture(t) {
  let writes = 0;
  const pool = { getConnection: async () => ({ beginTransaction: async () => {}, query: async () => { writes += 1; return [[]]; },
    commit: async () => {}, rollback: async () => {}, release() {} }) };
  const store = new Store(pool), identities = { A: { provider: "newapi", baseUrl: "https://same.test", accountId: "A" },
    B: { provider: "newapi", baseUrl: "https://same.test", accountId: "B" } };
  async function add(id, input, identity) {
    const station = await store.add({ name: id, type: "newapi", baseUrl: "https://same.test/", accessToken: `${id}-pat`, ...input }, { verifiedIdentity: identity });
    station.id = id; return station;
  }
  const own = await add("own", { isOwn: true, baseUrl: "https://own.test" });
  const a1 = await add("A-monitor-1", { lowBalanceUsd: 27, cnyPerUsd: 0.7, noRenewal: true, includeInProfit: false }, identities.A);
  const a2 = await add("A-monitor-2", {}, identities.A);
  const billing = await add("A-billing", { monitorEnabled: false }, identities.A);
  const b = await add("B-monitor", {}, identities.B);
  const pure = await add("pure-key", { type: "newapi-key", apiKey: "independent-key" });
  const unknown = await add("unknown-legacy", { userId: "A" });
  const archived = await add("A-archived", {}, identities.A); await store.archive(archived.id);
  a1.balance = { ok: false, code: "UPSTREAM_AUTH_DENIED", error: "403 A-monitor-1-pat old-access old-refresh", remaining: 10, raw: { password: "private-raw" },
    accessToken: "private-balance", diagnostics: { password: "private-diagnostics" }, account: { password: "private-object" } };
  a1.s2Tokens = { accessToken: "old-access", refreshToken: "old-refresh" }; a1.alertState = { errorCount: 9, privateAlert: true };
  a1.onboardingOrigin = { requestId: "private-origin" }; a1.authorizationUpdateRef = { requestId: "private-update" };
  a2.balance = { ok: true, remaining: 10, used: 2, total: 12, currency: "USD" };
  billing.balance = { ok: true, remaining: 10 }; pure.verifiedIdentity = { ...identities.A }; // Pure Key is never account identity evidence.
  const ownSource = { stationId: own.id, provider: "newapi", baseUrl: own.baseUrl, accountId: "1",
    namespaceKey: createHash("sha256").update(JSON.stringify(["newapi", own.baseUrl, "1"])).digest("hex") };
  const state = { catalogue: { ownStationId: own.id, ownSource, syncedAt: 1, sourceVersion: "old-local-source", totalValidated: true, catalogueTotal: 3,
    channels: [1, 2, 3].map((id) => ({ id, name: `Channel ${id}`, type: 1, status: id === 2 ? 2 : 1,
      baseUrl: "https://same.test", revision: `revision-${id}`, groups: ["sales"], missing: id === 3 })) },
    links: [a1, a2, pure].map((station) => ({ ownStationId: own.id, channelId: 1, stationId: station.id, channelRevision: "revision-1", confirmedAt: 1 })),
    rules: [] };
  const rule = (id, station, tokenId, ids, extra = {}) => ({ id, upstreamStationId: station.id, ownStationId: own.id, tokenId, tokenName: `Key ${tokenId}`,
    canonicalKey: canonicalBillingKey(station, station.verifiedIdentity, tokenId), provider: "newapi", ownSource,
    sourceBinding: Object.fromEntries(ids.map((channelId) => [channelId, `revision-${channelId}`])),
    channels: ids.map((channelId) => ({ channelId, name: `Channel ${channelId}` })), enabled: true, archivedAt: null,
    costCoverage: "unknown", coverageDeclaration: { answer: "other_use", otherUse: "own_channels", uncoveredOwnChannelIds: [2] },
    billingPolicy: "immediate", scopeVersion: 3, timezone: "Asia/Shanghai", billingEffectiveFrom: Date.parse("2026-10-09T16:00:00Z"), ...extra });
  state.rules = [rule("A-active", billing, 9, [1]), rule("A-history", archived, 9, [3], { enabled: false, archivedAt: "2026-10-01T00:00:00Z", scopeVersion: 1 }),
    rule("A-stopped", a2, 10, [2], { enabled: false }), rule("B-active", b, 9, [2], { costCoverage: "complete", coverageDeclaration: { answer: "none" } })];
  const rt = { store, reconciliation: { listRules: async (options) => { assert.equal(options.includeArchived, true); return structuredClone(state.rules); } } };
  const fail = async () => { throw new Error("account read must not request upstreams"); };
  t.mock.method(globalThis, "fetch", fail);
  const repository = { getCatalogue: async () => structuredClone(state.catalogue), listLinks: async () => structuredClone(state.links), saveLinks: fail, saveCatalogue: fail };
  rt.channelOnboarding = await createChannelOnboardingModule(rt, { repository, now: () => Date.parse("2026-10-09T07:00:00Z"),
    queryChannels: fail, queryIdentity: fail, queryMetadata: fail, queryMonitor: fail }).load();
  writes = 0;
  return { rt, store, a1, a2, billing, b, pure, unknown, archived, state, rule, writes: () => writes };
}

async function authorizationFixture(t, type = "newapi") {
  const state = { now: Date.parse("2026-10-09T07:00:00Z"), docs: [], meta: {}, links: [], rules: [], requests: [],
    commits: 0, rollbacks: 0, sqlHook: null, requestHook: null, failStationId: null, generated: 0, history: [{ stationId: "st_u04_a1", remaining: 20 }] };
  t.mock.method(Date, "now", () => state.now);
  t.mock.method(globalThis, "fetch", async (input, options = {}) => {
    const url = new URL(input), token = options.headers?.Authorization || "", body = options.body && JSON.parse(options.body);
    state.requests.push({ path: url.pathname, token, body }); await state.requestHook?.(url, options);
    if (token.includes("denied") || state.deniedTokens?.includes(token.replace(/^Bearer\s+/i, ""))) return { status: 403, text: async () => JSON.stringify({ success: false, code: 403, message: token }) };
    const account = token.includes("-B") || body?.email === "b@example.test" ? 43 : url.host === "own.test" ? 1 : 42;
    let data = { id: account };
    if (url.pathname.endsWith("/auth/login") || url.pathname.endsWith("/auth/refresh")) {
      state.generated += 1; data = { access_token: `generated-access-${state.generated}-A`, refresh_token: `generated-refresh-${state.generated}-A`, expires_in: 3600 };
    }
    return { status: 200, text: async () => JSON.stringify(url.pathname.startsWith("/api/v1/") ? { code: 0, data } : { success: true, data }) };
  });
  const read = (sql, params = []) => {
    if (sql.includes("SELECT id, doc FROM stations")) return [state.docs.map((doc) => ({ id: doc.id, doc: structuredClone(doc) }))];
    if (sql.includes("FROM reconciliation_rule_channels")) return [state.rules.flatMap((rule) => rule.members.map((member) => ({ rule_id: rule.id, ...member })))];
    if (sql.includes("FROM reconciliation_rules")) return [structuredClone(sql.includes("WHERE archived_at IS NULL") ? state.rules.filter((rule) => !rule.archived_at) : state.rules)];
    if (sql.includes("FROM channel_monitor_links")) return [structuredClone(state.links)];
    if (sql.includes("FROM meta")) return [Object.entries(state.meta).filter(([key]) => !params.length || params[0] === key || sql.includes("IN ('settings'"))
      .map(([k, v]) => ({ k, v: structuredClone(v) }))];
    throw new Error(`unexpected read: ${sql}`);
  };
  const pool = { query: async (...args) => read(...args), getConnection: async () => {
    let draft;
    return { beginTransaction: async () => { draft = structuredClone({ docs: state.docs, meta: state.meta }); },
      async query(sql, params = []) {
        if (sql.startsWith("DELETE FROM stations")) draft.docs = params.length ? draft.docs.filter((doc) => params[0].includes(doc.id)) : [];
        else if (sql.startsWith("INSERT INTO stations")) {
          const docs = params[0].map((row) => JSON.parse(row[2])), failed = docs.find((doc) => doc.id === state.failStationId);
          if (failed && JSON.stringify(failed) !== JSON.stringify(state.docs.find((doc) => doc.id === failed.id))) throw new Error("synthetic Store failure");
          draft.docs = docs;
        } else if (sql.startsWith("INSERT INTO meta")) for (const [key, value] of params[0]) draft.meta[key] = JSON.parse(value);
        else return read(sql, params);
        await state.sqlHook?.(sql, params); return [[]];
      }, commit: async () => { state.docs = draft.docs; state.meta = draft.meta; state.commits += 1; },
      rollback: async () => { state.rollbacks += 1; }, release() {} };
  } };
  let store = new Store(pool);
  const provider = type.startsWith("sub2api") ? "sub2api" : "newapi", identity = { provider, baseUrl: "https://same.test", accountId: "42" };
  const add = async (id, input, verifiedIdentity = identity) => {
    const station = await store.add({ type, baseUrl: identity.baseUrl, accessToken: `${id}-A`, email: "a@example.test", password: "old-password-A",
      lowBalanceUsd: 31, cnyPerUsd: 0.8, noRenewal: true, ...input }, { verifiedIdentity }); station.id = id; return station;
  };
  const own = await add("st_u04_own", { type: "newapi", baseUrl: "https://own.test", isOwn: true }, { provider: "newapi", baseUrl: "https://own.test", accountId: "1" });
  const a1 = await add("st_u04_a1", { includeInProfit: false }), a2 = await add("st_u04_a2", {}), billing = await add("st_u04_billing", { monitorEnabled: false });
  const pure = await add("st_u04_key", { type: "newapi-key", apiKey: "independent-Key-A" }, null);
  const b = await add("st_u04_b", { accessToken: "account-B", email: "b@example.test" }, { ...identity, accountId: "43" });
  const unknown = await add("st_u04_unknown", { accessToken: "denied-A", email: "unknown@example.test" }, null);
  const archived = await add("st_u04_archived", {}); await store.archive(archived.id);
  const other = await add("st_u04_other", { baseUrl: "https://other.test" }, { ...identity, baseUrl: "https://other.test" });
  a1.alertState = { errorCount: 2, status: "low" }; a1.costAliases = ["retained-alias"];
  const ownSource = { stationId: own.id, provider: "newapi", baseUrl: own.baseUrl, accountId: "1",
    namespaceKey: createHash("sha256").update(JSON.stringify(["newapi", own.baseUrl, "1"])).digest("hex") };
  state.meta.channel_onboarding_catalogue = { ownStationId: own.id, ownSource, syncedAt: state.now,
    sourceVersion: createHash("sha256").update(JSON.stringify([stationBusinessVersion(own), ownSource.namespaceKey])).digest("hex"),
    channels: [1, 2].map((id) => ({ id, name: `Sales ${id}`, type: 1, baseUrl: "https://same.test", status: 1, groups: ["g"], revision: `revision-${id}` })) };
  state.links = [a1, a2, pure].map((station) => ({ own_station_id: own.id, channel_id: 1, station_id: station.id, channel_revision: "revision-1", confirmed_at_ms: 1 }));
  state.rules = [{ id: "rule_u04", upstream_station_id: billing.id, own_station_id: own.id, token_id: 9, token_name: "Key 9", enabled: true,
    provider, canonical_key: canonicalBillingKey(billing, identity, 9), billing_policy: "next-complete-day", scope_version: 3,
    billing_effective_from_ms: Date.parse("2026-10-09T16:00:00Z"), timezone: "Asia/Shanghai", cost_coverage: "complete",
    source_binding: { version: 2, ownSource, channels: { 1: "revision-1" }, coverageDeclaration: { answer: "none" } },
    members: [{ channel_id: 1, channel_name: "Sales 1" }] }];
  store.data.auth = { isDefault: false }; await store.save();
  let rt;
  async function restart() {
    store = new Store(pool); await store.load(); rt = { pool, store, history: { predict: () => null, sparkline: () => [], usedSince: () => 0, dailySpendView: () => ({ state: "pending", days: [] }), setDailySpend() {} },
      sessions: { verify: (token) => token === "valid" ? { v: 1 } : null, sessionVersion: () => 1 } };
    rt.reconciliation = createReconciliationModule(rt); rt.channelOnboarding = rt.onboardingSource = await createChannelOnboardingModule(rt, { now: () => state.now }).load();
  }
  await restart(); state.commits = 0;
  const accountKey = createHash("sha256").update(JSON.stringify([provider, identity.baseUrl, "42"])).digest("hex");
  const input = { requestId: "u04-operation", targetStationIds: [a1.id, a2.id, billing.id],
    authorization: type === "sub2api-password" ? { type, baseUrl: identity.baseUrl, email: "a@example.test", password: "replacement-password-A" }
      : { type, baseUrl: identity.baseUrl, accessToken: "replacement-A" } };
  const http = (operation, body) => handleChannelOnboardingRequest(new Request("https://local.test/api/channel-onboarding/accounts/account/authorization", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }), rt, operation, { accountKey });
  return { state, get rt() { return rt; }, get store() { return store; }, ids: { own: own.id, a1: a1.id, a2: a2.id, billing: billing.id,
    pure: pure.id, b: b.id, unknown: unknown.id, archived: archived.id, other: other.id }, accountKey, input, restart, http };
}

async function legacyIdentityFixture(t, type = "newapi") {
  const f = await authorizationFixture(t, type), id = f.ids.a1;
  await f.store.update(id, type === "sub2api-password" ? { password: "fresh-password-A" } : { accessToken: "fresh-A" });
  f.store.data.stations = [f.store.get(id)]; f.state.links = []; f.state.rules = [];
  delete f.store.data.channel_onboarding_catalogue; delete f.state.meta.channel_onboarding_catalogue;
  await f.store.save(); await f.restart(); f.state.commits = 0;
  const http = (body) => handleChannelOnboardingRequest(new Request("https://local.test/api/channel-onboarding/resources/resource/identity", {
    method: "POST", body: JSON.stringify(body) }), f.rt, "confirmResourceIdentity", { stationId: id });
  return { ...f, get rt() { return f.rt; }, get store() { return f.store; }, id, http };
}

for (const type of ["newapi", "sub2api", "sub2api-password"]) {
  test(`F06 ${type} legacy identity GET is read-only and explicit POST enters account management without channels`, async (t) => {
    const f = await legacyIdentityFixture(t, type), original = structuredClone(f.store.get(f.id)), history = structuredClone(f.state.history);
    const before = await f.rt.channelOnboarding.listAccounts(); assert.equal(before.accounts.length, 0); assert.equal(before.unverifiedResources.length, 1);
    const read = await f.rt.reconciliation.getUpstreamKeys(f.id, { force: true });
    assert.equal(read.identity.accountId, "42");
    original.s2Tokens = f.store.get(f.id).s2Tokens; // 只缓存登录会话，业务配置和身份尚未写入。
    assert.deepEqual(f.store.get(f.id), original); assert.equal(f.state.commits, 0);
    const response = await f.http({ identity: read.identity, resourceVersion: read.resourceVersion,
      verifiedIdentity: { provider: "newapi", baseUrl: "https://forged.test", accountId: "999" }, monitorEnabled: false, includeInProfit: true });
    const saved = await response.json(); assert.equal(response.status, 200); assert.equal(saved.stationId, f.id);
    assert.equal(saved.identity.accountId, "42"); assert.equal(f.store.get(f.id).verifiedIdentity.accountId, "42");
    const withoutIdentity = ({ verifiedIdentity, ...station }) => station;
    assert.deepEqual(withoutIdentity(f.store.get(f.id)), withoutIdentity(original));
    const model = await f.rt.channelOnboarding.listAccounts(); assert.equal(model.accounts.length, 1); assert.equal(model.unverifiedResources.length, 0);
    assert.equal(model.accounts[0].accountKey, saved.accountKey); assert.equal(model.accounts[0].resources[0].id, f.id);
    assert.equal(f.state.links.length, 0); assert.equal(f.state.rules.length, 0); assert.deepEqual(f.state.history, history);
    const commits = f.state.commits;
    assert.equal((await f.http({ identity: saved.identity, resourceVersion: saved.resourceVersion })).status, 200);
    assert.equal(f.state.commits, commits, "current repeated confirmation is idempotent");
    await f.restart(); assert.equal((await f.rt.channelOnboarding.listAccounts()).accounts[0].resources[0].id, f.id);
    assert.deepEqual(withoutIdentity(f.store.get(f.id)), withoutIdentity(original)); assert.deepEqual(f.state.history, history);
  });
}

for (const type of ["sub2api", "sub2api-password"]) {
  test(`${type} 确认账号时续期更新原会话并落盘，重启后不使用已作废的旧续期凭证`, async (t) => {
    const f = await legacyIdentityFixture(t, type), station = f.store.get(f.id);
    station.s2Tokens = { site: "https://same.test:443", accessToken: "old-access", refreshToken: "old-refresh", expiresAt: 1 };
    const response = await f.http({ identity: { provider: "sub2api", baseUrl: station.baseUrl, accountId: "42" },
      resourceVersion: stationBusinessVersion(station) });
    assert.equal(response.status, 200);
    assert.notEqual(f.store.get(f.id).s2Tokens.refreshToken, "old-refresh");
    const refreshed = f.store.get(f.id).s2Tokens.refreshToken;
    assert.equal(f.state.requests.filter(request => request.path.endsWith('/auth/refresh')).length, 1);
    await f.restart();
    assert.equal(f.store.get(f.id).s2Tokens.refreshToken, refreshed);
  });
}

for (const change of ["forged-identity", "stale-auth", "stale-purpose", "identity-drift", "await-drift", "persistence-failure"]) {
  test(`F06 explicit identity confirmation rejects ${change} without publishing identity`, async (t) => {
    const f = await legacyIdentityFixture(t), read = await f.rt.reconciliation.getUpstreamKeys(f.id, { force: true });
    if (change === "forged-identity") read.identity.accountId = "43";
    if (change === "stale-auth") await f.store.update(f.id, { accessToken: "replacement-A" });
    if (change === "stale-purpose") await f.store.update(f.id, { monitorEnabled: false });
    if (change === "identity-drift") t.mock.method(globalThis, "fetch", async () => Response.json({ success: true, data: { id: 43 } }));
    if (change === "await-drift") f.state.requestHook = async () => { f.state.requestHook = null; await f.store.update(f.id, { monitorEnabled: false }); };
    if (change === "persistence-failure") f.state.failStationId = f.id;
    const response = await f.http({ identity: read.identity, resourceVersion: read.resourceVersion }), error = await response.json();
    assert.equal(response.status, 400); assert.doesNotMatch(JSON.stringify(error), /fresh-A/);
    assert.equal(f.store.get(f.id).verifiedIdentity, null); assert.equal((await f.rt.channelOnboarding.listAccounts()).accounts.length, 0);
    assert.equal(f.state.links.length, 0); assert.equal(f.state.rules.length, 0);
    if (change === "persistence-failure") assert.ok(f.state.rollbacks > 0);
  });
}

test("F06 resource identity route preserves concurrent alert settings and excludes own, pure-Key and archived resources", async (t) => {
  const f = await legacyIdentityFixture(t), read = await f.rt.reconciliation.getUpstreamKeys(f.id, { force: true });
  await f.store.update(f.id, { lowBalanceUsd: 99, cnyPerUsd: 0.9, noRenewal: false });
  const { confirmIdentity } = await ruleEditRoutes();
  const response = await confirmIdentity(new Request("https://local.test/api/channel-onboarding/resources/resource/identity", {
    method: "POST", body: JSON.stringify({ identity: read.identity, resourceVersion: read.resourceVersion }) }), f.rt, { stationId: f.id });
  assert.equal(response.status, 200); assert.equal(f.store.get(f.id).lowBalanceUsd, 99);
  assert.equal(f.store.get(f.id).cnyPerUsd, 0.9); assert.equal(f.store.get(f.id).noRenewal, false);
  const others = await authorizationFixture(t);
  for (const id of [others.ids.own, others.ids.pure, others.ids.archived, "missing"]) {
    const response = await handleChannelOnboardingRequest(new Request("https://local.test/identity", {
      method: "POST", body: JSON.stringify({ identity: read.identity, resourceVersion: stationBusinessVersion(others.store.get(id)) })
    }), others.rt, "confirmResourceIdentity", { stationId: id });
    assert.equal(response.status, 400); assert.equal((await response.json()).code, "INVALID_RESOURCE");
  }
});

test("U04 genuine Provider+Store+关系Repository HTTP probe零保存，三个eligible原ID并排除pureKey/own/B/unknown/archived/other", async (t) => {
  const f = await authorizationFixture(t), before = structuredClone(f.store.data);
  const input = { ...f.input, targetStationIds: Object.values(f.ids), authorization: { ...f.input.authorization,
    verifiedIdentity: { accountId: "forged" }, authorizationUpdateRef: { requestId: "forged" }, guard: "forged" }, accountKey: "forged" };
  const response = await f.http("probeAccountAuthorization", input); assert.equal(response.status, 200);
  const probe = await response.json(); assert.equal(probe.accountKey, f.accountKey);
  assert.deepEqual(probe.targets.map((target) => target.stationId), f.input.targetStationIds);
  assert.deepEqual(probe.excluded.map((target) => target.stationId), [f.ids.own, f.ids.pure, f.ids.b, f.ids.unknown, f.ids.archived, f.ids.other]);
  assert.deepEqual(probe.targets[2].purposes, { monitor: false, billingRuleIds: ["rule_u04"] });
  assert.deepEqual(probe.targets[0].monitorChannelIds, [1]); assert.deepEqual(probe.targets[2].billingChannelIds, [1]);
  assert.deepEqual(probe.impact, { monitorStationIds: [f.ids.a1, f.ids.a2], billingRuleIds: ["rule_u04"], channels: [{ ownStationId: f.ids.own, channelId: 1, name: "Sales 1" }] });
  assert.doesNotMatch(JSON.stringify(probe), /replacement-A|st_u04_a1-A|denied-A|forged|authorizationUpdateRef|password|digest/);
  assert.deepEqual(f.store.data, before); assert.equal(f.state.commits, 0);
  const wrong = await f.http("probeAccountAuthorization", { ...f.input, requestId: "wrong", authorization: { ...f.input.authorization, accessToken: "replacement-B" } });
  assert.equal(wrong.status, 400); assert.equal((await wrong.json()).code, "AUTHORIZATION_ACCOUNT_MISMATCH"); assert.equal(f.state.commits, 0);
  const result = await (await f.http("updateAccountAuthorization", { ...input, previewId: probe.previewId })).json();
  assert.equal(result.complete, false); assert.equal(result.targets.length, Object.keys(f.ids).length);
  assert.equal(result.targets.filter((target) => target.status === "updated").length, 3);
  assert.ok([f.ids.own, f.ids.pure, f.ids.b, f.ids.unknown, f.ids.archived, f.ids.other].every((id) =>
    JSON.stringify(f.store.get(id)) === JSON.stringify(before.stations.find((station) => station.id === id))));
});

test("U04 public一次confirm保持用途设置/alerts/links/rules/history，readonly recover0fetch0write，重启重复不重改或延期", async (t) => {
  const f = await authorizationFixture(t), before = structuredClone({ rules: f.state.rules, links: f.state.links, history: f.state.history });
  const original = structuredClone(f.store.get(f.ids.a1));
  const probe = await (await f.http("probeAccountAuthorization", f.input)).json();
  const updated = await (await f.http("updateAccountAuthorization", { ...f.input, previewId: probe.previewId })).json();
  assert.equal(updated.complete, true); assert.ok(updated.targets.every((target) => target.status === "updated" && target.savedAuthVersion === 2));
  const station = f.store.get(f.ids.a1); for (const field of ["id", "monitorEnabled", "lowBalanceUsd", "cnyPerUsd", "includeInProfit", "noRenewal", "alertState", "costAliases"]) assert.deepEqual(station[field], original[field]);
  assert.equal(f.store.get(f.ids.billing).monitorEnabled, false); assert.equal(f.store.get(f.ids.billing).includeInProfit, false);
  assert.deepEqual({ rules: f.state.rules, links: f.state.links, history: f.state.history }, before);
  assert.doesNotMatch(JSON.stringify(updated), /replacement-A|authorizationUpdateRef|accessToken|password|digest/);
  await f.restart(); const requests = f.state.requests.length, commits = f.state.commits;
  const recovered = await (await f.http("recoverAccountAuthorization", probe.retryInput)).json();
  assert.equal(recovered.complete, true); assert.ok(recovered.targets.every((target) => target.status === "already_updated"));
  assert.equal(f.state.requests.length, requests); assert.equal(f.state.commits, commits);
  f.state.now += 86400000;
  const retry = await (await f.http("updateAccountAuthorization", { ...f.input, previewId: probe.previewId })).json();
  assert.equal(retry.complete, true); assert.equal(f.state.commits, commits); assert.deepEqual(f.state.rules, before.rules);
  const changed = await f.http("probeAccountAuthorization", { ...f.input, authorization: { ...f.input.authorization, accessToken: "other-desired-A" } });
  assert.equal(changed.status, 400); assert.equal((await changed.json()).code, "OPERATION_CHANGED");
});

test("U04 public Store单目标失败保留partial，response-loss+restart由saved donor fresh验证只补缺项", async (t) => {
  const f = await authorizationFixture(t), probe = await (await f.http("probeAccountAuthorization", f.input)).json();
  f.state.failStationId = f.ids.a2;
  const partial = await (await f.http("updateAccountAuthorization", { ...f.input, previewId: probe.previewId })).json();
  assert.equal(partial.complete, false); assert.deepEqual(partial.targets.map((target) => target.status), ["updated", "failed", "updated"]);
  assert.equal(f.store.get(f.ids.a2).authVersion, 1); assert.equal(f.store.get(f.ids.a2).authorizationUpdateRef, undefined);
  assert.equal(f.state.docs.find((doc) => doc.id === f.ids.a2).accessToken, "st_u04_a2-A");
  await f.restart(); const requests = f.state.requests.length;
  const recovered = await (await f.http("recoverAccountAuthorization", probe.retryInput)).json();
  assert.deepEqual(recovered.targets.map((target) => target.status), ["already_updated", "repreview_required", "already_updated"]);
  assert.equal(f.state.requests.length, requests); assert.equal(recovered.complete, false);
  f.state.failStationId = null;
  const retryInput = { ...probe.retryInput, reuseSavedAuthorization: true }, retryProbe = await (await f.http("probeAccountAuthorization", retryInput)).json();
  assert.ok(f.state.requests.length > requests, "saved donor is actually reverified on new probe");
  const completed = await (await f.http("updateAccountAuthorization", { ...retryInput, previewId: retryProbe.previewId })).json();
  assert.equal(completed.complete, true); assert.deepEqual(completed.targets.map((target) => target.status), ["already_updated", "updated", "already_updated"]);
  assert.ok(f.input.targetStationIds.every((id) => f.store.get(id).authVersion === 2));
  await f.restart(); const writes = f.state.commits;
  assert.equal((await (await f.http("recoverAccountAuthorization", probe.retryInput)).json()).complete, true); assert.equal(f.state.commits, writes);
});

test("U04 public已核验当前版本可更换过期授权，unknown目标必须用旧凭据实际核验不能按同域归并", async (t) => {
  const f = await authorizationFixture(t); f.state.deniedTokens = [f.store.get(f.ids.a1).accessToken];
  const unknownA = await f.store.add({ type: "newapi", baseUrl: "https://same.test", accessToken: "unknown-valid-A" });
  const unknownB = await f.store.add({ type: "newapi", baseUrl: "https://same.test", accessToken: "unknown-valid-B" });
  const input = { ...f.input, targetStationIds: [f.ids.a1, unknownA.id, unknownB.id] }, requests = f.state.requests.length, commits = f.state.commits;
  const probe = await (await f.http("probeAccountAuthorization", input)).json();
  assert.deepEqual(probe.targets.map((target) => target.stationId), [f.ids.a1, unknownA.id]);
  assert.deepEqual(probe.excluded.map((target) => target.stationId), [unknownB.id]);
  assert.equal(f.state.requests.length - requests, 3, "one replacement plus two unknown current credentials; known expired credential is not required");
  assert.equal(unknownA.verifiedIdentity, null); assert.equal(f.state.commits, commits);
  const updated = await (await f.http("updateAccountAuthorization", { ...input, previewId: probe.previewId })).json();
  assert.equal(updated.complete, false); assert.deepEqual(updated.targets.map((target) => target.status), ["updated", "updated", "failed"]);
  assert.equal(f.store.get(unknownA.id).verifiedIdentity.accountId, "42"); assert.equal(f.store.get(unknownB.id).verifiedIdentity, null);
});

test("U04 public原资源、source、link、rule版本变化拒绝旧预览且零授权写入", async (t) => {
  for (const change of ["resource", "source", "link", "rule"]) await t.test(change, async (child) => {
    const f = await authorizationFixture(child), probe = await (await f.http("probeAccountAuthorization", f.input)).json();
    if (change === "resource") await f.store.update(f.ids.a2, { monitorEnabled: false });
    if (change === "source") await f.store.update(f.ids.own, { accessToken: "rotated-own-A" });
    if (change === "link") f.state.links.push({ own_station_id: f.ids.own, channel_id: 2, station_id: f.ids.a1, channel_revision: "revision-2", confirmed_at_ms: 2 });
    if (change === "rule") f.state.rules[0].scope_version += 1;
    const before = structuredClone(f.store.data), commits = f.state.commits;
    const result = await (await f.http("updateAccountAuthorization", { ...f.input, previewId: probe.previewId })).json();
    assert.equal(result.complete, false); assert.equal(result.targets.length, 3);
    assert.ok(result.targets.every((target) => target.status === "repreview_required"));
    assert.ok(result.targets.every((target) => ["RESOURCE_CHANGED", "PREVIEW_BASIS_CHANGED"].includes(target.code)));
    assert.deepEqual(f.store.data, before); assert.equal(f.state.commits, commits);
  });
});

test("U04 public实际Store SQL后预览失效rollback，之前成功目标保留且未保存目标版本不提升", async (t) => {
  const f = await authorizationFixture(t), probe = await (await f.http("probeAccountAuthorization", f.input)).json();
  f.state.sqlHook = (sql) => { if (sql.startsWith("INSERT INTO stations") && f.state.commits === 1) f.state.now = probe.expiresAtMs; };
  const result = await (await f.http("updateAccountAuthorization", { ...f.input, previewId: probe.previewId })).json();
  assert.equal(result.complete, false); assert.deepEqual(result.targets.map((target) => target.status), ["updated", "repreview_required", "repreview_required"]);
  assert.equal(result.targets[1].code, "PREVIEW_BASIS_CHANGED"); assert.equal(f.state.rollbacks, 1); assert.equal(f.state.commits, 1);
  for (const id of [f.ids.a2, f.ids.billing]) {
    assert.equal(f.store.get(id).authVersion, 1); assert.equal(f.store.get(id).authorizationUpdateRef, undefined);
    assert.equal(f.state.docs.find((doc) => doc.id === id).accessToken, `${id}-A`);
  }
  assert.equal(f.store.get(f.ids.a1).authVersion, 2);
  f.state.sqlHook = null; await f.restart(); const requests = f.state.requests.length, commits = f.state.commits;
  const recovered = await (await f.http("recoverAccountAuthorization", probe.retryInput)).json();
  assert.deepEqual(recovered.targets.map((target) => target.status), ["already_updated", "repreview_required", "repreview_required"]);
  assert.equal(f.state.requests.length, requests); assert.equal(f.state.commits, commits);
});

test("U04 public JWT→密码→JWT清理hidden凭据，临时JWT续期不推进authVersion或泄漏返回", async (t) => {
  const f = await authorizationFixture(t, "sub2api"), before = structuredClone({ rules: f.state.rules, links: f.state.links, history: f.state.history });
  const passwordInput = { ...f.input, requestId: "password-rotation", authorization: { type: "sub2api-password", baseUrl: "https://same.test", email: "a@example.test", password: "replacement-password-A" } };
  const probe = await (await f.http("probeAccountAuthorization", passwordInput)).json();
  const result = await (await f.http("updateAccountAuthorization", { ...passwordInput, previewId: probe.previewId })).json();
  assert.equal(result.complete, true, JSON.stringify(result));
  for (const id of f.input.targetStationIds) {
    const station = f.store.get(id); assert.equal(station.type, "sub2api-password"); assert.equal(station.accessToken, "");
    assert.equal(station.password, "replacement-password-A"); assert.equal(station.s2Tokens, null); assert.equal(station.authVersion, 2);
  }
  const station = f.store.get(f.ids.a1), resourceVersion = stationBusinessVersion(station);
  await queryAccountIdentity(station); const generated = f.state.generated; f.state.now += 7200000; await queryAccountIdentity(station);
  assert.ok(f.state.generated > generated); assert.equal(station.authVersion, 2); assert.equal(stationBusinessVersion(station), resourceVersion);
  const recovered = await (await f.http("recoverAccountAuthorization", probe.retryInput)).json(); assert.equal(recovered.complete, true);
  const jwtInput = { ...f.input, requestId: "jwt-rotation", authorization: { type: "sub2api", baseUrl: "https://same.test", accessToken: "replacement-JWT-A" } };
  const jwtProbe = await (await f.http("probeAccountAuthorization", jwtInput)).json();
  const jwtResult = await (await f.http("updateAccountAuthorization", { ...jwtInput, previewId: jwtProbe.previewId })).json(); assert.equal(jwtResult.complete, true);
  for (const id of f.input.targetStationIds) {
    const saved = f.store.get(id); assert.equal(saved.type, "sub2api"); assert.equal(saved.email, ""); assert.equal(saved.password, "");
    assert.equal(saved.s2Tokens, null); assert.equal(saved.accessToken, "replacement-JWT-A"); assert.equal(saved.authVersion, 3);
  }
  assert.deepEqual({ rules: f.state.rules, links: f.state.links, history: f.state.history }, before);
  assert.doesNotMatch(JSON.stringify([probe, result, recovered, jwtProbe, jwtResult]), /generated-access|generated-refresh|replacement-password|replacement-JWT|authorizationUpdateRef|s2Tokens/);
});

test("U04 public无donor要求新输入，失效donor不能复用，同operation改凭据即使重启也拒绝", async (t) => {
  const f = await authorizationFixture(t), single = { ...f.input, targetStationIds: [f.ids.a1] };
  const probe = await (await f.http("probeAccountAuthorization", single)).json(); f.state.failStationId = f.ids.a1;
  const failed = await (await f.http("updateAccountAuthorization", { ...single, previewId: probe.previewId })).json(); assert.equal(failed.complete, false);
  await f.restart(); const recovered = await (await f.http("recoverAccountAuthorization", probe.retryInput)).json();
  assert.deepEqual(recovered.targets[0].remainingActions, ["supply_credentials", "repreview"]);
  const noDonor = await f.http("probeAccountAuthorization", { ...probe.retryInput, reuseSavedAuthorization: true });
  assert.equal((await noDonor.json()).code, "SAVED_AUTHORIZATION_UNAVAILABLE");
  f.state.failStationId = null;
  const fresh = await (await f.http("probeAccountAuthorization", single)).json();
  assert.equal((await (await f.http("updateAccountAuthorization", { ...single, previewId: fresh.previewId })).json()).complete, true);
  await f.restart();
  const changed = await f.http("updateAccountAuthorization", { ...single, authorization: { ...single.authorization, accessToken: "changed-A" }, previewId: fresh.previewId });
  assert.equal((await changed.json()).code, "OPERATION_CHANGED");
  await f.store.update(f.ids.a1, { accessToken: "ordinary-edit-A" }); assert.equal(f.store.get(f.ids.a1).authorizationUpdateRef, null);
  const invalidated = await (await f.http("recoverAccountAuthorization", fresh.retryInput)).json();
  assert.equal(invalidated.complete, false); assert.deepEqual(invalidated.targets[0].remainingActions, ["supply_credentials", "repreview"]);
  const reuse = await f.http("probeAccountAuthorization", { ...fresh.retryInput, reuseSavedAuthorization: true });
  assert.equal((await reuse.json()).code, "SAVED_AUTHORIZATION_UNAVAILABLE");
});

test("U04 public readonly恢复只证明已保存结果，过期donor在新的probe实际核验失败且不泄漏授权", async (t) => {
  const f = await authorizationFixture(t), input = { ...f.input, targetStationIds: [f.ids.a1, f.ids.a2] };
  const probe = await (await f.http("probeAccountAuthorization", input)).json(); f.state.failStationId = f.ids.a2;
  const partial = await (await f.http("updateAccountAuthorization", { ...input, previewId: probe.previewId })).json(); assert.equal(partial.complete, false);
  await f.restart(); f.state.deniedTokens = ["replacement-A"];
  const requests = f.state.requests.length, commits = f.state.commits;
  const recovered = await (await f.http("recoverAccountAuthorization", probe.retryInput)).json();
  assert.deepEqual(recovered.targets.map((target) => target.status), ["already_updated", "repreview_required"]);
  assert.equal(f.state.requests.length, requests); assert.equal(f.state.commits, commits);
  const rejected = await f.http("probeAccountAuthorization", { ...probe.retryInput, reuseSavedAuthorization: true });
  assert.equal(rejected.status, 400); const error = await rejected.json(); assert.equal(error.code, "AUTHORIZATION_UNVERIFIED");
  assert.doesNotMatch(JSON.stringify(error), /replacement-A/); assert.ok(f.state.requests.length > requests); assert.equal(f.state.commits, commits);
  assert.equal(f.store.get(f.ids.a2).authorizationUpdateRef, undefined);
});

test("U04 ordinary monitor暂停走实际PUT/CAS，仅停监控估算且保留bill/scope/date/link/history与own用途", async (t) => {
  const f = await authorizationFixture(t), before = structuredClone({ rules: f.state.rules, links: f.state.links, history: f.state.history });
  const station = f.store.get(f.ids.a2), includeInProfit = station.includeInProfit,
    ownVersion = stationBusinessVersion(f.store.get(f.ids.own)), authVersion = station.authVersion;
  const { registerHooks } = await import("node:module");
  const hooks = registerHooks({ load(url, context, next) {
    if (url.endsWith("/lib/api.js")) return { format: "module", shortCircuit: true,
      source: "export const withAuth = handler => handler; export const json = (value, status = 200) => Response.json(value, {status});" };
    return next(url, context);
  } });
  let PUT; try { ({ PUT } = await import("../app/api/stations/[id]/route.js")); } finally { hooks.deregister(); }
  const response = await PUT(new Request("https://local.test/api/stations/one", { method: "PUT", body: JSON.stringify({ monitorEnabled: false,
    expectedAuthVersion: authVersion, expectedResourceVersion: stationBusinessVersion(station) }) }), f.rt, { id: station.id });
  assert.equal(response.status, 200); assert.equal(station.monitorEnabled, false); assert.equal(station.includeInProfit, includeInProfit);
  assert.equal(includeInProfit, true); assert.ok(!f.store.list().some((item) => item.id === station.id));
  assert.equal(station.authVersion, authVersion); assert.equal(station.isOwn, false);
  assert.deepEqual({ rules: f.state.rules, links: f.state.links, history: f.state.history }, before);
  assert.equal(f.state.rules[0].enabled, true); assert.equal(stationBusinessVersion(f.store.get(f.ids.own)), ownVersion);
  const preview = await (await f.http("probeAccountAuthorization", f.input)).json();
  assert.deepEqual(preview.impact.monitorStationIds, [f.ids.a1]); assert.deepEqual(preview.impact.billingRuleIds, ["rule_u04"]);
  assert.equal(preview.targets[1].purposes.monitor, false); assert.equal(preview.targets[2].purposes.monitor, false);
  const stale = await PUT(new Request("https://local.test/api/stations/one", { method: "PUT", body: JSON.stringify({ monitorEnabled: true,
    expectedResourceVersion: "old-version" }) }), f.rt, { id: station.id }); assert.equal(stale.status, 400);
  assert.equal(station.monitorEnabled, false); assert.deepEqual(f.state.rules, before.rules);
});

test("U03 actual Store本地全量账号视图同域A/B分离，两old monitor与dedicated保持ID，纯Key/unknown不借关联推断身份", async (t) => {
  const f = await accountReadFixture(t), before = structuredClone(f.store.data), model = await f.rt.channelOnboarding.listAccounts();
  // 渠道列表属于哪个自营站点：前端按「自营站点 id:渠道 id」记渠道名时用
  assert.equal(model.ownStationId, "own");
  assert.equal(model.accounts.length, 2); const a = model.accounts.find((account) => account.identity.accountId === "A"), b = model.accounts.find((account) => account.identity.accountId === "B");
  assert.notEqual(a.accountKey, b.accountKey); assert.equal(a.siteKey, b.siteKey);
  assert.equal(a.accountKey, createHash("sha256").update(JSON.stringify(["newapi", "https://same.test", "A"])).digest("hex"));
  assert.deepEqual(a.resources.map((resource) => resource.id), ["A-archived", "A-billing", "A-monitor-1", "A-monitor-2"]);
  const dedicated = a.resources.find((resource) => resource.id === "A-billing"); assert.equal(dedicated.monitorEnabled, false);
  assert.deepEqual(dedicated.purposes, { monitor: false, billingRuleIds: ["A-active"] });
  const monitor = a.resources.find((resource) => resource.id === "A-monitor-1"); assert.equal(monitor.lowBalanceUsd, 27);
  assert.equal(monitor.cnyPerUsd, 0.7); assert.equal(monitor.includeInProfit, false); assert.equal(monitor.noRenewal, true);
  assert.equal(monitor.resourceVersion, stationBusinessVersion(f.a1)); assert.equal(monitor.authVersion, 1);
  assert.equal(monitor.balance.remaining, 10); assert.equal(monitor.balance.account, null);
  assert.doesNotMatch(JSON.stringify(model), /A-monitor-1-pat|old-access|old-refresh|private-|independent-key|s2Tokens|alertState|onboardingOrigin|authorizationUpdateRef/);
  assert.deepEqual(model.unverifiedResources.map((resource) => resource.id), ["pure-key", "unknown-legacy"]);
  assert.ok(model.unverifiedResources.every((resource) => resource.identity === null && resource.verification === "unverified"));
  assert.deepEqual(model.channels[0].monitor.stationIds, ["A-monitor-1", "A-monitor-2", "pure-key"]);
  assert.ok(!model.accounts.flatMap((account) => account.resources).some((resource) => resource.id === "own"));
  assert.ok(!("balance" in a)); assert.deepEqual(f.store.data, before); assert.equal(f.writes(), 0);
  const key = a.keys.find((item) => item.tokenId === 9); assert.deepEqual(key.ruleIds, ["A-active", "A-history"]);
  assert.deepEqual(key.activeRuleIds, ["A-active"]); assert.deepEqual(key.channels.map((channel) => channel.channelId), [1, 3]);
  assert.equal(key.scopeVersion, 3); assert.equal(key.billingEffectiveFromMs, Date.parse("2026-10-09T16:00:00Z"));
  assert.equal(key.firstQueryableAtMs, Date.parse("2026-10-10T16:00:00Z")); assert.equal(key.scopeAmbiguous, false);
  const kinds = new Set(model.actions.map((action) => action.kind));
  for (const kind of ["update_authorization", "inspect_balance", "connect_channels", "review_source"]) assert.ok(kinds.has(kind), kind);
  // 身份、完整账单、「还给别处用吗」不再让人去点：系统自己试读，没有这几种事项
  for (const kind of ["verify_identity", "verify_capability", "confirm_coverage"]) assert.ok(!kinds.has(kind), kind);
  // 关联确认即生效，不再有“等待生效”的动作；所有接入动作都留在资源页。
  assert.equal(kinds.has("wait_effective"), false);
  for (const item of model.actions) {
    const href = new URL(item.href, "https://local.test");
    assert.equal(href.pathname, "/stations"); assert.ok(item.id && item.label); assert.equal(item.window, null);
    if (item.stationId) assert.ok(f.store.get(item.stationId)); if (item.ruleId) assert.ok(f.state.rules.some((rule) => rule.id === item.ruleId));
    assert.notEqual(item.stationId, "own");
  }
  assert.deepEqual((await f.rt.channelOnboarding.listAccounts()).actions, model.actions);
  monitor.balance.remaining = 999; key.channels[0].ownSource.accountId = "changed";
  assert.equal(f.a1.balance.remaining, 10); assert.equal(f.state.rules[0].ownSource.accountId, "1");
  // 即时生效规则：首个可结账时刻是核算起点（创建时刻）之后的本地零点，而不是最近一次修改之后的零点。
  Object.assign(f.state.rules[0], { billingPolicy: "immediate", createdAt: "2026-10-08T03:00:00Z", billingEffectiveFrom: Date.parse("2026-10-09T05:00:00Z") });
  const immediate = (await f.rt.channelOnboarding.listAccounts()).accounts.find((account) => account.identity.accountId === "A").keys.find((item) => item.tokenId === 9);
  assert.equal(immediate.billingEffectiveFromMs, Date.parse("2026-10-09T05:00:00Z"));
  assert.equal(immediate.firstQueryableAtMs, Date.parse("2026-10-08T16:00:00Z"));
});

test("读余额失败时，登录信息不对、没有权限、开了两步验证、被人机验证拦下给「更新登录信息」，连不上、只有状态数字不给", async (t) => {
  const f = await accountReadFixture(t);
  const cases = [
    [{ code: "AUTHENTICATION_FAILED", error: "401 Unauthorized" }, true],
    [{ code: "UPSTREAM_AUTH_DENIED", error: "403 Forbidden" }, true],
    [{ code: "TWO_FACTOR_ENABLED", error: "requires_2fa" }, true],
    [{ error: "无权进行此操作，access token 无效" }, true],
    [{ code: "CAPTCHA_REQUIRED", error: "需要人机验证" }, true],
    [{ error: "blocked by turnstile" }, true],
    [{ code: "NETWORK_UNREACHABLE", error: "The operation was aborted due to timeout" }, false],
    [{ error: "The operation was aborted due to timeout" }, false],
    [{ error: "403 old-access" }, false],
  ];
  for (const [balance, expected] of cases) {
    f.a1.balance = { ok: false, ...balance };
    const model = await f.rt.channelOnboarding.listAccounts();
    assert.equal(model.actions.some((action) => action.kind === "update_authorization"), expected, JSON.stringify(balance));
  }
});

test("U03 public历史关系保留，0active标历史，多active口径冲突不制造统一scope，未知legacy不伪造canonicalKey", async (t) => {
  const f = await accountReadFixture(t);
  f.state.rules.push(f.rule("A-conflict", f.a1, 9, [2], { scopeVersion: 4, costCoverage: "complete", coverageDeclaration: { answer: "none" }, timezone: "UTC" }),
    f.rule("A-legacy", f.a2, 11, [1], { canonicalKey: null }),
    f.rule("A-old-identity", f.a2, 12, [3], { canonicalKey: canonicalBillingKey(f.b, f.b.verifiedIdentity, 12) }));
  const model = await f.rt.channelOnboarding.listAccounts(), a = model.accounts.find((account) => account.identity.accountId === "A");
  const key = a.keys.find((item) => item.tokenId === 9); assert.deepEqual(key.activeRuleIds, ["A-active", "A-conflict"]);
  assert.equal(key.scopeAmbiguous, true); assert.equal(key.costCoverage, "unknown"); assert.equal(key.scopeVersion, null);
  assert.equal(key.billingEffectiveFromMs, null); assert.equal(key.firstQueryableAtMs, null); assert.equal(key.coverageDeclaration.answer, "unknown");
  assert.ok(!a.actions.some((action) => action.kind === "wait_effective" && ["A-active", "A-conflict"].includes(action.ruleId)));
  const stopped = a.keys.find((item) => item.tokenId === 10); assert.deepEqual(stopped.activeRuleIds, []); assert.equal(stopped.scopeAmbiguous, false);
  assert.ok(!a.actions.some((action) => ["confirm_coverage", "wait_effective"].includes(action.kind) && action.ruleId === "A-stopped"));
  assert.deepEqual(a.resources.find((resource) => resource.id === f.a2.id).purposes.billingRuleIds, ["A-legacy", "A-old-identity", "A-stopped"]);
  assert.ok(!a.keys.some((item) => [11, 12].includes(item.tokenId)));
  assert.deepEqual(a.actions.filter((action) => action.kind === "verify_capability").map((action) => action.ruleId).sort(), [], "系统自己试读，不出「测试读取」");
  assert.deepEqual(model.channels.find((channel) => channel.id === 3).reconciliation.ruleIds, ["A-history", "A-old-identity"]);
  f.state.rules = f.state.rules.filter((rule) => rule.id !== "A-conflict");
  f.state.rules.push(f.rule("A-membership-conflict", f.a1, 9, [2]));
  const membership = (await f.rt.channelOnboarding.listAccounts()).accounts.find((account) => account.identity.accountId === "A").keys.find((item) => item.tokenId === 9);
  assert.equal(membership.scopeAmbiguous, true, "equal scope version/policy still cannot unify different channel sets");
  assert.equal(membership.scopeVersion, null);
  assert.equal(f.writes(), 0);
});

test("2a 上游账单按 Key 逐条列出核算关联：有效在前，停止的带停止时间，同 Key 或同一本站渠道的重复归属互相标出", async (t) => {
  const f = await accountReadFixture(t);
  const keyOf = (model, accountId, tokenId) => model.accounts.find((account) => account.identity.accountId === accountId).keys.find((item) => item.tokenId === tokenId);
  let model = await f.rt.channelOnboarding.listAccounts();
  const [active, history] = keyOf(model, "A", 9).associations;
  assert.deepEqual(keyOf(model, "A", 9).associations.map((item) => item.ruleId), ["A-active", "A-history"]);
  assert.deepEqual({ ...active, accountingStartMs: undefined }, { ruleId: "A-active", status: "active", upstreamStationId: "A-billing", ownStationId: "own",
    timezone: "Asia/Shanghai", channels: [{ channelId: 1, name: "Channel 1" }], costCoverage: "unknown", needsCoverageAnswer: false,
    coverageDeclaration: { answer: "other_use", otherUse: "own_channels", uncoveredOwnChannelIds: [2] }, scopeVersion: 3,
    billingEffectiveFromMs: Date.parse("2026-10-09T16:00:00Z"), accountingStartMs: undefined, conflict: false, conflictRuleIds: [],
    keyConflictRuleIds: [], channelConflictRuleIds: [], duplicateChannelIds: [], stoppedAt: null });
  assert.equal(typeof active.accountingStartMs, "number");
  assert.equal(history.status, "stopped"); assert.equal(history.stoppedAt, "2026-10-01T00:00:00Z"); assert.deepEqual(history.conflictRuleIds, []);
  const stopped = keyOf(model, "A", 10).associations[0];
  assert.equal(stopped.status, "stopped"); assert.equal(stopped.conflict, false);
  assert.deepEqual(keyOf(model, "B", 9).associations.map((item) => [item.ruleId, item.conflict]), [["B-active", false]]);

  // A-conflict 与 A-active 同一实际 Key（成本重复），又与 B-active 认领同一本站渠道 2（收入重复）；
  // 另一个本站来源下的渠道 2 不算重复，已停止的关联既不报冲突也不被别人算进去。
  f.state.rules.push(f.rule("A-conflict", f.a1, 9, [2], { updatedAt: "2026-10-09T06:00:00Z" }),
    f.rule("A-other-own", f.a2, 13, [2], { ownSource: { ...f.state.rules[0].ownSource, namespaceKey: "other-own" } }));
  f.state.rules.find((rule) => rule.id === "A-active").updatedAt = "2026-10-09T05:00:00Z";
  model = await f.rt.channelOnboarding.listAccounts();
  const conflicted = keyOf(model, "A", 9).associations;
  assert.deepEqual(conflicted.map((item) => [item.ruleId, item.status, item.conflictRuleIds]),
    [["A-conflict", "active", ["A-active", "B-active"]], ["A-active", "active", ["A-conflict"]], ["A-history", "stopped", []]]);
  assert.ok(conflicted.filter((item) => item.status === "active").every((item) => item.conflict));
  // 同 Key 只能停掉一条；渠道重复还可以编辑渠道移除重复的那几个
  assert.deepEqual(conflicted.filter((item) => item.status === "active").map((item) => [item.ruleId, item.keyConflictRuleIds, item.channelConflictRuleIds, item.duplicateChannelIds]),
    [["A-conflict", ["A-active"], ["B-active"], [2]], ["A-active", ["A-conflict"], [], []]]);
  assert.deepEqual(keyOf(model, "B", 9).associations[0].conflictRuleIds, ["A-conflict"]);
  assert.deepEqual(keyOf(model, "B", 9).associations[0].duplicateChannelIds, [2]);
  assert.deepEqual(keyOf(model, "A", 13).associations[0].conflictRuleIds, []);
  assert.deepEqual(keyOf(model, "A", 10).associations[0].conflictRuleIds, []);
  assert.deepEqual(model.unmatchedAssociations, []);
  assert.equal(f.writes(), 0);
});

test("2a 归不到已核验 Key 的有效关联单独列出（未落库实际 Key / 实际 Key 已变化 / 资源未核验 / 资源已缺失），并与账单核算同口径参与重复归属", async (t) => {
  const f = await accountReadFixture(t);
  const keyOf = (model, accountId, tokenId) => model.accounts.find((account) => account.identity.accountId === accountId).keys.find((item) => item.tokenId === tokenId);
  // 未锚定本站来源、未落库实际 Key 的旧关联：按当前身份与 A-active 同一实际 Key，按当前本站来源与它同占渠道 1
  f.state.rules.push(f.rule("A-unanchored", f.a2, 9, [1], { canonicalKey: null, ownSource: null }),
    f.rule("A-key-changed", f.a2, 12, [3], { canonicalKey: canonicalBillingKey(f.b, f.b.verifiedIdentity, 12) }),
    f.rule("U-unverified", f.unknown, 9, [2]),
    f.rule("U-stopped", f.pure, 1, [3], { enabled: false }),
    f.rule("Gone", { id: "deleted-station", type: "newapi", baseUrl: "https://same.test/" }, 14, [3], { ownSource: { ...f.state.rules[0].ownSource, namespaceKey: "other-own" } }));
  const model = await f.rt.channelOnboarding.listAccounts();
  assert.deepEqual(model.unmatchedAssociations.map((item) => [item.ruleId, item.reason, item.status, item.tokenId, item.tokenName]), [
    ["A-key-changed", "key_changed", "active", 12, "Key 12"], ["A-unanchored", "unanchored", "active", 9, "Key 9"],
    ["Gone", "missing_resource", "active", 14, "Key 14"], ["U-unverified", "unverified_resource", "active", 9, "Key 9"]]);
  const unmatched = Object.fromEntries(model.unmatchedAssociations.map((item) => [item.ruleId, item]));
  assert.deepEqual([unmatched["A-unanchored"].keyConflictRuleIds, unmatched["A-unanchored"].channelConflictRuleIds, unmatched["A-unanchored"].duplicateChannelIds],
    [["A-active"], ["A-active"], [1]]);
  // 未核验资源的成本归属待定，不算同 Key 重复；它占的渠道 2 与 B-active 重复
  assert.deepEqual([unmatched["U-unverified"].keyConflictRuleIds, unmatched["U-unverified"].channelConflictRuleIds], [[], ["B-active"]]);
  assert.deepEqual(unmatched["A-key-changed"].conflictRuleIds, []);
  assert.deepEqual(unmatched.Gone.conflictRuleIds, []);
  const active = keyOf(model, "A", 9).associations.find((item) => item.ruleId === "A-active");
  assert.deepEqual([active.conflict, active.keyConflictRuleIds, active.channelConflictRuleIds, active.duplicateChannelIds], [true, ["A-unanchored"], ["A-unanchored"], [1]]);
  assert.deepEqual(keyOf(model, "B", 9).associations[0].channelConflictRuleIds, ["U-unverified"]);
  assert.ok(!model.accounts.some((account) => account.keys.some((key) => key.ruleIds.some((id) => ["A-unanchored", "A-key-changed"].includes(id)))));
  assert.equal(f.writes(), 0);
});

test("U03 actual Repository全量入口保留archived/disabled关系；Store真实改PAT后旧身份作废，JWT自动续期不影响账号版本", async (t) => {
  const f = await accountReadFixture(t), statements = [];
  const pool = { query: async (sql) => {
    statements.push(sql);
    if (sql.includes("FROM reconciliation_rule_channels")) return [f.state.rules.flatMap((rule) => rule.channels.map((channel) =>
      ({ rule_id: rule.id, channel_id: channel.channelId, channel_name: channel.name })))];
    assert.ok(sql.includes("FROM reconciliation_rules"));
    const rules = sql.includes("WHERE archived_at IS NULL") ? f.state.rules.filter((rule) => !rule.archivedAt) : f.state.rules;
    return [rules.map((rule) => ({ id: rule.id, upstream_station_id: rule.upstreamStationId, own_station_id: rule.ownStationId, token_id: rule.tokenId,
      token_name: rule.tokenName, timezone: rule.timezone, enabled: rule.enabled, billing_policy: "next-complete-day", scope_version: rule.scopeVersion,
      billing_effective_from_ms: rule.billingEffectiveFrom, cost_coverage: rule.costCoverage, provider: rule.provider, canonical_key: rule.canonicalKey,
      source_binding: { version: 2, channels: rule.sourceBinding, ownSource: rule.ownSource, coverageDeclaration: rule.coverageDeclaration }, archived_at: rule.archivedAt }))];
  } };
  f.rt.reconciliation = createReconciliationModule({ store: f.store, pool });
  let model = await f.rt.channelOnboarding.listAccounts(), a = model.accounts.find((account) => account.identity.accountId === "A");
  assert.ok(statements.some((sql) => sql.includes("FROM reconciliation_rules") && !sql.includes("WHERE archived_at")));
  assert.ok(statements.every((sql) => sql.trim().startsWith("SELECT")));
  assert.deepEqual(a.keys.find((key) => key.tokenId === 9).ruleIds, ["A-active", "A-history"]);
  assert.deepEqual(a.keys.find((key) => key.tokenId === 10).activeRuleIds, []); assert.equal(f.writes(), 0);
  const oldVersion = stationBusinessVersion(f.a1); f.a1.s2Tokens = { accessToken: "automatic-jwt", refreshToken: "automatic-refresh" };
  assert.equal(stationBusinessVersion(f.a1), oldVersion);
  await f.store.update(f.a1.id, { accessToken: "replacement-pat" });
  model = await f.rt.channelOnboarding.listAccounts();
  const resource = model.unverifiedResources.find((item) => item.id === f.a1.id);
  assert.equal(resource.authVersion, 2); assert.notEqual(resource.resourceVersion, oldVersion); assert.equal(resource.identity, null);
  assert.ok(!model.accounts.flatMap((account) => account.resources).some((item) => item.id === f.a1.id));
  const subIdentity = { provider: "sub2api", baseUrl: "https://same.test", accountId: "A" };
  await f.store.add({ type: "sub2api", baseUrl: "https://same.test/", accessToken: "sub-jwt" }, { verifiedIdentity: subIdentity });
  await f.store.add({ type: "sub2api-password", baseUrl: "https://same.test", email: "sub@example.test", password: "sub-password" }, { verifiedIdentity: subIdentity });
  model = await f.rt.channelOnboarding.listAccounts(); const sub = model.accounts.find((account) => account.identity.provider === "sub2api");
  assert.equal(sub.resources.length, 2); assert.notEqual(sub.accountKey, a.accountKey); assert.notEqual(sub.siteKey, a.siteKey);
  assert.doesNotMatch(JSON.stringify(model), /replacement-pat|sub-jwt|sub-password|sub@example/);
});

async function genuineBatchFixture(t, { realLinks = false } = {}) {
  const state = { now: Date.parse("2026-10-09T07:00:00Z"), rules: [], members: [], created: 0, ruleWrites: 0,
    catalogue: null, links: [], linkGate: null, failLinks: false, failRuleKey: null, requests: [], requestHook: null,
    channels: Array.from({ length: 10 }, (_, index) => index + 1), channelBaseUrls: {}, keys: [9, 10], keyNames: {}, upstreamAccountId: 42 };
  t.mock.method(Date, "now", () => state.now);
  t.mock.method(globalThis, "fetch", async (input, options = {}) => {
    const url = new URL(input);
    state.requests.push({ host: url.host, path: url.pathname, authorization: options.headers?.Authorization });
    await state.requestHook?.(url, options);
    if (url.pathname.endsWith("/dashboard/billing/subscription")) return { status: 200, text: async () => JSON.stringify({ hard_limit_usd: 100 }) };
    if (url.pathname.endsWith("/dashboard/billing/usage")) return { status: 200, text: async () => JSON.stringify({ total_usage: 1 }) };
    const data = url.pathname === "/api/user/self" ? { id: url.host === "own.test" ? 1 : state.upstreamAccountId, quota: 100, used_quota: 1 }
      : url.pathname === "/api/status" ? { quota_per_unit: 100 }
        : url.pathname === "/api/user/self/groups" ? { g1: { ratio: 1 } }
          : url.pathname === "/api/token/" ? { total: state.keys.length, items: state.keys.map((id) => ({ id, user_id: state.upstreamAccountId, name: state.keyNames[id] || `Key ${id}`, status: 1, group: "g1", cross_group_retry: false })) }
            : url.pathname === "/api/channel/" ? { total: state.channels.length, items: state.channels.map((id) => ({ id, name: `Channel ${id}`,
              type: 1, status: 1, base_url: state.channelBaseUrls[id] || "https://up.test", group: "g1" })) } : { quota: 100 };
    return { status: 200, text: async () => JSON.stringify({ success: true, data }) };
  });
  const capabilities = new Map();
  const read = (sql, params = [], draft = state) => {
    if (sql.includes("reconciliation_billing_capabilities")) {
      if (sql.startsWith("SELECT")) return [capabilities.has(params[0]) ? [{ capability: capabilities.get(params[0]) }] : []];
      if (sql.startsWith("INSERT")) capabilities.set(params[0], params[1]);
      else if (sql.includes("WHERE identity")) for (const identity of Array.isArray(params[0]) ? params[0] : [params[0]]) capabilities.delete(identity);
      return [{ affectedRows: 1 }];
    }
    if (sql.includes("JOIN reconciliation_rule_channels")) {
      const [ownStationId, channelIds, excludeRuleId] = params;
      return [draft.rules.filter((rule) => rule.own_station_id === ownStationId && rule.enabled && !rule.archived_at && rule.id !== excludeRuleId)
        .flatMap((rule) => draft.members.filter((member) => member.rule_id === rule.id && channelIds.includes(member.channel_id))
          .map((member) => ({ id: rule.id, channel_id: member.channel_id, token_name: rule.token_name, fixed_group: rule.fixed_group })))];
    }
    if (sql.includes("FROM reconciliation_rule_channels")) return [draft.members.filter((member) => (Array.isArray(params[0]) ? params[0] : [params[0]]).includes(member.rule_id))];
    if (sql.includes("FROM reconciliation_rules")) return [params.length ? draft.rules.filter((rule) => rule.id === params[0]) : draft.rules.filter((rule) => !rule.archived_at)];
    return [[]];
  };
  const pool = { query: async (...args) => read(...args), getConnection: async () => {
    let draft;
    return { beginTransaction: async () => { draft = structuredClone({ rules: state.rules, members: state.members }); },
      async query(sql, params = []) {
        if (sql.startsWith("SELECT")) return read(sql, params, draft);
        if (sql.startsWith("INSERT INTO reconciliation_rules")) {
          if (params[3] === state.failRuleKey) throw new Error("rule save failed");
          const [id, upstream_station_id, own_station_id, token_id, token_name, fixed_group, timezone, enabled, active_token_key,
            billing_policy, scope_version, billing_effective_from_ms, cost_coverage, provider, canonical_key, source_binding] = params;
          draft.rules.push({ id, upstream_station_id, own_station_id, token_id, token_name, fixed_group, timezone, enabled, active_token_key,
            billing_policy, scope_version, billing_effective_from_ms, cost_coverage, provider, canonical_key, source_binding });
          state.created += 1; state.ruleWrites += 1;
        } else if (sql.startsWith("UPDATE reconciliation_rules")) {
          const rule = draft.rules.find((item) => item.id === params[15]);
          [rule.upstream_station_id, rule.own_station_id, rule.token_id, rule.token_name, rule.fixed_group, rule.timezone, rule.enabled,
            rule.active_token_key, rule.billing_policy, rule.scope_version, rule.billing_effective_from_ms, rule.cost_coverage,
            rule.provider, rule.canonical_key, rule.source_binding] = params;
          state.ruleWrites += 1;
        } else if (sql.startsWith("DELETE FROM reconciliation_rule_channels")) {
          // 修改关联只删掉被移除的渠道行，保留仍在关联里的行（channel_id NOT IN (?)）。
          const keep = sql.includes("NOT IN") ? params[1].map(Number) : [];
          draft.members = draft.members.filter((member) => member.rule_id !== params[0] || keep.includes(Number(member.channel_id)));
        } else if (sql.startsWith("UPDATE reconciliation_rule_channels SET channel_name")) {
          const member = draft.members.find((item) => item.rule_id === params[2] && Number(item.channel_id) === Number(params[3]));
          if (member) [member.channel_name, member.active_channel_key] = params;
        } else if (sql.startsWith("INSERT INTO reconciliation_rule_channels")) draft.members.push(...params[0].map(([rule_id, channel_id, channel_name, active_channel_key]) =>
          ({ rule_id, channel_id, channel_name, active_channel_key })));
        return [{ affectedRows: 1 }];
      }, commit: async () => { state.rules = draft.rules; state.members = draft.members; }, rollback: async () => {}, release() {} };
  } };
  const storePool = { getConnection: async () => ({ beginTransaction: async () => {}, query: async () => [[]], commit: async () => {}, rollback: async () => {}, release() {} }) };
  const store = new Store(storePool), own = await store.add({ type: "newapi", baseUrl: "https://own.test", accessToken: "admin", isOwn: true });
  store._metaSecrets.billing_identity_key = "genuine-batch-fixture-billing-key"; // fixture 不经 Store.load。
  const supplier = await store.add({ name: "Existing", type: "newapi", baseUrl: "https://up.test", accessToken: "pat", lowBalanceUsd: 20 });
  let repository = { getCatalogue: async () => state.catalogue, listLinks: async () => structuredClone(state.links),
    saveCatalogue: async (value) => { state.catalogue = structuredClone(value); },
    async saveLinks(values, { guard } = {}) {
      guard?.(); await state.linkGate?.(values); guard?.();
      if (state.failLinks) throw new Error("link save failed");
      const replaced = new Set(values.map((value) => JSON.stringify([value.ownStationId, value.channelId, value.stationId])));
      state.links = [...state.links.filter((value) => !replaced.has(JSON.stringify([value.ownStationId, value.channelId, value.stationId]))), ...structuredClone(values)];
      return structuredClone(values);
    } };
  if (realLinks) {
    const query = async (sql, values = [], draft = state) => {
      await state.linkSqlHook?.(sql, values);
      if (sql.startsWith("SELECT v FROM meta")) return [state.catalogue ? [{ v: structuredClone(state.catalogue) }] : []];
      if (sql.startsWith("INSERT INTO meta")) { state.catalogue = JSON.parse(values[1]); return [[]]; }
      if (sql.startsWith("SELECT * FROM channel_monitor_links")) {
        let selected = draft.links;
        if (sql.includes("own_station_id = ?")) selected = selected.filter((link) => link.ownStationId === values[0]);
        if (sql.includes("channel_id = ?")) selected = selected.filter((link) => link.channelId === values[1]);
        if (sql.includes(" AND station_id = ?")) selected = selected.filter((link) => link.stationId === values[2]);
        return [selected.map((link) => ({ own_station_id: link.ownStationId, channel_id: link.channelId, station_id: link.stationId,
          channel_revision: link.channelRevision, confirmed_at_ms: link.confirmedAt }))];
      }
      if (sql.startsWith("DELETE FROM channel_monitor_links")) {
        draft.links = draft.links.filter((link) => link.ownStationId !== values[0] || link.channelId !== values[1] || link.stationId !== values[2]);
      } else if (sql.startsWith("INSERT INTO channel_monitor_links")) {
        const existing = draft.links.find((link) => link.ownStationId === values[0] && link.channelId === values[1] && link.stationId === values[2]);
        if (existing) { if (existing.channelRevision !== values[3]) existing.confirmedAt = values[4]; existing.channelRevision = values[3]; }
        else draft.links.push({ ownStationId: values[0], channelId: values[1], stationId: values[2], channelRevision: values[3], confirmedAt: values[4] });
      }
      return [[]];
    };
    repository = new ChannelOnboardingRepository({ query, getConnection: async () => {
      let draft;
      return { beginTransaction: async () => { draft = { links: structuredClone(state.links) }; },
        query: (sql, values) => query(sql, values, draft),
        commit: async () => { await state.linkGate?.(draft.links); if (state.failLinks) throw new Error("link save failed"); state.links = draft.links; },
        rollback: async () => { state.linkRollbacks = (state.linkRollbacks || 0) + 1; }, release() {} };
    } });
  }
  const rt = { pool, store };
  async function restart() {
    rt.reconciliation = createReconciliationModule(rt);
    rt.channelOnboarding = rt.onboardingSource = await createChannelOnboardingModule(rt, { repository, now: () => state.now, refresh: async () => {} }).load();
  }
  await restart(); await rt.channelOnboarding.sync();
  const request = (groups = [[1, 2, 3, 4, 5]], keys = [9]) => ({ requestId: "4a102bfe-f680-4ad8-92ac-26e732b07c9b", ownStationId: own.id,
    selections: [{ selectionId: "account", stationId: supplier.id, monitor: true }],
    groups: groups.map((ids, index) => ({ groupId: `group-${index + 1}`, selectionId: "account", channels: ids.map((channelId) => ({ channelId,
      channelRevision: rt.channelOnboarding.getSourceCatalogue().channels.find((channel) => channel.id === channelId).revision })),
    reconciliation: { tokenId: keys[index] || 9, coverageDeclaration: { answer: "none" } } })) });
  return { state, rt, store, own, supplier, request, restart, repository };
}

test("workflow real Store/Repository HTTP replaces A rev1 with C rev2 and preserves unrelated links and bills", async (t) => {
  const f = await genuineBatchFixture(t, { realLinks: true }), initial = f.request([[1]]);
  initial.groups[0].reconciliation = null;
  assert.equal((await f.rt.channelOnboarding.connectBatch(initial)).complete, true);
  const oldLink = structuredClone(f.state.links[0]);
  await f.repository.saveLinks([{ ...oldLink, channelId: 2 }]);
  f.state.channelBaseUrls[1] = "https://replacement.test"; await f.rt.channelOnboarding.sync();
  assert.equal((await f.rt.channelOnboarding.list()).channels[0].monitor.status, "review_required");
  const replacement = await f.store.add({ name: "Replacement C", type: "newapi", baseUrl: "https://replacement.test", accessToken: "new-c-pat" });
  const input = f.request([[1]]); input.selections[0].stationId = replacement.id; input.groups[0].reconciliation = null;
  input.groups[0].channels[0].removeMonitorStationIds = [f.supplier.id];
  const before = structuredClone(f.store.data);
  const http = (operation, body) => handleChannelOnboardingRequest(new Request("http://local/api/channel-onboarding/batch", { method: "POST", body: JSON.stringify(body) }), f.rt, operation);
  const preview = await (await http("probeBatch", input)).json();
  assert.deepEqual(preview.groups[0].monitorChanges, [{ channelId: 1, previousStationIds: [f.supplier.id], addedStationIds: [replacement.id], removedStationIds: [f.supplier.id], proposedStationIds: [replacement.id] }]);
  assert.deepEqual(f.store.data, before); assert.equal(f.state.links.length, 2);
  const result = await (await http("connectBatch", { ...input, previewId: preview.previewId })).json();
  assert.equal(result.complete, true, JSON.stringify(result));
  assert.deepEqual(f.state.links.filter((link) => link.channelId === 1).map((link) => link.stationId), [replacement.id]);
  assert.deepEqual(f.state.links.find((link) => link.channelId === 2), { ...oldLink, channelId: 2 });
  assert.equal((await f.rt.channelOnboarding.list()).channels[0].monitor.status, "linked");
  assert.equal(f.state.ruleWrites, 0); assert.equal(f.store.get(f.supplier.id).accessToken, "pat");
  const retry = await (await http("connectBatch", { ...input, previewId: preview.previewId })).json();
  assert.equal(retry.complete, true); assert.equal(f.state.links.length, 2);
  await f.restart();
  const recovered = await f.rt.channelOnboarding.recoverBatch(result.retryInput);
  assert.equal(recovered.complete, true); assert.deepEqual(recovered.groups[0].monitor.stationIds, [replacement.id]);
});

test("workflow explicit detach needs fresh proof and removes paused, archived and missing targets without their credentials", async (t) => {
  const f = await genuineBatchFixture(t, { realLinks: true });
  const archived = await f.store.add({ type: "newapi", baseUrl: "https://archived.test", accessToken: "expired" });
  await f.store.archive(archived.id); await f.store.update(f.supplier.id, { monitorEnabled: false });
  const ids = [f.supplier.id, archived.id, "missing-resource"];
  const revision = f.rt.channelOnboarding.getSourceCatalogue().channels[0].revision;
  await f.repository.saveLinks(ids.map((stationId) => ({ ownStationId: f.own.id, channelId: 1, stationId, channelRevision: "old-revision", confirmedAt: 1 })));
  await f.restart();
  const listed = (await f.rt.channelOnboarding.list()).channels[0].monitor;
  assert.deepEqual(listed.stationIds, []); assert.equal(listed.links.length, 3);
  assert.ok(listed.links.find((link) => link.stationId === f.supplier.id).paused);
  assert.ok(listed.links.find((link) => link.stationId === archived.id).archived);
  assert.ok(listed.links.find((link) => link.stationId === "missing-resource").missing);
  f.state.requestHook = async (url) => { assert.equal(url.host, "own.test", "removed resources must never be contacted"); };
  const input = { requestId: "4a102bfe-f680-4ad8-92ac-26e732b07c9b", ownStationId: f.own.id,
    selections: [{ selectionId: "detach", monitor: false }], groups: [{ groupId: "detach", selectionId: "detach",
      channels: [{ channelId: 1, channelRevision: revision, removeMonitorStationIds: ids }], reconciliation: null }] };
  await assert.rejects(f.rt.channelOnboarding.connectBatch(input), (error) => error.code === "PREVIEW_REQUIRED");
  const before = structuredClone(f.store.data), preview = await f.rt.channelOnboarding.probeBatch(input);
  assert.equal(preview.selections[0].station, null); assert.equal(preview.retryInput.selections[0].linkOnly, true);
  assert.equal(preview.retryInput.selections[0].type, null); assert.equal(preview.retryInput.selections[0].baseUrl, null);
  assert.equal((await f.rt.channelOnboarding.recoverBatch(preview.retryInput)).complete, false);
  const result = await f.rt.channelOnboarding.connectBatch({ ...input, previewId: preview.previewId });
  assert.equal(result.complete, true, JSON.stringify(result)); assert.equal(result.groups[0].monitor.status, "unlinked");
  assert.deepEqual(f.state.links, []); assert.deepEqual(f.store.data, before);
  await f.restart(); assert.equal((await f.rt.channelOnboarding.recoverBatch(result.retryInput)).complete, true);
  assert.doesNotMatch(JSON.stringify([preview, result]), /expired|accessToken|password|apiKey/);
});

test("workflow per-channel detach preserves mixed channel configuration in results and recovery", async (t) => {
  const f = await genuineBatchFixture(t, { realLinks: true }), initial = f.request([[1, 2]]); initial.groups[0].reconciliation = null;
  await f.rt.channelOnboarding.connectBatch(initial);
  const input = f.request([[1, 2]]); input.selections = [{ selectionId: "account", monitor: false }]; input.groups[0].reconciliation = null;
  input.groups[0].channels[0].removeMonitorStationIds = [f.supplier.id];
  const preview = await f.rt.channelOnboarding.probeBatch(input);
  const result = await f.rt.channelOnboarding.connectBatch({ ...input, previewId: preview.previewId });
  assert.equal(result.complete, true); assert.equal(result.groups[0].monitor.status, "linked");
  assert.deepEqual(result.groups[0].channels.map((channel) => channel.stationIds), [[], [f.supplier.id]]);
  assert.deepEqual(f.state.links.map((link) => link.channelId), [2]);
  const recovered = await f.rt.channelOnboarding.recoverBatch(result.retryInput);
  assert.equal(recovered.complete, true); assert.deepEqual(recovered.groups[0].channels.map((channel) => channel.stationIds), [[], [f.supplier.id]]);
});

test("workflow removal intent is bound to the server preview and later edits invalidate a previously completed retry", async (t) => {
  const f = await genuineBatchFixture(t, { realLinks: true }), initial = f.request([[1]]); initial.groups[0].reconciliation = null;
  await f.rt.channelOnboarding.connectBatch(initial);
  await f.repository.saveLinks([{ ...f.state.links[0], stationId: "keep" }]);
  const input = f.request([[1]]); input.selections = [{ selectionId: "account", monitor: false }]; input.groups[0].reconciliation = null;
  input.groups[0].channels[0].removeMonitorStationIds = [f.supplier.id];
  const preview = await f.rt.channelOnboarding.probeBatch(input), changed = structuredClone(input);
  changed.groups[0].channels[0].removeMonitorStationIds = ["keep"];
  const rejected = await f.rt.channelOnboarding.connectBatch({ ...changed, previewId: preview.previewId });
  assert.equal(rejected.complete, false); assert.equal(rejected.groups[0].code, "PREVIEW_BASIS_CHANGED");
  assert.equal(f.state.links.length, 2);
  const completed = await f.rt.channelOnboarding.connectBatch({ ...input, previewId: preview.previewId });
  assert.equal(completed.complete, true);
  await f.repository.saveLinks([{ ...f.state.links[0], stationId: "new-external" }]);
  const stale = await f.rt.channelOnboarding.connectBatch({ ...input, previewId: preview.previewId });
  assert.equal(stale.complete, false); assert.equal(stale.groups[0].code, "PREVIEW_BASIS_CHANGED");
  assert.deepEqual(f.state.links.map((link) => link.stationId).sort(), ["keep", "new-external"]);
});

test("workflow coalesced financial Key keeps A on channel 1 and B on channel 2 through partial retry and restart recovery", async (t) => {
  const f = await genuineBatchFixture(t, { realLinks: true });
  const b = await f.store.add({ name: "Same account B", type: "newapi", baseUrl: "https://up.test", accessToken: "b-pat" });
  const input = f.request([[1], [2]], [9, 9]);
  input.selections.push({ selectionId: "account-b", stationId: b.id, monitor: true }); input.groups[1].selectionId = "account-b";
  const before = structuredClone(f.store.data), preview = await f.rt.channelOnboarding.probeBatch(input);
  assert.equal(preview.groups.length, 1, "one actual Key has one financial scope");
  assert.deepEqual(preview.groups[0].monitorChanges.map((change) => [change.channelId, change.proposedStationIds]), [[1, [f.supplier.id]], [2, [b.id]]]);
  assert.deepEqual(preview.retryInput.groups[0].channels.map((channel) => [channel.channelId, channel.selectionId]), [[1, "account"], [2, "account-b"]]);
  assert.deepEqual(f.store.data, before); assert.deepEqual(f.state.links, []);
  const confirmation = { ...input, previewId: preview.previewId };
  f.state.failLinks = true;
  const failedLinks = await f.rt.channelOnboarding.connectBatch(confirmation);
  assert.equal(failedLinks.complete, false); assert.deepEqual(f.state.links, []);
  f.state.failLinks = false; f.state.failRuleKey = 9;
  const partial = await f.rt.channelOnboarding.connectBatch(confirmation);
  assert.equal(partial.complete, false); assert.equal(partial.groups[0].monitor.status, "linked");
  const expected = [[1, f.supplier.id], [2, b.id]];
  assert.deepEqual(f.state.links.map((link) => [link.channelId, link.stationId]), expected);
  assert.deepEqual(partial.groups[0].channels.map((channel) => [channel.channelId, channel.stationIds]), [[1, [f.supplier.id]], [2, [b.id]]]);
  const recoveredPartial = await f.rt.channelOnboarding.recoverBatch(partial.retryInput);
  assert.equal(recoveredPartial.groups[0].monitor.status, "linked");
  assert.deepEqual(recoveredPartial.groups[0].saved.links.map((link) => [link.channelId, link.stationId]), expected);
  f.state.failRuleKey = null;
  const completed = await f.rt.channelOnboarding.connectBatch(confirmation);
  assert.equal(completed.complete, true, JSON.stringify(completed));
  assert.deepEqual(f.state.links.map((link) => [link.channelId, link.stationId]), expected);
  assert.equal(f.state.created, 1); assert.equal(f.state.ruleWrites, 1);
  assert.deepEqual(f.state.members.map((member) => member.channel_id).sort(), [1, 2]);
  assert.equal((await f.rt.channelOnboarding.connectBatch(confirmation)).complete, true); assert.equal(f.state.ruleWrites, 1);
  await f.restart();
  const recovered = await f.rt.channelOnboarding.recoverBatch(completed.retryInput);
  assert.equal(recovered.complete, true); assert.deepEqual(recovered.groups[0].channels.map((channel) => channel.stationIds), [[f.supplier.id], [b.id]]);
  const legacy = structuredClone(completed.retryInput); legacy.groups[0].channels.forEach((channel) => { delete channel.selectionId; });
  const unknownMapping = await f.rt.channelOnboarding.recoverBatch(legacy);
  assert.equal(unknownMapping.complete, false); assert.equal(unknownMapping.groups[0].code, "PREVIEW_BASIS_CHANGED");
  assert.ok(unknownMapping.groups[0].remainingActions.includes("repreview"));
  assert.deepEqual(f.state.links.map((link) => [link.channelId, link.stationId]), expected);
});

test("workflow coalesced Key cross-replacement removes B1 and A2 without false resource conflicts", async (t) => {
  const f = await genuineBatchFixture(t, { realLinks: true });
  const b = await f.store.add({ name: "Same account B", type: "newapi", baseUrl: "https://up.test", accessToken: "b-pat" });
  const input = f.request([[1], [2]], [9, 9]);
  input.selections.push({ selectionId: "account-b", stationId: b.id, monitor: true }); input.groups[1].selectionId = "account-b";
  await f.repository.saveLinks(input.groups.flatMap((group, index) => group.channels.map((channel) => ({ ownStationId: f.own.id,
    channelId: channel.channelId, channelRevision: "old-revision", confirmedAt: 1, stationId: index === 0 ? b.id : f.supplier.id }))));
  input.groups[0].channels[0].removeMonitorStationIds = [b.id]; input.groups[1].channels[0].removeMonitorStationIds = [f.supplier.id];
  const preview = await f.rt.channelOnboarding.probeBatch(input);
  assert.equal(preview.groups.length, 1); assert.equal(preview.groups[0].status, "ready");
  assert.deepEqual(preview.groups[0].monitorChanges.map((change) => [change.channelId, change.previousStationIds, change.removedStationIds, change.proposedStationIds]),
    [[1, [b.id], [b.id], [f.supplier.id]], [2, [f.supplier.id], [f.supplier.id], [b.id]]]);
  const completed = await f.rt.channelOnboarding.connectBatch({ ...input, previewId: preview.previewId });
  assert.equal(completed.complete, true, JSON.stringify(completed));
  assert.deepEqual(f.state.links.map((link) => [link.channelId, link.stationId]), [[1, f.supplier.id], [2, b.id]]);
  assert.equal(f.state.created, 1); assert.equal(f.state.ruleWrites, 1);
  await f.restart(); const recovered = await f.rt.channelOnboarding.recoverBatch(completed.retryInput);
  assert.equal(recovered.complete, true); assert.deepEqual(recovered.groups[0].channels.map((channel) => channel.stationIds), [[f.supplier.id], [b.id]]);
});

test("workflow coalesced Key keeps additional monitor selection scoped to its own channel", async (t) => {
  const f = await genuineBatchFixture(t, { realLinks: true });
  const b = await f.store.add({ name: "B", type: "newapi", baseUrl: "https://up.test", accessToken: "b-pat" });
  const extra = await f.store.add({ name: "Extra", type: "newapi", baseUrl: "https://up.test", accessToken: "extra-pat" });
  const input = f.request([[1], [2]], [9, 9]); input.selections[0].additionalMonitorStationIds = [extra.id];
  input.selections.push({ selectionId: "account-b", stationId: b.id, monitor: false }); input.groups[1].selectionId = "account-b";
  const preview = await f.rt.channelOnboarding.probeBatch(input), completed = await f.rt.channelOnboarding.connectBatch({ ...input, previewId: preview.previewId });
  assert.equal(completed.complete, true, JSON.stringify(completed));
  assert.deepEqual(f.state.links.map((link) => [link.channelId, link.stationId]).sort(), [[1, f.supplier.id], [1, extra.id]].sort());
  assert.deepEqual(completed.groups[0].channels.map((channel) => channel.stationIds), [[f.supplier.id, extra.id].sort(), []]);
  await f.restart(); const recovered = await f.rt.channelOnboarding.recoverBatch(completed.retryInput);
  assert.equal(recovered.complete, true); assert.deepEqual(recovered.groups[0].channels.map((channel) => channel.stationIds), [[f.supplier.id, extra.id].sort(), []]);
});

for (const change of ["reinsert-link", "persisted-source"]) {
  test(`workflow recovery final read catches ${change} during delayed remote identity verification`, async (t) => {
    const f = await genuineBatchFixture(t, { realLinks: true }), initial = f.request([[1]]); initial.groups[0].reconciliation = null;
    await f.rt.channelOnboarding.connectBatch(initial); const oldLink = structuredClone(f.state.links[0]);
    const input = f.request([[1]]); input.selections = [{ selectionId: "account", monitor: false }]; input.groups[0].reconciliation = null;
    input.groups[0].channels[0].removeMonitorStationIds = [f.supplier.id];
    const preview = await f.rt.channelOnboarding.probeBatch(input);
    assert.equal((await f.rt.channelOnboarding.connectBatch({ ...input, previewId: preview.previewId })).complete, true);
    assert.deepEqual(f.state.links, []);
    let injected = false;
    f.state.requestHook = async (url) => {
      if (injected || url.host !== "own.test" || url.pathname !== "/api/user/self") return;
      injected = true;
      if (change === "reinsert-link") await f.repository.saveLinks([oldLink]);
      else await f.repository.saveCatalogue({ ...f.state.catalogue, sourceVersion: "changed-during-recovery" });
    };
    const recovered = await f.rt.channelOnboarding.recoverBatch(preview.retryInput);
    assert.equal(injected, true); assert.equal(recovered.complete, false, JSON.stringify(recovered));
    assert.equal(recovered.groups[0].monitor.status, "pending"); assert.equal(recovered.groups[0].code, "PREVIEW_BASIS_CHANGED");
    assert.ok(recovered.groups[0].remainingActions.includes("repreview"));
    if (change === "reinsert-link") {
      assert.deepEqual(f.state.links, [oldLink]);
      assert.deepEqual(recovered.groups[0].monitorChanges[0].previousStationIds, [f.supplier.id]);
      assert.deepEqual(recovered.groups[0].channels[0].stationIds, [f.supplier.id]);
    }
    assert.equal(f.store._stationLocks.size, 0);
  });
}

for (const conflict of ["link", "sql-source", "runtime-source", "remote-source"]) {
  test(`workflow explicit detach rejects concurrent ${conflict} changes before publishing`, async (t) => {
    const f = await genuineBatchFixture(t, { realLinks: true }), initial = f.request([[1]]); initial.groups[0].reconciliation = null;
    await f.rt.channelOnboarding.connectBatch(initial);
    const input = f.request([[1]]); input.selections = [{ selectionId: "account", monitor: false }]; input.groups[0].reconciliation = null;
    input.groups[0].channels[0].removeMonitorStationIds = [f.supplier.id];
    const preview = await f.rt.channelOnboarding.probeBatch(input), before = structuredClone(f.state.links);
    if (conflict === "link") await f.repository.saveLinks([{ ...before[0], stationId: "unrelated" }]);
    if (conflict === "sql-source") f.state.linkSqlHook = async (sql) => { if (sql.includes("SELECT v FROM meta") && sql.includes("FOR UPDATE")) f.state.catalogue.sourceVersion = "other-process-change"; };
    if (conflict === "runtime-source") { f.state.channelBaseUrls[1] = "https://changed.test"; await f.rt.channelOnboarding.sync(); }
    if (conflict === "remote-source") f.state.requestHook = async (url) => { if (url.host === "own.test" && url.pathname === "/api/user/self") throw new Error("own account identity unavailable"); };
    const result = await f.rt.channelOnboarding.connectBatch({ ...input, previewId: preview.previewId });
    assert.equal(result.complete, false); assert.equal(result.groups[0].code, "PREVIEW_BASIS_CHANGED");
    assert.ok(f.state.links.some((link) => link.stationId === f.supplier.id));
    if (conflict === "link") assert.ok(f.state.links.some((link) => link.stationId === "unrelated"));
    assert.equal((await f.rt.channelOnboarding.recoverBatch(preview.retryInput)).complete, false);
  });
}

// 读上游、保存的报错现在都带码，写入时出错也要再对一次预览：预览已经不作数了，就按「需要重新预览」说
test("写入时的报错带码、预览又刚好过期：再对一次预览，按需要重新预览说", async (t) => {
  const f = await genuineBatchFixture(t), input = f.request([[1]]);
  const probe = await f.rt.channelOnboarding.probeBatch(input);
  let reached = false;
  f.state.linkGate = async () => {
    reached = true; f.state.now += 11 * 60000;
    throw Object.assign(new Error("connect ECONNREFUSED"), { code: "NETWORK_UNREACHABLE" });
  };
  const result = await f.rt.channelOnboarding.connectBatch({ ...input, previewId: probe.previewId });
  assert.equal(reached, true); assert.equal(result.complete, false);
  assert.equal(result.groups[0].code, "PREVIEW_REQUIRED", JSON.stringify(result));
  assert.ok(result.groups[0].remainingActions.includes("repreview"), JSON.stringify(result));
  assert.equal(f.state.ruleWrites, 0); assert.deepEqual(f.state.links, []);
});

test("workflow actual link rollback preserves old memory and original preview retries without duplicate resources", async (t) => {
  const f = await genuineBatchFixture(t, { realLinks: true }), initial = f.request([[1]]); initial.groups[0].reconciliation = null;
  await f.rt.channelOnboarding.connectBatch(initial);
  f.state.channelBaseUrls[1] = "https://replacement.test"; await f.rt.channelOnboarding.sync();
  const input = f.request([[1]]); input.selections = [{ selectionId: "account", monitor: true,
    newStation: { type: "newapi", baseUrl: "https://replacement.test", accessToken: "replacement-pat" } }];
  input.groups[0].channels[0].removeMonitorStationIds = [f.supplier.id];
  const preview = await f.rt.channelOnboarding.probeBatch(input), confirmation = { ...input, previewId: preview.previewId }, before = structuredClone(f.state.links);
  f.state.failLinks = true;
  const failed = await f.rt.channelOnboarding.connectBatch(confirmation);
  const replacementId = failed.groups[0].saved.stationIds[0]; assert.ok(replacementId); assert.notEqual(replacementId, f.supplier.id);
  assert.equal(failed.complete, false); assert.ok(failed.groups[0].remainingActions.includes("retry_links"));
  assert.deepEqual(f.state.links, before); assert.ok(f.state.linkRollbacks > 0);
  assert.deepEqual((await f.rt.channelOnboarding.list()).channels[0].monitor.stationIds, [f.supplier.id]);
  assert.equal((await f.rt.channelOnboarding.recoverBatch(failed.retryInput)).complete, false);
  f.state.failLinks = false; f.state.failRuleKey = 9;
  const partial = await f.rt.channelOnboarding.connectBatch(confirmation);
  assert.equal(partial.complete, false); assert.equal(partial.groups[0].monitor.status, "linked");
  assert.deepEqual(f.state.links.map((link) => link.stationId), [replacementId]);
  f.state.failRuleKey = null;
  const result = await f.rt.channelOnboarding.connectBatch(confirmation);
  assert.equal(result.complete, true, JSON.stringify(result)); assert.equal(f.state.created, 1);
  assert.deepEqual(f.state.links.map((link) => link.stationId), [replacementId]);
  assert.equal(f.store.list().length, 3); assert.equal(f.store._stationLocks.size, 0);
  assert.equal((await f.rt.channelOnboarding.connectBatch(confirmation)).complete, true);
  assert.equal(f.state.created, 1); assert.equal(f.state.ruleWrites, 1);
  await f.restart(); assert.equal((await f.rt.channelOnboarding.recoverBatch(result.retryInput)).complete, true);
});

for (const [type, baseUrl, allowed] of [["newapi", "https://offline.test", true], ["sub2api", "https://up.test", true], ["newapi", "https://up.test/", false]]) {
  test(`F05 actual HTTP isolates Key 9 at ${type} ${baseUrl}, while same-panel uncertainty still blocks`, async (t) => {
    const f = await genuineBatchFixture(t), other = await f.store.add({ type, baseUrl, accessToken: "offline-pat", userId: "42" });
    f.state.rules.push({ id: "other-rule", upstream_station_id: other.id, own_station_id: f.own.id, token_id: 9,
      token_name: "Key 9", timezone: "Asia/Shanghai", enabled: 1, archived_at: null });
    f.state.requestHook = async (_url, options) => {
      if (options.headers?.Authorization === "Bearer offline-pat") throw new Error("offline panel");
    };
    const before = structuredClone(f.store.data), request = f.request([[1]]);
    const response = await handleChannelOnboardingRequest(new Request("http://fixture/api/channel-onboarding/batch/probe", {
      method: "POST", body: JSON.stringify(request) }), f.rt, "probeBatch");
    const probe = await response.json();
    assert.equal(response.status, 200); assert.equal(probe.groups[0].status, allowed ? "ready" : "unavailable");
    assert.equal(f.state.requests.some((item) => item.authorization === "Bearer offline-pat"), !allowed);
    assert.deepEqual(f.store.data, before); assert.equal(f.state.ruleWrites, 0); assert.equal(f.state.links.length, 0);
  });
}

test("F08 actual 100-Key preview shares complete same-version same-zone directories and confirmation rechecks", async (t) => {
  const f = await genuineBatchFixture(t);
  f.state.channels = Array.from({ length: 100 }, (_, index) => index + 1);
  f.state.keys = Array.from({ length: 100 }, (_, index) => index + 9);
  await f.rt.channelOnboarding.sync(); f.state.requests.length = 0;
  const input = f.request(f.state.channels.map((id) => [id]), f.state.keys), before = structuredClone(f.store.data);
  const probe = await f.rt.channelOnboarding.probeBatch(input);
  assert.equal(probe.groups.length, 100); assert.ok(probe.groups.every((group) => group.status === "ready"));
  const requests = (host, path) => f.state.requests.filter((item) => item.host === host && item.path === path).length;
  assert.equal(requests("up.test", "/api/token/"), 2, "initial selection and requested-zone observations are bounded per operation");
  assert.equal(requests("own.test", "/api/channel/"), 1); assert.equal(requests("own.test", "/api/user/self"), 1);
  assert.deepEqual(f.store.data, before); assert.equal(f.state.ruleWrites, 0);
  f.state.keyNames[9] = "Changed Key"; f.state.requests.length = 0;
  const result = await f.rt.channelOnboarding.connectBatch({ ...input, previewId: probe.previewId });
  assert.equal(result.groups.find((group) => group.canonicalKey === probe.groups[0].basis.canonicalKey).complete, false);
  assert.ok(requests("up.test", "/api/token/") > 0, "confirmation must not reuse the earlier operation's Key catalogue");
});

test("F08 public repeated selections reuse same-version setup observations without writes", async (t) => {
  const f = await genuineBatchFixture(t);
  f.state.channels = Array.from({ length: 100 }, (_, index) => index + 1);
  f.state.keys = Array.from({ length: 100 }, (_, index) => index + 9);
  await f.rt.channelOnboarding.sync(); f.state.requests.length = 0;
  const input = f.request(f.state.channels.map((id) => [id]), f.state.keys), before = structuredClone(f.store.data);
  input.selections = input.groups.map((group, index) => {
    group.selectionId = `account-${index}`;
    return { ...input.selections[0], selectionId: group.selectionId };
  });
  const response = await handleChannelOnboardingRequest(new Request("http://fixture/api/channel-onboarding/batch/probe", {
    method: "POST", body: JSON.stringify(input) }), f.rt, "probeBatch");
  const result = await response.json();
  assert.equal(response.status, 200); assert.equal(result.groups.length, 100);
  assert.ok(result.groups.every((group) => group.status === "ready"));
  assert.equal(f.state.requests.length, 11);
  assert.equal(f.state.requests.filter((item) => item.host === "up.test" && item.path === "/api/token/").length, 2);
  assert.deepEqual(f.store.data, before); assert.equal(f.state.ruleWrites, 0); assert.equal(f.state.links.length, 0);
});

test("F08 different saved authorizations retain separate setup and requested-zone observations", async (t) => {
  const f = await genuineBatchFixture(t), other = await f.store.add({ type: "newapi", baseUrl: "https://up.test",
    accessToken: "different-pat", userId: "42" });
  const input = f.request([[1], [2]], [9, 10]);
  input.selections.push({ selectionId: "other", stationId: other.id, monitor: true }); input.groups[1].selectionId = "other";
  const before = structuredClone(f.store.data); f.state.requests.length = 0;
  const response = await handleChannelOnboardingRequest(new Request("http://fixture/api/channel-onboarding/batch/probe", {
    method: "POST", body: JSON.stringify(input) }), f.rt, "probeBatch");
  const result = await response.json();
  assert.equal(response.status, 200); assert.ok(result.groups.every((group) => group.status === "ready"));
  for (const accessToken of [f.supplier.accessToken, other.accessToken]) {
    assert.equal(f.state.requests.filter((item) => item.path === "/api/token/" && item.authorization === `Bearer ${accessToken}`).length, 2);
  }
  assert.deepEqual(f.store.data, before); assert.equal(f.state.ruleWrites, 0); assert.equal(f.state.links.length, 0);
});

test("F08 shared setup facts do not bypass each selection's monitoring purpose", async (t) => {
  const f = await genuineBatchFixture(t); await f.store.update(f.supplier.id, { monitorEnabled: false });
  const input = f.request([[1], [2]], [9, 10]); input.selections[0].monitor = false;
  input.selections.push({ ...input.selections[0], selectionId: "monitor", monitor: true }); input.groups[1].selectionId = "monitor";
  const before = structuredClone(f.store.data); f.state.requests.length = 0;
  const response = await handleChannelOnboardingRequest(new Request("http://fixture/api/channel-onboarding/batch/probe", {
    method: "POST", body: JSON.stringify(input) }), f.rt, "probeBatch");
  const result = await response.json();
  assert.equal(response.status, 200); assert.deepEqual(result.groups.map((group) => group.status), ["ready", "unavailable"]);
  assert.equal(f.state.requests.filter((item) => item.host === "up.test" && item.path === "/api/token/").length, 2);
  assert.deepEqual(f.store.data, before); assert.equal(f.state.ruleWrites, 0); assert.equal(f.state.links.length, 0);
});

test("F08 equivalent new authorizations keep each selection's display, purpose and cost settings", async (t) => {
  const f = await genuineBatchFixture(t); await f.store.remove(f.supplier.id);
  const connection = { type: "newapi", baseUrl: "https://up.test", accessToken: "new-pat", userId: "42" };
  const input = f.request([[1], [2]], [9, 10]);
  input.selections = [
    { selectionId: "billing", monitor: false, newStation: { ...connection, name: "Billing authorization", cnyPerUsd: 5, lowBalanceUsd: 12, noRenewal: true } },
    { selectionId: "monitor", monitor: true, newStation: { ...connection, name: "Monitor A", cnyPerUsd: 8, lowBalanceUsd: 99, noRenewal: false } },
  ];
  input.groups[0].selectionId = "billing"; input.groups[1].selectionId = "monitor"; input.groups[1].reconciliation = null;
  const before = structuredClone(f.store.data), response = await handleChannelOnboardingRequest(new Request("http://fixture/api/channel-onboarding/batch/probe", {
    method: "POST", body: JSON.stringify(input) }), f.rt, "probeBatch");
  const preview = await response.json();
  assert.equal(response.status, 200); assert.deepEqual(f.store.data, before);
  const monitorPreview = preview.selections.find((selection) => selection.selectionId === "monitor").station;
  assert.equal(monitorPreview.name, "Monitor A"); assert.equal(monitorPreview.cnyPerUsd, 8);
  assert.equal(monitorPreview.includeInProfit, true); assert.notEqual(monitorPreview.monitorEnabled, false);
  const result = await f.rt.channelOnboarding.connectBatch({ ...input, previewId: preview.previewId });
  const group = result.groups.find((value) => value.requestedGroupIds.includes("group-2")); assert.equal(group.complete, true);
  const station = f.store.get(group.monitor.stationIds[0]);
  assert.equal(station.name, "Monitor A"); assert.equal(station.monitorEnabled, true);
  assert.equal(station.cnyPerUsd, 8); assert.equal(station.lowBalanceUsd, 99);
  assert.equal(station.noRenewal, false); assert.equal(station.includeInProfit, true);
});

test("1b接入确认后，新建的核算关联一起交给对账模块观测一次", async (t) => {
  const f = await genuineBatchFixture(t), input = f.request([[1], [2]], [9, 10]), observed = [];
  f.rt.reconciliation.observeSoon = (ruleIds) => { observed.push([...ruleIds]); return null; };
  const preview = await f.rt.channelOnboarding.probeBatch(input);
  assert.deepEqual(observed, [], "预览不观测");
  const result = await f.rt.channelOnboarding.connectBatch({ ...input, previewId: preview.previewId });
  assert.equal(result.complete, true);
  const ruleIds = result.groups.map((group) => group.saved.ruleId);
  assert.equal(new Set(ruleIds).size, 2);
  assert.deepEqual(observed, [ruleIds], "整批只观测一次");
});

test("F07 directory reads reevaluate rule source after missing channels, restored catalogue and expiry", async (t) => {
  const f = await genuineBatchFixture(t), input = f.request([[1]]), preview = await f.rt.channelOnboarding.probeBatch(input);
  assert.equal((await f.rt.channelOnboarding.connectBatch({ ...input, previewId: preview.previewId })).complete, true);
  const check = async (expected) => {
    for (const method of ["list", "listAccounts"]) {
      const result = await f.rt.channelOnboarding[method]();
      assert.equal(result.channels.find((channel) => channel.id === 1).reconciliation.status, expected);
    }
  };
  await check("configured"); f.state.channels = f.state.channels.filter((id) => id !== 1);
  await f.rt.channelOnboarding.sync(); await check("review_required");
  f.state.channels.unshift(1); await f.rt.channelOnboarding.sync(); await check("configured");
  f.state.now += CATALOGUE_STALE_MS + 1; await check("review_required");
  await f.rt.channelOnboarding.sync(); await check("configured");
  assert.equal(f.state.ruleWrites, 1, "source observations do not rewrite financial scope");
});

test("渠道绑定：不再问「这把 Key 还给别处用吗？」，答什么都不影响，也不列「去回答」", async (t) => {
  const f = await genuineBatchFixture(t), input = f.request([[1]]), preview = await f.rt.channelOnboarding.probeBatch(input);
  assert.equal((await f.rt.channelOnboarding.connectBatch({ ...input, previewId: preview.previewId })).complete, true);
  const status = async () => {
    const results = await Promise.all(["list", "listAccounts"].map((method) => f.rt.channelOnboarding[method]()));
    return results.map((result) => result.channels.find((channel) => channel.id === 1).reconciliation.status);
  };
  const actions = async () => (await f.rt.channelOnboarding.listAccounts()).actions.map((action) => action.kind);
  assert.deepEqual(await status(), ["configured", "configured"]);
  const [rule] = f.state.rules;
  const binding = typeof rule.source_binding === "string" ? JSON.parse(rule.source_binding) : rule.source_binding;
  for (const answer of ["unknown", "other_use"]) {
    Object.assign(rule, { cost_coverage: "unknown", source_binding: JSON.stringify({ ...binding,
      coverageDeclaration: { answer, otherUse: answer === "other_use" ? "external" : null, uncoveredOwnChannelIds: [] } }) });
    // 新口径：不再问「这把 Key 还给别处用吗」，没回答也照常已绑定、不出「去回答」
    assert.deepEqual(await status(), ["configured", "configured"], answer);
    assert.ok(!(await actions()).includes("confirm_coverage"), answer);
    assert.ok(!(await actions()).includes("review_source"), answer);
  }
  const association = async () => (await f.rt.channelOnboarding.listAccounts()).accounts.flatMap((account) => account.keys)
    .flatMap((key) => key.associations).find((item) => item.ruleId === rule.id);
  assert.equal((await association()).needsCoverageAnswer, false, "上游账单那一条也不要求回答");
  // 旧规则（legacy-v3）不要求回答，和每日利润那一行一样：照旧「已绑定」，也不列「去回答」
  const policy = rule.billing_policy;
  rule.billing_policy = "legacy-v3";
  assert.deepEqual(await status(), ["configured", "configured"]);
  assert.ok(!(await actions()).includes("confirm_coverage"));
  assert.equal((await association()).needsCoverageAnswer, false);
  rule.billing_policy = policy;
  // 固定成本的上游：成本记 0，答什么都不影响利润，照旧是「已绑定」，也不要人去回答
  const supplier = f.rt.store.get(rule.upstream_station_id);
  supplier.fixedPurchases = [{ amount: 30, days: 30 }];
  assert.deepEqual(await status(), ["configured", "configured"]);
  assert.ok(!(await actions()).includes("confirm_coverage"));
});

test("3b 当前有效的监控关联：渠道不在目录、改过上游地址或监控站点停用、归档时不再返回，给出的是副本", async (t) => {
  const f = await genuineBatchFixture(t), input = f.request([[1]]), preview = await f.rt.channelOnboarding.probeBatch(input);
  const result = await f.rt.channelOnboarding.connectBatch({ ...input, previewId: preview.previewId });
  const stationIds = result.groups[0].saved.stationIds;
  assert.ok(stationIds.length > 0);
  const current = () => f.rt.channelOnboarding.getMonitorLinks().map((link) => [link.ownStationId, link.channelId, link.stationId]);
  const expected = stationIds.map((stationId) => [input.ownStationId, 1, stationId]);
  assert.deepEqual(current(), expected);
  f.rt.channelOnboarding.getMonitorLinks()[0].stationId = "changed";
  assert.deepEqual(current(), expected, "改返回值不影响模块里的关联");
  f.state.channels = f.state.channels.filter((id) => id !== 1);
  await f.rt.channelOnboarding.sync(); assert.deepEqual(current(), [], "渠道不在目录里");
  f.state.channels.unshift(1); await f.rt.channelOnboarding.sync(); assert.deepEqual(current(), expected);
  f.state.channelBaseUrls[1] = "https://moved.test";
  await f.rt.channelOnboarding.sync(); assert.deepEqual(current(), [], "渠道改过上游地址，关联待复核");
  delete f.state.channelBaseUrls[1]; await f.rt.channelOnboarding.sync(); assert.deepEqual(current(), expected);
  const station = f.rt.store.get(stationIds[0]), monitorEnabled = station.monitorEnabled;
  station.monitorEnabled = false; assert.deepEqual(current(), expected.slice(1), "监控站点停用");
  station.monitorEnabled = monitorEnabled;
  station.archivedAt = f.state.now; assert.deepEqual(current(), expected.slice(1), "监控站点已归档");
  delete station.archivedAt; assert.deepEqual(current(), expected);
});

test("F08 shared Sub2API metadata cannot inherit another selected Key's positive capability", async (t) => {
  const f = await genuineBatchFixture(t), fetchNewApi = globalThis.fetch, stats = [];
  await f.store.update(f.supplier.id, { type: "sub2api", accessToken: "sub2-A", userId: "" });
  t.mock.method(globalThis, "fetch", async (input, options) => {
    const url = new URL(input);
    if (!url.pathname.startsWith("/api/v1/")) return fetchNewApi(input, options);
    if (url.pathname.startsWith("/api/v1/keys/")) return Response.json({ code: 404, data: {} }, { status: 404 });
    if (url.pathname === "/api/v1/usage/stats") {
      stats.push(Object.fromEntries(url.searchParams));
      if (url.searchParams.get("api_key_id") === "9") return Response.json({ code: 403, data: {} }, { status: 403 });
    }
    const data = url.pathname === "/api/v1/auth/me" ? { id: 42 }
      : url.pathname === "/api/v1/keys" ? { total: 2, items: [9, 10].map((id) => ({ id, user_id: 42, name: `Key ${id}`, status: "active", group_id: 1 })) }
        : { total_actual_cost: url.searchParams.get("api_key_id") !== "10" || url.searchParams.get("start_date") > "2026-10-09" ? 0 : 2 };
    return Response.json({ code: 0, data });
  });
  // Exercise the selected-Key fallback with a directory observation whose deployment proof is still unverified.
  f.rt.channelOnboarding = f.rt.onboardingSource = await createChannelOnboardingModule(f.rt, { repository: f.repository,
    queryMetadata: async (connection, options) => ({ ...await queryReconciliationMetadata(connection, options),
      capability: { state: "unverified", currency: "USD", window: "natural-day", reason: "DEPLOYMENT_NOT_VERIFIED" } }), refresh: async () => {},
  }).load();
  const probe = await f.rt.channelOnboarding.probeBatch(f.request([[1], [2]], [10, 9]));
  assert.equal(probe.groups[0].status, "ready"); assert.equal(probe.groups[1].status, "unverified");
  assert.ok(stats.some((query) => query.api_key_id === "10")); assert.ok(stats.some((query) => query.api_key_id === "9"));
  assert.equal(f.state.ruleWrites, 0); assert.equal(f.state.links.length, 0);
});

test("F08 shared own observation still rejects a purpose change while its request is pending", async (t) => {
  const f = await genuineBatchFixture(t);
  f.state.requestHook = async (url) => {
    if (url.host === "own.test" && url.pathname === "/api/channel/") {
      f.state.requestHook = null; await f.store.update(f.own.id, { monitorEnabled: false });
    }
  };
  const probe = await f.rt.channelOnboarding.probeBatch(f.request([[1], [2]], [9, 10]));
  assert.ok(probe.groups.every((group) => group.status === "unavailable"));
  assert.equal(f.state.ruleWrites, 0); assert.equal(f.state.links.length, 0);
});

for (const timezone of ["Asia/Shanghai", "UTC", "Asia/Singapore"]) {
  test(`F03 genuine ${timezone} create confirm original/new preview retries and existing-rule append share actual zone evidence`, async (t) => {
    const f = await genuineBatchFixture(t), input = f.request([[1]]), seen = [];
    input.groups[0].reconciliation.timezone = timezone;
    const previewKeyScope = f.rt.reconciliation.previewKeyScope;
    t.mock.method(f.rt.reconciliation, "previewKeyScope", async (value, options) => {
      seen.push({ requested: value.timezone, actual: options.authorization.metadata.billingTimezone.timezone });
      return previewKeyScope(value, options);
    });
    const probe = await f.rt.channelOnboarding.probeBatch(input); assert.equal(probe.groups[0].status, "ready");
    assert.equal(f.state.ruleWrites, 0); assert.equal(f.state.links.length, 0);
    const confirmation = { ...input, previewId: probe.previewId }, result = await f.rt.channelOnboarding.connectBatch(confirmation);
    assert.equal(result.complete, true); assert.equal(f.state.created, 1);
    const saved = result.groups[0].saved, id = saved.ruleId;
    assert.equal((await f.rt.reconciliation.listRules()).find((rule) => rule.id === id).timezone, timezone);
    const samePreview = await f.rt.channelOnboarding.connectBatch(confirmation);
    assert.equal(samePreview.complete, true); assert.deepEqual(samePreview.groups[0].saved, saved);
    const fresh = await f.rt.channelOnboarding.probeBatch(input);
    const newPreview = await f.rt.channelOnboarding.connectBatch({ ...input, previewId: fresh.previewId });
    assert.equal(newPreview.complete, true); assert.equal(newPreview.groups[0].saved.billingEffectiveFromMs, saved.billingEffectiveFromMs);
    assert.equal(f.state.ruleWrites, 1);
    const append = f.request([[2]]); append.groups[0].reconciliation.timezone = timezone;
    const appendedProbe = await f.rt.channelOnboarding.probeBatch(append);
    assert.deepEqual(appendedProbe.groups[0].basis.proposedChannelIds, [1, 2]);
    const appended = await f.rt.channelOnboarding.connectBatch({ ...append, previewId: appendedProbe.previewId });
    assert.equal(appended.complete, true); assert.equal(appended.groups[0].saved.ruleId, id);
    const rule = (await f.rt.reconciliation.listRules()).find((rule) => rule.id === id); assert.deepEqual(rule.channels.map((channel) => channel.channelId), [1, 2]);
    assert.equal(rule.scopeVersion, saved.scopeVersion + 1); assert.equal(f.state.created, 1); assert.equal(f.state.ruleWrites, 2);
    assert.ok(seen.length > 1); assert.ok(seen.every((value) => value.requested === timezone && value.actual === timezone));
    const inferred = f.request([[3]]), inferredProbe = await f.rt.channelOnboarding.probeBatch(inferred);
    assert.equal(inferredProbe.groups[0].basis.timezone, timezone);
    assert.equal((await f.rt.channelOnboarding.connectBatch({ ...inferred, previewId: inferredProbe.previewId })).complete, true);
  });
}

test("F03 genuine UTC original preview survives transient link failure and retries once, taking effect at the retry's save moment", async (t) => {
  const f = await genuineBatchFixture(t), input = f.request([[1]]); input.groups[0].reconciliation.timezone = "UTC";
  const probe = await f.rt.channelOnboarding.probeBatch(input), confirmation = { ...input, previewId: probe.previewId };
  // 新规则的生效时刻是确认那一刻，预览阶段无从得知。
  assert.equal(probe.groups[0].preview.scopeChanged, true);
  assert.equal(probe.groups[0].preview.billingEffectiveFromMs, null); assert.equal(probe.groups[0].preview.firstQueryableAtMs, null);
  f.state.failLinks = true;
  const partial = await f.rt.channelOnboarding.connectBatch(confirmation); assert.equal(partial.complete, false); assert.equal(f.state.ruleWrites, 0);
  f.state.failLinks = false; f.state.now += 60000;
  const result = await f.rt.channelOnboarding.connectBatch(confirmation); assert.equal(result.complete, true); assert.equal(f.state.created, 1);
  assert.equal(result.groups[0].saved.scopeVersion, 1); assert.equal(result.groups[0].saved.billingEffectiveFromMs, f.state.now);
  assert.equal(f.state.links.length, 1); assert.equal(f.store.data.stations.length, 2);
});

test("F03 genuine one selection with three Key groups preserves each requested canonical timezone", async (t) => {
  const f = await genuineBatchFixture(t); f.state.keys.push(11);
  const zones = ["Asia/Shanghai", "UTC", "Asia/Singapore"], input = f.request([[1], [2], [3]], [9, 10, 11]);
  input.groups.forEach((group, index) => { group.reconciliation.timezone = zones[index]; });
  const probe = await f.rt.channelOnboarding.probeBatch(input); assert.deepEqual(probe.groups.map((group) => group.status), ["ready", "ready", "ready"]);
  const result = await f.rt.channelOnboarding.connectBatch({ ...input, previewId: probe.previewId });
  assert.equal(result.complete, true); assert.equal(f.state.created, 3); assert.equal(f.state.links.length, 3);
  const rules = await f.rt.reconciliation.listRules(); assert.deepEqual(rules.map((rule) => rule.timezone).sort(), [...zones].sort());
  const retry = await f.rt.channelOnboarding.connectBatch({ ...input, previewId: probe.previewId });
  assert.equal(retry.complete, true); assert.equal(f.state.created, 3); assert.equal(f.state.ruleWrites, 3);
});

test("F03 genuine Sub2API verifies actual Key/date controls independently in each requested zone", async (t) => {
  const f = await genuineBatchFixture(t), fetchNewApi = globalThis.fetch, stats = [], seen = [];
  await f.store.update(f.supplier.id, { type: "sub2api", accessToken: "f03-sub2-zone-pat", userId: "" });
  t.mock.method(globalThis, "fetch", async (input, options) => {
    const url = new URL(input);
    if (!url.pathname.startsWith("/api/v1/")) return fetchNewApi(input, options);
    assert.equal(url.host, "up.test");
    if (url.pathname.startsWith("/api/v1/keys/")) return Response.json({ code: 404, data: {} }, { status: 404 });
    const data = url.pathname === "/api/v1/auth/me" ? { id: 42 }
      : url.pathname === "/api/v1/keys" ? { total: 3, items: [9, 10, 11].map((id) => ({ id, user_id: 42, name: `Key ${id}`, status: "active", group_id: 1 })) }
        : { total_actual_cost: url.searchParams.get("api_key_id") === String(Number.MAX_SAFE_INTEGER)
          || url.searchParams.get("start_date") > "2026-10-09" || url.searchParams.get("timezone") === "America/New_York" ? 0 : 2 };
    if (url.pathname === "/api/v1/usage/stats") stats.push(Object.fromEntries(url.searchParams));
    return Response.json({ code: 0, data });
  });
  const previewKeyScope = f.rt.reconciliation.previewKeyScope;
  t.mock.method(f.rt.reconciliation, "previewKeyScope", async (value, options) => {
    seen.push(structuredClone(options.authorization.metadata)); return previewKeyScope(value, options);
  });
  const input = f.request([[1], [2]], [9, 10]), zones = ["UTC", "Asia/Singapore"];
  input.groups.forEach((group, index) => { group.reconciliation.timezone = zones[index]; });
  const probe = await f.rt.channelOnboarding.probeBatch(input); assert.deepEqual(probe.groups.map((group) => group.status), ["ready", "ready"]);
  for (const timezone of zones) {
    const metadata = seen.find((item) => item.billingTimezone.timezone === timezone);
    assert.equal(metadata.capability.state, "supported"); assert.deepEqual(metadata.billingTimezone, { state: "verified", timezone });
    assert.ok(stats.some((item) => item.timezone === timezone && item.api_key_id === String(Number.MAX_SAFE_INTEGER)));
    assert.ok(stats.some((item) => item.timezone === timezone && item.start_date > "2026-10-09"));
  }
  assert.equal((await f.rt.channelOnboarding.connectBatch({ ...input, previewId: probe.previewId })).complete, true);
  // 还没绑过的 Key 11 按纽约：纽约这边账单全是 0，核验不了
  const zero = f.request([[3]], [11]); zero.groups[0].reconciliation.timezone = "America/New_York";
  const unverified = await f.rt.channelOnboarding.probeBatch(zero);
  assert.equal(unverified.groups[0].status, "unverified"); assert.equal(f.state.created, 2);
  // 已经按 UTC 绑好的 Key 9 换成纽约：C1 起绑定建好以后时区不能改
  const moved = f.request([[3]], [9]); moved.groups[0].reconciliation.timezone = "America/New_York";
  const immutable = await f.rt.channelOnboarding.probeBatch(moved);
  assert.deepEqual([immutable.groups[0].status, immutable.groups[0].code], ["unavailable", "TIMEZONE_IMMUTABLE"]); assert.equal(f.state.created, 2);
});

test("F03 新建 Sub2API 账号在向导里核验的能力，确认保存时按同一身份读到，不会误报预览已变化", async (t) => {
  const f = await genuineBatchFixture(t), fetchNewApi = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input, options) => {
    const url = new URL(input);
    if (!url.pathname.startsWith("/api/v1/")) return fetchNewApi(input, options);
    if (url.pathname.startsWith("/api/v1/keys/")) return Response.json({ code: 404, data: {} }, { status: 404 });
    const data = url.pathname === "/api/v1/auth/me" ? { id: 42 }
      : url.pathname === "/api/v1/keys" ? { total: 1, items: [{ id: 9, user_id: 42, name: "Key 9", status: "active", group_id: 1 }] }
        : { total_actual_cost: url.searchParams.get("api_key_id") === String(Number.MAX_SAFE_INTEGER) || url.searchParams.get("start_date") > "2026-10-09" ? 0 : 2 };
    return Response.json({ code: 0, data });
  });
  const input = f.request([[1]], [9]);
  input.selections = [{ selectionId: "account", monitor: true, newStation: { type: "sub2api", baseUrl: "https://up.test", accessToken: "brand-new-pat" } }];
  const probe = await f.rt.channelOnboarding.probeBatch(input);
  assert.equal(probe.groups[0].status, "ready");
  const result = await f.rt.channelOnboarding.connectBatch({ ...input, previewId: probe.previewId });
  assert.equal(result.complete, true, JSON.stringify(result.groups?.map((group) => group.code)));
  const station = f.store.list({ includeUnmonitored: true }).find((item) => item.type === "sub2api");
  assert.equal(station.authVersion, 1); assert.equal(f.state.created, 1);
  const metadata = await f.rt.reconciliation.getUpstreamKeys(station.id, { timezone: "Asia/Shanghai" });
  assert.equal(metadata.capability.state, "supported");
});

test("F03 per-group metadata failure independently redacts own upstream and generated temporary credentials", async () => {
  const f = await onboardingFixture(), queryMetadata = f.dependencies.queryMetadata;
  f.dependencies.queryMetadata = async (connection, options) => {
    if (!options?.timezone) return queryMetadata(connection);
    connection.s2Tokens = { accessToken: "generated-zone-access", refreshToken: "generated-zone-refresh" };
    throw new Error(`supplier-secret own-secret temporary-jwt generated-zone-access generated-zone-refresh denied`);
  };
  await f.restart(); const single = f.request(), before = structuredClone(f.rt.store.data);
  const probe = await f.module.probeBatch({ requestId: "4a102bfe-f680-4ad8-92ac-26e732b07c9b", ownStationId: f.own.id,
    selections: [{ selectionId: "account", newStation: single.newStation, monitor: true }],
    groups: [{ groupId: "group", selectionId: "account", channels: [{ channelId: single.channelId, channelRevision: single.channelRevision }],
      reconciliation: { tokenId: 8, timezone: "UTC", coverageDeclaration: { answer: "none" } } }] });
  assert.equal(probe.groups[0].status, "unavailable");
  assert.doesNotMatch(JSON.stringify(probe), /supplier-secret|own-secret|temporary-jwt|generated-zone-access|generated-zone-refresh/);
  assert.deepEqual(f.rt.store.data, before); assert.equal(f.state.links.length, 0); assert.equal(f.state.rules.length, 0);
});

for (const change of ["key", "identity", "authorization", "purpose", "source", "timezone"]) {
  test(`F03 genuine UTC still rejects a real ${change} change before any onboarding write`, async (t) => {
    const f = await genuineBatchFixture(t), input = f.request([[1]]); input.groups[0].reconciliation.timezone = "UTC";
    const probe = await f.rt.channelOnboarding.probeBatch(input);
    if (change === "key") f.state.keyNames[9] = "Changed Key";
    if (change === "identity") f.state.upstreamAccountId = 43;
    if (change === "authorization") await f.store.update(f.supplier.id, { accessToken: "changed-pat" });
    if (change === "purpose") await f.store.update(f.supplier.id, { includeInProfit: false, monitorEnabled: false });
    if (change === "source") await f.store.update(f.own.id, { accessToken: "changed-admin" });
    if (change === "timezone") input.groups[0].reconciliation.timezone = "Asia/Singapore";
    const before = structuredClone(f.store.data), result = await f.rt.channelOnboarding.connectBatch({ ...input, previewId: probe.previewId });
    assert.equal(result.complete, false); assert.equal(f.state.ruleWrites, 0); assert.equal(f.state.links.length, 0);
    assert.deepEqual(f.store.data, before);
  });
}

async function ruleEditRoutes() {
  const { registerHooks } = await import("node:module");
  const hooks = registerHooks({ load(url, context, next) {
    if (url.endsWith("/lib/api.js")) return { format: "module", shortCircuit: true,
      source: "export const withAuth = handler => handler; export const json = (value, status=200) => Response.json(value, {status});" };
    return next(url, context);
  } });
  try {
    const { POST } = await import("../app/api/reconciliation/rules/[id]/preview/route.js");
    const { PUT } = await import("../app/api/reconciliation/rules/[id]/route.js");
    const { POST: confirmIdentity } = await import("../app/api/channel-onboarding/resources/[stationId]/identity/route.js");
    return { POST, PUT, confirmIdentity };
  } finally { hooks.deregister(); }
}

test("genuine HTTP batch既有账号五渠道零凭据只建一个Key scope，probe无写，重启恢复不依赖返回ID", async (t) => {
  const f = await genuineBatchFixture(t), input = f.request([[1], [2], [3], [4], [5]]);
  const before = structuredClone(f.store.data);
  const req = (body) => new Request("http://local/api/channel-onboarding/batch", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const probe = await (await handleChannelOnboardingRequest(req(input), f.rt, "probeBatch")).json();
  assert.equal(probe.groups.length, 1); assert.deepEqual(probe.groups[0].requestedGroupIds, ["group-1", "group-2", "group-3", "group-4", "group-5"]);
  assert.deepEqual(probe.groups[0].basis.proposedChannelIds, [1, 2, 3, 4, 5]); assert.equal(probe.groups[0].status, "ready");
  assert.deepEqual(f.store.data, before); assert.equal(f.state.ruleWrites, 0); assert.deepEqual(f.state.links, []);
  const response = await handleChannelOnboardingRequest(req({ ...input, previewId: probe.previewId }), f.rt, "connectBatch");
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.complete, true, JSON.stringify(result)); assert.equal(result.groups.length, 1);
  assert.equal(f.state.created, 1); assert.equal(f.state.ruleWrites, 1); assert.equal(f.store.list().length, 2);
  assert.equal(result.groups[0].saved.scopeVersion, 1); assert.equal(result.groups[0].channels.length, 5); assert.equal(f.state.links.length, 5);
  const saved = result.groups[0].saved;
  f.state.now += 24 * 3600000;
  await f.restart(); await f.rt.channelOnboarding.sync();
  const recovered = await (await handleChannelOnboardingRequest(req(probe.retryInput), f.rt, "recoverBatch")).json();
  assert.equal(recovered.complete, true, JSON.stringify(recovered)); assert.equal(recovered.groups[0].saved.ruleId, saved.ruleId);
  assert.equal(recovered.groups[0].saved.billingEffectiveFromMs, saved.billingEffectiveFromMs); assert.equal(f.state.ruleWrites, 1);
  const repeated = await f.rt.channelOnboarding.connectBatch({ ...input, previewId: probe.previewId });
  assert.equal(repeated.complete, true); assert.equal(f.state.ruleWrites, 1); assert.equal(f.store.list().length, 2);
  assert.doesNotMatch(JSON.stringify([probe, result, recovered]), /"(?:accessToken|apiKey|password|s2Tokens|onboardingOrigin)"/);
});

test("genuine batch多个新选择同实际账号同Key合并只保存一个资源和一个scope", async (t) => {
  const f = await genuineBatchFixture(t);
  await f.store.archive(f.supplier.id);
  const input = f.request([[1], [2], [3], [4], [5]]);
  input.selections = input.groups.map((group, index) => ({ selectionId: `new-${index}`, monitor: true,
    newStation: { type: "newapi", baseUrl: "https://up.test", accessToken: "new-pat" } }));
  input.groups.forEach((group, index) => { group.selectionId = `new-${index}`; });
  const probe = await f.rt.channelOnboarding.probeBatch(input);
  assert.equal(probe.groups.length, 1);
  const result = await f.rt.channelOnboarding.connectBatch({ ...input, previewId: probe.previewId });
  assert.equal(result.complete, true, JSON.stringify(result));
  assert.equal(f.store.list().length, 2); assert.equal(result.groups[0].saved.stationIds.length, 1);
  assert.equal(f.state.ruleWrites, 1); assert.equal(f.state.links.length, 5);
  assert.equal((await f.rt.channelOnboarding.recoverBatch(probe.retryInput)).complete, true);
});

test("genuine batch一次追加完整existing加new union，scope只推进一次，重复确认保留日期", async (t) => {
  const f = await genuineBatchFixture(t), initial = f.request([[1, 2, 3]]);
  const firstProbe = await f.rt.channelOnboarding.probeBatch(initial);
  const first = await f.rt.channelOnboarding.connectBatch({ ...initial, previewId: firstProbe.previewId });
  const input = f.request([[4], [5], [6], [7], [8]]), probe = await f.rt.channelOnboarding.probeBatch(input);
  assert.deepEqual(probe.groups[0].basis.existingChannelIds, [1, 2, 3]);
  assert.deepEqual(probe.groups[0].basis.proposedChannelIds, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(f.state.ruleWrites, 1);
  const result = await f.rt.channelOnboarding.connectBatch({ ...input, previewId: probe.previewId });
  assert.equal(result.complete, true, JSON.stringify(result));
  assert.equal(result.groups[0].saved.ruleId, first.groups[0].saved.ruleId);
  assert.equal(result.groups[0].saved.scopeVersion, 2); assert.equal(f.state.ruleWrites, 2);
  assert.equal(f.state.members.length, 8);
  f.state.now += 24 * 3600000; await f.rt.channelOnboarding.sync();
  const repeat = await f.rt.channelOnboarding.connectBatch({ ...input, previewId: probe.previewId });
  assert.equal(repeat.complete, true); assert.equal(f.state.ruleWrites, 2);
  assert.equal(repeat.groups[0].saved.billingEffectiveFromMs, result.groups[0].saved.billingEffectiveFromMs);
});

test("genuine batch两Key部分规则失败保留全部组渠道与savedIDs，restart后只补缺项", async (t) => {
  const f = await genuineBatchFixture(t), input = f.request([[1, 2], [3, 4]], [9, 10]);
  const probe = await f.rt.channelOnboarding.probeBatch(input); f.state.failRuleKey = 10;
  const result = await f.rt.channelOnboarding.connectBatch({ ...input, previewId: probe.previewId });
  assert.equal(result.complete, false); assert.equal(result.groups.length, 2);
  assert.equal(result.groups[0].complete, true); assert.equal(result.groups[1].complete, false);
  assert.deepEqual(result.groups.map((group) => group.channels.map((channel) => channel.channelId)), [[1, 2], [3, 4]]);
  assert.deepEqual(result.groups[1].saved.stationIds, [f.supplier.id]); assert.equal(result.groups[1].monitor.status, "linked");
  const first = result.groups[0].saved;
  await f.restart(); f.state.failRuleKey = null;
  const recovered = await f.rt.channelOnboarding.recoverBatch(probe.retryInput);
  assert.equal(recovered.groups[0].complete, true); assert.equal(recovered.groups[1].complete, false);
  const fresh = await f.rt.channelOnboarding.probeBatch(input);
  const done = await f.rt.channelOnboarding.connectBatch({ ...input, previewId: fresh.previewId });
  assert.equal(done.complete, true, JSON.stringify(done)); assert.equal(f.state.ruleWrites, 2);
  assert.equal(done.groups[0].saved.scopeVersion, first.scopeVersion);
  assert.equal(done.groups[0].saved.billingEffectiveFromMs, first.billingEffectiveFromMs);
  assert.equal(f.store.list().length, 2); assert.equal(f.state.links.length, 4);
});

test("genuine public recover既有关系不能证明失败或response-loss后的同账号PAT更新", async (t) => {
  const f = await genuineBatchFixture(t), initial = f.request([[1]]);
  const initialProbe = await f.rt.channelOnboarding.probeBatch(initial);
  const first = await f.rt.channelOnboarding.connectBatch({ ...initial, previewId: initialProbe.previewId });
  const input = f.request([[1]]);
  input.selections = [{ selectionId: "account", monitor: true, updateCredentials: true,
    newStation: { type: "newapi", baseUrl: "https://up.test", accessToken: "replacement-pat" } }];
  const probe = await f.rt.channelOnboarding.probeBatch(input);
  assert.equal(probe.retryInput.selections[0].credentialUpdateRequested, true);
  const oldUpdate = f.store.updateLocked.bind(f.store);
  const mocked = t.mock.method(f.store, "updateLocked", async () => { throw new Error("store save failed"); });
  const failed = await f.rt.channelOnboarding.connectBatch({ ...input, previewId: probe.previewId });
  assert.equal(failed.complete, false); assert.deepEqual(failed.groups[0].saved.stationIds, [f.supplier.id]);
  assert.ok(failed.groups[0].remainingActions.includes("repreview")); assert.equal(f.supplier.accessToken, "pat");
  mocked.mock.restore();
  const before = structuredClone(f.store.data);
  const recoveredFailure = await f.rt.channelOnboarding.recoverBatch(probe.retryInput);
  assert.equal(recoveredFailure.complete, false); assert.equal(recoveredFailure.groups[0].code, "CREDENTIAL_UPDATE_UNCONFIRMED");
  assert.equal(recoveredFailure.groups[0].reconciliation.status, "configured");
  assert.deepEqual(f.store.data, before); assert.deepEqual(recoveredFailure.groups[0].saved.stationIds, [f.supplier.id]);
  const completed = await f.rt.channelOnboarding.connectBatch({ ...input, previewId: probe.previewId });
  assert.equal(completed.complete, true, JSON.stringify(completed)); assert.equal(f.supplier.accessToken, "replacement-pat");
  assert.equal(completed.groups[0].saved.scopeVersion, first.groups[0].saved.scopeVersion);
  assert.equal(completed.groups[0].saved.billingEffectiveFromMs, first.groups[0].saved.billingEffectiveFromMs);
  assert.equal((await f.rt.channelOnboarding.connectBatch({ ...input, previewId: probe.previewId })).complete, true);
  await f.restart();
  const req = new Request("http://local/api/channel-onboarding/batch/recover", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(probe.retryInput) });
  const recoveredLostResponse = await (await handleChannelOnboardingRequest(req, f.rt, "recoverBatch")).json();
  assert.equal(recoveredLostResponse.complete, false); assert.equal(recoveredLostResponse.groups[0].code, "CREDENTIAL_UPDATE_UNCONFIRMED");
  assert.equal(recoveredLostResponse.groups[0].saved.ruleId, first.groups[0].saved.ruleId);
  const fresh = await f.rt.channelOnboarding.probeBatch(input);
  assert.equal(fresh.retryInput.selections[0].credentialUpdateRequested, false);
  t.mock.method(f.store, "updateLocked", async (...args) => { assert.fail("identical saved credentials must not be updated again"); return oldUpdate(...args); });
  const confirmed = await f.rt.channelOnboarding.connectBatch({ ...input, previewId: fresh.previewId });
  assert.equal(confirmed.complete, true); assert.equal(f.store.list().length, 2);
  assert.equal(confirmed.groups[0].saved.scopeVersion, first.groups[0].saved.scopeVersion);
  assert.equal(confirmed.groups[0].saved.billingEffectiveFromMs, first.groups[0].saved.billingEffectiveFromMs);
});

for (const mode of ["saved monitor", "new monitor", "pending Key", "verified Key"]) {
  test(`genuine batch ${mode} ignores an unrelated legacy null-Key rule`, async (t) => {
    const f = await genuineBatchFixture(t), seed = f.request([[1]]);
    const original = await f.rt.channelOnboarding.probeBatch(seed);
    assert.equal((await f.rt.channelOnboarding.connectBatch({ ...seed, previewId: original.previewId })).complete, true);
    f.state.rules[0].canonical_key = null;
    const legacyRule = structuredClone(f.state.rules[0]);
    const legacyMembers = structuredClone(f.state.members.filter((member) => member.rule_id === legacyRule.id));
    const input = f.request([[2]], [10]);
    input.requestId = "22222222-2222-4222-8222-222222222222";
    if (mode.endsWith("monitor")) input.groups[0].reconciliation = null;
    if (mode === "pending Key") delete input.groups[0].reconciliation.tokenId;
    if (mode === "new monitor" || mode === "pending Key") {
      input.selections = [{ selectionId: "account", monitor: true, newStation: {
        name: "New monitor", type: "newapi", baseUrl: "https://another.test/", accessToken: "fixture-only" } }];
    }
    const probe = await f.rt.channelOnboarding.probeBatch(input);
    const result = await f.rt.channelOnboarding.connectBatch({ ...input, previewId: probe.previewId });
    assert.equal(result.groups[0].monitor.status, "linked", JSON.stringify(result));
    assert.equal(result.groups[0].saved.stationIds.length, 1);
    if (mode === "pending Key") {
      assert.equal(result.complete, false);
      assert.deepEqual(result.groups[0].remainingActions, ["select_key"]);
    } else assert.equal(result.complete, true, JSON.stringify(result));
    assert.equal(f.state.ruleWrites, mode === "verified Key" ? 2 : 1);
    assert.deepEqual(f.state.rules[0], legacyRule);
    assert.deepEqual(f.state.members.filter((member) => member.rule_id === legacyRule.id), legacyMembers);
    assert.ok(f.state.links.some((link) => link.channelId === 1 && link.stationId === f.supplier.id));
  });
}

test("genuine batch纯监控无财务proof可用，monitor false新账号维持专用用途", async (t) => {
  const f = await genuineBatchFixture(t), monitorInput = f.request([[1]]);
  monitorInput.groups[0].reconciliation = null;
  const monitor = await f.rt.channelOnboarding.connectBatch(monitorInput);
  assert.equal(monitor.complete, true); assert.equal(monitor.groups[0].reconciliation.status, "not_requested");
  assert.equal(f.state.ruleWrites, 0); assert.deepEqual(monitor.groups[0].saved.stationIds, [f.supplier.id]);
  const dedicatedInput = f.request([[2]]);
  dedicatedInput.selections = [{ selectionId: "account", monitor: false,
    newStation: { type: "newapi", baseUrl: "https://billing.test", accessToken: "billing-pat" } }];
  const probe = await f.rt.channelOnboarding.probeBatch(dedicatedInput);
  const result = await f.rt.channelOnboarding.connectBatch({ ...dedicatedInput, previewId: probe.previewId });
  assert.equal(result.complete, true, JSON.stringify(result)); assert.equal(result.groups[0].monitor.status, "not_requested");
  assert.deepEqual(result.groups[0].saved.stationIds, []);
  const station = f.store.get(result.groups[0].saved.authorizationStationId);
  assert.equal(station.monitorEnabled, false); assert.equal(station.includeInProfit, false); assert.equal(station.isOwn, false);
  assert.equal(f.state.links.length, 1); assert.equal(f.state.ruleWrites, 1);
  assert.equal((await f.rt.channelOnboarding.recoverBatch(probe.retryInput)).complete, true);
});

test("genuine batch纯Key监控配新dedicated授权，origin只由server创建且普通改Key使旧recover失效", async (t) => {
  const f = await genuineBatchFixture(t), input = f.request([[1, 2]]);
  input.selections = [{ selectionId: "account", monitor: true,
    newStation: { type: "newapi-key", baseUrl: "https://call.test/v1", apiKey: "key-secret",
      verifiedIdentity: { provider: "newapi", accountId: "forged", baseUrl: "https://call.test" }, onboardingOrigin: { requestId: "forged" } },
    reconciliationAuthorization: { newAuthorization: { type: "newapi", baseUrl: "https://billing.test", accessToken: "billing-pat" } } }];
  const req = (body) => new Request("http://local/api/channel-onboarding/batch", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const probe = await (await handleChannelOnboardingRequest(req(input), f.rt, "probeBatch")).json();
  const result = await (await handleChannelOnboardingRequest(req({ ...input, previewId: probe.previewId, guard: {}, markers: {} }), f.rt, "connectBatch")).json();
  assert.equal(result.complete, true, JSON.stringify(result));
  const primary = f.store.get(result.groups[0].saved.stationIds[0]), dedicated = f.store.get(result.groups[0].saved.authorizationStationId);
  assert.equal(primary.verifiedIdentity, null); assert.equal(primary.onboardingOrigin.accountKey, null);
  assert.equal(primary.onboardingOrigin.requestId, input.requestId); assert.equal(dedicated.monitorEnabled, false);
  assert.equal((await f.rt.channelOnboarding.recoverBatch(probe.retryInput)).complete, true);
  await f.store.update(primary.id, { apiKey: "replacement-key", onboardingOrigin: primary.onboardingOrigin });
  assert.equal(primary.onboardingOrigin, null);
  const recovered = await (await handleChannelOnboardingRequest(req(probe.retryInput), f.rt, "recoverBatch")).json();
  assert.equal(recovered.complete, false); assert.ok(recovered.groups[0].remainingActions.includes("verify_identity"));
  assert.equal(f.store.list({ includeUnmonitored: true }).length, 4);
});

for (const change of ["source", "primary", "additional", "purpose", "dedicated"]) {
  test(`genuine batch ${change}业务版本在取得提交锁前变化，Store/link/rule零写`, async (t) => {
    const f = await genuineBatchFixture(t), input = f.request([[1, 2]]);
    let target = f.supplier;
    if (change === "additional" || change === "dedicated") {
      target = await f.store.add({ type: "newapi", baseUrl: "https://up.test", accessToken: "second-pat",
        monitorEnabled: change !== "dedicated" });
      if (change === "additional") input.selections[0].additionalMonitorStationIds = [target.id];
      else input.selections[0].reconciliationAuthorization = { stationId: target.id };
    }
    const probe = await f.rt.channelOnboarding.probeBatch(input);
    const original = f.store.withStationLocks.bind(f.store);
    let changed = false, expected;
    t.mock.method(f.store, "withStationLocks", async (ids, write) => {
      if (!changed && ids.length > 1 && ids.includes(f.supplier.id)) {
        changed = true;
        await f.store.update(change === "source" ? f.own.id : target.id,
          change === "purpose" ? { monitorEnabled: false } : { accessToken: "changed-pat" });
        expected = structuredClone(f.store.data);
      }
      return original(ids, write);
    });
    const result = await f.rt.channelOnboarding.connectBatch({ ...input, previewId: probe.previewId });
    assert.equal(changed, true); assert.equal(result.complete, false);
    assert.equal(result.groups[0].code, "PREVIEW_BASIS_CHANGED");
    assert.deepEqual(result.groups[0].remainingActions, ["repreview"]);
    assert.deepEqual(f.store.data, expected); assert.deepEqual(f.state.links, []); assert.equal(f.state.ruleWrites, 0);
  });
}

test("genuine batch只改第二组coverage使该组repreview，其余组成功结果仍保留", async (t) => {
  const f = await genuineBatchFixture(t), input = f.request([[1], [2]], [9, 10]);
  const probe = await f.rt.channelOnboarding.probeBatch(input);
  input.groups[1].reconciliation.coverageDeclaration = { answer: "unknown" };
  const result = await f.rt.channelOnboarding.connectBatch({ ...input, previewId: probe.previewId });
  assert.equal(result.complete, false); assert.equal(result.groups[0].complete, true);
  assert.equal(result.groups[1].code, "PREVIEW_BASIS_CHANGED");
  assert.deepEqual(result.groups[1].remainingActions, ["repreview"]);
  assert.deepEqual(result.groups.map((group) => group.channels.map((channel) => channel.channelId)), [[1], [2]]);
  assert.equal(f.state.ruleWrites, 1); assert.equal(f.state.links.length, 1);
});

test("genuine batch新资源ID在link保存期间持锁，后续用途编辑让金融guard拒绝原proof", async (t) => {
  const f = await genuineBatchFixture(t); await f.store.archive(f.supplier.id);
  const input = f.request([[1]]);
  input.selections = [{ selectionId: "account", monitor: true,
    newStation: { type: "newapi", baseUrl: "https://up.test", accessToken: "new-pat" } }];
  const probe = await f.rt.channelOnboarding.probeBatch(input);
  let reached, release, editing, edited = false, stationId;
  const started = new Promise((resolve) => { reached = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  f.state.linkGate = async (values) => {
    stationId = values[0].stationId;
    editing = f.store.update(stationId, { monitorEnabled: false }).then(() => { edited = true; });
    await Promise.resolve(); await Promise.resolve();
    assert.equal(edited, false); assert.equal(f.store.get(stationId).monitorEnabled, true);
    reached(); await gate;
  };
  const pending = f.rt.channelOnboarding.connectBatch({ ...input, previewId: probe.previewId });
  await started; release();
  const result = await pending; await editing;
  assert.equal(result.complete, false, JSON.stringify(result)); assert.equal(result.groups[0].code, "PREVIEW_BASIS_CHANGED", JSON.stringify(result));
  assert.equal(f.state.links.length, 1); assert.equal(f.state.ruleWrites, 0);
  assert.deepEqual(result.groups[0].saved.stationIds, [stationId]); assert.equal(f.store.get(stationId).monitorEnabled, false);
});

test("U08 genuine HTTP原preview在link失败后不重启重试，不递归资源锁且财务与来源队列可继续", async (t) => {
  for (const mode of ["account", "dedicated"]) await t.test(mode, async (child) => {
    const f = await genuineBatchFixture(child); await f.store.archive(f.supplier.id);
    const input = f.request([[1]]), settings = { lowBalanceUsd: 33, cnyPerUsd: 0.8, noRenewal: true, includeInProfit: false,
      costAliases: ["retained-new-alias"] };
    input.selections = [{ selectionId: "account", monitor: true, newStation: mode === "account"
      ? { type: "newapi", baseUrl: "https://up.test", accessToken: "new-account-pat", ...settings }
      : { type: "newapi-key", baseUrl: "https://call.test/v1", apiKey: "new-call-key", ...settings },
      ...(mode === "dedicated" ? { reconciliationAuthorization: { newAuthorization: {
        type: "newapi", baseUrl: "https://up.test", accessToken: "new-dedicated-pat" } } } : {}) }];
    if (mode === "account") input.groups[0].reconciliation = null;
    const http = (operation, body) => handleChannelOnboardingRequest(new Request("http://local/api/channel-onboarding/batch", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }), f.rt, operation);
    const held = new Set(), lockAttempts = [], originalLock = f.store.withStationLocks.bind(f.store);
    child.mock.method(f.store, "withStationLocks", (ids, write) => {
      const requested = [...new Set(ids.filter(Boolean))].sort();
      lockAttempts.push({ requested, overlaps: requested.filter((id) => held.has(id)) });
      return originalLock(ids, async () => {
        requested.forEach((id) => held.add(id));
        try { return await write(); } finally { requested.forEach((id) => held.delete(id)); }
      });
    });
    const bounded = async (pending) => {
      let timer;
      try { return await Promise.race([pending, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`retry/queue exceeded 1000ms: ${JSON.stringify(lockAttempts)}`)), 1000);
      })]); } finally { clearTimeout(timer); }
    };
    const probe = await (await http("probeBatch", input)).json(), confirmation = { ...input, previewId: probe.previewId };
    f.state.failLinks = true;
    const partial = await (await http("connectBatch", confirmation)).json();
    assert.equal(partial.complete, false); assert.equal(partial.groups[0].saved.stationIds.length, 1);
    const savedId = partial.groups[0].saved.stationIds[0], authorizationId = partial.groups[0].saved.authorizationStationId;
    const count = f.store.list({ includeUnmonitored: true, includeArchived: true }).length;
    assert.equal(count, mode === "account" ? 3 : 4); assert.deepEqual(f.state.links, []); assert.equal(f.state.ruleWrites, 0);
    assert.ok(lockAttempts.some((attempt) => attempt.requested.includes(savedId)), "first-published monitor is held for links");
    if (mode === "dedicated") {
      assert.ok(authorizationId); assert.notEqual(authorizationId, savedId);
      assert.ok(lockAttempts.some((attempt) => attempt.requested.includes(authorizationId)), "first-published dedicated authorization is held for links");
    }
    f.state.failLinks = false;
    const response = await bounded(http("connectBatch", confirmation)); assert.equal(response.status, 200);
    const completed = await response.json(); assert.equal(completed.complete, true, JSON.stringify(completed));
    assert.deepEqual(completed.groups[0].saved.stationIds, [savedId]); assert.equal(f.state.links.length, 1);
    assert.equal(f.store.list({ includeUnmonitored: true, includeArchived: true }).length, count);
    assert.equal(f.store.get(savedId).monitorEnabled, true);
    assert.deepEqual(Object.fromEntries(Object.keys(settings).map((key) => [key, f.store.get(savedId)[key]])), settings);
    if (mode === "dedicated") {
      assert.equal(completed.groups[0].saved.authorizationStationId, authorizationId);
      assert.equal(f.store.get(authorizationId).monitorEnabled, false); assert.equal(f.store.get(authorizationId).includeInProfit, false);
      // 新规则预览不含生效时间，确认时才以保存时刻生效。
      assert.equal(probe.groups[0].preview.billingEffectiveFromMs, null);
      assert.equal(completed.groups[0].saved.billingEffectiveFromMs, f.state.now);
    }
    const repeated = await (await bounded(http("connectBatch", confirmation))).json();
    assert.equal(repeated.complete, true); assert.equal(f.state.ruleWrites, mode === "account" ? 0 : 1);
    const selected = { selectionId: "account", stationId: savedId, monitor: true,
      ...(mode === "dedicated" ? { reconciliationAuthorization: { stationId: authorizationId } } : {}) };
    if (mode === "account") {
      const initialBill = f.request([[1]]); initialBill.selections = [selected];
      const initialProbe = await (await http("probeBatch", initialBill)).json();
      assert.equal((await (await bounded(http("connectBatch", { ...initialBill, previewId: initialProbe.previewId }))).json()).complete, true);
    }
    assert.equal(f.state.ruleWrites, 1); assert.equal(f.state.created, 1);
    await bounded(f.rt.channelOnboarding.sync());
    const next = f.request([[2]]); next.selections = [selected];
    const nextProbe = await (await http("probeBatch", next)).json();
    let appends = 0; const append = f.rt.reconciliation.appendChannels;
    child.mock.method(f.rt.reconciliation, "appendChannels", async (...args) => { appends += 1; return append(...args); });
    const appended = await (await bounded(http("connectBatch", { ...next, previewId: nextProbe.previewId }))).json();
    assert.equal(appended.complete, true, JSON.stringify(appended)); assert.equal(appends, 1);
    assert.equal(appended.groups[0].saved.scopeVersion, 2); assert.equal(f.state.ruleWrites, 2); assert.equal(f.state.created, 1);
    assert.deepEqual(f.state.members.map((member) => member.channel_id).sort(), [1, 2]);
    f.state.now += 24 * 3600000; await bounded(f.rt.channelOnboarding.sync());
    const later = await (await bounded(http("connectBatch", { ...next, previewId: nextProbe.previewId }))).json();
    assert.equal(later.complete, true); assert.equal(appends, 1); assert.equal(f.state.ruleWrites, 2);
    assert.equal(later.groups[0].saved.billingEffectiveFromMs, appended.groups[0].saved.billingEffectiveFromMs);
    assert.equal(f.store.list({ includeUnmonitored: true, includeArchived: true }).length, count);
    assert.ok(lockAttempts.every((attempt) => !attempt.overlaps.length), JSON.stringify(lockAttempts));
    assert.equal(held.size, 0); assert.equal(f.store._stationLocks.size, 0);
    assert.doesNotMatch(JSON.stringify([probe, partial, completed, later]), /new-account-pat|new-call-key|new-dedicated-pat|onboardingOrigin/);
  });
});

test("genuine public pureKey保存后link失败，restart从origin恢复原ID并仅补link", async (t) => {
  const f = await genuineBatchFixture(t), input = f.request([[1]]);
  input.selections = [{ selectionId: "account", monitor: true,
    newStation: { type: "newapi-key", baseUrl: "https://call.test/v1", apiKey: "key-secret" } }];
  input.groups[0].reconciliation = null; f.state.failLinks = true;
  const partial = await f.rt.channelOnboarding.connectBatch(input);
  assert.equal(partial.complete, false); assert.equal(partial.groups[0].saved.stationIds.length, 1);
  assert.equal(partial.retryInput.selections[0].stationId, null); assert.deepEqual(f.state.links, []);
  const savedId = partial.groups[0].saved.stationIds[0];
  await f.restart(); f.state.failLinks = false;
  const recovered = await f.rt.channelOnboarding.recoverBatch(partial.retryInput);
  assert.equal(recovered.complete, false); assert.deepEqual(recovered.groups[0].saved.stationIds, [savedId]);
  assert.ok(recovered.groups[0].remainingActions.includes("retry_links"));
  const completed = await f.rt.channelOnboarding.connectBatch(input);
  assert.equal(completed.complete, true); assert.deepEqual(completed.groups[0].saved.stationIds, [savedId]);
  assert.equal(f.store.list().length, 3); assert.equal(f.state.links.length, 1);
});

test("genuine old single HTTP财务missing proof拒绝，probe/confirm仍投影原结果字段", async (t) => {
  const f = await genuineBatchFixture(t), batch = f.request([[1]]);
  const input = { ownStationId: f.own.id, stationId: f.supplier.id, ...batch.groups[0].channels[0],
    reconciliation: { tokenId: 9, costCoverage: "complete", timezone: "Asia/Shanghai" } };
  const req = (body) => new Request("http://local/api/channel-onboarding", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const missing = await handleChannelOnboardingRequest(req(input), f.rt, "connect");
  assert.equal(missing.status, 400); assert.equal((await missing.json()).code, "PREVIEW_REQUIRED");
  assert.equal(f.state.ruleWrites, 0); assert.equal(f.state.links.length, 0);
  const probe = await (await handleChannelOnboardingRequest(req(input), f.rt, "probe")).json();
  assert.equal(probe.monitor.status, "verified"); assert.equal(probe.reconciliation.status, "ready");
  const result = await (await handleChannelOnboardingRequest(req({ ...input, previewId: probe.previewId }), f.rt, "connect")).json();
  assert.equal(result.complete, true); assert.equal(result.monitor.status, "linked");
  assert.equal(result.reconciliation.status, "configured"); assert.equal(result.saved.stationIds[0], f.supplier.id);
  assert.equal(result.saved.link.length, 1); assert.ok(result.retryInput.stationId); assert.ok(result.batchRetryInput.groups);
});

test("genuine batch两个明确旧ID同实际账号/Key但合法PAT不同，合并并保留各ID及原billing owner", async (t) => {
  const f = await genuineBatchFixture(t), initial = f.request([[1]]);
  const initialProbe = await f.rt.channelOnboarding.probeBatch(initial);
  const first = await f.rt.channelOnboarding.connectBatch({ ...initial, previewId: initialProbe.previewId });
  const second = await f.store.add({ type: "newapi", baseUrl: "https://up.test", accessToken: "another-valid-pat", lowBalanceUsd: 35 });
  const input = f.request([[2], [3]]);
  input.selections.push({ selectionId: "second", stationId: second.id, monitor: true });
  input.groups[1].selectionId = "second";
  const probe = await f.rt.channelOnboarding.probeBatch(input);
  assert.equal(probe.groups.length, 1); assert.equal(probe.groups[0].status, "ready");
  assert.deepEqual(probe.groups[0].basis.proposedChannelIds, [1, 2, 3]);
  assert.ok(probe.groups[0].basis.resourceVersions[f.supplier.id]); assert.ok(probe.groups[0].basis.resourceVersions[second.id]);
  const result = await f.rt.channelOnboarding.connectBatch({ ...input, previewId: probe.previewId });
  assert.equal(result.complete, true, JSON.stringify(result)); assert.equal(result.groups.length, 1);
  assert.deepEqual(result.groups[0].requestedGroupIds, ["group-1", "group-2"]);
  assert.deepEqual(result.groups[0].saved.stationIds, [f.supplier.id, second.id]);
  assert.equal(result.groups[0].saved.authorizationStationId, f.supplier.id); assert.equal(result.groups[0].saved.ruleId, first.groups[0].saved.ruleId);
  assert.equal(result.groups[0].saved.scopeVersion, 2); assert.equal(f.state.ruleWrites, 2);
  assert.equal(second.accessToken, "another-valid-pat"); assert.equal(second.authVersion, 1); assert.equal(second.lowBalanceUsd, 35);
  assert.equal(f.store.list().length, 3);
});

test("U02 actual issuer只绑定最终set且可删除missing旧成员，私有replace意图含enabled且probe零写", async (t) => {
  const f = await genuineBatchFixture(t), initial = f.request([[1, 2, 3]]);
  const firstProbe = await f.rt.channelOnboarding.probeBatch(initial);
  const first = await f.rt.channelOnboarding.connectBatch({ ...initial, previewId: firstProbe.previewId });
  const id = first.groups[0].saved.ruleId;
  f.state.channels = f.state.channels.filter((channelId) => channelId !== 1); await f.rt.channelOnboarding.sync();
  const before = structuredClone({ stations: f.store.data, rules: f.state.rules, members: f.state.members, links: f.state.links });
  const input = { upstreamStationId: f.supplier.id, tokenId: 9, salesChannelIds: [3, 2, 3], enabled: false,
    coverageDeclaration: { answer: "other_use", otherUse: "own_channels", uncoveredOwnChannelIds: [1] },
    replaceRuleId: "forged", authorization: {}, guard: {}, sourceBinding: { 2: "forged" }, ownSource: { namespaceKey: "forged" } };
  const probe = await f.rt.channelOnboarding.probeRuleEdit(id, input);
  assert.deepEqual(probe.basis.existingChannelIds, [1, 2, 3]); assert.deepEqual(probe.basis.proposedChannelIds, [2, 3]);
  assert.deepEqual(Object.keys(probe.basis.channelRevisions), ["2", "3"]); assert.equal(probe.preview.costCoverage, "unknown");
  assert.equal(probe.preview.scopeChanged, true); assert.equal(probe.existingRule.id, id);
  assert.doesNotMatch(JSON.stringify(probe), /scopeIntent|normalizedPutIntent|forged|accessToken|password/);
  assert.deepEqual({ stations: f.store.data, rules: f.state.rules, members: f.state.members, links: f.state.links }, before);
  const guard = f.rt.channelOnboarding.getPreviewGuard(probe.previewId, probe.groupId);
  assert.equal(guard.scopeIntent.kind, "replace"); assert.equal(guard.scopeIntent.targetRuleId, id);
  assert.equal(guard.scopeIntent.existingEnabled, true); assert.equal(guard.scopeIntent.normalizedPutIntent.enabled, false);
  assert.deepEqual(guard.scopeIntent.normalizedPutIntent.salesChannelIds, [2, 3]);
  assert.throws(() => guard.scopeIntent.normalizedPutIntent.salesChannelIds.push(8), TypeError);
  assert.throws(() => f.rt.channelOnboarding.assertPreviewGuard({ ...guard }, { basis: probe.basis, preview: probe.preview }),
    (error) => error.code === "PREVIEW_REQUIRED");
  await assert.rejects(f.rt.channelOnboarding.connectBatch({ ...initial, previewId: probe.previewId }), (error) => error.code === "PREVIEW_REQUIRED");
  const saved = await f.rt.reconciliation.updateRule(id, { upstreamStationId: f.supplier.id, tokenId: 9,
    salesChannelIds: [2, 3], enabled: false, coverageDeclaration: input.coverageDeclaration }, { previewGuard: guard });
  assert.deepEqual(saved.channels.map((channel) => channel.channelId), [2, 3]);
  assert.equal(saved.enabled, false); assert.equal(saved.costCoverage, "unknown"); assert.equal(saved.scopeVersion, 2);
  assert.deepEqual(f.state.links, before.links); assert.deepEqual(f.store.data, before.stations);
});

test("U02 actual issuer拒绝取消声明与immutable Key变化，验证途中授权变化不能签发proof", async (t) => {
  const f = await genuineBatchFixture(t), initial = f.request([[1, 2]]);
  const firstProbe = await f.rt.channelOnboarding.probeBatch(initial);
  const first = await f.rt.channelOnboarding.connectBatch({ ...initial, previewId: firstProbe.previewId });
  const id = first.groups[0].saved.ruleId, input = { upstreamStationId: f.supplier.id, tokenId: 9,
    salesChannelIds: [2], coverageDeclaration: { answer: "none" } };
  await assert.rejects(f.rt.channelOnboarding.probeRuleEdit(id, { ...input, coverageDeclaration: undefined }), (error) => error.code === "INVALID_REQUEST");
  await assert.rejects(f.rt.channelOnboarding.probeRuleEdit(id, { ...input, tokenId: 10 }), (error) => error.code === "RULE_IDENTITY_IMMUTABLE");
  let changed = false;
  f.state.requestHook = async (url) => {
    if (!changed && url.host === "up.test" && url.pathname === "/api/user/self") {
      changed = true; await f.store.update(f.supplier.id, { accessToken: "replacement-pat" });
    }
  };
  await assert.rejects(f.rt.channelOnboarding.probeRuleEdit(id, input), (error) => error.code === "PREVIEW_BASIS_CHANGED");
  assert.equal(f.state.ruleWrites, 1); assert.deepEqual(f.state.members.map((member) => member.channel_id), [1, 2]);
});

test("U02 actual HTTP一次preview一次PUT精确删除/同时增删/声明编辑，时区不能改，重启相同配置不延期", async (t) => {
  const f = await genuineBatchFixture(t), initial = f.request([[1, 2]]);
  const firstProbe = await f.rt.channelOnboarding.probeBatch(initial);
  const first = await f.rt.channelOnboarding.connectBatch({ ...initial, previewId: firstProbe.previewId });
  const id = first.groups[0].saved.ruleId, { POST, PUT } = await ruleEditRoutes(), links = structuredClone(f.state.links);
  const request = (body) => new Request("http://local/api/reconciliation/rules/preview", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const edits = [
    { upstreamStationId: f.supplier.id, tokenId: 9, salesChannelIds: [2], coverageDeclaration: { answer: "none" } },
    { upstreamStationId: f.supplier.id, tokenId: 9, salesChannelIds: [2, 3], coverageDeclaration: { answer: "other_use", otherUse: "own_channels", uncoveredOwnChannelIds: [1] } },
    { upstreamStationId: f.supplier.id, tokenId: 9, salesChannelIds: [2, 3], coverageDeclaration: { answer: "unknown" } },
  ];
  let saved;
  for (const [index, input] of edits.entries()) {
    const before = f.state.ruleWrites, response = await POST(request(input), f.rt, { id });
    assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
    const preview = await response.json();
    assert.deepEqual(preview.basis.proposedChannelIds, input.salesChannelIds); assert.equal(f.state.ruleWrites, before);
    const updated = await PUT(request({ ...input, previewId: preview.previewId, groupId: preview.groupId }), f.rt, { id });
    assert.equal(updated.status, 200, JSON.stringify(await updated.clone().json()));
    saved = (await updated.json()).rule;
    assert.equal(saved.id, id); assert.equal(saved.upstreamStationId, f.supplier.id); assert.equal(saved.tokenId, 9);
    assert.deepEqual(saved.channels.map((channel) => channel.channelId), input.salesChannelIds); assert.equal(saved.scopeVersion, index + 2);
    assert.equal(saved.costCoverage, input.coverageDeclaration.answer === "none" ? "complete" : "unknown");
    assert.deepEqual(f.state.links, links); assert.equal(f.store.list().length, 2);
  }
  // C1：改时区在预览这一步就拒绝，零写
  const writes = f.state.ruleWrites;
  const moved = await POST(request({ ...edits[2], timezone: "UTC" }), f.rt, { id });
  assert.equal(moved.status, 400); assert.equal((await moved.json()).code, "TIMEZONE_IMMUTABLE"); assert.equal(f.state.ruleWrites, writes);
  f.state.now += 24 * 3600000; await f.restart(); await f.rt.channelOnboarding.sync();
  const repeated = await PUT(request(edits[2]), f.rt, { id });
  assert.equal(repeated.status, 200, JSON.stringify(await repeated.clone().json()));
  const rule = (await repeated.json()).rule;
  assert.equal(rule.scopeVersion, saved.scopeVersion); assert.equal(rule.billingEffectiveFrom, saved.billingEffectiveFrom);
  assert.equal(f.state.ruleWrites, 4);
});

test("U02 actual HTTP拒绝append跨操作/replace跨target/篡改最终set声明时区enabled，全部零写", async (t) => {
  const f = await genuineBatchFixture(t), initial = f.request([[1, 2], [4]], [9, 10]);
  const initialProbe = await f.rt.channelOnboarding.probeBatch(initial);
  const first = await f.rt.channelOnboarding.connectBatch({ ...initial, previewId: initialProbe.previewId });
  const id = first.groups[0].saved.ruleId, otherId = first.groups[1].saved.ruleId, { POST, PUT } = await ruleEditRoutes();
  const req = (body) => new Request("http://local/api/reconciliation/rules", { method: "POST", body: JSON.stringify(body) });
  const input = { upstreamStationId: f.supplier.id, tokenId: 9, salesChannelIds: [2, 3], timezone: "Asia/Shanghai", enabled: true,
    coverageDeclaration: { answer: "none" } };
  const preview = await (await POST(req({ ...input, replaceRuleId: otherId, options: { replaceRuleId: otherId }, guard: {} }), f.rt, { id })).json();
  assert.equal(preview.basis.existingRuleId, id);
  const proof = { previewId: preview.previewId, groupId: preview.groupId };
  const before = structuredClone({ rules: f.state.rules, members: f.state.members, writes: f.state.ruleWrites });
  const bodies = [
    { ...input, salesChannelIds: [2], ...proof }, { ...input, timezone: "UTC", ...proof },
    { ...input, enabled: false, ...proof }, { ...input, coverageDeclaration: { answer: "unknown" }, ...proof },
  ];
  for (const body of bodies) {
    const rejected = await PUT(req(body), f.rt, { id });
    // 改时区（C1）在核对预览之前就拒绝
    const [status, code] = body.timezone === "UTC" ? [400, "TIMEZONE_IMMUTABLE"] : [409, "PREVIEW_BASIS_CHANGED"];
    assert.equal(rejected.status, status, JSON.stringify(await rejected.clone().json()));
    assert.equal((await rejected.json()).code, code);
  }
  const acrossTarget = await PUT(req({ ...input, tokenId: 10, salesChannelIds: [4, 5], ...proof }), f.rt, { id: otherId });
  assert.equal(acrossTarget.status, 409); assert.ok(["PREVIEW_BASIS_CHANGED", "RULE_IDENTITY_IMMUTABLE"].includes((await acrossTarget.json()).code));
  const appendInput = f.request([[1, 2, 3]]), append = await f.rt.channelOnboarding.probeBatch(appendInput);
  const acrossOperation = await PUT(req({ ...input, salesChannelIds: [1, 2, 3], previewId: append.previewId, groupId: "group-1" }), f.rt, { id });
  assert.equal(acrossOperation.status, 409); assert.equal((await acrossOperation.json()).code, "PREVIEW_BASIS_CHANGED");
  assert.deepEqual({ rules: f.state.rules, members: f.state.members, writes: f.state.ruleWrites }, before);
});

test("U02 actual HTTP跨午夜确认原预览直接成功，生效于保存时刻且只写这一次，相同最终配置次日重试不延期", async (t) => {
  const f = await genuineBatchFixture(t), initial = f.request([[1, 2]]);
  const firstProbe = await f.rt.channelOnboarding.probeBatch(initial);
  const first = await f.rt.channelOnboarding.connectBatch({ ...initial, previewId: firstProbe.previewId });
  const id = first.groups[0].saved.ruleId, { POST, PUT } = await ruleEditRoutes();
  const req = (body) => new Request("http://local/api/reconciliation/rules", { method: "POST", body: JSON.stringify(body) });
  const input = { upstreamStationId: f.supplier.id, tokenId: 9, salesChannelIds: [2], coverageDeclaration: { answer: "none" } };
  f.state.now = Date.parse("2026-10-09T15:59:50Z"); await f.rt.channelOnboarding.sync();
  const preview = await (await POST(req(input), f.rt, { id })).json();
  // 范围有变化：生效时刻是确认那一刻，预览里没有生效/可查询时间。
  assert.equal(preview.preview.scopeChanged, true);
  assert.equal(preview.preview.billingEffectiveFromMs, null); assert.equal(preview.preview.firstQueryableAtMs, null);
  const before = structuredClone({ stations: f.store.data, links: f.state.links });
  f.state.now = Date.parse("2026-10-09T16:00:01Z"); await f.rt.channelOnboarding.sync();
  const result = await PUT(req({ ...input, previewId: preview.previewId, groupId: preview.groupId }), f.rt, { id });
  assert.equal(result.status, 200, JSON.stringify(await result.clone().json()));
  const body = await result.json(), saved = body.rule;
  assert.equal(body.nextPreview, undefined);
  assert.equal(saved.scopeVersion, 2); assert.equal(saved.billingEffectiveFrom, Date.parse("2026-10-09T16:00:01Z"));
  assert.deepEqual(saved.channels.map((channel) => channel.channelId), [2]);
  assert.deepEqual({ stations: f.store.data, links: f.state.links }, before);
  assert.equal(f.state.ruleWrites, 2); assert.deepEqual(f.state.members.map((member) => member.channel_id), [2]);
  // 再次预览同一最终配置：范围未变，预览带回已保存的生效时间。
  const fresh = await (await POST(req(input), f.rt, { id })).json();
  assert.equal(fresh.preview.scopeChanged, false); assert.equal(fresh.preview.billingEffectiveFromMs, saved.billingEffectiveFrom);
  assert.equal(fresh.preview.firstQueryableAtMs, reconciliationBillingSchedule(saved).firstQueryableAtMs);
  assert.equal(f.state.ruleWrites, 2);
  f.state.now += 24 * 3600000; await f.rt.channelOnboarding.sync();
  const repeated = await PUT(req(input), f.rt, { id });
  assert.equal(repeated.status, 200); const rule = (await repeated.json()).rule;
  assert.equal(rule.scopeVersion, saved.scopeVersion); assert.equal(rule.billingEffectiveFrom, saved.billingEffectiveFrom);
});

test("U02 edit与batch使用同一100项/10min preview map，取消和restart不写资源关联规则", async (t) => {
  const f = await genuineBatchFixture(t), initial = f.request([[1, 2]]);
  const firstProbe = await f.rt.channelOnboarding.probeBatch(initial);
  const first = await f.rt.channelOnboarding.connectBatch({ ...initial, previewId: firstProbe.previewId });
  const id = first.groups[0].saved.ruleId, input = { upstreamStationId: f.supplier.id, tokenId: 9,
    salesChannelIds: [2], coverageDeclaration: { answer: "unknown" } };
  const before = structuredClone({ stations: f.store.data, links: f.state.links, rules: f.state.rules, members: f.state.members });
  const oldest = await f.rt.channelOnboarding.probeRuleEdit(id, input);
  let latest;
  for (let index = 0; index < 100; index++) latest = await f.rt.channelOnboarding.probeRuleEdit(id, input);
  assert.throws(() => f.rt.channelOnboarding.getPreviewGuard(firstProbe.previewId, "group-1"), (error) => error.code === "PREVIEW_REQUIRED");
  assert.throws(() => f.rt.channelOnboarding.getPreviewGuard(oldest.previewId, oldest.groupId), (error) => error.code === "PREVIEW_REQUIRED");
  assert.equal(f.rt.channelOnboarding.getPreviewGuard(latest.previewId, latest.groupId).scopeIntent.kind, "replace");
  assert.deepEqual({ stations: f.store.data, links: f.state.links, rules: f.state.rules, members: f.state.members }, before);
  f.state.now += 10 * 60000;
  assert.throws(() => f.rt.channelOnboarding.getPreviewGuard(latest.previewId, latest.groupId), (error) => error.code === "PREVIEW_REQUIRED");
  await f.restart();
  assert.throws(() => f.rt.channelOnboarding.getPreviewGuard(latest.previewId, latest.groupId), (error) => error.code === "PREVIEW_REQUIRED");
  assert.equal(f.state.ruleWrites, 1);
});

test("concurrent connections and a response retry share one persisted monitor and never return credentials", async () => {
  const state = fixture();
  const results = await Promise.all([connectNewApiUpstream(state.rt, input, metadata, legacyIdentity), connectNewApiUpstream(state.rt, input, metadata, legacyIdentity)]);
  results.push(await connectNewApiUpstream(state.rt, input, metadata, legacyIdentity));
  assert.equal(state.writes(), 1);
  assert.equal(state.stations[0].userId, "7");
  assert.deepEqual(results.map((result) => result.station.id), ["station-1", "station-1", "station-1"]);
  assert.deepEqual(results.map((result) => result.created), [true, false, false]);
  assert.equal(JSON.stringify(results).includes("secret-pat"), false);
});

test("different users at the same URL remain distinct and own/archived stations are not reused", async () => {
  const state = fixture([
    { id: "own", type: "newapi", baseUrl: input.baseUrl, userId: "7", isOwn: true },
    { id: "archived", type: "newapi", baseUrl: input.baseUrl, userId: "7", archivedAt: "2026-10-09" },
    { id: "another", type: "newapi", baseUrl: input.baseUrl, userId: "8" },
  ]);
  const result = await connectNewApiUpstream(state.rt, input, metadata, legacyIdentity);
  assert.equal(result.created, true);
  assert.equal(state.writes(), 1);
  assert.equal(state.stations.length, 4);
});

test("legacy account with identical PAT can be reused without a stored user ID", async () => {
  const state = fixture([{ id: "legacy", type: "newapi", baseUrl: input.baseUrl, accessToken: "Bearer secret-pat" }]);
  assert.equal((await connectNewApiUpstream(state.rt, input, metadata, legacyIdentity)).station.id, "legacy");
  assert.equal(state.writes(), 0);
});

test("failed provider verification is redacted and cannot persist a monitor", async () => {
  const state = fixture();
  await assert.rejects(connectNewApiUpstream(state.rt, input, async () => { throw new Error("token secret-pat denied"); }), (err) => !err.message.includes("secret-pat"));
  await assert.rejects(connectNewApiUpstream(state.rt, input, async () => ({})), { code: "USER_ID_REQUIRED" });
  assert.equal(state.writes(), 0);
});

test("a rejected account write does not appear successful or poison the next connection", async () => {
  const state = fixture();
  state.fail();
  await assert.rejects(connectNewApiUpstream(state.rt, input, metadata), /保存失败/);
  assert.equal(state.stations.length, 0);
  const result = await connectNewApiUpstream(state.rt, input, metadata);
  assert.equal(result.created, true);
  assert.equal(state.stations.length, 1);
});

async function onboardingFixture() {
  const pool = { getConnection: async () => ({
    beginTransaction: async () => {}, query: async () => [[]], commit: async () => {}, rollback: async () => {}, release() {},
  }) };
  const store = new Store(pool);
  const own = await store.add({ name: "Own", type: "newapi", baseUrl: "https://own.example", accessToken: "own-secret", isOwn: true });
  const state = { now: Date.parse("2026-10-09T07:00:00Z"), pages: [{ id: 1, name: "Channel", type: 1,
    status: 1, baseUrl: "https://up.example", groups: ["sales"] }], catalogue: null, links: [], rules: [],
    refreshes: [], metadataCalls: [], failLinks: false, failRule: false, syncFailure: false,
    capability: "supported", catalogueGate: null, totalValidated: true, statCalls: [], statCapability: null };
  const repository = {
    async getCatalogue() { return structuredClone(state.catalogue); },
    async listLinks() { return structuredClone(state.links); },
    async saveCatalogue(value) {
      if (state.catalogueGate) await state.catalogueGate();
      state.catalogue = structuredClone(value);
    },
    async saveLinks(values) {
      if (state.failLinks) { state.failLinks = false; throw new Error("关联写入失败"); }
      const saved = [];
      for (const value of values) {
        const index = state.links.findIndex((link) => link.ownStationId === value.ownStationId
          && link.channelId === value.channelId && link.stationId === value.stationId);
        const link = index < 0 || state.links[index].channelRevision !== value.channelRevision ? { ...value } : state.links[index];
        if (index < 0) state.links.push(link); else state.links[index] = link;
        saved.push(link);
      }
      return structuredClone(saved);
    },
  };
  const dependencies = { repository, now: () => state.now,
    queryIdentity: async (connection) => ({ provider: connection.type.startsWith("sub2api") ? "sub2api" : "newapi",
      accountId: connection.userId || "7", baseUrl: connection.baseUrl }),
    queryChannels: async () => {
      if (state.syncFailure) throw new Error("network temporarily unavailable");
      return Object.defineProperties(structuredClone(state.pages), {
        totalValidated: { value: state.totalValidated }, catalogueTotal: { value: state.totalValidated ? state.pages.length : null },
      });
    },
    queryMetadata: async (connection) => {
      state.metadataCalls.push(structuredClone(connection));
      if (connection.accessToken === "invalid") throw new Error("denied token invalid");
      connection.s2Tokens = { accessToken: "temporary-jwt" };
      return { platform: connection.type.startsWith("sub2api") ? "sub2api" : "newapi",
        accountId: connection.userId || "7", baseUrl: connection.baseUrl,
        capability: { state: state.capability, reason: state.capability === "supported" ? null : "DEPLOYMENT_NOT_VERIFIED" },
        tokens: [{ id: 8, name: "Key", status: 1, group: "fixed", maskedKey: "raw-secret-key" }], groups: {} };
    },
    queryMonitor: async (connection) => ({ result: connection.accessToken === "invalid"
      ? { ok: false, error: "denied invalid" } : { ok: true, remaining: 10 } }),
    queryStat: async (connection, input) => {
      state.statCalls.push({ connection: structuredClone(connection), input: structuredClone(input) });
      return { complete: state.statCapability === "supported", knownAmountUsd: state.statCapability ? 2 : 0,
        capability: { state: state.statCapability || state.capability, reason: "DEPLOYMENT_NOT_VERIFIED" } };
    },
    refresh: async (_rt, station) => { state.refreshes.push(station.id); },
  };
  const rt = { store, pool };
  const financialPreview = async (input, { authorization = null, previewGuard = null } = {}) => {
    const station = authorization?.station || store.get(input.upstreamStationId), metadata = authorization?.metadata || await dependencies.queryMetadata(structuredClone(station));
    if (!authorization && state.statCapability) metadata.capability.state = state.statCapability;
    const canonicalKey = canonicalBillingKey(station, metadata, input.tokenId);
    const existing = state.rules.find((rule) => rule.canonicalKey === canonicalKey || rule.upstreamStationId === input.upstreamStationId && rule.tokenId === input.tokenId) || null;
    const source = rt.onboardingSource.getSourceCatalogue(), ids = [...new Set([...(existing?.channels || []).map((channel) => channel.channelId), ...input.salesChannelIds])].sort((a, b) => a - b);
    const binding = Object.fromEntries(ids.map((id) => [id, source.channels.find((channel) => channel.id === id)?.revision]));
    const value = { ...existing, ...input, canonicalKey, provider: metadata.platform, ownStationId: own.id, ownSource: source.ownSource,
      sourceBinding: binding, channels: ids.map((channelId) => ({ channelId })), timezone: input.timezone || existing?.timezone || "Asia/Shanghai" };
    delete value.previewEffectiveFromMs;
    const policy = applyScopePolicy(existing, value, state.now, { append: !!existing });
    const token = metadata.tokens.find((item) => Number(item.id) === Number(input.tokenId));
    const keyVersion = createHash("sha256").update(JSON.stringify([token.id, token.name, token.group, token.status, !!token.crossGroupRetry,
      metadata.quotaPerUnit ?? null, metadata.groups?.[token.group]?.ratio ?? null, metadata.capability.state || null,
      metadata.capability.currency || null, metadata.capability.window || null, metadata.capability.reason || null,
      metadata.billingTimezone?.state || null, metadata.billingTimezone?.timezone || null])).digest("hex");
    const versions = Object.fromEntries([...new Set([own.id, station.id, existing?.upstreamStationId,
      ...Object.keys(previewGuard?.basis.resourceVersions || {}), ...Object.keys(previewGuard?.postSaveResourceVersions || {})].filter(Boolean))].sort()
      .map((id) => [id, { authVersion: store.get(id)?.authVersion || 1, resourceVersion: stationBusinessVersion(store.get(id)) }]));
    return { existingRule: existing, policy, basis: { ownSource: source.ownSource, sourceVersion: source.sourceVersion,
      channelRevisions: binding, resourceVersions: versions, accountIdentity: { provider: metadata.platform, baseUrl: station.baseUrl, accountId: String(metadata.accountId) },
      canonicalKey, tokenId: token.id, keyVersion, existingRuleId: existing?.id || null, existingScopeVersion: existing?.scopeVersion || null,
      existingChannelIds: (existing?.channels || []).map((channel) => channel.channelId).sort((a, b) => a - b), proposedChannelIds: ids,
      timezone: policy.timezone, billingEffectiveFromMs: existing?.billingEffectiveFrom ?? null, coverageDeclaration: policy.coverageDeclaration },
    // 与生产一致：范围有变化时确认那一刻才生效，预览里不给生效时间。
    preview: { costCoverage: policy.costCoverage, billingEffectiveFromMs: policy.scopeChanged ? null : policy.billingEffectiveFrom,
      firstQueryableAtMs: policy.scopeChanged ? null : reconciliationBillingSchedule(policy).firstQueryableAtMs, scopeChanged: policy.scopeChanged } };
  };
  const saveRule = async (existing, input, { previewGuard } = {}) => rt.onboardingSource.withSourceLock(null, async () => {
    const context = await financialPreview({ ...input, salesChannelIds: input.channels.map((channel) => channel.channelId) }, { previewGuard });
    rt.onboardingSource.assertPreviewGuard(previewGuard, { basis: context.basis, preview: context.preview, postSaveResourceVersions: previewGuard.postSaveResourceVersions });
    if (state.failRule) { state.failRule = false; throw new Error("规则写入失败"); }
    const rule = { id: existing?.id || `rule-${state.rules.length + 1}`, enabled: true, ...context.policy };
    rt.onboardingSource.assertPreviewGuard(previewGuard, { basis: context.basis, preview: context.preview, postSaveResourceVersions: previewGuard.postSaveResourceVersions });
    const index = state.rules.findIndex((item) => item.id === rule.id);
    if (index < 0) state.rules.push(rule); else state.rules[index] = rule;
    return structuredClone(rule);
  });
  rt.reconciliation = {
    previewKeyScope: financialPreview,
    listRules: async () => structuredClone(state.rules),
    createRule: async (input, options) => saveRule(null, { ...input,
      ownStationId: own.id,
      channels: input.salesChannelIds.map((channelId) => ({ channelId, name: `Channel ${channelId}` })) }, options),
    appendChannels: async (id, ids, confirmation, options) => {
      const rule = state.rules.find((item) => item.id === id);
      return saveRule(rule, { ...rule, ...confirmation, sourceBinding: { ...rule.sourceBinding, ...confirmation.sourceBinding },
        channels: [...new Set([...rule.channels.map((member) => member.channelId), ...ids])].map((channelId) => ({ channelId })) }, options);
    },
  };
  let module;
  async function restart() {
    module = await createChannelOnboardingModule(rt, dependencies).load();
    rt.channelOnboarding = rt.onboardingSource = module;
    return module;
  }
  await restart();
  await module.sync();
  const request = (fields = {}) => ({ ownStationId: own.id, channelId: state.pages[0]?.id || 1,
    channelRevision: state.catalogue.channels.find((channel) => channel.id === (fields.channelId || 1)).revision,
    newStation: { name: "Supplier", type: "newapi", baseUrl: "https://up.example", accessToken: "supplier-secret" }, ...fields });
  // 新规则预览没有生效时间（确认即生效），客户端带回的 previewEffectiveFromMs 为 null。
  const billing = () => ({ tokenId: 8, costCoverage: "complete", timezone: "Asia/Shanghai", previewEffectiveFromMs: null });
  return { rt, own, state, dependencies, repository, request, billing, restart, get module() { return module; } };
}

async function connectWithPreview(f, input) {
  if (input.reconciliation && !input.previewId) {
    const preview = await f.module.probe(input);
    input = { ...input, requestId: preview.requestId, previewId: preview.previewId, groupId: preview.groupId };
  }
  return f.module.connect(input);
}

test("P1b 渠道同步只在自营站点的身份或渠道目录真变了时才清核算的上游缓存和结果缓存", async () => {
  const f = await onboardingFixture();
  let invalidations = 0;
  f.rt.reconciliation.invalidateSources = () => { invalidations += 1; };
  f.rt._reconciliationResultCache = new Map([["kept", {}]]);
  // 5 分钟后再同步一次，目录没变：只更新同步时刻，不清缓存
  f.state.now += 5 * 60000;
  await f.module.sync();
  assert.equal(invalidations, 0);
  assert.equal(f.rt._reconciliationResultCache.size, 1);
  assert.equal(f.state.catalogue.syncedAt, f.state.now, "同步时刻照样记下");
  // 渠道改了名：清
  f.state.pages[0].name = "Channel renamed";
  f.state.now += 5 * 60000;
  await f.module.sync();
  assert.equal(invalidations, 1);
  assert.equal(f.rt._reconciliationResultCache.size, 0);
  // 再同步一次没变：不清
  f.state.now += 5 * 60000;
  await f.module.sync();
  assert.equal(invalidations, 1);
  // 自营站点换了令牌（授权版本变了）：清
  await f.rt.store.update(f.own.id, { accessToken: "own-secret-2" });
  await f.module.sync();
  assert.equal(invalidations, 2);
});

test("统一 probe 验证混合上游不保存、取消无副作用且公开响应无凭证", async () => {
  const f = await onboardingFixture();
  const result = await f.module.probe(f.request({ reconciliation: f.billing() }));
  assert.equal(result.monitor.status, "verified");
  assert.equal(result.reconciliation.status, "ready");
  assert.deepEqual(result.credentialUpdates, []);
  assert.equal(result.credentialUpdateRequired, false);
  assert.equal(f.rt.store.list({ includeUnmonitored: true }).length, 1);
  assert.deepEqual(f.state.links, []);
  assert.deepEqual(f.state.rules, []);
  assert.deepEqual(f.state.refreshes, []);
  assert.equal(JSON.stringify(result).includes("supplier-secret"), false);
  assert.equal(JSON.stringify(result).includes("raw-secret-key"), false);
  const all = await f.module.list();
  assert.equal(all.channels[0].monitor.status, "unlinked");
  assert.equal(all.channels[0].reconciliation.status, "unconfigured");
  assert.equal(f.state.catalogue.totalValidated, true);
  assert.equal(f.state.catalogue.catalogueTotal, 1);
});

test("两个并发一次接入及重启重试复用资源、成本对象和生效日期", async () => {
  const f = await onboardingFixture();
  const input = f.request({ reconciliation: f.billing() });
  const [first, second] = await Promise.all([connectWithPreview(f,input), connectWithPreview(f,input)]);
  assert.equal(first.complete, true);
  assert.equal(second.complete, true);
  assert.equal(f.rt.store.list().length, 2);
  assert.equal(f.state.rules.length, 1);
  assert.equal(f.state.links.length, 1);
  const before = { scopeVersion: f.state.rules[0].scopeVersion, effective: f.state.rules[0].billingEffectiveFrom };
  await f.restart();
  f.state.now += 24 * 3600000;
  await f.module.sync();
  const repeated = await connectWithPreview(f,{ ...input, reconciliation: { ...f.billing() } });
  assert.equal(repeated.complete, true);
  assert.equal(f.state.rules[0].scopeVersion, before.scopeVersion);
  assert.equal(f.state.rules[0].billingEffectiveFrom, before.effective);
  assert.equal(JSON.stringify([first, second, repeated]).includes("supplier-secret"), false);
});

test("Key 监控补账单授权只保存专用授权，能力待验证可原地恢复", async () => {
  const f = await onboardingFixture();
  f.state.capability = "unverified";
  const input = f.request({ newStation: { name: "Key monitor", type: "newapi-key", baseUrl: "https://call.example/v1", apiKey: "call-secret" },
    reconciliation: { ...f.billing(), newAuthorization: { type: "sub2api-password", baseUrl: "https://panel.example",
      email: "supplier@example", password: "password-secret" } } });
  const partial = await connectWithPreview(f,input);
  assert.equal(partial.complete, false);
  assert.equal(partial.monitor.status, "linked");
  assert.equal(partial.reconciliation.status, "unverified");
  const authorization = f.rt.store.get(partial.saved.authorizationStationId);
  assert.equal(authorization.monitorEnabled, false);
  assert.equal(authorization.includeInProfit, false);
  assert.equal(authorization.isOwn, false);
  assert.equal(f.rt.store.list().length, 2);
  assert.equal(f.rt.store.list({ includeUnmonitored: true }).length, 3);
  assert.deepEqual(f.state.refreshes, partial.monitor.stationIds);
  assert.equal(JSON.stringify(partial).includes("call-secret"), false);
  assert.equal(JSON.stringify(partial).includes("password-secret"), false);
  await f.restart();
  f.state.capability = "supported";
  const completed = await connectWithPreview(f,partial.retryInput);
  assert.equal(completed.complete, true);
  assert.equal(f.rt.store.list({ includeUnmonitored: true }).length, 3);
  assert.equal(f.state.rules.length, 1);
});

test("关联或规则部分保存失败返回成功 ID，重试免凭证且不重复创建", async () => {
  for (const stage of ["failLinks", "failRule"]) {
    const f = await onboardingFixture();
    f.state[stage] = true;
    const partial = await connectWithPreview(f,f.request({ reconciliation: f.billing() }));
    assert.equal(partial.complete, false);
    assert.equal(partial.saved.stationIds.length, 1);
    assert.equal(JSON.stringify(partial.retryInput).includes("secret"), false);
    await f.restart();
    const completed = await connectWithPreview(f,partial.retryInput);
    assert.equal(completed.complete, true);
    assert.equal(f.rt.store.list().length, 2);
    assert.equal(f.state.links.length, 1);
    assert.equal(f.state.rules.length, 1);
  }
});

test("U06公开list仅投影已核验OwnSource白名单，零上游请求与持久写", async (t) => {
  const f = await onboardingFixture();
  Object.assign(f.state.catalogue.ownSource, { accessToken: "private-source-token", raw: { password: "private-source-password" },
    authorizationUpdateRef: { requestId: "private-source-marker" } });
  f.dependencies.queryIdentity = async () => { assert.fail("list must not verify upstream identity"); };
  f.dependencies.queryChannels = async () => { assert.fail("list must not fetch upstream channels"); };
  await f.restart();
  t.mock.method(f.repository, "saveCatalogue", async () => { assert.fail("list must not save catalogue"); });
  t.mock.method(f.repository, "saveLinks", async () => { assert.fail("list must not save links"); });
  t.mock.method(f.rt.store, "_writeNow", async () => { assert.fail("list must not save Store"); });
  const before = structuredClone({ store: f.rt.store.data, catalogue: f.state.catalogue, rules: f.state.rules, links: f.state.links });
  const result = await f.module.list(), source = f.module.getSourceCatalogue();
  assert.deepEqual(result.ownSource, source.ownSource); assert.equal(result.sourceVersion, source.sourceVersion);
  assert.deepEqual(Object.keys(result.ownSource).sort(), ["accountId", "baseUrl", "namespaceKey", "provider", "stationId"]);
  assert.equal(result.stale, false); assert.equal(result.ownSource.accountId, "7");
  assert.doesNotMatch(JSON.stringify(result), /own-secret|private-source|accessToken|password|authorizationUpdateRef|raw/);
  result.ownSource.accountId = "copied-identity";
  assert.equal((await f.module.list()).ownSource.accountId, "7", "public source is a detached projection");
  assert.deepEqual({ store: f.rt.store.data, catalogue: f.state.catalogue, rules: f.state.rules, links: f.state.links }, before);
});

// 审核 #131 M1/M2：识别结果接进渠道列表（identifiedKey）的集成保护
test("渠道列表带上读取服务认出的 identifiedKey，读取服务给的是旧结果（X-Agent-Stale）时 stale/staleReason 一路带到渠道上；没装读取服务时 identifiedKey 是 null", async (t) => {
  const f = await onboardingFixture();
  const none = await f.module.list();
  assert.equal(none.channels[0].identifiedKey, null, "没装读取服务：不问、不带");
  const secret = "K7m2-xP9q" + "R4t".repeat(10);
  await f.rt.store.update(f.own.id, { keyAgentUrl: "https://own.example/key-agent", keyAgentSecret: secret });
  t.mock.method(globalThis, "fetch", async () => ({ status: 200,
    headers: { get: (name) => ({ "x-agent-stale": "1", "x-agent-stale-reason": "DB_ERROR", etag: '"s1"' })[name.toLowerCase()] ?? null },
    json: async () => ({ v: 1, db: "mysql", readAt: 1, channels: [{ id: 1, keyless: true }] }) }));
  f.rt._keyAgentIdentifyCache = null;
  const listed = await f.module.list();
  assert.deepEqual(listed.channels[0].identifiedKey, { channelId: 1, keyless: true, stale: true, staleReason: "DB_ERROR" });
});

test("U06普通授权变化及sync失败保留最后核验来源，不能把旧namespace认作当前账号", async (t) => {
  const f = await onboardingFixture(), initial = await f.module.list();
  await f.rt.store.update(f.own.id, { accessToken: "next-own-secret", userId: "8" });
  const stale = await f.module.list();
  assert.deepEqual(stale.ownSource, initial.ownSource); assert.equal(stale.stale, true);
  assert.notEqual(stale.sourceVersion, initial.sourceVersion); assert.equal(stale.ownSource.accountId, "7");
  f.dependencies.queryIdentity = async () => { throw new Error("denied next-own-secret"); };
  await f.restart();
  t.mock.method(f.repository, "saveCatalogue", async () => { assert.fail("failed sync must not save catalogue"); });
  const failed = await f.module.sync();
  assert.deepEqual(failed.ownSource, initial.ownSource); assert.equal(failed.sourceVersion, stale.sourceVersion);
  assert.equal(failed.stale, true); assert.ok(failed.error);
  assert.doesNotMatch(JSON.stringify(failed), /own-secret|next-own-secret|accessToken|password/);
});

test("目录失败保留旧副本并阻止新关联，缺项标记核对而不删除资源", async () => {
  const f = await onboardingFixture();
  const connected = await connectWithPreview(f,f.request({ reconciliation: f.billing() }));
  f.state.syncFailure = true;
  const failed = await f.module.sync();
  assert.equal(failed.stale, true);
  assert.equal(failed.channels.length, 1);
  assert.equal(f.module.inspectSource(f.state.rules[0]).status, "unavailable");
  await assert.rejects(f.module.probe(f.request()), (error) => error.code === "CHANNEL_CATALOGUE_STALE");
  assert.equal(f.rt.store.get(connected.saved.stationIds[0]).name, "Supplier");
  f.state.syncFailure = false;
  f.state.pages = [];
  const missing = await f.module.sync();
  assert.equal(missing.channels[0].missing, true);
  assert.equal(missing.channels[0].reconciliation.status, "review_required");
  assert.equal(f.state.links.length, 1);
  assert.equal(f.state.rules.length, 1);
});

test("名称分组同步不改变财务来源版本，可见地址与本站授权变化立即失效", async () => {
  const f = await onboardingFixture();
  await connectWithPreview(f,f.request({ reconciliation: f.billing() }));
  const rule = f.state.rules[0], before = f.module.inspectSource(rule);
  f.state.pages[0].name = "Renamed";
  f.state.pages[0].groups = ["new-sales"];
  f.state.now += 10000;
  await f.module.sync();
  assert.deepEqual(f.module.inspectSource(rule), before);
  f.state.pages[0].baseUrl = "https://different.example";
  await f.module.sync();
  // 渠道地址改了：版本变（新预览要重看），但这条绑定是按渠道 ID 和选的 Key 指定的，来源仍算已确认（不写库，起算日不动）
  assert.equal(f.module.inspectSource(rule).status, "confirmed");
  assert.notEqual(f.module.inspectSource(rule).version, before.version);
  await f.rt.store.update(f.own.id, { accessToken: "new-own-secret" });
  assert.equal(f.module.inspectSource(rule).status, "unavailable");
});

test("真实OwnSource替换后sync不能重新确认旧binding，新namespace不继承旧目录", async (t) => {
  const f = await onboardingFixture();
  const fixtureIdentity = f.dependencies.queryIdentity;
  const identities = [];
  t.mock.method(globalThis, "fetch", async (input, options) => {
    const url = new URL(input);
    assert.equal(url.pathname, "/api/user/self");
    identities.push({ host: url.hostname, authorization: options.headers.Authorization });
    const id = url.hostname === "own-b.test" ? 22 : 11;
    return { status: 200, text: async () => JSON.stringify({ success: true, data: { id } }) };
  });
  f.dependencies.queryIdentity = (connection) => connection.isOwn ? queryAccountIdentity(connection) : fixtureIdentity(connection);
  f.state.pages.push({ ...f.state.pages[0], id: 2, name: "Only A" });
  await f.restart();
  await f.module.sync();
  const initial = f.module.getSourceCatalogue();
  assert.deepEqual(initial.ownSource, { stationId: f.own.id, provider: "newapi", baseUrl: "https://own.example", accountId: "11",
    namespaceKey: createHash("sha256").update(JSON.stringify(["newapi", "https://own.example", "11"])).digest("hex") });
  const connected = await connectWithPreview(f,f.request({ reconciliation: f.billing() }));
  assert.equal(connected.complete, true);
  const rule = f.state.rules[0], original = structuredClone(rule);
  assert.equal(f.module.inspectSource(rule).status, "confirmed");
  await assert.rejects(f.rt.store.update(f.own.id, { baseUrl: "https://own-b.test", accessToken: "own-b-pat" }), { code: "OWN_STATION_BASE_URL_LOCKED" });
  // 模拟旧版本已经改过地址的数据，新版恢复同步仍不能沿用旧绑定。
  Object.assign(f.own, { baseUrl: "https://own-b.test", accessToken: "own-b-pat", authVersion: f.own.authVersion + 1 });
  assert.equal(f.module.inspectSource(rule).status, "unavailable");
  f.state.pages = [f.state.pages[0]];
  await f.module.sync();
  const replaced = f.module.getSourceCatalogue();
  assert.equal(replaced.ownSource.accountId, "22");
  assert.notEqual(replaced.ownSource.namespaceKey, initial.ownSource.namespaceKey);
  assert.notEqual(replaced.channels[0].revision, initial.channels[0].revision);
  assert.deepEqual(replaced.channels.map((channel) => channel.id), [1]);
  assert.equal(replaced.catalogueTotal, 1); assert.equal(replaced.totalValidated, true); assert.equal(replaced.stale, false);
  const inspected = f.module.inspectSource(rule);
  assert.equal(inspected.status, "review_required");
  assert.equal(inspected.issues[0].code, "SOURCE_BINDING_UNCONFIRMED");
  assert.equal(f.module.inspectSource({ ...rule, sourceBinding: null }).status, "review_required", "anchored legacy rules also retain their original namespace");
  assert.deepEqual(rule, original);
  await f.restart();
  assert.equal(f.module.inspectSource(rule).status, "review_required");
  assert.equal(f.module.getSourceCatalogue().ownSource.namespaceKey, replaced.ownSource.namespaceKey);
  assert.ok(identities.some((request) => request.authorization === "Bearer own-b-pat"));
});

test("真实同源PAT轮换只改变sourceVersion，预览与重复确认保留原scope和生效日", async (t) => {
  const f = await onboardingFixture(), fixtureIdentity = f.dependencies.queryIdentity;
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (input) => {
    assert.equal(new URL(input).pathname, "/api/user/self");
    requests += 1;
    return { status: 200, text: async () => JSON.stringify({ success: true, data: { id: 11 } }) };
  });
  f.dependencies.queryIdentity = (connection) => connection.isOwn ? queryAccountIdentity(connection) : fixtureIdentity(connection);
  await f.restart(); await f.module.sync();
  const connected = await connectWithPreview(f,f.request({ reconciliation: f.billing() }));
  assert.equal(connected.complete, true);
  const rule = f.state.rules[0], before = { scopeVersion: rule.scopeVersion, effective: rule.billingEffectiveFrom,
    namespace: rule.ownSource.namespaceKey, revision: f.module.getSourceCatalogue().channels[0].revision,
    sourceVersion: f.module.getSourceCatalogue().sourceVersion };
  await f.rt.store.update(f.own.id, { accessToken: "rotated-own-pat" });
  assert.equal(f.module.getSourceCatalogue().stale, true);
  assert.notEqual(f.module.getSourceCatalogue().sourceVersion, before.sourceVersion);
  f.state.now += 24 * 3600000;
  await f.module.sync();
  const current = f.module.getSourceCatalogue();
  assert.equal(current.ownSource.namespaceKey, before.namespace);
  assert.equal(current.channels[0].revision, before.revision);
  assert.equal(f.module.inspectSource(rule).status, "confirmed");
  const input = f.request({ newStation: undefined, stationId: connected.saved.stationIds[0], reconciliation: f.billing() });
  assert.equal((await f.module.probe(input)).preview.billingEffectiveFromMs, before.effective);
  assert.equal((await connectWithPreview(f,input)).complete, true);
  assert.equal(f.state.rules[0].scopeVersion, before.scopeVersion);
  assert.equal(f.state.rules[0].billingEffectiveFrom, before.effective);
  const count = requests;
  current.ownSource.accountId = "forged"; current.channels[0].groups.push("forged");
  assert.equal(f.module.getSourceCatalogue().ownSource.accountId, "11");
  assert.deepEqual(f.module.getSourceCatalogue().channels[0].groups, ["sales"]);
  assert.equal(requests, count, "synchronous reads perform no upstream requests");
  assert.equal(JSON.stringify(f.module.getSourceCatalogue()).includes("rotated-own-pat"), false);
});

test("同namespace保留validated missing渠道，无total/失败标记不伪造完整目录", async () => {
  const f = await onboardingFixture();
  f.state.pages.push({ ...f.state.pages[0], id: 2 });
  await f.module.sync();
  const before = f.module.getSourceCatalogue();
  f.state.pages = [f.state.pages[0]];
  f.state.now += 10;
  await f.module.sync();
  let current = f.module.getSourceCatalogue();
  assert.equal(current.sourceVersion, before.sourceVersion, "sync time is not a business version");
  assert.deepEqual(current.channels.map((channel) => [channel.id, channel.missing]), [[1, false], [2, true]]);
  assert.equal(current.catalogueTotal, 1); assert.equal(current.totalValidated, true);
  f.state.totalValidated = false; f.state.pages = [];
  await f.module.sync();
  current = f.module.getSourceCatalogue();
  assert.equal(current.totalValidated, false); assert.equal(current.catalogueTotal, null);
  assert.deepEqual(current.channels.map((channel) => [channel.id, channel.missing]), [[1, false], [2, true]]);
  f.state.syncFailure = true;
  await f.module.sync();
  assert.equal(f.module.getSourceCatalogue().stale, true);
  assert.deepEqual(f.module.getSourceCatalogue().channels, current.channels);
});

test("公开recover读回pureKey持久资源和关联，普通同域改Key后旧marker不能证明原intent完成", async () => {
  const f = await onboardingFixture(), requestId = "4a102bfe-f680-4ad8-92ac-26e732b07c9b";
  const channel = f.module.getSourceCatalogue().channels[0];
  const primary = await f.rt.store.add({ type: "newapi-key", baseUrl: "https://up.example", apiKey: "original-key" },
    { onboardingOrigin: { requestId, selectionId: "key", accountKey: null, type: "newapi-key", purpose: "monitor" } });
  f.state.links.push({ ownStationId: f.own.id, channelId: 1, stationId: primary.id, channelRevision: channel.revision, confirmedAt: f.state.now });
  const source = f.module.getSourceCatalogue(), intent = { requestId, source: { ownStationId: f.own.id, ownSource: source.ownSource, sourceVersion: source.sourceVersion },
    selections: [{ selectionId: "key", stationId: null, type: "newapi-key", baseUrl: "https://up.example", monitor: true,
      additionalMonitorStationIds: [], accountIdentity: null, authorizationStationId: null, authorizationIdentity: null }],
    groups: [{ groupId: "sales", requestedGroupIds: ["sales"], selectionIds: ["key"], channels: [{ channelId: 1, channelRevision: channel.revision }],
      reconciliationRequested: false, reconciliation: null }] };
  await f.restart();
  const before = structuredClone(f.rt.store.data), recovered = await f.module.recoverBatch(intent);
  assert.equal(recovered.complete, true); assert.deepEqual(recovered.groups[0].saved.stationIds, [primary.id]);
  assert.deepEqual(f.rt.store.data, before, "recover performs no Store configuration write");
  await f.rt.store.update(primary.id, { apiKey: "replacement-key", onboardingOrigin: primary.onboardingOrigin });
  assert.equal(primary.onboardingOrigin, null);
  await f.restart();
  const pending = await f.module.recoverBatch(intent);
  assert.equal(pending.complete, false); assert.ok(pending.groups[0].remainingActions.includes("verify_identity"));
  assert.deepEqual(pending.groups[0].saved.stationIds, []);
  assert.equal(f.rt.store.list().length, 2, "recovery never creates a substitute resource");
});

test("目录和规则提交共用来源锁，目录失败不提前发布新来源", async () => {
  const f = await onboardingFixture();
  await connectWithPreview(f,f.request({ reconciliation: f.billing() }));
  const rule = f.state.rules[0], original = f.module.inspectSource(rule);
  let entered, release;
  const reached = new Promise((resolve) => { entered = resolve; });
  const commit = f.module.withSourceLock(rule, async () => {
    entered();
    await new Promise((resolve) => { release = resolve; });
    assert.deepEqual(f.module.inspectSource(rule), original);
  });
  await reached;
  f.state.pages[0].baseUrl = "https://new.example";
  const syncing = f.module.sync();
  await Promise.resolve();
  assert.deepEqual(f.module.inspectSource(rule), original);
  release();
  await Promise.all([commit, syncing]);
  assert.equal(f.module.inspectSource(rule).status, "confirmed");
  assert.notEqual(f.module.inspectSource(rule).version, original.version);
  const current = f.module.inspectSource(rule);
  f.state.pages[0].baseUrl = "https://unsaved.example";
  f.state.catalogueGate = async () => { throw new Error("catalogue commit failed"); };
  await f.module.sync();
  assert.equal(f.module.inspectSource(rule).version, current.version);
  assert.equal(f.module.inspectSource(rule).status, "unavailable");
});

test("未验证 total 的缺项保留原目录状态，TTL过期阻断新精确账单来源", async () => {
  const f = await onboardingFixture();
  await connectWithPreview(f,f.request({ reconciliation: f.billing() }));
  f.state.totalValidated = false;
  f.state.pages = [];
  const retained = await f.module.sync();
  assert.equal(retained.channels[0].missing, false);
  assert.equal(retained.channels[0].monitor.status, "linked");
  assert.equal(f.module.inspectSource(f.state.rules[0]).status, "confirmed");
  f.state.now += CATALOGUE_SYNC_INTERVAL_MS + 1;
  assert.equal(f.module.getSourceCatalogue().stale, false);
  assert.equal(f.module.inspectSource(f.state.rules[0]).status, "confirmed");
  f.state.now += CATALOGUE_STALE_MS - CATALOGUE_SYNC_INTERVAL_MS;
  assert.equal(f.module.inspectSource(f.state.rules[0]).status, "unavailable");
  await assert.rejects(f.module.probe({ ...f.request(), stationId: f.state.links[0].stationId, newStation: undefined }), { code: "CHANNEL_CATALOGUE_STALE" });
});

test("Sub2 首次选实际 Key 后核验已结束完整日，JWT和密码模式均能解锁账单配置", async () => {
  for (const type of ["sub2api", "sub2api-password"]) {
    const f = await onboardingFixture();
    f.state.capability = "unverified";
    const input = f.request({ newStation: { type, baseUrl: "https://up.example", accessToken: "jwt-secret",
      email: "supplier@example", password: "password-secret" }, reconciliation: f.billing() });
    const pending = await f.module.probe(input);
    assert.equal(pending.reconciliation.status, "unverified", "a zero bill is insufficient capability evidence");
    assert.equal(f.rt.store.list().length, 1);
    f.state.statCapability = "supported";
    const preview = await f.module.probe(input);
    assert.equal(preview.reconciliation.status, "ready");
    const call = f.state.statCalls.at(-1);
    assert.equal(call.input.metadata.capability.state, "unverified", "the adapter is called before metadata is ready");
    assert.equal(call.input.token.id, 8);
    assert.equal(call.input.startMs, Date.parse("2026-10-07T16:00:00Z"));
    assert.equal(call.input.endMs, Date.parse("2026-10-08T16:00:00Z"));
    const complete = await connectWithPreview(f,input);
    assert.equal(complete.complete, true);
    assert.equal(f.state.rules.length, 1);
    assert.equal(f.rt.store.list().length, 2);
  }
});

test("低权限账号可接监控，账单暂时失败保留关系且不宣称完成", async () => {
  const f = await onboardingFixture();
  f.dependencies.queryMetadata = async () => { throw new Error("账单权限不可用 supplier-secret"); };
  await f.restart();
  const partial = await connectWithPreview(f,f.request({ reconciliation: f.billing() }));
  assert.equal(partial.complete, false);
  assert.equal(partial.monitor.status, "linked");
  assert.equal(partial.reconciliation.status, "unavailable");
  assert.equal(f.state.rules.length, 0);
  assert.equal(f.state.links.length, 1);
  assert.equal(JSON.stringify(partial).includes("supplier-secret"), false);
});

test("原成员渠道地址改了：原预览和重新预览都按已保存处理，不改既有生效时间", async () => {
  const f = await onboardingFixture();
  f.state.pages.push({ ...f.state.pages[0], id: 2 });
  await f.module.sync();
  const first = await connectWithPreview(f,f.request({ reconciliation: f.billing() }));
  await connectWithPreview(f,f.request({ channelId: 2, newStation: undefined, stationId: first.saved.stationIds[0], reconciliation: f.billing() }));
  const previousEffective = f.state.rules[0].billingEffectiveFrom, previousVersion = f.state.rules[0].scopeVersion;
  const request = f.request({ newStation: undefined, stationId: first.saved.stationIds[0], reconciliation: f.billing() });
  const original = await f.module.probe(request);
  assert.equal(original.preview.scopeChanged, false); assert.equal(original.preview.billingEffectiveFromMs, previousEffective);
  f.state.now += 24 * 3600000;
  f.state.pages[1].baseUrl = "https://other.example";
  await f.module.sync();
  const preview = await f.module.probe(request);
  // 来源变化即范围变化：生效时刻要等确认那一刻，预览里不给时间。
  assert.equal(preview.preview.scopeChanged, true);
  assert.equal(preview.preview.billingEffectiveFromMs, null); assert.equal(preview.preview.firstQueryableAtMs, null);
  // 渠道地址改了不再算来源变化：原预览要存的和已经存着的一样，按已保存处理，什么都不改（生效时刻、范围版本照旧）
  const changed = await f.module.connect({ ...request, requestId: original.requestId, previewId: original.previewId });
  assert.equal(changed.complete, true, JSON.stringify(changed));
  assert.equal(f.state.rules[0].billingEffectiveFrom, previousEffective); assert.equal(f.state.rules[0].scopeVersion, previousVersion);
  const confirmed = await f.module.connect({ ...request, requestId: preview.requestId, previewId: preview.previewId });
  assert.equal(confirmed.complete, true, JSON.stringify(confirmed));
  // 重新预览确认也一样：存着的已经是这个范围，不重置起算日
  assert.equal(f.state.rules[0].billingEffectiveFrom, previousEffective); assert.equal(f.state.rules[0].scopeVersion, previousVersion);
  assert.equal(f.module.inspectSource(f.state.rules[0]).status, "confirmed");
});

test("追加旧规则完整确认财务来源但不捏造原渠道监控关系", async () => {
  const f = await onboardingFixture();
  f.state.pages.push({ ...f.state.pages[0], id: 2, name: "New channel" });
  await f.module.sync();
  const station = await f.rt.store.add({ type: "newapi", name: "Existing", baseUrl: "https://up.example", accessToken: "supplier-secret" });
  f.state.rules.push({ id: "old-rule", ownStationId: f.own.id, upstreamStationId: station.id, tokenId: 8,
    channels: [{ channelId: 1 }], timezone: "Asia/Shanghai", enabled: true, billingPolicy: "legacy-v3", scopeVersion: 1 });
  const connected = await connectWithPreview(f,f.request({ channelId: 2, newStation: undefined, stationId: station.id, reconciliation: f.billing() }));
  assert.equal(connected.complete, true);
  assert.equal(connected.saved.ruleId, "old-rule");
  assert.deepEqual(f.state.rules[0].channels.map((member) => member.channelId), [1, 2]);
  assert.deepEqual(Object.keys(f.state.rules[0].sourceBinding), ["1", "2"]);
  assert.equal(f.module.inspectSource(f.state.rules[0]).status, "confirmed");
  assert.deepEqual(f.state.links.map((link) => link.channelId), [2]);
});

test("跨午夜确认原预览直接成功，从保存时刻生效，重复确认不多写资源关联规则", async () => {
  const f = await onboardingFixture();
  f.state.now = Date.parse("2026-10-09T15:59:50Z");
  await f.module.sync();
  const input = f.request({ reconciliation: f.billing() });
  const preview = await f.module.probe(input);
  assert.equal(preview.preview.scopeChanged, true);
  assert.equal(preview.preview.billingEffectiveFromMs, null); assert.equal(preview.preview.firstQueryableAtMs, null);
  f.state.now = Date.parse("2026-10-09T16:00:01Z");
  await f.module.sync();
  const confirmation = { ...input, requestId: preview.requestId, previewId: preview.previewId };
  const completed = await f.module.connect(confirmation);
  assert.equal(completed.complete, true, JSON.stringify(completed));
  assert.equal(completed.code, undefined); assert.equal(completed.preview, undefined);
  assert.equal(completed.monitor.status, "linked"); assert.equal(completed.reconciliation.status, "configured");
  assert.equal(f.state.rules.length, 1);
  assert.equal(f.state.rules[0].scopeVersion, 1); assert.equal(f.state.rules[0].billingEffectiveFrom, Date.parse("2026-10-09T16:00:01Z"));
  assert.equal(completed.reconciliation.billingEffectiveFromMs, Date.parse("2026-10-09T16:00:01Z"));
  assert.equal(f.state.links.length, 1);
  assert.equal(f.rt.store.list().length, 2);
  const saved = structuredClone({ rules: f.state.rules, links: f.state.links, stations: f.rt.store.list() });
  const repeated = await f.module.connect(confirmation);
  assert.equal(repeated.complete, true, JSON.stringify(repeated));
  assert.deepEqual({ rules: f.state.rules, links: f.state.links, stations: f.rt.store.list() }, saved);
});

test("在途验证不能保存已编辑授权身份，临时令牌不共享给 Store", async () => {
  const f = await onboardingFixture();
  const station = await f.rt.store.add({ type: "sub2api-password", name: "Existing", baseUrl: "https://up.example",
    email: "old@example", password: "secret" });
  const previousQuery = f.dependencies.queryMetadata;
  f.dependencies.queryMetadata = async (connection) => {
    const result = await previousQuery(connection);
    await f.rt.store.update(station.id, { email: "new@example" });
    return result;
  };
  await f.restart();
  await assert.rejects(f.module.probe(f.request({ newStation: undefined, stationId: station.id })), (error) => error.code === "PREVIEW_BASIS_CHANGED");
  assert.equal(station.s2Tokens, null);
  assert.equal(station.verifiedIdentity, null);
  assert.deepEqual(f.state.links, []);
});

test("旧候选身份核验期间被编辑时不覆盖、不新增重复资源或保存关联", async () => {
  const f = await onboardingFixture();
  const legacy = await f.rt.store.add({ type: "sub2api", baseUrl: "https://up.example", accessToken: "legacy-jwt" });
  const identity = f.dependencies.queryIdentity;
  f.dependencies.queryIdentity = async (connection) => {
    const result = await identity(connection);
    if (connection.id === legacy.id) await f.rt.store.update(legacy.id, { accessToken: "edited-jwt" });
    return result;
  };
  await f.restart();
  await assert.rejects(connectWithPreview(f,f.request({ updateCredentials: true,
    newStation: { type: "sub2api-password", baseUrl: "https://up.example", email: "a@example", password: "new-password" } })),
    (error) => error.code === "AUTHORIZATION_CHANGED");
  assert.equal(legacy.accessToken, "edited-jwt");
  assert.equal(legacy.authVersion, 2);
  assert.equal(legacy.verifiedIdentity, null);
  assert.equal(f.rt.store.list().length, 2);
  assert.deepEqual(f.state.links, []);
});

test("候选当前身份与已保存身份冲突时不能当成同账号授权轮换", async () => {
  const f = await onboardingFixture();
  const legacy = await f.rt.store.add({ type: "sub2api", baseUrl: "https://up.example", accessToken: "legacy-jwt" }, {
    verifiedIdentity: { provider: "sub2api", baseUrl: "https://up.example", accountId: "previous-account" },
  });
  await assert.rejects(connectWithPreview(f,f.request({ updateCredentials: true,
    newStation: { type: "sub2api-password", baseUrl: "https://up.example", email: "a@example", password: "new-password" } })),
    (error) => error.code === "ACCOUNT_IDENTITY_CHANGED");
  assert.equal(legacy.type, "sub2api");
  assert.equal(legacy.verifiedIdentity.accountId, "previous-account");
  assert.equal(f.rt.store.list().length, 2);
  assert.deepEqual(f.state.links, []);
});

test("同地址不同账号不合并，更新同账号授权须明确确认并保留运营设置", async () => {
  const f = await onboardingFixture();
  const existing = await f.rt.store.add({ name: "Configured", type: "newapi", baseUrl: "https://up.example",
    accessToken: "invalid", userId: "7", lowBalanceUsd: 42, includeInProfit: false }, {
    verifiedIdentity: { provider: "newapi", baseUrl: "https://up.example", accountId: "7" },
  });
  const input = f.request();
  const preview = await f.module.probe(input);
  assert.equal(preview.station.id, existing.id);
  assert.equal(preview.credentialUpdateRequired, true);
  assert.deepEqual(preview.credentialUpdates, [{ role: "primary", stationId: existing.id }]);
  const billingPreview = await f.module.probe({ ...input, reconciliation: f.billing() });
  assert.deepEqual(billingPreview.credentialUpdates, [{ role: "primary", stationId: existing.id }], "one account used for both purposes has one primary update target");
  const declined = await connectWithPreview(f,input);
  assert.equal(declined.complete, false);
  assert.equal(existing.accessToken, "invalid");
  const approved = await connectWithPreview(f,{ ...input, updateCredentials: true });
  assert.equal(approved.complete, true);
  assert.equal(approved.saved.stationIds[0], existing.id);
  assert.equal(existing.accessToken, "supplier-secret");
  assert.equal(existing.lowBalanceUsd, 42);
  assert.equal(existing.includeInProfit, false);
  assert.equal(existing.authVersion, 2);
  const other = await connectWithPreview(f,f.request({ newStation: { ...input.newStation, userId: "9", accessToken: "other-secret" } }));
  assert.equal(other.complete, true);
  assert.notEqual(other.saved.stationIds[0], existing.id);
});

test("Key补授权发现旧专用授权时提示更新，确认后复用且维持用途隔离", async () => {
  const f = await onboardingFixture();
  const grant = await f.rt.store.add({ type: "newapi", baseUrl: "https://panel.example", accessToken: "invalid", userId: "7",
    name: "Billing grant", monitorEnabled: false, cnyPerUsd: 0.5 }, {
    verifiedIdentity: { provider: "newapi", baseUrl: "https://panel.example", accountId: "7" },
  });
  const input = f.request({ newStation: { type: "newapi-key", baseUrl: "https://call.example/v1", apiKey: "call-secret" },
    reconciliation: { ...f.billing(), newAuthorization: { type: "newapi", baseUrl: "https://panel.example",
      accessToken: "new-account-secret", userId: "7" } } });
  const preview = await f.module.probe(input);
  assert.equal(preview.credentialUpdateRequired, true);
  assert.equal(preview.station.id, null);
  assert.deepEqual(preview.credentialUpdates, [{ role: "authorization", stationId: grant.id }]);
  assert.equal(preview.reconciliation.upstreamStationId, grant.id);
  const completed = await connectWithPreview(f,{ ...input, updateCredentials: true });
  assert.equal(completed.complete, true);
  assert.equal(completed.saved.authorizationStationId, grant.id);
  assert.equal(grant.accessToken, "new-account-secret");
  assert.equal(grant.monitorEnabled, false);
  assert.equal(grant.includeInProfit, false);
  assert.equal(grant.cnyPerUsd, 0.5);
  assert.equal(f.rt.store.list({ includeUnmonitored: true }).length, 3);
});

test("batch credential update targets keep primary and authorization roles without exposing credentials or saving", async () => {
  const f = await onboardingFixture();
  f.state.pages.push({ ...f.state.pages[0], id: 2 }); await f.module.sync();
  const primary = await f.rt.store.add({ type: "newapi", baseUrl: "https://up.example", accessToken: "old-primary-secret" });
  const authorization = await f.rt.store.add({ type: "newapi", baseUrl: "https://panel.example", accessToken: "old-billing-secret", monitorEnabled: false });
  const before = structuredClone(f.rt.store.data);
  const preview = await f.module.probeBatch({ requestId: "c5e43508-1b84-4c60-8c83-8a294a0d64fa", ownStationId: f.own.id,
    selections: [{ selectionId: "account", monitor: true,
      newStation: { type: "newapi", baseUrl: primary.baseUrl, accessToken: "new-primary-secret" } },
    { selectionId: "key", monitor: true, newStation: { type: "newapi-key", baseUrl: "https://call.example", apiKey: "new-key-secret" },
      reconciliationAuthorization: { newAuthorization: { type: "newapi", baseUrl: authorization.baseUrl, accessToken: "new-billing-secret" } } }],
    groups: [{ groupId: "account", selectionId: "account", channels: [{ channelId: 1, channelRevision: f.state.catalogue.channels[0].revision }],
      reconciliation: { tokenId: 8, coverageDeclaration: { answer: "unknown" } } },
    { groupId: "key", selectionId: "key", channels: [{ channelId: 2, channelRevision: f.state.catalogue.channels[1].revision }],
      reconciliation: { coverageDeclaration: { answer: "unknown" } } }] });
  assert.deepEqual(preview.selections.map((selection) => selection.credentialUpdates), [
    [{ role: "primary", stationId: primary.id }], [{ role: "authorization", stationId: authorization.id }],
  ]);
  assert.ok(preview.selections.every((selection) => selection.credentialUpdateRequired));
  assert.equal(preview.selections[1].station.id, null);
  assert.equal(preview.selections[1].authorizationStationId, authorization.id);
  assert.deepEqual(f.rt.store.data, before); assert.deepEqual(f.state.links, []); assert.deepEqual(f.state.rules, []);
  assert.doesNotMatch(JSON.stringify(preview), /old-primary-secret|old-billing-secret|new-primary-secret|new-billing-secret|new-key-secret/);
});

test("新监控的probe与保存均不把账单专用授权误当监控复用", async () => {
  const f = await onboardingFixture();
  const grant = await f.rt.store.add({ type: "newapi", baseUrl: "https://up.example", accessToken: "supplier-secret",
    monitorEnabled: false }, { verifiedIdentity: { provider: "newapi", baseUrl: "https://up.example", accountId: "7" } });
  const preview = await f.module.probe(f.request());
  assert.equal(preview.station.id, null);
  const completed = await connectWithPreview(f,f.request());
  assert.equal(completed.complete, true);
  assert.notEqual(completed.saved.stationIds[0], grant.id);
  assert.equal(grant.monitorEnabled, false);
});

test("重复启动只载入一个模块和一个五分钟定时器", async (t) => {
  const f = await onboardingFixture();
  delete f.rt.channelOnboarding;
  const [first, second] = await Promise.all([startChannelOnboarding(f.rt, f.dependencies), startChannelOnboarding(f.rt, f.dependencies)]);
  t.after(() => clearInterval(f.rt._channelOnboardingTimer));
  assert.equal(first, second);
  assert.equal(f.rt.onboardingSource, first);
  assert.equal(f.rt._channelOnboardingTimer._idleTimeout, 5 * 60000);
});

test("下游目录错误回显本站旧凭证时，接入的部分结果和重试信息仍脱敏", async (t) => {
  const f = await onboardingFixture();
  const previousToken = f.own.accessToken;
  let reached, release;
  const started = new Promise((resolve) => { reached = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  t.mock.method(globalThis, "fetch", async (input, options) => {
    assert.equal(new URL(input).host, "own.example");
    assert.equal(options.headers.Authorization, previousToken);
    reached();
    await gate;
    return { status: 500, text: async () => JSON.stringify({ message: `request rejected for ${previousToken}` }) };
  });
  f.rt.reconciliation.createRule = async () => queryOwnChannels(structuredClone(f.own));
  const pending = connectWithPreview(f,f.request({ reconciliation: f.billing() }));
  // 若接入在调用 createRule 之前就结束（例如预览被拒），started 永远不会触发；此时立即失败而不是挂到超时。
  await Promise.race([started, pending.then((value) => assert.fail(`接入未到达 createRule 就结束：${JSON.stringify(value)}`))]);
  await f.rt.store.update(f.own.id, { accessToken: "replacement-own-secret" });
  release();
  const result = await pending;
  assert.equal(result.complete, false);
  assert.equal(result.monitor.status, "linked");
  assert.equal(result.reconciliation.status, "unavailable");
  assert.equal(result.code, "PREVIEW_BASIS_CHANGED");
  assert.match(result.reconciliation.reason, /重新预览/);
  for (const secret of [previousToken, "replacement-own-secret", "supplier-secret"]) {
    assert.equal(JSON.stringify(result).includes(secret), false);
  }
  assert.equal(result.saved.stationIds.length, 1);
  assert.equal(result.retryInput.stationId, result.saved.stationIds[0]);
});

test("接入失败边界独立脱敏对账错误中的本站旧值、现值和上游凭证", async () => {
  const f = await onboardingFixture();
  const previousToken = f.own.accessToken;
  f.rt.reconciliation.createRule = async () => {
    await f.rt.store.update(f.own.id, { accessToken: "replacement-own-secret" });
    throw new Error(`request rejected for ${previousToken}, replacement-own-secret, supplier-secret`);
  };
  const result = await connectWithPreview(f,f.request({ reconciliation: f.billing() }));
  assert.equal(result.complete, false);
  assert.equal(result.monitor.status, "linked");
  assert.equal(result.reconciliation.status, "unavailable");
  for (const secret of [previousToken, "replacement-own-secret", "supplier-secret"]) {
    assert.equal(JSON.stringify(result).includes(secret), false);
  }
  assert.equal(result.retryInput.stationId, result.saved.stationIds[0]);
});

test("渠道列表：还没设置自营站点、也从没读到过渠道时返回空列表，不报错", async (t) => {
  const fail = async () => { throw new Error("must not request upstreams"); };
  t.mock.method(globalThis, "fetch", fail);
  const store = { list: () => [], get: () => undefined };
  const rt = { store, reconciliation: { listRules: async () => [] } };
  const repository = { getCatalogue: async () => null, listLinks: async () => [], saveLinks: fail, saveCatalogue: fail };
  rt.channelOnboarding = await createChannelOnboardingModule(rt, { repository, now: () => Date.parse("2026-10-09T07:00:00Z"),
    queryChannels: fail, queryIdentity: fail, queryMetadata: fail, queryMonitor: fail }).load();
  const listed = await rt.channelOnboarding.list();
  assert.deepEqual(listed.channels, []);
  assert.equal(listed.ownStation, null);
  const synced = await rt.channelOnboarding.sync();
  assert.deepEqual(synced.channels, []);
  assert.equal(synced.errorCode, "OWN_STATION_UNSET");
});

// K2c：按渠道开始算利润，用真的接入向导和对账模块（不是桩）走一遍预览 + 确认：同一把 Key 的渠道一起建成一条绑定、上游答了「只给我的渠道用」不用再答
test("K2c 开始算利润（真接入向导 + 真对账模块）：同一把 Key 的几个渠道连成一组建一条绑定，已经在算的不重复建（停止算利润用内存仓库的契约测试和模块单测覆盖：这里的假 SQL 池不支持归档）", async (t) => {
  const { createChannelProfitModule } = await import("./channel-profit.js");
  const f = await genuineBatchFixture(t);
  await f.store.update(f.own.id, { keyAgentUrl: "https://own.test/key-agent", keyAgentSecret: "K7m2-xP9q" + "R4t".repeat(10) });
  await f.store.update(f.supplier.id, { accountUse: "only_mine" });
  const slot = (tokenId) => ({ index: 0, state: "identified", matches: [{ stationId: f.supplier.id, tokenId, tokenName: `Key ${tokenId}`, via: "fingerprint" }] });
  // 渠道 1、2、3 填的是同一把 Key（9），渠道 4 是 Key 10
  const identified = [1, 2, 3].map((channelId) => ({ channelId, keyless: false, slots: [slot(9)] })).concat([{ channelId: 4, keyless: false, slots: [slot(10)] }]);
  const profit = createChannelProfitModule(f.rt, { identify: async () => ({ ok: true, stale: false, channels: identified, revealIssues: [] }) });

  const before = await profit.status(f.own.id);
  assert.equal(before.ok, true);
  assert.deepEqual(before.groups.map((group) => [group.groupKey, group.channelIds]), [[`${f.supplier.id}:9`, [1, 2, 3]], [`${f.supplier.id}:10`, [4]]]);

  const started = await profit.start({ ownStationId: f.own.id, channelIds: [1] }); // 只勾了渠道 1：同一把 Key 的 2、3 一起带上
  assert.deepEqual(started.failed, [], JSON.stringify(started));
  assert.equal(started.started.length, 1);
  assert.deepEqual(started.started[0].channelIds, [1, 2, 3]);
  const rules = await f.rt.reconciliation.listRules();
  assert.equal(rules.length, 1, "一组一条绑定");
  assert.deepEqual([rules[0].tokenId, rules[0].channels.map((channel) => channel.channelId).sort((a, b) => a - b), rules[0].enabled], [9, [1, 2, 3], true]);
  assert.equal(rules[0].coverageDeclaration?.answer, "none", "上游答了只给我的渠道用，不用再答");

  const after = await profit.status(f.own.id);
  assert.deepEqual(after.channels.filter((channel) => channel.state === "running").map((channel) => channel.channelId), [1, 2, 3]);
  const again = await profit.start({ ownStationId: f.own.id, channelIds: [2] });
  assert.deepEqual(again.alreadyRunning.map((item) => item.channelId), [2], "已经在算的不重复建");
  assert.equal((await f.rt.reconciliation.listRules()).length, 1);
});

test("给用户站减负：渠道目录同步（每 5 分钟）读到的渠道列表写进共用的渠道列表缓存，利润、模型供需、对账不再各读一遍；列表变了缓存里是最新的", async (t) => {
  const f = await genuineBatchFixture(t);
  const cached = f.rt._ownChannelsCache;
  assert.equal(cached.stationId, f.own.id);
  assert.deepEqual(cached.list.map((channel) => channel.id), f.rt.channelOnboarding.getSourceCatalogue().channels.map((channel) => channel.id));
  const { ownChannelList, sharedOwnChannelList } = await import("./own-helpers.js");
  assert.equal(sharedOwnChannelList(f.rt, f.own), cached.list, "对账、利润读的是同一份");
  f.state.requests.length = 0;
  assert.equal(await ownChannelList(f.rt, f.own), cached.list);
  assert.equal(f.state.requests.length, 0, "命中缓存：不发请求");
  f.state.channelBaseUrls[1] = "https://replacement.test"; await f.rt.channelOnboarding.sync();
  assert.equal(f.rt._ownChannelsCache.list.find((channel) => channel.id === 1).baseUrl, "https://replacement.test", "同步后缓存里是最新的");
  // 换了令牌（authVersion 变了）：旧的缓存不再算数
  const changed = { ...f.own, authVersion: 99 };
  assert.equal(sharedOwnChannelList(f.rt, changed), null);
});

test("渠道健康目录留存测活模型和停用时间，令牌轮换保留命名空间，换自营账号隔离", async () => {
  const station = { id: "own", isOwn: true, type: "newapi", userId: "7", baseUrl: "https://own.test", authVersion: 1 };
  const { rt } = fixture([station]);
  let catalogue;
  const repository = { getCatalogue: async () => catalogue, listLinks: async () => [],
    saveCatalogue: async (value) => { catalogue = structuredClone(value); } };
  const projections = { models: ["gpt-4o-mini"], testModel: "gpt-4o-mini", autoBan: true, statusTime: 1800000000000 };
  const module = await createChannelOnboardingModule(rt, {
    repository, queryIdentity: legacyIdentity, queryChannels: async () => [{ id: 1, name: "渠道", status: 3, ...projections }],
  }).load();
  await module.sync();
  for (const [key, value] of Object.entries(projections)) assert.deepEqual(catalogue.channels[0][key], value);
  const first = module.getSourceCatalogue();
  assert.equal(first.verified, true);
  station.authVersion++;
  assert.equal(module.getSourceCatalogue().verified, false);
  await module.sync();
  assert.equal(module.getSourceCatalogue().ownSource.namespaceKey, first.ownSource.namespaceKey);
  station.authVersion++;
  station.userId = "8";
  await module.sync();
  assert.notEqual(module.getSourceCatalogue().ownSource.namespaceKey, first.ownSource.namespaceKey);
});

test("自营站归档后账号页不展示旧渠道和连接待办，保留关联", async (t) => {
  const f = await accountReadFixture(t);
  const before = await f.rt.channelOnboarding.listAccounts();
  assert.ok(before.channels.length);
  await f.store.archive("own");
  const after = await f.rt.channelOnboarding.listAccounts();
  assert.equal(after.ownStationId, null);
  assert.deepEqual(after.channels, []);
  assert.ok(!after.actions.some((action) => action.kind === "connect_channels"));
  assert.deepEqual(after.accounts.map((account) => account.keys), before.accounts.map((account) => account.keys));
});
