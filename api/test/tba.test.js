"use strict";
/**
 * To-Be-Assigned pools: one demand-only pool per (role, shore) — the same role
 * on- and offshore are DIFFERENT pools. normalizeTbaPools converts historical
 * To-Be-Hired seats: classifies unlabelled seats by average bill rate (< $100/hr
 * => offshore), renames to "TBA - <role> (Onshore|Offshore)", merges same-group
 * seats (summing allocation collisions), drops capacity/start. Idempotent.
 */
const test = require("node:test");
const assert = require("node:assert");
const { open } = require("../src/db");
const { normalizeTbaPools, moveTbaTarget, roleSlug, tbaName, normShore } = require("../src/store");
const U = { upn: "tim@tqstarling.com" };

const seedSeat = (db, key, name, role, opts = {}) =>
  db.run("INSERT INTO tbh (scenario,tbh_key,name,role,dept,shore,start_month,capacity,updated_by,updated_at,version) VALUES ('baseline',?,?,?,?,?,?,?,'x','2026-01-01',1)",
    [key, name, role, opts.dept || "", opts.shore || "", opts.start || null, opts.cap ?? null]);
const seedAlloc = (db, rk, tgt, month, hours) =>
  db.run("INSERT INTO allocation (scenario,resource_key,target_key,month,hours,updated_by,updated_at,version) VALUES ('baseline',?,?,?,?, 'x','2026-01-01',1)", [rk, tgt, `${month}-01`, hours]);
const seedRate = (db, rk, tgt, rate) =>
  db.run("INSERT INTO bill_rate (scenario,resource_key,target_key,rate,updated_by,updated_at,version) VALUES ('baseline',?,?,?, 'x','2026-01-01',1)", [rk, tgt, rate]);

test("slug, naming and shore normalization", () => {
  assert.equal(roleSlug("Technical Consultant"), "tba-technical-consultant-onshore", "shore defaults onshore");
  assert.equal(roleSlug("Technical Consultant", "Offshore"), "tba-technical-consultant-offshore");
  assert.equal(roleSlug("  "), "tba-unassigned-onshore");
  assert.equal(tbaName("Technical Consultant"), "TBA - Technical Consultant (Onshore)");
  assert.equal(tbaName("Technical Consultant", "offshore"), "TBA - Technical Consultant (Offshore)");
  assert.equal(normShore("OFFSHORE "), "offshore");
  assert.equal(normShore("anything else"), "onshore");
});

test("same role, different rates: <$100 seats become the OFFSHORE pool, others onshore", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  seedSeat(db, "imp-jason", "To Hire - TC #1", "Technical Consultant");           // rate 150 -> onshore
  seedSeat(db, "imp-dilip", "To Hire - TC #2", "Technical Consultant");           // rate 44  -> offshore
  seedAlloc(db, "tbh:imp-jason", "prj:101", "2026-09", 100);
  seedAlloc(db, "tbh:imp-dilip", "prj:101", "2026-09", 80);
  seedRate(db, "tbh:imp-jason", "prj:101", 150);
  seedRate(db, "tbh:imp-dilip", "prj:101", 44);

  await normalizeTbaPools(db);
  const pools = db.all("SELECT tbh_key, name, shore FROM tbh ORDER BY tbh_key");
  assert.deepEqual(pools, [
    { tbh_key: "tba-technical-consultant-offshore", name: "TBA - Technical Consultant (Offshore)", shore: "offshore" },
    { tbh_key: "tba-technical-consultant-onshore",  name: "TBA - Technical Consultant (Onshore)",  shore: "onshore" },
  ], "one pool per (role, shore) — NOT merged together");
  const on = db.get("SELECT hours FROM allocation WHERE resource_key='tbh:tba-technical-consultant-onshore'");
  const off = db.get("SELECT hours FROM allocation WHERE resource_key='tbh:tba-technical-consultant-offshore'");
  assert.deepEqual([on.hours, off.hours], [100, 80], "each pool keeps its own hours");
});

test("same (role, shore) seats merge, collisions sum, demand-only; idempotent", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  seedSeat(db, "a1", "TC A", "Technical Consultant", { start: "2026-09-01", cap: 160 });
  seedSeat(db, "a2", "TC B", "Technical Consultant");
  seedAlloc(db, "tbh:a1", "prj:101", "2026-09", 100);
  seedAlloc(db, "tbh:a2", "prj:101", "2026-09", 60);      // collision -> 160
  seedRate(db, "tbh:a1", "prj:101", 150);
  seedRate(db, "tbh:a2", "prj:101", 175);                 // both >=100 -> same onshore pool

  const r1 = await normalizeTbaPools(db);
  assert.deepEqual({ merged: r1.merged, renamed: r1.renamed }, { merged: 1, renamed: 1 });
  const pools = db.all("SELECT tbh_key, shore, start_month, capacity FROM tbh");
  assert.deepEqual(pools, [{ tbh_key: "tba-technical-consultant-onshore", shore: "onshore", start_month: null, capacity: null }]);
  const a = db.get("SELECT hours FROM allocation WHERE resource_key='tbh:tba-technical-consultant-onshore'");
  assert.equal(a.hours, 160, "collision summed");

  const r2 = await normalizeTbaPools(db);
  assert.deepEqual({ merged: r2.merged, renamed: r2.renamed }, { merged: 0, renamed: 0 }, "idempotent");
});

test("an explicit shore label wins over the rate heuristic", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  seedSeat(db, "b1", "cheap onshore", "Senior QA", { shore: "onshore" });
  seedRate(db, "tbh:b1", "prj:103", 60);                  // <100 but labelled onshore
  await normalizeTbaPools(db);
  const p = db.get("SELECT tbh_key, shore FROM tbh");
  assert.deepEqual(p, { tbh_key: "tba-senior-qa-onshore", shore: "onshore" }, "label respected, heuristic skipped");
});

test("no rates -> onshore; blank role pools as Unassigned", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  seedSeat(db, "a", "TBH · Solutions Architect", "Solutions Architect");
  seedSeat(db, "b", "RESOURCE 3", "");
  await normalizeTbaPools(db);
  const pools = db.all("SELECT tbh_key, name FROM tbh ORDER BY tbh_key");
  assert.deepEqual(pools, [
    { tbh_key: "tba-solutions-architect-onshore", name: "TBA - Solutions Architect (Onshore)" },
    { tbh_key: "tba-unassigned-onshore", name: "TBA - Unassigned (Onshore)" },
  ]);
});

test("numbered seat pools of the same role survive normalization un-merged", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  // Base pool + a deliberate second open seat, both on the SAME project — the
  // whole point of seats. The normalizer must never fold #2 back into the base.
  seedSeat(db, "tba-technical-consultant-onshore", "TBA - Technical Consultant (Onshore)", "Technical Consultant", { shore: "onshore" });
  seedSeat(db, "tba-technical-consultant-onshore-2", "TBA - Technical Consultant (Onshore) #2", "Technical Consultant", { shore: "onshore" });
  seedAlloc(db, "tbh:tba-technical-consultant-onshore", "prj:101", "2026-11", 160);
  seedAlloc(db, "tbh:tba-technical-consultant-onshore-2", "prj:101", "2026-11", 120);
  seedRate(db, "tbh:tba-technical-consultant-onshore", "prj:101", 150);
  seedRate(db, "tbh:tba-technical-consultant-onshore-2", "prj:101", 165);

  const r = await normalizeTbaPools(db);
  assert.deepEqual({ merged: r.merged, renamed: r.renamed }, { merged: 0, renamed: 0 }, "nothing to fix");
  const pools = db.all("SELECT tbh_key, name FROM tbh ORDER BY tbh_key");
  assert.deepEqual(pools, [
    { tbh_key: "tba-technical-consultant-onshore", name: "TBA - Technical Consultant (Onshore)" },
    { tbh_key: "tba-technical-consultant-onshore-2", name: "TBA - Technical Consultant (Onshore) #2" },
  ], "both pools remain");
  const cells = db.all("SELECT resource_key, hours FROM allocation ORDER BY resource_key");
  assert.deepEqual(cells.map(c => [c.resource_key, c.hours]),
    [["tbh:tba-technical-consultant-onshore", 160], ["tbh:tba-technical-consultant-onshore-2", 120]],
    "two lines of the same role coexist on one project");
});

test("a seat pool out of shape is re-named and made demand-only, not merged", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  seedSeat(db, "tba-senior-qa-onshore", "TBA - Senior QA (Onshore)", "Senior QA", { shore: "onshore" });
  seedSeat(db, "tba-senior-qa-onshore-3", "my extra QA seat", "Senior QA", { shore: "onshore", start: "2026-09-01", cap: 160 });
  const r = await normalizeTbaPools(db);
  assert.deepEqual({ merged: r.merged, renamed: r.renamed }, { merged: 0, renamed: 1 });
  const seat = db.get("SELECT name, start_month, capacity FROM tbh WHERE tbh_key='tba-senior-qa-onshore-3'");
  assert.deepEqual(seat, { name: "TBA - Senior QA (Onshore) #3", start_month: null, capacity: null });
});

test("a role whose NAME ends in a number is not mistaken for a seat", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  // slug ends in the shore word, so "...-2" can only come from the seat suffix
  seedSeat(db, "x1", "TBH seat", "Consultant Level 2", { shore: "onshore" });
  seedSeat(db, "x2", "TBH seat b", "Consultant Level 2", { shore: "onshore" });
  const r = await normalizeTbaPools(db);
  assert.equal(r.merged, 1, "duplicate pools of the literal role still merge");
  const p = db.all("SELECT tbh_key FROM tbh");
  assert.deepEqual(p, [{ tbh_key: "tba-consultant-level-2-onshore" }]);
});

test("moveTbaTarget: one project moves to the other-shore pool, rest stays", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  seedSeat(db, "tba-technical-consultant-onshore", "TBA - Technical Consultant (Onshore)", "Technical Consultant", { shore: "onshore", dept: "Delivery" });
  seedAlloc(db, "tbh:tba-technical-consultant-onshore", "crm:301", "2026-09", 40);   // Digital Front Door-style line
  seedAlloc(db, "tbh:tba-technical-consultant-onshore", "crm:301", "2026-10", 160);
  seedAlloc(db, "tbh:tba-technical-consultant-onshore", "prj:101", "2026-09", 100);  // stays
  seedRate(db, "tbh:tba-technical-consultant-onshore", "crm:301", 50);
  db.run("INSERT INTO proposed_hire (scenario,resource_key,target_key,name,updated_by,updated_at) VALUES ('baseline','tbh:tba-technical-consultant-onshore','crm:301','Rohan Panwar','x','2026-01-01')");

  const r = await moveTbaTarget(db, U, { tbhKey: "tba-technical-consultant-onshore", targetKey: "crm:301", shore: "offshore" });
  assert.deepEqual({ moved: r.moved, destKey: r.destKey }, { moved: 2, destKey: "tba-technical-consultant-offshore" });

  const dest = db.get("SELECT name, role, dept, shore, start_month, capacity FROM tbh WHERE tbh_key='tba-technical-consultant-offshore'");
  assert.deepEqual(dest, { name: "TBA - Technical Consultant (Offshore)", role: "Technical Consultant", dept: "Delivery", shore: "offshore", start_month: null, capacity: null }, "twin pool created demand-only");

  const offA = db.all("SELECT target_key, hours FROM allocation WHERE resource_key='tbh:tba-technical-consultant-offshore' ORDER BY month");
  assert.deepEqual(offA.map(a => [a.target_key, a.hours]), [["crm:301", 40], ["crm:301", 160]], "the project's hours moved");
  const onA = db.all("SELECT target_key, hours FROM allocation WHERE resource_key='tbh:tba-technical-consultant-onshore'");
  assert.deepEqual(onA.map(a => [a.target_key, a.hours]), [["prj:101", 100]], "other projects untouched");

  const rate = db.get("SELECT rate FROM bill_rate WHERE resource_key='tbh:tba-technical-consultant-offshore' AND target_key='crm:301'");
  assert.equal(rate.rate, 50, "pair rate moved");
  const prop = db.get("SELECT name FROM proposed_hire WHERE resource_key='tbh:tba-technical-consultant-offshore' AND target_key='crm:301'");
  assert.equal(prop.name, "Rohan Panwar", "proposed hire moved");
});

test("moveTbaTarget: merging into an existing pool sums collisions; same-shore move rejected", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  seedSeat(db, "tba-senior-qa-onshore", "TBA - Senior QA (Onshore)", "Senior QA", { shore: "onshore" });
  seedSeat(db, "tba-senior-qa-offshore", "TBA - Senior QA (Offshore)", "Senior QA", { shore: "offshore" });
  seedAlloc(db, "tbh:tba-senior-qa-onshore", "prj:103", "2026-09", 30);
  seedAlloc(db, "tbh:tba-senior-qa-offshore", "prj:103", "2026-09", 20);
  const r = await moveTbaTarget(db, U, { tbhKey: "tba-senior-qa-onshore", targetKey: "prj:103", shore: "offshore" });
  assert.deepEqual({ moved: r.moved, merged: r.merged }, { moved: 1, merged: 1 });
  const cell = db.get("SELECT hours FROM allocation WHERE resource_key='tbh:tba-senior-qa-offshore'");
  assert.equal(cell.hours, 50, "30 + 20 summed");
  await assert.rejects(() => moveTbaTarget(db, U, { tbhKey: "tba-senior-qa-offshore", targetKey: "prj:103", shore: "offshore" }), /already in the offshore pool/);
});

/* Projected cost is MANDATORY on new pools (salary or hourly), supplied at
   creation or inherited via costFrom; updates to existing pools are exempt,
   and the bulk forecast import is exempted explicitly. */
const { as: asUser, call: callApi, fm: fmx } = require("./helpers");
process.env.EDITOR_UPNS = process.env.EDITOR_UPNS || "tim@tqstarling.com";
const TIMH = asUser("tim@tqstarling.com");

test("a new TBA pool requires a projected cost; the card lands in cost_card", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  const mk = (body) => callApi(db, "PUT", "/api/tbh", body, TIMH);

  const bare = await mk({ tbhKey: "tba-architect-onshore", name: "TBA - Architect (Onshore)", role: "Architect" });
  assert.equal(bare.status, 400, "no cost -> refused");
  assert.match(bare.body.error, /projected cost/);

  assert.equal((await mk({ tbhKey: "tba-architect-onshore", name: "TBA - Architect (Onshore)", role: "Architect", cost: { annual: 160000, hourly: 95.69 } })).status, 200);
  const card = await db.get("SELECT annual, hourly FROM cost_card WHERE resource_key='tbh:tba-architect-onshore'");
  assert.deepEqual(card, { annual: 160000, hourly: 95.69 }, "cost card written with the pool");

  // updating the existing pool (e.g. dept change) needs no cost
  assert.equal((await mk({ tbhKey: "tba-architect-onshore", name: "TBA - Architect (Onshore)", role: "Architect", dept: "Delivery" })).status, 200);

  // a seat clone inherits via costFrom
  assert.equal((await mk({ tbhKey: "tba-architect-onshore-2", name: "TBA - Architect (Onshore) #2", role: "Architect", costFrom: "tba-architect-onshore" })).status, 200);
  const seat = await db.get("SELECT annual FROM cost_card WHERE resource_key='tbh:tba-architect-onshore-2'");
  assert.equal(Number(seat.annual), 160000, "seat inherited the source card");

  // costFrom pointing at an uncosted pool does not satisfy the rule
  assert.equal((await mk({ tbhKey: "tba-dev-onshore", name: "TBA - Dev (Onshore)", role: "Dev", costFrom: "no-such-pool" })).status, 400);

  // the bulk import path is exempt (cannot prompt) - pools stay uncosted + flagged
  assert.equal((await mk({ tbhKey: "tba-imported-onshore", name: "TBA - Imported (Onshore)", role: "Imported", source: "import" })).status, 200);
  assert.equal(await db.get("SELECT 1 AS x FROM cost_card WHERE resource_key='tbh:tba-imported-onshore'"), undefined);

  assert.equal((await mk({ tbhKey: "tba-bad-onshore", name: "x", role: "x", cost: { hourly: -4 } })).status, 400, "negative cost refused");
});

test("a shore move's twin pool inherits the source pool's cost revisions", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  seedSeat(db, "tba-senior-qa-onshore", "TBA - Senior QA (Onshore)", "Senior QA", { shore: "onshore" });
  db.run("INSERT INTO cost_card (resource_key,effective,annual,biweekly,monthly,hourly,updated_by,updated_at) VALUES ('tbh:tba-senior-qa-onshore','2026-01-01',120000,5422.22,12200,71.76,'x','2026-01-01')");
  db.run("INSERT INTO cost_card (resource_key,effective,annual,biweekly,monthly,hourly,updated_by,updated_at) VALUES ('tbh:tba-senior-qa-onshore','2027-01-01',130000,5874.07,13216.67,77.75,'x','2026-01-01')");
  seedAlloc(db, "tbh:tba-senior-qa-onshore", "prj:103", "2099-09", 30);
  await moveTbaTarget(db, U, { tbhKey: "tba-senior-qa-onshore", targetKey: "prj:103", shore: "offshore" });
  const twin = await db.all("SELECT effective, annual FROM cost_card WHERE resource_key='tbh:tba-senior-qa-offshore' ORDER BY effective");
  assert.deepEqual(twin, [{ effective: "2026-01-01", annual: 120000 }, { effective: "2027-01-01", annual: 130000 }],
    "twin pool inherited every revision");
});

test("existing pools: cost revisions upsert the card; /api/tbh/cost is editor-gated", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  const mk = (body, who) => callApi(db, "PUT", "/api/tbh", body, who || TIMH);
  assert.equal((await mk({ tbhKey: "tba-pm-onshore", name: "TBA - PM (Onshore)", role: "PM", cost: { annual: 140000, hourly: 83.73 } })).status, 200);

  // revise the existing pool: hourly-only replaces the latest revision
  assert.equal((await mk({ tbhKey: "tba-pm-onshore", name: "TBA - PM (Onshore)", role: "PM", cost: { hourly: 95 } })).status, 200);
  let card = await db.all("SELECT annual, hourly FROM cost_card WHERE resource_key='tbh:tba-pm-onshore'");
  assert.deepEqual(card, [{ annual: null, hourly: 95 }], "revision replaced the latest card, no extra revision spawned");

  // an update WITHOUT cost leaves the card alone
  assert.equal((await mk({ tbhKey: "tba-pm-onshore", name: "TBA - PM (Onshore)", role: "PM", dept: "Delivery" })).status, 200);
  card = await db.get("SELECT hourly FROM cost_card WHERE resource_key='tbh:tba-pm-onshore'");
  assert.equal(Number(card.hourly), 95, "dept change did not touch the card");

  // bad revision values are refused
  assert.equal((await mk({ tbhKey: "tba-pm-onshore", name: "TBA - PM (Onshore)", role: "PM", cost: { hourly: "nope" } })).status, 400);

  // the read endpoint serves editors only, and only the two entry fields
  const viewer = asUser("viewer@tqstarling.com");
  assert.equal((await callApi(db, "GET", "/api/tbh/cost", null, viewer)).status, 403, "viewers refused");
  const r = await callApi(db, "GET", "/api/tbh/cost", null, TIMH);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.tbhRates, [{ tbhKey: "tba-pm-onshore", annual: null, hourly: 95 }]);
});
