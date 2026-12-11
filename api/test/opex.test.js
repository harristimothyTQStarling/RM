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

  // audit rows carry month|category keys and never touch other entities
  const audits = await db.all("SELECT entity, entity_key, action FROM audit_log WHERE entity='opex' ORDER BY id");
  assert.deepEqual(audits.map(a => a.entity_key), [
    "2027-01|G&A", "2027-02|G&A", "2027-01|Software & tools", "2027-01|G&A", "2027-02|G&A",
  ]);
  assert.deepEqual(audits.map(a => a.action), ["insert", "insert", "insert", "update", "delete"]);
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
