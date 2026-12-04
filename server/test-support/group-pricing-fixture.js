import assert from "node:assert/strict";
import { Store } from "../../db/store.js";
import { MemoryGroupPricingStore } from "../group-pricing-store.js";

export function groupPricingFixture(t, { sellRate = null } = {}) {
  const station = { id: "own", name: "主站", type: "newapi", isOwn: true, baseUrl: "https://own-pricing.test", accessToken: "fixture-secret", cnyPerUsd: sellRate };
  const store = new Store();
  store.data.stations.push(station);
  store.data.auth = { isDefault: false };
  const fixture = {
    station, accountId: 10, base: { gold: 1.6, legacy: 0 }, overrides: { alice: { gold: 1.4 }, bob: { other: 0 }, charlie: { gold: 1.3 } },
    calls: [], put: null, read: null,
    channels: [{ id: 1, name: "渠道甲", status: 1, group: "gold,silver" }, { id: 2, name: "渠道乙", status: 1, group: "gold" },
      { id: 3, name: "渠道丙", status: 1, group: "gold" }, { id: 4, name: "停用渠道", status: 2, group: "gold" }],
    rt: { store, _groupPricingStore: new MemoryGroupPricingStore(),
      _userOpsDirectory: { stationId: station.id, users: [{ group: "alice", username: "a", status: 1, role: 1 },
        { group: "alice", username: "b", status: 2, role: 1 }, { group: "alice", username: "admin", status: 1, role: 100 }] },
      _userGroups: { ratios: { at: 1 }, entries: new Map([["usage", {}]]) },
      sessions: { verify: token => token === "valid" ? { v: 1, u: "operator" } : null, sessionVersion: () => 1 },
    },
  };
  const ok = data => Response.json({ success: true, data });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const { host, pathname } = new URL(url);
    assert.equal(host, new URL(station.baseUrl).host);
    fixture.calls.push([init.method, pathname]);
    if (pathname === "/api/user/self") return ok({ id: fixture.accountId });
    if (pathname === "/api/channel/") return ok({ items: fixture.channels, total: fixture.channels.length });
    assert.equal(pathname, "/api/option/");
    if (init.method === "PUT") {
      const { key, value } = JSON.parse(init.body);
      const replace = () => { fixture[key === "GroupRatio" ? "base" : "overrides"] = JSON.parse(value); };
      if (fixture.put) return fixture.put(key, replace);
      replace();
      return ok();
    }
    if (fixture.read) return fixture.read();
    return ok([{ key: "GroupRatio", value: JSON.stringify(fixture.base) },
      { key: "GroupGroupRatio", value: JSON.stringify(fixture.overrides) },
      ...(fixture.usable ? [{ key: "UserUsableGroups", value: JSON.stringify(fixture.usable) }] : []),
      { key: "group_ratio_setting.group_ratio", value: '{"default":1}' }, { key: "OtherPassword", value: "never-share" }]);
  });
  return fixture;
}
