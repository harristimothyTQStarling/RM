"use strict";
/**
 * Milestone billing — the contract:
 *   - ref_milestone is a read-only Odoo snapshot; WHICH month a milestone's
 *     revenue lands in is app-side (milestone_month, editor-set)
 *   - billing type: sync-detected on projects, editor override on any target
 *   - getReference merges both so the UI gets billingType + placed milestones
 */
const test = require("node:test");
const assert = require("node:assert");
const { as, fresh, fm, call } = require("./helpers");
const store = require("../src/store");

process.env.EDITOR_UPNS = "tim@tqstarling.com";
const TIM = as("tim@tqstarling.com");
const JANE = as("jane@tqstarling.com");

function seed(db) {
  db.run("INSERT INTO ref_project (id,name,client,billable,active,billing_type) VALUES (128,'Advocate Health - BCM','Advocate Health',1,1,'milestone')");
  db.run("INSERT INTO ref_project (id,name,client,billable,active,billing_type) VALUES (119,'Bain T&M','Bain',1,1,'tm')");
  db.run("INSERT INTO ref_opportunity (id,name,client,stage,active) VALUES (301,'Fixed Fee Deal','Acme','Negotiate',1)");
  db.run("INSERT INTO ref_milestone (id,project_id,name,amount,reached) VALUES (2,128,'Phase 2',46500,0)");
  db.run("INSERT INTO ref_milestone (id,project_id,name,amount,reached) VALUES (3,128,'Phase 3',27000,1)");
}

test("milestone month placement: set, move, clear; editors only; validated", async () => {
  const db = fresh(); seed(db);
  const mon = fm(1);

  assert.equal((await call(db, "PUT", "/api/milestone/month", { milestoneId: 2, month: mon }, JANE)).status, 403, "viewers cannot schedule");
  assert.equal((await call(db, "PUT", "/api/milestone/month", { milestoneId: 999, month: mon }, TIM)).status, 400, "unknown milestone rejected");
  assert.equal((await call(db, "PUT", "/api/milestone/month", { milestoneId: 2, month: "nope" }, TIM)).status, 400, "bad month rejected");

  const r = await call(db, "PUT", "/api/milestone/month", { milestoneId: 2, month: mon }, TIM);
  assert.deepEqual({ s: r.status, m: r.body.month }, { s: 200, m: mon });

  let ref = await store.getReference(db);
  assert.equal(ref.milestones.find(m => m.id === 2).month, mon, "placement reaches the UI");
  assert.equal(ref.milestones.find(m => m.id === 3).month, null, "unscheduled milestone has no month");
  assert.deepEqual(ref.milestones.map(m => [m.id, m.amount, m.reached]), [[2, 46500, false], [3, 27000, true]]);

  const mon2 = fm(3);
  await call(db, "PUT", "/api/milestone/month", { milestoneId: 2, month: mon2 }, TIM);
  await call(db, "PUT", "/api/milestone/month", { milestoneId: 3, month: null }, TIM);   // clearing the unset one is a no-op
  ref = await store.getReference(db);
  assert.equal(ref.milestones.find(m => m.id === 2).month, mon2, "moved");
  const log = await db.all("SELECT action, old_value, new_value FROM audit_log WHERE entity='milestone'");
  assert.deepEqual(log.map(l => l.action), ["schedule", "schedule"], "placements audited");
});

test("odoo due date is the default placement; in-app placement overrides it", async () => {
  const db = fresh(); seed(db);
  await db.run("INSERT INTO ref_milestone (id,project_id,name,amount,reached,deadline) VALUES (4,128,'Phase 4',20000,0,?)", [fm(2) + "-15"]);

  let ref = await store.getReference(db);
  let m4 = ref.milestones.find(m => m.id === 4);
  assert.deepEqual({ month: m4.month, placed: m4.placed, deadline: m4.deadline },
    { month: fm(2), placed: false, deadline: fm(2) + "-15" }, "falls back to the due date's month");
  assert.equal(ref.milestones.find(m => m.id === 2).month, null, "no due date + no placement = unscheduled");

  await call(db, "PUT", "/api/milestone/month", { milestoneId: 4, month: fm(5) }, TIM);
  m4 = (await store.getReference(db)).milestones.find(m => m.id === 4);
  assert.deepEqual({ month: m4.month, placed: m4.placed }, { month: fm(5), placed: true }, "placement wins over the due date");

  await call(db, "PUT", "/api/milestone/month", { milestoneId: 4, month: null }, TIM);
  m4 = (await store.getReference(db)).milestones.find(m => m.id === 4);
  assert.deepEqual({ month: m4.month, placed: m4.placed }, { month: fm(2), placed: false }, "clearing reverts to the due date");
});

test("billing type: sync detection serves projects, override forces any target", async () => {
  const db = fresh(); seed(db);
  let ref = await store.getReference(db);
  assert.equal(ref.projects.find(p => p.id === 128).billingType, "milestone", "sync-detected");
  assert.equal(ref.projects.find(p => p.id === 119).billingType, "tm");
  assert.equal(ref.opportunities.find(o => o.id === 301).billingType, "tm", "opps default to T&M");

  assert.equal((await call(db, "PUT", "/api/billing-type", { targetKey: "crm:301", btype: "milestone" }, JANE)).status, 403);
  assert.equal((await call(db, "PUT", "/api/billing-type", { targetKey: "bogus", btype: "milestone" }, TIM)).status, 400);
  assert.equal((await call(db, "PUT", "/api/billing-type", { targetKey: "crm:301", btype: "fixed" }, TIM)).status, 400);

  assert.equal((await call(db, "PUT", "/api/billing-type", { targetKey: "crm:301", btype: "milestone" }, TIM)).status, 200);
  assert.equal((await call(db, "PUT", "/api/billing-type", { targetKey: "prj:128", btype: "tm" }, TIM)).status, 200, "override can force T&M over detection");
  ref = await store.getReference(db);
  assert.equal(ref.opportunities.find(o => o.id === 301).billingType, "milestone");
  assert.equal(ref.projects.find(p => p.id === 128).billingType, "tm", "override wins");

  assert.equal((await call(db, "PUT", "/api/billing-type", { targetKey: "prj:128", btype: null }, TIM)).status, 200, "null returns to auto");
  ref = await store.getReference(db);
  assert.equal(ref.projects.find(p => p.id === 128).billingType, "milestone", "back to sync detection");
});

test("a billing override moves with the forecast when a CRM opp converts", async () => {
  const db = fresh(); seed(db);
  db.run("INSERT INTO allocation (scenario,resource_key,target_key,month,hours,updated_by,updated_at,version) VALUES ('baseline','emp:1','crm:301',?,40,'x','2026-01-01',1)", [`${fm(1)}-01`]);
  await call(db, "PUT", "/api/billing-type", { targetKey: "crm:301", btype: "milestone" }, TIM);

  await store.mapOpportunityToProject(db, { upn: "tim@tqstarling.com" }, 301, 119);
  const ref = await store.getReference(db);
  assert.equal(ref.projects.find(p => p.id === 119).billingType, "milestone", "tag travelled crm:301 -> prj:119");
  assert.equal((await db.all("SELECT 1 FROM billing_override WHERE target_key='crm:301'")).length, 0, "nothing stranded");
});

test("revenue targets: TARGET_UPNS-only upsert (default tim@), round-trip via plan, clear, validation", async () => {
  const db = fresh();
  delete process.env.TARGET_UPNS;   // default: tim only
  assert.equal((await call(db, "PUT", "/api/target", { month: "2027-01", amount: 662065 }, JANE)).status, 403, "viewers cannot set targets");
  const AMY = as("amy@tqstarling.com");   // an EDITOR who is not tim
  process.env.EDITOR_UPNS = "tim@tqstarling.com,amy@tqstarling.com";
  assert.equal((await call(db, "PUT", "/api/target", { month: "2027-01", amount: 662065 }, AMY)).status, 403, "editors other than tim cannot set targets");
  process.env.EDITOR_UPNS = "tim@tqstarling.com";
  process.env.TARGET_UPNS = "";    // fail closed
  assert.equal((await call(db, "PUT", "/api/target", { month: "2027-01", amount: 1 }, TIM)).status, 403, "empty allowlist denies everyone");
  delete process.env.TARGET_UPNS;
  assert.equal((await call(db, "PUT", "/api/target", { month: "nope", amount: 1 }, TIM)).status, 400);
  assert.equal((await call(db, "PUT", "/api/target", { month: "2027-01", amount: -5 }, TIM)).status, 400);

  assert.equal((await call(db, "PUT", "/api/target", { month: "2027-01", amount: 662065 }, TIM)).status, 200);
  assert.equal((await call(db, "PUT", "/api/target", { month: "2027-02", amount: 735859 }, TIM)).status, 200);
  assert.equal((await call(db, "PUT", "/api/target", { month: "2027-01", amount: 700000 }, TIM)).status, 200, "upsert overwrites");

  let plan = await call(db, "GET", "/api/plan", null, JANE);
  assert.deepEqual(plan.body.targets.sort((a, b) => a.month.localeCompare(b.month)),
    [{ month: "2027-01", amount: 700000 }, { month: "2027-02", amount: 735859 }], "targets served to every signed-in user");

  assert.equal((await call(db, "PUT", "/api/target", { month: "2027-02", amount: null }, TIM)).status, 200, "null clears");
  plan = await call(db, "GET", "/api/plan", null, TIM);
  assert.deepEqual(plan.body.targets, [{ month: "2027-01", amount: 700000 }]);
});

test("impossible months are rejected everywhere (no orphan rows)", async () => {
  const db = fresh();
  assert.equal((await call(db, "PUT", "/api/target", { month: "2027-13", amount: 5 }, TIM)).status, 400, "month 13 target refused");
  assert.equal((await call(db, "PUT", "/api/target", { month: "2027-00", amount: 5 }, TIM)).status, 400);
  assert.equal((await call(db, "PUT", "/api/allocation", { resourceKey: "emp:1", targetKey: "prj:9", month: "2099-13", hours: 5, version: 0 }, TIM)).status, 400, "month 13 allocation refused");
  assert.equal((await db.all("SELECT * FROM revenue_target")).length + (await db.all("SELECT * FROM allocation")).length, 0, "nothing stored");
  assert.equal((await call(db, "PUT", "/api/target", { month: "2027-12", amount: 5 }, TIM)).status, 200, "valid months still work");
});
