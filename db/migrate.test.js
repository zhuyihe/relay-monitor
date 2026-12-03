import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { importV1IfEmpty } from "./migrate.js";

test("v1 导入允许空库中的两个迁移标记，拒绝业务标记、设置和认证", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "relay-v1-import-"));
  const previous = process.env.V1_DATA_DIR;
  process.env.V1_DATA_DIR = dir;
  const db = new DatabaseSync(":memory:");
  t.after(async () => {
    if (previous === undefined) delete process.env.V1_DATA_DIR;
    else process.env.V1_DATA_DIR = previous;
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(join(dir, "stations.json"), JSON.stringify({ settings: { refreshIntervalSec: 90 } }));
  db.exec("CREATE TABLE stations (id TEXT); CREATE TABLE history_points (t INT); CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT)");
  const insert = db.prepare("INSERT INTO meta VALUES (?, ?)");
  const remove = db.prepare("DELETE FROM meta WHERE k = ?");
  insert.run("channel_health_monitored_v1", "true");
  insert.run("reconciliation_ledger_backfill_v1", "{}");
  const pool = {
    query: async (sql) => [db.prepare(sql).all()],
    getConnection: async () => ({
      beginTransaction: async () => db.exec("BEGIN"),
      query: async (sql, args) => sql.startsWith("INSERT INTO meta")
        ? args[0].forEach(([k, v]) => insert.run(k, v))
        : pool.query(sql),
      commit: async () => db.exec("COMMIT"),
      rollback: async () => db.exec("ROLLBACK"),
      release() {},
    }),
  };
  assert.deepEqual(await importV1IfEmpty(pool), { imported: true, stations: 0, points: 0, secret: false });
  assert.deepEqual(JSON.parse(db.prepare("SELECT v FROM meta WHERE k = 'settings'").get().v), { refreshIntervalSec: 90 });
  remove.run("settings");
  for (const key of ["v1_imported", "settings", "auth"]) {
    if (key !== "v1_imported") insert.run(key, "{}");
    assert.deepEqual(await importV1IfEmpty(pool), { imported: false, reason: "库中已有数据" }, key);
    remove.run(key);
  }
});
