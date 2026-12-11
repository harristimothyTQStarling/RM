"use strict";
/**
 * P&L operating expenses: monthly amounts by category, written through
 * putOpex and read back by getOpex. Covers the upsert round-trip, clearing,
 * validation, and the audit key format (month|category).
 */
const test = require("node:test");
const assert = require("node:assert");
const { open } = require("../src/db");
const store = require("../src/store");

const U = { upn: "tim@tqstarling.com", name: "Tim" };

test("putOpex: upsert, clear, and read back by category", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  await store.putOpex(db, U, { month: "2027-01", category: "G&A", amount: 25000 });
  await store.putOpex(db, U, { month: "2027-02", category: "G&A", amount: 25000 });
  await store.putOpex(db, U, { month: "2027-01", category: "Software & tools", amount: 4200.555 });

  let r = await store.getOpex(db);
  const key = (rows) => Object.fromEntries(rows.map(x => [`${x.month}|${x.category}`, x.amount]));
  let m = key(r.rows);
  assert.equal(m["2027-01|G&A"], 25000);
  assert.equal(m["2027-02|G&A"], 25000);
  assert.equal(m["2027-01|Software & tools"], 4200.56, "amounts round to cents");

  // overwrite one month, clear another
  await store.putOpex(db, U, { month: "2027-01", category: "G&A", amount: 27500 });
  await store.putOpex(db, U, { month: "2027-02", category: "G&A", amount: null });
  r = await store.getOpex(db);
  m = key(r.rows);
  assert.equal(m["2027-01|G&A"], 27500, "upsert replaces the amount");
  assert.equal(m["2027-02|G&A"], undefined, "blank clears the cell");
  assert.equal(r.rows.length, 2);

  // synced accounting actuals ride along in the same payload, by group
  await db.run("INSERT INTO ref_gl (grp, month, amount) VALUES ('gna', '2026-10-01', 41230.55)");
  await db.run("INSERT INTO ref_gl (grp, month, amount) VALUES ('mkt', '2026-10-01', 9500)");
  await db.run("INSERT INTO ref_gl (grp, month, amount) VALUES ('opscomp', '2026-10-01', 123456.78)");
  r = await store.getOpex(db);
  assert.deepEqual(r.gna, [{ month: "2026-10", amount: 41230.55 }]);
  assert.deepEqual(r.mkt, [{ month: "2026-10", amount: 9500 }]);
  assert.deepEqual(r.opscomp, [{ month: "2026-10", amount: 123456.78 }]);

  // audit rows carry month|category keys and never touch other entities
  const audits = await db.all("SELECT entity, entity_key, action FROM audit_log WHERE entity='opex' ORDER BY id");
  assert.deepEqual(audits.map(a => a.entity_key), [
    "2027-01|G&A", "2027-02|G&A", "2027-01|Software & tools", "2027-01|G&A", "2027-02|G&A",
  ]);
  assert.deepEqual(audits.map(a => a.action), ["insert", "insert", "insert", "update", "delete"]);
});

test("getExpenses: aggregates synced Odoo expense lines to month x practice", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  const ins = (id, month, dept, emp, amt) =>
    db.run("INSERT INTO ref_expense (id, month, dept, employee, category, amount, state) VALUES (?,?,?,?,?,?,?)",
      [id, month, dept, emp, "Travel", amt, "paid"]);
  await ins(1, "2026-10-01", "Risk", "A", 100.25);
  await ins(2, "2026-10-01", "Risk", "B", 49.75);
  await ins(3, "2026-10-01", "Business Advisory", "C", 300);
  await ins(4, "2026-11-01", "Risk", "A", 80);
  await ins(5, "2026-11-01", "", "D", 25);   // no department -> "" bucket

  const r = await store.getExpenses(db);
  const m = Object.fromEntries(r.rows.map(x => [`${x.month}|${x.dept}`, x.amount]));
  assert.equal(m["2026-10|Risk"], 150, "lines sum per month and practice");
  assert.equal(m["2026-10|Business Advisory"], 300);
  assert.equal(m["2026-11|Risk"], 80);
  assert.equal(m["2026-11|"], 25, "department-less lines keep their own bucket");
  assert.equal(r.rows.length, 4);
  const risk = r.rows.find(x => x.month === "2026-10" && x.dept === "Risk");
  assert.equal(risk.n, 2, "line count rides along");
});

test("putOpex: rejects bad input", async () => {
  const db = open({ driver: "sqlite", file: ":memory:" });
  await assert.rejects(() => store.putOpex(db, U, { month: "2027-01", category: "", amount: 5 }), /category/);
  await assert.rejects(() => store.putOpex(db, U, { month: "2027-01", category: "x".repeat(129), amount: 5 }), /category/);
  await assert.rejects(() => store.putOpex(db, U, { month: "2027-01", category: "G&A", amount: -5 }), /number/);
  await assert.rejects(() => store.putOpex(db, U, { month: "2027-01", category: "G&A", amount: "abc" }), /number/);
  const r = await store.getOpex(db);
  assert.equal(r.rows.length, 0, "nothing stored");
});
