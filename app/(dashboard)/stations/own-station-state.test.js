import test from "node:test";
import assert from "node:assert/strict";
import { classifyOwnStations, formatOwnStationError, ownStationRestoreLabel } from "./own-station-state.ts";

test("classifyOwnStations：唯一在用 newapi 自营返回 active，忽略普通上游与已归档/停监控", () => {
  const state = classifyOwnStations([
    { id: "up1", isOwn: false, type: "newapi", monitorEnabled: true },
    { id: "own_old", isOwn: true, type: "newapi", archivedAt: "2026-12-01T00:00:00Z" },
    { id: "own_off", isOwn: true, type: "newapi", monitorEnabled: false },
    { id: "own_live", isOwn: true, type: "newapi", monitorEnabled: true },
  ]);
  assert.equal(state.status, "active");
  assert.equal(state.station.id, "own_live");
});

test("classifyOwnStations：多个在用自营（含混合类型遗留数据）一律返回 conflict", () => {
  const bothNewapi = classifyOwnStations([
    { id: "own1", isOwn: true, type: "newapi" },
    { id: "own2", isOwn: true, type: "newapi" },
  ]);
  assert.equal(bothNewapi.status, "conflict");
  assert.deepEqual(bothNewapi.stations.map((s) => s.id), ["own1", "own2"]);

  const mixed = classifyOwnStations([
    { id: "own1", isOwn: true, type: "newapi" },
    { id: "own2", isOwn: true, type: "sub2api" },
  ]);
  assert.equal(mixed.status, "conflict");
  assert.deepEqual(mixed.stations.map((s) => s.id), ["own1", "own2"]);
});

test("classifyOwnStations：无在用自营时返回已归档列表，全无时返回 empty", () => {
  const archived = classifyOwnStations([
    { id: "up1", isOwn: false, type: "newapi", archivedAt: "2026-12-01T00:00:00Z" },
    { id: "own1", isOwn: true, type: "newapi", archivedAt: "2026-12-01T00:00:00Z" },
    { id: "own2", isOwn: true, type: "newapi", archivedAt: "2026-12-05T00:00:00Z" },
  ]);
  assert.equal(archived.status, "archived");
  assert.deepEqual(archived.stations.map((s) => s.id), ["own1", "own2"]);

  assert.deepEqual(classifyOwnStations([]), { status: "empty" });
  assert.deepEqual(classifyOwnStations([{ id: "bad", isOwn: true, type: "fixed" }]), { status: "empty" });
});

test("formatOwnStationError：兼容直接对象与 ApiError.payload，解析账号不一致与缺权限", () => {
  assert.equal(
    formatOwnStationError({ code: "OWN_ACCOUNT_MISMATCH", expectedAccountId: "1", actualAccountId: "2" }),
    "原管理员 ID 1，当前令牌管理员 ID 2",
  );
  assert.equal(
    formatOwnStationError({ code: "OWN_ACCOUNT_MISMATCH", payload: { expectedAccountId: "1", actualAccountId: "9" } }),
    "原管理员 ID 1，当前令牌管理员 ID 9",
  );
  assert.equal(formatOwnStationError({ code: "OWN_ACCOUNT_MISMATCH", expectedAccountId: "1" }), null);
  assert.equal(formatOwnStationError({ code: "OWN_CHANNEL_READ_DENIED", payload: { scope: "channel:read" } }), "缺少权限：channel:read");
  assert.equal(formatOwnStationError({ code: "OWN_TOKEN_REJECTED" }), null);
});

test("ownStationRestoreLabel：空名回退为自营站点，多条时附带主机名与规范化路径便于区分", () => {
  assert.equal(ownStationRestoreLabel({ name: "" }), "自营站点");
  assert.equal(ownStationRestoreLabel({ name: "初光主站", baseUrl: "https://api.dawnseq.com" }, false), "初光主站");
  assert.equal(ownStationRestoreLabel({ name: "", baseUrl: "https://api.dawnseq.com/" }, true), "自营站点 · api.dawnseq.com");
  assert.equal(ownStationRestoreLabel({ name: "", baseUrl: "https://api.example.com/a/" }, true), "自营站点 · api.example.com/a");
  assert.equal(ownStationRestoreLabel({ name: "", baseUrl: "https://api.example.com/b" }, true), "自营站点 · api.example.com/b");
});
