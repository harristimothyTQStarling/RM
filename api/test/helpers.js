"use strict";
/**
 * Test helpers. Identity now arrives as our own signed session cookie (minted
 * after Entra sign-in) rather than Azure's principal header, so tests mint the
 * same cookie the real login flow would.
 */
process.env.SESSION_SECRET = process.env.SESSION_SECRET || "test-secret-not-used-in-prod";

const oidc = require("../src/oidc");
const { open } = require("../src/db");
const { handle } = require("../src/handlers");

/** Headers for a signed-in user. Edit rights come from EDITOR_UPNS, not from here. */
function as(upn) {
  const value = oidc.sign(
    { upn, name: upn, oid: upn, exp: Date.now() + 3600e3 },
    process.env.SESSION_SECRET
  );
  return { cookie: `${oidc.COOKIE}=${encodeURIComponent(value)}` };
}

const ANON = {};
const fresh = () => open({ driver: "sqlite", file: ":memory:" });
const call = (db, method, path, body, headers = {}, query = {}) =>
  handle(db, { method, path, body, headers, query });

/** "YYYY-MM" for the server's current month + n — derived from the SAME
 *  currentMonthStart() the write guards use (planner timezone, not UTC), so
 *  tests never flake in the hours where the two disagree at a month boundary. */
function fm(n = 0) {
  const base = require("../src/store").currentMonthStart();   // "YYYY-MM-01"
  const abs = Number(base.slice(0, 4)) * 12 + (Number(base.slice(5, 7)) - 1) + n;
  return `${Math.floor(abs / 12)}-${String((abs % 12) + 1).padStart(2, "0")}`;
}

module.exports = { as, ANON, fresh, call, fm };
