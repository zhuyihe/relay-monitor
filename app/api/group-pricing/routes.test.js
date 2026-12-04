import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { COOKIE_NAME } from "../../../lib/auth.js";
import { groupPricingFixture } from "../../../server/test-support/group-pricing-fixture.js";

const hook = registerHooks({
  resolve(specifier, context, next) { return next(specifier === "next/server" ? "next/server.js" : specifier, context); },
  load(url, context, next) {
    if (url.endsWith("/lib/runtime.js")) return { format: "module", shortCircuit: true, source: "export const getRuntime = async () => globalThis.__pricingRuntime;" };
    return next(url, context);
  },
});
let get, apply, revisions, rollback;
try {
  ({ GET: get } = await import("./route.js"));
  ({ POST: apply } = await import("./apply/route.js"));
  ({ GET: revisions } = await import("./revisions/route.js"));
  ({ POST: rollback } = await import("./rollback/route.js"));
} finally { hook.deregister(); }

const request = (path = "", { body, login = true, raw } = {}) => new Request(`https://console.test/api/group-pricing${path}`, {
  method: body || raw ? "POST" : "GET", body: raw ?? (body ? JSON.stringify(body) : undefined),
  headers: { ...(login ? { cookie: `${COOKIE_NAME}=valid` } : {}), ...(body || raw ? { "Content-Type": "application/json" } : {}) },
});
const read = async (promise, status = 200) => {
  const response = await promise;
  assert.equal(response.status, status);
  return response.json();
};

test("定价四路由都要求会话，无主站、坏结构及主站读权限返回冻结业务码", async (t) => {
  const fixture = groupPricingFixture(t);
  globalThis.__pricingRuntime = fixture.rt;
  for (const [route, path, body] of [[get, ""], [revisions, "/revisions"], [apply, "/apply", {}], [rollback, "/rollback", {}]]) {
    assert.equal((await read(route(request(path, { body, login: false })), 401)).code, "UNAUTHORIZED");
  }
  fixture.station.isOwn = false;
  assert.equal((await read(get(request()), 404)).code, "OWN_STATION_UNSET");
  fixture.station.isOwn = true;
  fixture.read = () => Response.json({ success: false, code: "ACCESS_TOKEN_SCOPE_DENIED", message: "Missing permission option:read" }, { status: 403 });
  const denied = await read(get(request()), 403);
  assert.deepEqual([denied.code, denied.reason, denied.scope], ["OWN_OPTION_READ_DENIED", "scope", "option:read"]);
  fixture.read = () => Response.json({ success: true, data: [] });
  assert.equal((await read(get(request()), 422)).code, "GROUP_RATIO_MALFORMED");
  fixture.read = () => Response.json({ success: false }, { status: 401 });
  assert.equal((await read(get(request()), 502)).code, "UPSTREAM_UNAVAILABLE");
  assert.equal((await read(apply(request("/apply", { raw: "{" })), 400)).code, "PRICING_INVALID_INPUT");
});

test("冻结的写回、分页历史、回滚预览和冲突结构", async (t) => {
  const fixture = groupPricingFixture(t);
  globalThis.__pricingRuntime = fixture.rt;
  const page = await read(get(request()));
  assert.deepEqual(Object.keys(page).sort(), ["aliasKeysPresent", "asOf", "baseHash", "channelGroups", "own", "pendingRevision", "summary", "tz", "userGroups"]);
  const submit = { baseHash: page.baseHash, channelGroup: "gold", publicChange: { action: "set", ratio: 2 }, overrideChanges: [] };
  const success = await read(apply(request("/apply", { body: submit })));
  assert.deepEqual(Object.keys(success).sort(), ["data", "ok", "revision", "status"]);
  const { revision, data } = success;
  assert.deepEqual(Object.keys(revision).sort(), ["actor", "changes", "channelGroup", "createdAtMs", "errorMessage", "floorCny", "id", "kind",
    "sellRate", "sellRateConfigured", "sourceRevisionId", "stationId", "status", "summary", "updatedAtMs"].sort());
  assert.equal(revision.actor, "operator");
  const history = await read(revisions(request("/revisions?limit=1&channelGroup=gold")));
  assert.deepEqual(history, { revisions: [revision], hasMore: false });
  assert.deepEqual(await read(revisions(request(`/revisions?beforeId=${revision.id}`))), { revisions: [], hasMore: false });
  const undo = { revisionId: revision.id, baseHash: data.baseHash };
  const dry = await read(rollback(request("/rollback", { body: { ...undo, dryRun: true } })));
  assert.deepEqual(Object.keys(dry.preview).sort(), ["changes", "channelGroup", "conflicts", "revisionId"]);
  assert.equal(dry.preview.changes[0].afterRatio, 1.6);
  fixture.base.gold = 3;
  assert.equal((await read(rollback(request("/rollback", { body: undo })), 409)).code, "PRICING_STALE");
  undo.baseHash = (await read(get(request()))).baseHash;
  const expected = [{ target: "public", channelGroup: "gold", userGroup: null, expectedRatio: 2, currentRatio: 3 }];
  const conflictPreview = await read(rollback(request("/rollback", { body: { ...undo, dryRun: true } })));
  assert.deepEqual(conflictPreview.preview.conflicts, expected);
  const conflict = await read(rollback(request("/rollback", { body: undo })), 409);
  assert.deepEqual([conflict.code, conflict.conflicts], ["PRICING_ROLLBACK_CONFLICT", expected]);
});
