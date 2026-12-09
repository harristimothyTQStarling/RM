"use strict";
/**
 * Sync hardening: the actuals window that survives New Year, the circuit
 * breaker against a wrong-but-successful Odoo answer, the one-at-a-time sync
 * runner with its recorded outcome, and history retention.
 */
const test = require("node:test");
const assert = require("node:assert");
const { open } = require("../src/db");
const { syncAll, runSync, actualsWindow } = require("../src/odoo");
const { pruneHistory, takeSnapshot } = require("../src/store");

const DIRECT = new Set(["name", "active", "job_title", "department_id", "partner_id", "stage_id", "type", "employee_id", "project_id", "date", "unit_amount"]);
const fakeOdoo = (fix, extra = {}) => ({
  configured: true,
  login: async () => 1,
  hasFields: async (_m, names) => Object.fromEntries(names.map((n) => [n, DIRECT.has(n)])),
  searchRead: async (model) => fix[model] || [],
  ...extra,
});

test("actualsWindow: previous + current year (floored at 2026), end-exclusive next Jan 1", () => {
  assert.deepEqual(actualsWindow(new Date("2026-06-15T12:00:00Z")),
    { actualsFrom: "2026-01-01", actualsTo: "2027-01-01" }, "2026: Dec 31 included, no earlier years");
  assert.deepEqual(actualsWindow(new Date("2027-01-01T03:00:00Z")),
    { actualsFrom: "2026-01-01", actualsTo: "2028-01-01" }, "New Year's first sync keeps all of 2026");
  assert.deepEqual(actualsWindow(new Date("2030-03-01T00:00:00Z")),
    { actualsFrom: "2029-01-01", actualsTo: "2031-01-01" }, "rolls forward in later years");
});

test("circuit breaker: an implausibly shrunken roster aborts the sync before any write", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  for (let i = 1; i <= 20; i++) {
    db.run("INSERT INTO ref_person (id,name,role,dept,type,active) VALUES (?,?,?,?,?,1)",
      [i, `Person ${i}`, "TC", "Delivery", "employee"]);
  }
  // Odoo suddenly answers with ONE person (e.g. the API user lost HR access).
  const odoo = fakeOdoo({ "hr.employee": [{ id: 1, name: "Lone Survivor", job_title: "TC", department_id: [1, "Delivery"] }] });
  await assert.rejects(() => syncAll(db, odoo, {}), /mass-deactivate/);
  const n = await db.get("SELECT COUNT(*) AS n FROM ref_person WHERE active = 1");
  assert.equal(Number(n.n), 20, "nothing was deactivated");
  const s = await db.all("SELECT source FROM sync_state");
  assert.equal(s.length, 0, "no merge ran, no freshness rows written");
});

test("circuit breaker: small caches (fresh installs, demos) are exempt", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  for (let i = 1; i <= 5; i++) {
    db.run("INSERT INTO ref_person (id,name,role,dept,type,active) VALUES (?,?,?,?,?,1)",
      [i, `Person ${i}`, "TC", "Delivery", "employee"]);
  }
  const odoo = fakeOdoo({ "hr.employee": [{ id: 1, name: "Only One", job_title: "TC", department_id: [1, "Delivery"] }] });
  const counts = await syncAll(db, odoo, {});
  assert.equal(counts.ref_person, 1, "sync proceeds below the 10-row floor");
});

test("runSync: one at a time, and the outcome lands in sync_state as sync_run", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  let release;
  const gate = new Promise((res) => { release = res; });
  const slow = fakeOdoo({ "hr.employee": [{ id: 1, name: "Ken", job_title: "TC", department_id: [1, "Delivery"] }] },
    { login: async () => { await gate; return 1; } });

  const first = runSync(db, slow);
  await new Promise((r) => setTimeout(r, 20));              // let the first take the lock
  await assert.rejects(() => runSync(db, slow), /already running/, "second caller is turned away");
  release();
  await first;
  const ok = await db.get("SELECT ok, message FROM sync_state WHERE source = 'sync_run'");
  assert.deepEqual(ok, { ok: 1, message: null }, "success recorded");

  // A failing run records the failure (and frees the lock for the next).
  const broken = fakeOdoo({}, { login: async () => { throw new Error("odoo is down"); } });
  await assert.rejects(() => runSync(db, broken), /odoo is down/);
  const bad = await db.get("SELECT ok, message FROM sync_state WHERE source = 'sync_run'");
  assert.equal(bad.ok, 0);
  assert.match(String(bad.message), /odoo is down/);
  // ...and a later success overwrites the failure row.
  await runSync(db, fakeOdoo({}));
  assert.equal((await db.get("SELECT ok FROM sync_state WHERE source = 'sync_run'")).ok, 1);
});

test("pruneHistory: old snapshots thin to Mondays, recent days and recent audit stay", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  const day = (msAgo) => new Date(Date.now() - msAgo).toISOString().slice(0, 10);
  // An old week: a Monday (kept) and the Tuesday after it (pruned).
  const oldAnchor = new Date(Date.now() - 100 * 864e5);
  const monday = new Date(+oldAnchor - ((oldAnchor.getUTCDay() + 6) % 7) * 864e5).toISOString().slice(0, 10);
  const tuesday = new Date(Date.parse(monday) + 864e5).toISOString().slice(0, 10);
  const seedSnap = (d) => db.run(
    "INSERT INTO plan_snapshot (snap_date,resource_key,target_key,month,hours,rate) VALUES (?,?,?,?,?,?)",
    [d, "emp:1", "prj:9", "2026-05-01", 10, 150]);
  seedSnap(monday); seedSnap(tuesday); seedSnap(day(10 * 864e5));
  db.run("INSERT INTO audit_log (at,actor,entity,entity_key,action) VALUES (?,?,?,?,?)",
    [new Date(Date.now() - 500 * 864e5).toISOString(), "x", "allocation", "k", "update"]);
  db.run("INSERT INTO audit_log (at,actor,entity,entity_key,action) VALUES (?,?,?,?,?)",
    [new Date().toISOString(), "x", "allocation", "k", "update"]);

  const out = await pruneHistory(db);
  assert.equal(out.snapshotDaysPruned, 1, "only the old Tuesday goes");
  const left = (await db.all("SELECT DISTINCT snap_date FROM plan_snapshot ORDER BY snap_date")).map((r) => String(r.snap_date).slice(0, 10));
  assert.deepEqual(left, [monday, day(10 * 864e5)], "old Monday and the recent day survive");
  assert.equal(out.auditPruned, 1, "the 500-day-old audit entry goes");
  assert.equal((await db.all("SELECT 1 FROM audit_log")).length, 1);

  // Idempotent — and safe to run right after today's snapshot.
  await takeSnapshot(db);
  const again = await pruneHistory(db);
  assert.deepEqual(again, { snapshotDaysPruned: 0, auditPruned: 0 });
});
