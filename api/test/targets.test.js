"use strict";
/**
 * Revenue targets: the legacy company-level row and the per-practice rows in
 * revenue_target_dept, both written through putTarget and read back by
 * getPlan. The UI (and metrics) sum practice rows into a month's total when
 * any exist, falling back to the company row otherwise — here we cover the
 * storage round-trip, clearing, and the metrics override rule.
 */
const test = require("node:test");
const assert = require("node:assert");
const { open } = require("../src/db");
const store = require("../src/store");

const U = { upn: "tim@tqstarling.com", name: "Tim" };

test("putTarget: company row and practice rows live side by side", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  await store.putTarget(db, U, { month: "2026-03", amount: 100000 });
  await store.putTarget(db, U, { month: "2026-03", dept: "Business Advisory", amount: 60000 });
  await store.putTarget(db, U, { month: "2026-03", dept: "Delivery", amount: 55000 });
  await store.putTarget(db, U, { month: "2026-04", dept: "Delivery", amount: 70000 });

  const plan = await store.getPlan(db);
  assert.deepEqual(plan.targets, [{ month: "2026-03", amount: 100000 }], "legacy row untouched");
  const byDept = Object.fromEntries(plan.targetsDept.map(t => [`${t.month}|${t.dept}`, t.amount]));
  assert.equal(byDept["2026-03|Business Advisory"], 60000);
  assert.equal(byDept["2026-03|Delivery"], 55000);
  assert.equal(byDept["2026-04|Delivery"], 70000);

  // overwrite one practice month, clear another
  await store.putTarget(db, U, { month: "2026-03", dept: "Delivery", amount: 58000 });
  await store.putTarget(db, U, { month: "2026-04", dept: "Delivery", amount: null });
  const plan2 = await store.getPlan(db);
  const byDept2 = Object.fromEntries(plan2.targetsDept.map(t => [`${t.month}|${t.dept}`, t.amount]));
  assert.equal(byDept2["2026-03|Delivery"], 58000, "upsert replaces the practice amount");
  assert.equal(byDept2["2026-04|Delivery"], undefined, "blank clears the practice row");
  assert.equal(plan2.targetsDept.length, 2);

  // clearing a practice row never touches the company row and vice versa
  await store.putTarget(db, U, { month: "2026-03", amount: null });
  const plan3 = await store.getPlan(db);
  assert.equal(plan3.targets.length, 0, "company row cleared");
  assert.equal(plan3.targetsDept.length, 2, "practice rows survive");

  // audited with the practice in the key, and amounts never in plain hours
  const aud = await db.all("SELECT entity_key, action FROM audit_log WHERE entity='target' ORDER BY id");
  assert.ok(aud.some(a => a.entity_key === "2026-03|Delivery" && a.action === "update"));
  assert.ok(aud.some(a => a.entity_key === "2026-04|Delivery" && a.action === "delete"));
  db.close();
});

test("metrics: a month with practice rows uses their sum as its target", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  const { computeMetrics } = require("../src/metrics");
  await store.putTarget(db, U, { month: "2026-03", amount: 999999 });     // legacy, overridden
  await store.putTarget(db, U, { month: "2026-03", dept: "AI", amount: 40000 });
  await store.putTarget(db, U, { month: "2026-03", dept: "Risk", amount: 20000 });
  await store.putTarget(db, U, { month: "2026-05", amount: 77000 });      // legacy only, kept
  const plan = await store.getPlan(db);
  const metrics = computeMetrics({ reference: {}, plan, year: 2026 });
  const mar = metrics.months.find(m => m.month === "2026-03");
  const may = metrics.months.find(m => m.month === "2026-05");
  assert.equal(mar.revenue.target, 60000, "practice sum overrides the company row");
  assert.equal(may.revenue.target, 77000, "legacy fallback still applies");
  db.close();
});
