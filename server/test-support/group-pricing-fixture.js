import assert from "node:assert/strict";
import { Store } from "../../db/store.js";
import { MemoryGroupPricingStore } from "../group-pricing-store.js";
import { ownUsersKey } from "../own-helpers.js";
import { accountIdentityNamespaceKey } from "../../lib/providers.js";

export function userAssignmentEnv(t, value = "1") {
  const key = "GROUP_PRICING_USER_ASSIGN_ENABLED", old = process.env[key];
  process.env[key] = value;
  t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
}

export function groupPricingFixture(t, { sellRate = null } = {}) {
  const station = { id: "own", name: "主站", type: "newapi", isOwn: true, baseUrl: "https://own-pricing.test", accessToken: "fixture-secret", cnyPerUsd: sellRate };
  const store = new Store();
  store.data.stations.push(station);
  store.data.auth = { isDefault: false };
  const fixture = {
    station, accountId: 10, base: { gold: 1.6, legacy: 0 }, overrides: { alice: { gold: 1.4 }, bob: { other: 0 }, charlie: { gold: 1.3 } },
    usable: {}, calls: [], optionWrites: [], extraOptions: [], ratioAlias: { default: 1, svip: 1, vip: 1 },
    put: null, read: null, version: "v1.0.0-rc.51", readStatus: null, readSelf: null, readChannels: null, readUsers: null, readPlans: null,
    users: [{ id: 11, group: "alice", username: "a", role: 1 }, { id: 1, group: "admin-only", username: "admin", role: 100 }],
    readUser: null, putUser: null, userWrites: [], user: { id: 11, username: "a", display_name: "客户甲", role: 1, group: "default", status: 1, quota: 123 },
    channels: [{ id: 1, name: "渠道甲", status: 1, group: "gold,silver" }, { id: 2, name: "渠道乙", status: 1, group: "gold" },
      { id: 3, name: "渠道丙", status: 1, group: "gold" }, { id: 4, name: "停用渠道", status: 2, group: "gold" }],
    rt: { store, _groupPricingStore: new MemoryGroupPricingStore(),
      _userOpsDirectory: { stationId: station.id, users: [{ id: 11, group: "alice", username: "a", status: 1, role: 1 },
        { group: "alice", username: "b", status: 2, role: 1 }, { group: "alice", username: "admin", status: 1, role: 100 }] },
      _userGroups: { ratios: { at: 1 }, entries: new Map([["usage", {}]]) },
      sessions: { secret: "pricing-fixture-session-key", verify: token => token === "valid" ? { v: 1, u: "operator" } : null, sessionVersion: () => 1 },
    },
  };
  const namespaceKey = accountIdentityNamespaceKey({ provider: station.type, baseUrl: station.baseUrl, accountId: String(fixture.accountId) });
  fixture.rt._ownUsersCache = { key: ownUsersKey(station), namespaceKey, startedAt: Date.now(), list: structuredClone(fixture.users) };
  const ok = data => Response.json({ success: true, data });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const { host, pathname } = new URL(url);
    assert.equal(host, new URL(station.baseUrl).host);
    fixture.calls.push([init.method, pathname]);
    if (pathname === "/api/user/self") return fixture.readSelf ? fixture.readSelf() : ok({ id: fixture.accountId });
    if (pathname === "/api/status") return fixture.readStatus ? fixture.readStatus() : ok({ version: fixture.version, quota_per_unit: 500000 });
    if (pathname === `/api/user/${fixture.user.id}`) return fixture.readUser ? fixture.readUser() : ok(fixture.user);
    if (/^\/api\/user\/\d+$/.test(pathname)) return Response.json({ success: false }, { status: 404 });
    if (pathname === "/api/user/") {
      if (init.method === "GET") return fixture.readUsers ? fixture.readUsers(init) : ok({ items: fixture.users, total: fixture.users.length });
      const body = JSON.parse(init.body);
      fixture.userWrites.push({ body, redirect: init.redirect });
      const replace = (group = body.group) => { fixture.user.group = group; };
      if (fixture.putUser) return fixture.putUser(replace);
      replace();
      return ok();
    }
    if (pathname === "/api/channel/") return fixture.readChannels ? fixture.readChannels() : ok({ items: fixture.channels, total: fixture.channels.length });
    if (pathname === "/api/subscription/admin/plans") return fixture.readPlans ? fixture.readPlans() : ok([]);
    assert.equal(pathname, "/api/option/");
    if (init.method === "PUT") {
      const { key, value } = JSON.parse(init.body);
      const property = { GroupRatio: "base", GroupGroupRatio: "overrides", UserUsableGroups: "usable" }[key];
      assert.ok(property);
      fixture.optionWrites.push({ key, value: JSON.parse(value) });
      const replace = () => { fixture[property] = JSON.parse(value); };
      if (fixture.put) return fixture.put(key, replace);
      replace();
      return ok();
    }
    if (fixture.read) return fixture.read();
    return ok([{ key: "GroupRatio", value: JSON.stringify(fixture.base) },
      { key: "GroupGroupRatio", value: JSON.stringify(fixture.overrides) },
      ...(fixture.usable ? [{ key: "UserUsableGroups", value: JSON.stringify(fixture.usable) }] : []),
      { key: "group_ratio_setting.group_ratio", value: JSON.stringify(fixture.ratioAlias) }, ...fixture.extraOptions,
      { key: "OtherPassword", value: "never-share" }]);
  });
  return fixture;
}
