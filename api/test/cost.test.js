"use strict";
/**
 * Costing role — the contract:
 *   - /api/cost and /api/cost/rate are COSTING_UPNS-only (default tim@),
 *     fail closed, and never leak payroll-derived data to editors or viewers
 *   - costs are per-resource RATE CARDS entered in-app, one REVISION per
 *     effective date (no effective = the 2026-01-01 baseline). PUT upserts a
 *     revision; clearing every field deletes that revision only, so history
 *     stays intact.
 */
const test = require("node:test");
const assert = require("node:assert");
const { as, ANON, fresh, call } = require("./helpers");

process.env.EDITOR_UPNS = "tim@tqstarling.com,amy@tqstarling.com";
delete process.env.COSTING_UPNS;              // default: tim, melissa, joe, peter
const TIM = as("tim@tqstarling.com");
const AMY = as("amy@tqstarling.com");         // editor but NOT costing
const JANE = as("jane@tqstarling.com");       // viewer

const put = (db, headers, card) => call(db, "PUT", "/api/cost/rate", card, headers);

test("role gating: only the costing allowlist can see or edit cost rates", async () => {
  const db = fresh();
  assert.equal((await call(db, "GET", "/api/cost", null, ANON)).status, 401);
  assert.equal((await call(db, "GET", "/api/cost", null, JANE)).status, 403, "viewers are refused");
  assert.equal((await call(db, "GET", "/api/cost", null, AMY)).status, 403, "editors without the role are refused");
  const ok = await call(db, "GET", "/api/cost", null, TIM);
  assert.equal(ok.status, 200, "tim@ is in the default costing role");
  assert.deepEqual(ok.body.rates, []);

  // Default allowlist covers the margin-tab group: tim, melissa, joe, peter, mo —
  // read-only for everyone but tim, who alone may edit the rate card.
  for (const upn of ["melissa@tqstarling.com", "joe@tqstarling.com", "peter@tqstarling.com", "mo@tqstarling.com"]) {
    assert.equal((await call(db, "GET", "/api/cost", null, as(upn))).status, 200, `${upn} has the costing role by default`);
    assert.equal((await put(db, as(upn), { employeeId: 1, monthly: 20000 })).status, 403, `${upn} cannot edit the rate card`);
    assert.equal((await call(db, "GET", "/api/me", null, as(upn))).body.canCostEdit, false);
  }
  assert.equal((await call(db, "GET", "/api/me", null, TIM)).body.canCostEdit, true, "tim edits by default");

  process.env.COSTING_UPNS = "";              // fail closed
  assert.equal((await call(db, "GET", "/api/cost", null, TIM)).status, 403, "empty allowlist denies everyone");
  process.env.COSTING_UPNS = "tim@tqstarling.com";  // explicit list overrides the default
  assert.equal((await call(db, "GET", "/api/cost", null, as("melissa@tqstarling.com"))).status, 403, "explicit COSTING_UPNS wins over the default");
  delete process.env.COSTING_UPNS;

  assert.equal((await put(db, AMY, { employeeId: 1, monthly: 20000 })).status, 403, "editors cannot write rates");
  assert.equal((await put(db, JANE, { employeeId: 1, monthly: 20000 })).status, 403);
});

test("me/bootstrap expose canCost to exactly the costing role", async () => {
  const db = fresh();
  assert.equal((await call(db, "GET", "/api/me", null, TIM)).body.canCost, true);
  assert.equal((await call(db, "GET", "/api/me", null, AMY)).body.canCost, false);
});

test("rate card round-trips: upsert, partial fields, attribution", async () => {
  const db = fresh();
  assert.equal((await put(db, TIM, { employeeId: 1, biweekly: 9500, monthly: null, hourly: null })).status, 200);
  assert.equal((await put(db, TIM, { employeeId: 2, hourly: 120.505 })).status, 200);
  // Salaried pattern: annual salary + hourly at the 2040h basis.
  assert.equal((await put(db, TIM, { employeeId: 4, annual: 180000, hourly: 88.24 })).status, 200);

  let got = (await call(db, "GET", "/api/cost", null, TIM)).body.rates;
  assert.deepEqual(got.map(r => [r.employeeId, r.annual, r.biweekly, r.monthly, r.hourly]).sort(),
    [[1, null, 9500, null, null], [2, null, null, null, 120.51], [4, 180000, null, null, 88.24]],
    "values round-trip, cents rounded");
  assert.ok(got.every(r => r.updatedBy === "tim@tqstarling.com"), "attribution recorded on the card");

  // Upsert replaces the whole card for that person (a cleared field goes null).
  assert.equal((await put(db, TIM, { employeeId: 1, monthly: 21000 })).status, 200);
  got = (await call(db, "GET", "/api/cost", null, TIM)).body.rates;
  const p1 = got.find(r => r.employeeId === 1);
  assert.deepEqual([p1.annual, p1.biweekly, p1.monthly, p1.hourly], [null, null, 21000, null]);
});

test("clearing every field deletes the person's card", async () => {
  const db = fresh();
  await put(db, TIM, { employeeId: 3, monthly: 18000 });
  const r = await put(db, TIM, { employeeId: 3, biweekly: "", monthly: "", hourly: null });
  assert.equal(r.status, 200);
  assert.equal(r.body.deleted, true);
  assert.deepEqual((await call(db, "GET", "/api/cost", null, TIM)).body.rates, []);
});

test("validation: bad ids and negative or non-numeric costs are rejected", async () => {
  const db = fresh();
  assert.equal((await put(db, TIM, { monthly: 100 })).status, 400, "employeeId required");
  assert.equal((await put(db, TIM, { employeeId: "x", monthly: 100 })).status, 400);
  assert.equal((await put(db, TIM, { employeeId: 1, monthly: -5 })).status, 400, "negative refused");
  assert.equal((await put(db, TIM, { employeeId: 1, hourly: "abc" })).status, 400);
  assert.deepEqual((await call(db, "GET", "/api/cost", null, TIM)).body.rates, [], "nothing was written");
});

test("effective-dated revisions: history is kept, served per date, deletable one at a time", async () => {
  const db = fresh();
  // Melissa's example: $125k through 2026, $220k from Jan 1 2027.
  assert.equal((await put(db, TIM, { employeeId: 7, annual: 125000, hourly: 74.75 })).status, 200, "no effective = 2026-01-01 baseline");
  assert.equal((await put(db, TIM, { employeeId: 7, effective: "2027-01-01", annual: 220000, hourly: 131.57 })).status, 200);

  let got = (await call(db, "GET", "/api/cost", null, TIM)).body.rates;
  assert.deepEqual(got.map(r => [r.employeeId, r.effective, r.annual]),
    [[7, "2026-01-01", 125000], [7, "2027-01-01", 220000]],
    "both revisions served, effective-ascending — 2026 keeps the historical cost");

  // Re-PUT at the same effective date revises in place (no duplicate revision).
  assert.equal((await put(db, TIM, { employeeId: 7, effective: "2027-01-01", annual: 221000 })).status, 200);
  got = (await call(db, "GET", "/api/cost", null, TIM)).body.rates;
  assert.deepEqual(got.map(r => [r.effective, r.annual]), [["2026-01-01", 125000], ["2027-01-01", 221000]]);

  // Clearing every field deletes THAT revision; the baseline survives.
  assert.equal((await put(db, TIM, { employeeId: 7, effective: "2027-01-01" })).body.deleted, true);
  got = (await call(db, "GET", "/api/cost", null, TIM)).body.rates;
  assert.deepEqual(got.map(r => [r.effective, r.annual]), [["2026-01-01", 125000]], "history intact after deleting a future revision");

  // Validation: effective must be a plausible date.
  assert.equal((await put(db, TIM, { employeeId: 7, effective: "2027-13-01", annual: 1 })).status, 400);
  assert.equal((await put(db, TIM, { employeeId: 7, effective: "junk", annual: 1 })).status, 400);

  // TBA pools get revisions the same way.
  assert.equal((await put(db, TIM, { tbhKey: "tba-pm-onshore", hourly: 85 })).status, 200);
  assert.equal((await put(db, TIM, { tbhKey: "tba-pm-onshore", effective: "2027-01-01", hourly: 92 })).status, 200);
  const tbh = (await call(db, "GET", "/api/cost", null, TIM)).body.tbhRates;
  assert.deepEqual(tbh.map(r => [r.tbhKey, r.effective, r.hourly]),
    [["tba-pm-onshore", "2026-01-01", 85], ["tba-pm-onshore", "2027-01-01", 92]]);
});

test("legacy single-card tables migrate to 2026-01-01 baseline revisions, once", async () => {
  const { COST_CARD_MIGRATION } = require("../src/db");
  const db = fresh();   // migration already ran at open (both tables empty)
  await db.run("INSERT INTO cost_rate (employee_id, annual, biweekly, monthly, hourly, updated_by, updated_at) VALUES (5, 125000, null, null, 74.75, 'x', '2026-01-01')");
  await db.run("INSERT INTO cost_rate_tbh (tbh_key, annual, biweekly, monthly, hourly, updated_by, updated_at) VALUES ('tba-dev-onshore', 100000, null, null, 59.8, 'x', '2026-01-01')");
  // A person who ALREADY has a revision must not be touched by the migration
  // (that's what makes an in-app delete stick across restarts).
  await db.run("INSERT INTO cost_rate (employee_id, annual, biweekly, monthly, hourly, updated_by, updated_at) VALUES (6, 90000, null, null, null, 'x', '2026-01-01')");
  await put(db, TIM, { employeeId: 6, effective: "2026-06-01", annual: 95000 });

  for (const sql of COST_CARD_MIGRATION) await db.run(sql);   // what the next boot runs
  const got = (await call(db, "GET", "/api/cost", null, TIM)).body;
  assert.deepEqual(got.rates.map(r => [r.employeeId, r.effective, r.annual]),
    [[5, "2026-01-01", 125000], [6, "2026-06-01", 95000]],
    "undated legacy card became the 2026-01-01 baseline; already-revised person untouched");
  assert.deepEqual(got.tbhRates.map(r => [r.tbhKey, r.effective, r.annual]), [["tba-dev-onshore", "2026-01-01", 100000]]);

  for (const sql of COST_CARD_MIGRATION) await db.run(sql);   // idempotent
  assert.equal((await call(db, "GET", "/api/cost", null, TIM)).body.rates.length, 2, "re-running adds nothing");
});

test("cost edits never reach the audit feed (visible to every signed-in user)", async () => {
  const db = fresh();
  await put(db, TIM, { employeeId: 1, monthly: 21000 });
  const audit = await call(db, "GET", "/api/audit", null, JANE);
  assert.equal(audit.status, 200);
  const leaked = JSON.stringify(audit.body).includes("21000");
  assert.equal(leaked, false, "payroll figures must not appear in the audit log");
});

test("the retired import endpoint is gone", async () => {
  const db = fresh();
  const r = await call(db, "POST", "/api/cost/import", { rows: [] }, TIM);
  assert.equal(r.status, 404, "per-month import was replaced by the rate card");
});

test("TBA pool projected-cost cards: round-trip, gating, delete-on-empty, validation", async () => {
  const db = fresh();
  const card = { tbhKey: "tba-technical-consultant-onshore", annual: 150000, biweekly: 6777.78, monthly: 15250, hourly: 89.71 };

  assert.equal((await put(db, AMY, card)).status, 403, "non-costing editors cannot write pool cards");
  assert.equal((await put(db, as("melissa@tqstarling.com"), card)).status, 403, "read-only costing role cannot write pool cards");
  assert.equal((await put(db, TIM, { tbhKey: "Bad Key!", hourly: 90 })).status, 400, "key must be a slug");
  assert.equal((await put(db, TIM, { tbhKey: card.tbhKey, hourly: -5 })).status, 400, "negative cost rejected");

  assert.equal((await put(db, TIM, card)).status, 200);
  let r = await call(db, "GET", "/api/cost", null, TIM);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.tbhRates.map(x => [x.tbhKey, x.annual, x.hourly]),
    [["tba-technical-consultant-onshore", 150000, 89.71]], "pool card served alongside person cards");
  assert.deepEqual(r.body.rates, [], "pool cards never masquerade as person cards");

  // hourly-only entry works too (the 'salary or hourly' options)
  assert.equal((await put(db, TIM, { tbhKey: "tba-senior-qa-offshore", hourly: 45 })).status, 200);
  r = await call(db, "GET", "/api/cost", null, TIM);
  assert.equal(r.body.tbhRates.length, 2);

  // clearing every field deletes the card
  assert.equal((await put(db, TIM, { tbhKey: card.tbhKey })).status, 200);
  r = await call(db, "GET", "/api/cost", null, TIM);
  assert.deepEqual(r.body.tbhRates.map(x => x.tbhKey), ["tba-senior-qa-offshore"], "cleared pool card removed");
});
