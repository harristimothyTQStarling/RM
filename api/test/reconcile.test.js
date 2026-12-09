"use strict";
/**
 * Closed-CRM reconciliation: forecast parked on an opportunity that has closed in
 * Odoo is NEVER moved by the sync. A confidently LOST deal (stage Lost, or
 * archived with probability 0 and not won) has its forecast removed entirely —
 * it never becomes work. Everything else is flagged needs_project and waits for
 * an editor to map it to the delivery project by hand (mapOpportunityToProject).
 * Automatic migration was removed deliberately: a name-based match can pick the
 * wrong same-client project.
 */
const test = require("node:test");
const assert = require("node:assert");
const { open } = require("../src/db");
const { reconcileClosedCrm } = require("../src/odoo");
const { reassignAllocations, mapOpportunityToProject, getReference } = require("../src/store");

const U = { upn: "tester@tqstarling.com" };

function seedAlloc(db, resourceKey, targetKey, month, hours) {
  db.run(
    "INSERT INTO allocation (scenario,resource_key,target_key,month,hours,updated_by,updated_at,version) VALUES ('baseline',?,?,?,?,?,'2026-01-01 00:00:00',1)",
    [resourceKey, targetKey, `${month}-01`, hours, U.upn]
  );
}
const allocOf = (db, targetKey) =>
  db.all("SELECT resource_key, target_key, substr(month,1,7) AS m, hours FROM allocation WHERE target_key=? ORDER BY resource_key,m", [targetKey]);

// Fake Odoo whose search_read honours the [["id","in",[…]]] domain on crm.lead,
// returning archived (closed) opportunities the normal readOpportunities() skips.
// probability defaults to 100 so only an explicit 0 can read as "mark as lost".
function fakeOdoo(closed) {
  return {
    searchRead: async (model, domain = []) => {
      if (model !== "crm.lead") return [];
      const idIn = (domain.find((d) => d[0] === "id" && d[1] === "in") || [])[2] || [];
      return idIn.filter((id) => closed[id]).map((id) => ({
        id: Number(id), name: closed[id].name,
        partner_id: closed[id].client ? [1, closed[id].client] : false,
        stage_id: [9, closed[id].stage || "Won"],
        active: closed[id].active !== undefined ? closed[id].active : false,
        probability: closed[id].probability !== undefined ? closed[id].probability : 100,
      }));
    },
  };
}

test("a closed opp is only FLAGGED — forecast never moves on sync, even with an obvious match", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  seedAlloc(db, "emp:110", "crm:222", "2026-08", 100);
  seedAlloc(db, "emp:110", "crm:222", "2026-09", 120);
  // The delivery project exists in the cache with the SAME name and client — the
  // old auto-matcher would have migrated. The sync must still only flag.
  db.run("INSERT INTO ref_project (id,name,client,billable,active) VALUES (119,'Advocate Health Implementation','Advocate Health',1,1)");

  const odoo = fakeOdoo({ 222: { name: "Advocate Health Implementation", client: "Advocate Health" } });
  const r = await reconcileClosedCrm(db, odoo, new Set());   // 222 not open => closed

  assert.deepEqual(r, { flagged: 1, lost: 0, closed: 1 });
  assert.equal(allocOf(db, "prj:119").length, 0, "nothing moved onto the project");
  assert.deepEqual(allocOf(db, "crm:222").map((x) => [x.m, x.hours]), [["2026-08", 100], ["2026-09", 120]],
    "forecast stays parked on the opp");
  const row = db.get("SELECT stage, active, needs_project FROM ref_opportunity WHERE id=222");
  assert.deepEqual(row, { stage: "Won", active: 1, needs_project: 1 }, "flagged for manual mapping");
});

test("a LOST deal's forecast is removed entirely — CRM key only, satellites included", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  seedAlloc(db, "emp:110", "crm:223", "2026-08", 80);     // past and future months both go
  seedAlloc(db, "emp:110", "crm:223", "2099-01", 40);
  seedAlloc(db, "emp:110", "prj:119", "2026-08", 10);     // real project forecast is untouched
  db.run("INSERT INTO bill_rate (scenario,resource_key,target_key,rate,updated_by,updated_at,version) VALUES ('baseline','emp:110','crm:223',170,'x','2026-01-01 00:00:00',1)");
  db.run("INSERT INTO proposed_hire (scenario,resource_key,target_key,name,updated_by,updated_at) VALUES ('baseline','emp:110','crm:223','Jane Candidate','x','2026-01-01 00:00:00')");

  const odoo = fakeOdoo({ 223: { name: "Mystery Deal", client: "Nobody Inc", stage: "Lost" } });
  const r = await reconcileClosedCrm(db, odoo, new Set());

  assert.deepEqual(r, { flagged: 0, lost: 1, closed: 1 });
  assert.equal(allocOf(db, "crm:223").length, 0, "forecast gone");
  assert.deepEqual(allocOf(db, "prj:119").map((x) => x.hours), [10], "project forecast untouched");
  assert.equal(db.all("SELECT 1 FROM bill_rate WHERE target_key='crm:223'").length, 0);
  assert.equal(db.all("SELECT 1 FROM proposed_hire WHERE target_key='crm:223'").length, 0);
  const row = db.get("SELECT active, needs_project FROM ref_opportunity WHERE id=223");
  assert.deepEqual(row, { active: 0, needs_project: 0 }, "retired, not flagged");
  const ref = await getReference(db);
  assert.equal(ref.opportunities.find((o) => o.id === 223), undefined, "gone from the UI");
  const dels = db.all("SELECT 1 FROM audit_log WHERE entity='allocation' AND action='delete' AND actor='system@odoo-sync'");
  assert.equal(dels.length, 2, "every removed forecast row is audited");
  assert.equal(db.all("SELECT 1 FROM audit_log WHERE entity='opportunity' AND action='lost-cleared'").length, 1);
});

test("Odoo's mark-as-lost shape (archived, probability 0, stage unchanged) also clears", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  seedAlloc(db, "emp:110", "crm:224", "2026-08", 60);
  const odoo = fakeOdoo({ 224: { name: "Died In Propose", client: "Acme", stage: "Propose", active: false, probability: 0 } });
  const r = await reconcileClosedCrm(db, odoo, new Set());
  assert.deepEqual(r, { flagged: 0, lost: 1, closed: 1 });
  assert.equal(allocOf(db, "crm:224").length, 0);
});

test("ambiguous closes are flagged, never cleared: archived with probability left, or Odoo unreachable", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  seedAlloc(db, "emp:110", "crm:225", "2026-08", 50);     // archived but probability 50
  seedAlloc(db, "emp:110", "crm:226", "2026-08", 30);     // not in Odoo's answer at all
  const odoo = fakeOdoo({ 225: { name: "Half Dead", client: "Acme", stage: "Negotiate", active: false, probability: 50 } });
  const r = await reconcileClosedCrm(db, odoo, new Set());
  assert.deepEqual(r, { flagged: 2, lost: 0, closed: 2 });
  assert.equal(allocOf(db, "crm:225").length, 1, "forecast kept");
  assert.equal(allocOf(db, "crm:226").length, 1, "forecast kept on the unfetchable opp");
  assert.equal(db.get("SELECT needs_project FROM ref_opportunity WHERE id=225").needs_project, 1);
  assert.equal(db.get("SELECT needs_project FROM ref_opportunity WHERE id=226").needs_project, 1);
});

test("a flagged opp stays flagged across syncs until an editor maps it", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  seedAlloc(db, "emp:110", "crm:223", "2026-08", 80);
  const odoo = fakeOdoo({ 223: { name: "Northwind Rollout", client: "Northwind" } });

  await reconcileClosedCrm(db, odoo, new Set());             // sync 1: flagged
  assert.equal(db.get("SELECT needs_project FROM ref_opportunity WHERE id=223").needs_project, 1);

  await reconcileClosedCrm(db, odoo, new Set());             // sync 2: still flagged, still parked
  assert.equal(db.get("SELECT needs_project FROM ref_opportunity WHERE id=223").needs_project, 1);
  assert.equal(allocOf(db, "crm:223").length, 1);

  // ...then the human maps it: forecast moves, opp retires.
  db.run("INSERT INTO ref_project (id,name,client,billable,active) VALUES (501,'Northwind Rollout','Northwind',1,1)");
  await mapOpportunityToProject(db, U, 223, 501);
  assert.equal(allocOf(db, "crm:223").length, 0);
  assert.deepEqual(allocOf(db, "prj:501").map((x) => x.hours), [80]);
  assert.equal(db.get("SELECT active, needs_project FROM ref_opportunity WHERE id=223").needs_project, 0);
});

test("manual map into an existing project cell SUMS rather than dropping hours", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  seedAlloc(db, "emp:110", "crm:222", "2026-08", 40);   // forecast on the opp
  seedAlloc(db, "emp:110", "prj:119", "2026-08", 10);   // someone also forecast the real project
  db.run("INSERT INTO ref_opportunity (id,name,client,stage,active,needs_project) VALUES (222,'Advocate Health','Advocate Health','Won',1,1)");

  const out = await mapOpportunityToProject(db, U, 222, 119);
  assert.equal(out.merged, 1);
  assert.equal(allocOf(db, "crm:222").length, 0);
  assert.deepEqual(allocOf(db, "prj:119").map((x) => x.hours), [50], "40 + 10 merged");
});

test("an opp that is still OPEN is left untouched", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  seedAlloc(db, "emp:110", "crm:222", "2026-08", 100);
  const odoo = fakeOdoo({});   // never consulted

  const r = await reconcileClosedCrm(db, odoo, new Set([222]));   // 222 in the open set
  assert.deepEqual(r, { flagged: 0, lost: 0, closed: 0 });
  assert.equal(allocOf(db, "crm:222").length, 1);
});

test("mapOpportunityToProject moves the forecast and retires the opp from the UI", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  seedAlloc(db, "emp:110", "crm:223", "2026-08", 80);
  // a flagged opp as reconcile would have left it, plus the target project in cache
  db.run("INSERT INTO ref_opportunity (id,name,client,stage,active,needs_project) VALUES (223,'Mystery Deal','Nobody','Lost',1,1)");
  db.run("INSERT INTO ref_project (id,name,client,billable,active) VALUES (777,'Rescued Project','Nobody',1,1)");

  const out = await mapOpportunityToProject(db, U, 223, 777);
  assert.deepEqual({ moved: out.moved, from: out.from, to: out.to }, { moved: 1, from: "crm:223", to: "prj:777" });
  assert.equal(allocOf(db, "crm:223").length, 0);
  assert.deepEqual(allocOf(db, "prj:777").map((x) => x.hours), [80]);

  const ref = await getReference(db);
  assert.equal(ref.opportunities.find((o) => o.id === 223), undefined, "retired opp (active=0) no longer surfaces");
  const log = db.all("SELECT action FROM audit_log WHERE entity='opportunity'");
  assert.deepEqual(log.map((l) => l.action), ["map"]);
});

test("getReference exposes the CRM planning window (expected start / months)", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  db.run("INSERT INTO ref_opportunity (id,name,client,stage,active,expected_start,expected_months) VALUES (301,'Windowed Opp','Acme','Negotiate',1,'2026-08-27',7)");
  db.run("INSERT INTO ref_opportunity (id,name,client,stage,active) VALUES (302,'Bare Opp','Acme','Qualify',1)");
  const ref = await getReference(db);
  const a = ref.opportunities.find((o) => o.id === 301);
  assert.deepEqual({ s: a.expectedStart, m: a.expectedMonths }, { s: "2026-08", m: 7 }, "date truncated to YYYY-MM");
  const b = ref.opportunities.find((o) => o.id === 302);
  assert.deepEqual({ s: b.expectedStart, m: b.expectedMonths }, { s: null, m: 0 }, "missing fields -> null/0 so the UI skips the check");
});

/* ---- the pair-keyed satellites (bill rate, proposed hire) move too ---- */

function seedRate(db, resourceKey, targetKey, rate) {
  db.run("INSERT INTO bill_rate (scenario,resource_key,target_key,rate,updated_by,updated_at,version) VALUES ('baseline',?,?,?,?,'2026-01-01 00:00:00',1)",
    [resourceKey, targetKey, rate, U.upn]);
}
const rateOf = (db, resourceKey, targetKey) =>
  db.get("SELECT rate FROM bill_rate WHERE scenario='baseline' AND resource_key=? AND target_key=?", [resourceKey, targetKey]);

test("manual map carries the bill rate and the proposed-hire note", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  seedAlloc(db, "emp:110", "crm:223", "2026-08", 80);
  seedAlloc(db, "tbh:tba-technical-consultant-onshore", "crm:223", "2026-09", 40);
  seedRate(db, "emp:110", "crm:223", 170);
  seedRate(db, "tbh:tba-technical-consultant-onshore", "crm:223", 150);
  db.run("INSERT INTO proposed_hire (scenario,resource_key,target_key,name,updated_by,updated_at) VALUES ('baseline','tbh:tba-technical-consultant-onshore','crm:223','Jane Candidate',?,'2026-01-01 00:00:00')", [U.upn]);
  db.run("INSERT INTO ref_opportunity (id,name,client,stage,active,needs_project) VALUES (223,'Mystery Deal','Nobody','Lost',1,1)");
  db.run("INSERT INTO ref_project (id,name,client,billable,active) VALUES (777,'Rescued Project','Nobody',1,1)");

  const out = await mapOpportunityToProject(db, U, 223, 777);
  assert.equal(out.ratesMoved, 2);
  assert.equal(Number(rateOf(db, "emp:110", "prj:777").rate), 170);
  assert.equal(Number(rateOf(db, "tbh:tba-technical-consultant-onshore", "prj:777").rate), 150);
  const prop = db.get("SELECT name FROM proposed_hire WHERE target_key='prj:777'");
  assert.equal(prop.name, "Jane Candidate", "proposed-hire note follows the pool's forecast");
  assert.equal(db.all("SELECT 1 FROM bill_rate WHERE target_key='crm:223'").length, 0);
  assert.equal(db.all("SELECT 1 FROM proposed_hire WHERE target_key='crm:223'").length, 0);
});

test("a rate already set on the destination pair wins; the source row is removed", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  seedAlloc(db, "emp:110", "crm:222", "2026-08", 40);
  seedRate(db, "emp:110", "crm:222", 160);
  seedRate(db, "emp:110", "prj:119", 185);   // the project pair was priced deliberately

  const out = await reassignAllocations(db, U, "crm:222", "prj:119");
  assert.equal(out.ratesMoved, 0);
  assert.equal(Number(rateOf(db, "emp:110", "prj:119").rate), 185, "deliberate project rate kept");
  assert.equal(rateOf(db, "emp:110", "crm:222"), undefined, "stranded source row cleaned up");
});

test("reassignAllocations audits every move", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  seedAlloc(db, "emp:110", "crm:222", "2026-08", 100);
  const out = await reassignAllocations(db, U, "crm:222", "prj:119");
  assert.deepEqual(out, { moved: 1, merged: 0, ratesMoved: 0 });
  const log = db.all("SELECT action, old_value, new_value FROM audit_log WHERE entity='allocation'");
  assert.equal(log.length, 1);
  assert.deepEqual(log[0], { action: "reassign", old_value: "crm:222", new_value: "prj:119" });
});
