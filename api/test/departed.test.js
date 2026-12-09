"use strict";
/**
 * People who are no longer with us: they stay visible in the reference feed
 * while the plan references them, but can take no NEW hours after their Odoo
 * exit date — leftover forecast can only be cleared.
 */
const test = require("node:test");
const assert = require("node:assert");
const { as, fresh, fm, call: rawCall } = require("./helpers");

process.env.EDITOR_UPNS = "tim@tqstarling.com,sam@tqstarling.com";
const EDITOR = as("tim@tqstarling.com");
const call = (db, method, path, body, headers = EDITOR, query = {}) => rawCall(db, method, path, body, headers, query);

/** A person with an exit date in the middle of the current month. */
async function seedLeaver(db, id = 900) {
  await db.run("INSERT INTO ref_person (id, name, role, dept, type, active, hire_date, end_date) VALUES (?,?,?,?,?,0,?,?)",
    [id, "Departed Dev", "Developer", "Delivery", "employee", "2025-01-06", fm(0) + "-15"]);
  return `emp:${id}`;
}

test("hours after the exit month are rejected with a clear error", async () => {
  const db = fresh();
  const rk = await seedLeaver(db);
  const r = await call(db, "PUT", "/api/allocation", { resourceKey: rk, targetKey: "prj:119", month: fm(1), hours: 40, version: 0 });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /no longer with us/, "names the rule");
  assert.match(r.body.error, /Departed Dev/, "names the person");
  assert.equal((await call(db, "GET", "/api/plan")).body.allocations.length, 0, "nothing written");
});

test("the exit month itself still accepts hours — they worked part of it", async () => {
  const db = fresh();
  const rk = await seedLeaver(db);
  const r = await call(db, "PUT", "/api/allocation", { resourceKey: rk, targetKey: "prj:119", month: fm(0), hours: 20, version: 0 });
  assert.equal(r.status, 200);
  assert.equal(r.body.hours, 20);
});

test("leftover hours after the exit month can still be CLEARED", async () => {
  const db = fresh();
  const rk = await seedLeaver(db);
  // Ghost forecast left behind from before the departure, seeded directly.
  await db.run("INSERT INTO allocation (scenario, resource_key, target_key, month, hours, updated_by, updated_at, version) VALUES ('baseline',?,?,?,80,'x','2026-01-01',1)",
    [rk, "prj:119", fm(2) + "-01"]);
  const r = await call(db, "PUT", "/api/allocation", { resourceKey: rk, targetKey: "prj:119", month: fm(2), hours: 0, version: 1 });
  assert.equal(r.status, 200);
  assert.equal(r.body.deleted, true, "clearing is allowed");
  // ...but editing them to a different positive value is not
  const r2 = await call(db, "PUT", "/api/allocation", { resourceKey: rk, targetKey: "prj:119", month: fm(2), hours: 40, version: 1 });
  assert.equal(r2.status, 400);
});

test("inactive with no recorded exit date = already gone (no new hours at all)", async () => {
  const db = fresh();
  await db.run("INSERT INTO ref_person (id, name, role, dept, type, active) VALUES (901,'Ghost Person','','','employee',0)");
  const r = await call(db, "PUT", "/api/allocation", { resourceKey: "emp:901", targetKey: "prj:119", month: fm(1), hours: 10, version: 0 });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /no longer with us/);
});

test("active people and TBA pools are unaffected by the guard", async () => {
  const db = fresh();
  await db.run("INSERT INTO ref_person (id, name, role, dept, type, active) VALUES (902,'Still Here','','','employee',1)");
  assert.equal((await call(db, "PUT", "/api/allocation", { resourceKey: "emp:902", targetKey: "prj:119", month: fm(1), hours: 10, version: 0 })).status, 200);
  await call(db, "PUT", "/api/tbh", { tbhKey: "pool-1", name: "Pool", role: "Dev", dept: "", start: fm(0), cap: 160, cost: { hourly: 75 } });
  assert.equal((await call(db, "PUT", "/api/allocation", { resourceKey: "tbh:pool-1", targetKey: "prj:119", month: fm(1), hours: 10, version: 0 })).status, 200);
});

test("transfers cannot move hours past someone's exit date", async () => {
  const db = fresh();
  // Still active in Odoo, but the exit date is already set for mid-current-month.
  await db.run("INSERT INTO ref_person (id, name, role, dept, type, active, end_date) VALUES (906,'Leaving Soon','','','employee',1,?)", [fm(0) + "-15"]);
  await db.run("INSERT INTO ref_person (id, name, role, dept, type, active) VALUES (902,'Still Here','','','employee',1)");
  await call(db, "PUT", "/api/allocation", { resourceKey: "emp:902", targetKey: "prj:119", month: fm(1), hours: 50, version: 0 });
  const r = await call(db, "POST", "/api/allocation/transfer",
    { fromResourceKey: "emp:902", toResourceKey: "emp:906", targetKey: "prj:119", moves: [{ month: fm(1), hours: 20 }] });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /no longer with us/);
  // ...while transferring AWAY from the leaver stays possible (cleanup path)
  await db.run("INSERT INTO allocation (scenario, resource_key, target_key, month, hours, updated_by, updated_at, version) VALUES ('baseline',?,?,?,30,'x','2026-01-01',1)",
    ["emp:906", "prj:119", fm(1) + "-01"]);
  const r2 = await call(db, "POST", "/api/allocation/transfer",
    { fromResourceKey: "emp:906", toResourceKey: "emp:902", targetKey: "prj:119", moves: [{ month: fm(1), hours: 30 }] });
  assert.equal(r2.status, 200);
  // An archived (inactive) destination is refused by the route's own roster check.
  const rk = await seedLeaver(db);
  const r3 = await call(db, "POST", "/api/allocation/transfer",
    { fromResourceKey: "emp:902", toResourceKey: rk, targetKey: "prj:119", moves: [{ month: fm(1), hours: 10 }] });
  assert.equal(r3.status, 400);
  assert.match(r3.body.error, /not an active person/);
});

test("reference lists a departed person only while the plan references them", async () => {
  const db = fresh();
  const rk = await seedLeaver(db, 903);                         // inactive, no allocations yet
  await db.run("INSERT INTO ref_person (id, name, role, dept, type, active) VALUES (904,'Unreferenced Leaver','','','employee',0)");
  await db.run("INSERT INTO ref_person (id, name, role, dept, type, active) VALUES (905,'Active Person','','','employee',1)");
  await db.run("INSERT INTO ref_person (id, name, role, dept, type, active) VALUES (906,'Timesheet-Only Leaver','','','employee',0)");
  await db.run("INSERT INTO allocation (scenario, resource_key, target_key, month, hours, updated_by, updated_at, version) VALUES ('baseline',?,?,?,10,'x','2026-01-01',1)",
    [rk, "prj:119", fm(1) + "-01"]);
  await db.run("INSERT INTO ref_actual (employee_id, project_id, month, hours, bill_rate, revenue) VALUES (906, 119, ?, 12, 150, 1800)", [fm(0) + "-01"]);
  const ref = await call(db, "GET", "/api/reference");
  const ids = ref.body.people.map(p => p.id);
  assert.ok(ids.includes(903), "departed with plan hours is listed");
  assert.ok(!ids.includes(904), "departed with no plan hours and no actuals is not");
  assert.ok(ids.includes(906), "departed with only timesheet actuals is listed");
  const leaver = ref.body.people.find(p => p.id === 903);
  assert.equal(leaver.active, false, "flagged inactive");
  assert.equal(leaver.endDate, fm(0) + "-15", "exit date exposed");
  assert.equal(ref.body.people.find(p => p.id === 905).active, true, "active people flagged true");
});

test("sync-side cleanup clears leftover open-month forecast past the exit", async () => {
  const { clearDepartedForecast } = require("../src/store");
  const db = fresh();
  const seed = (rk, mk, hours) => db.run(
    "INSERT INTO allocation (scenario, resource_key, target_key, month, hours, updated_by, updated_at, version) VALUES ('baseline',?,?,?,?,'x','2026-01-01',1)",
    [rk, "prj:119", mk + "-01", hours]);
  // 1) archived leaver, exit mid-current-month: past + exit month stay, later months go
  const rk = await seedLeaver(db);                            // end_date = fm(0)-15
  await seed(rk, fm(-1), 100); await seed(rk, fm(0), 60); await seed(rk, fm(1), 40); await seed(rk, fm(2), 40);
  // 2) archived, no exit date on record: everything from the current month on goes
  await db.run("INSERT INTO ref_person (id, name, role, dept, type, active) VALUES (901,'Ghost Person','','','employee',0)");
  await seed("emp:901", fm(-1), 50); await seed("emp:901", fm(0), 50);
  // 3) still active but exit date already set for NEXT month: only months past it go
  await db.run("INSERT INTO ref_person (id, name, role, dept, type, active, end_date) VALUES (906,'Leaving Soon','','','employee',1,?)", [fm(1) + "-15"]);
  await seed("emp:906", fm(1), 80); await seed("emp:906", fm(2), 80);
  // 4) a normal active person is never touched
  await db.run("INSERT INTO ref_person (id, name, role, dept, type, active) VALUES (902,'Still Here','','','employee',1)");
  await seed("emp:902", fm(2), 120);

  const cleared = await clearDepartedForecast(db, { upn: "system@odoo-sync" });
  assert.equal(cleared, 4, "fm(1)+fm(2) of the leaver, fm(0) of the ghost, fm(2) of the pre-announced");
  const left = (await db.all("SELECT resource_key, month FROM allocation ORDER BY resource_key, month"))
    .map(r => `${r.resource_key}|${String(r.month).slice(0, 7)}`);
  assert.deepEqual(left, [
    `${rk}|${fm(-1)}`, `${rk}|${fm(0)}`,       // leaver's history + exit month
    `emp:901|${fm(-1)}`,                       // ghost's history
    `emp:902|${fm(2)}`,                        // active person untouched
    `emp:906|${fm(1)}`,                        // works through the exit month
  ]);
  const audits = await db.all("SELECT entity_key FROM audit_log WHERE actor = 'system@odoo-sync' AND entity = 'allocation' AND action = 'delete'");
  assert.equal(audits.length, 4, "every cleared row is audited");
  // idempotent: a second run finds nothing
  assert.equal(await clearDepartedForecast(db, { upn: "system@odoo-sync" }), 0);
});
