"use strict";
/**
 * The metrics feed (GET /api/metrics): the server-side port of the browser's
 * revenue and utilization formulas, and the bearer-token gate in front of it.
 *   node --test "test/*.test.js"
 */
const test = require("node:test");
const assert = require("node:assert");
const { as, ANON, fresh, call } = require("./helpers");
const { computeMetrics, monthCalendar, workingDays, capacityOf, coverage, lastSync } = require("../src/metrics");

/* ------------------------------------------------------------- fixture -- */
/* Tuesday 24 Nov 2026. November has 21 weekdays; Thanksgiving + the day after
   leave 19 working days. Timesheets are due Mondays, so coverage runs through
   Sunday 22 Nov = 15 working days due, 4 remaining. */
const NOW = new Date("2026-11-24T15:00:00Z");
const HOLIDAYS = [
  { name: "Thanksgiving", from: "2026-11-26", to: "2026-11-27" },
  { name: "Christmas Day", from: "2026-12-25", to: "2026-12-25" },
];
const reference = () => ({
  people: [
    { id: 1, name: "Ann", type: "employee", hireDate: "2024-01-01", endDate: null },
    { id: 2, name: "Bo", type: "employee", hireDate: "2026-11-16", endDate: null },     // joins mid-November
    { id: 3, name: "Cy", type: "contractor", hireDate: null, endDate: "2026-11-13" },   // leaves mid-November
    { id: 4, name: "Di", type: "contractor", hireDate: null, endDate: null },           // 120h/month override
  ],
  holidays: HOLIDAYS,
  projects: [
    { id: 101, name: "T&M", billingType: "tm" },
    { id: 105, name: "Fixed fee", billingType: "milestone" },
  ],
  opportunities: [{ id: 201, name: "Deal", billingType: "tm" }],
  milestones: [
    { id: 1, projectId: 105, amount: 30000, month: "2026-10" },
    { id: 2, projectId: 105, amount: 20000, month: "2026-11" },
    { id: 3, projectId: 105, amount: 10000, month: "2026-12" },
    { id: 4, projectId: 105, amount: 5000, month: null },        // unscheduled: counts nowhere
  ],
  actuals: [
    { employeeId: 1, projectId: 101, month: "2026-10", hours: 160, billRate: 200, revenue: 32000 },
    { employeeId: 3, projectId: 101, month: "2026-10", hours: 100, billRate: 100, revenue: 10000 },
    { employeeId: 1, projectId: 105, month: "2026-10", hours: 20, billRate: 0, revenue: 0 },   // milestone hours: utilization only
    { employeeId: 1, projectId: 101, month: "2026-11", hours: 100, billRate: 200, revenue: 20000 },
    { employeeId: 3, projectId: 101, month: "2026-11", hours: 50, billRate: 100, revenue: 5000 },
  ],
  sync: [
    { source: "ref_person", at: "2026-11-24T07:00:05.000Z", ok: true },
    { source: "ref_actual", at: "2026-11-24T07:00:09.000Z", ok: true },
  ],
});
const A = (resourceKey, targetKey, month, hours) => ({ resourceKey, targetKey, month, hours, version: 1 });
const plan = () => ({
  scenario: "baseline",
  allocations: [
    A("emp:1", "prj:101", "2026-10", 150),                    // retained forecast of a closed month
    A("emp:1", "prj:101", "2026-11", 152),
    A("emp:2", "prj:101", "2026-11", 38),                     // no pair rate -> $0
    A("emp:3", "prj:101", "2026-11", 76),
    A("emp:1", "prj:105", "2026-11", 19),                     // milestone project: hours yes, hourly revenue no
    A("tbh:tba-x", "prj:101", "2026-11", 19),                 // TBA pool: revenue yes, utilization no
    A("emp:1", "prj:101", "2026-12", 100),
    A("emp:1", "crm:201", "2026-12", 10),                     // CRM forecast in the plan
    A("emp:4", "prj:101", "2026-12", 60),
  ],
  rates: [
    { resourceKey: "emp:1", targetKey: "prj:101", rate: 190 },
    { resourceKey: "emp:3", targetKey: "prj:101", rate: 100 },
    { resourceKey: "tbh:tba-x", targetKey: "prj:101", rate: 100 },
    { resourceKey: "emp:1", targetKey: "crm:201", rate: 150 },
    { resourceKey: "emp:4", targetKey: "prj:101", rate: 90 },
  ],
  capacity: [{ resourceKey: "emp:4", hoursPerMonth: 120, version: 1 }],
  tbh: [{ tbhKey: "tba-x", name: "TBA - X (Onshore)", role: "X" }],
  targets: [{ month: "2026-11", amount: 100000 }],
});
const run = (now = NOW, year) => computeMetrics({ reference: reference(), plan: plan(), year, now });
const month = (m, k) => m.months.find((x) => x.month === k);

/* ------------------------------------------------------------ calendar -- */
test("working days are weekdays minus company holidays", () => {
  const nov = monthCalendar("2026-11", HOLIDAYS);
  assert.equal(nov.days.length, 21);
  assert.equal(workingDays(nov).length, 19);
  assert.equal(workingDays(monthCalendar("2026-10", HOLIDAYS)).length, 22);
  // a holiday on a weekend removes nothing
  assert.equal(workingDays(monthCalendar("2026-11", [{ from: "2026-11-07", to: "2026-11-08" }])).length, 21);
});

test("capacity is 8h per working day, prorated day by day to hire and end dates", () => {
  const nov = monthCalendar("2026-11", HOLIDAYS);
  assert.equal(capacityOf({ type: "employee" }, nov), 152, "full month: 19 days");
  assert.equal(capacityOf({ type: "employee", hireDate: "2026-11-16" }, nov), 72, "hired the 16th: 9 working days left");
  assert.equal(capacityOf({ type: "contractor", endDate: "2026-11-13" }, nov), 80, "left the 13th: 10 working days");
  assert.equal(capacityOf({ type: "employee", hireDate: "2026-12-01" }, nov), 0, "not hired yet");
  assert.equal(capacityOf({ type: "employee", endDate: "2026-10-31" }, nov), 0, "already gone");
  assert.equal(capacityOf({ type: "employee" }, monthCalendar("2026-11", [])), 168, "no holidays: 21 days");
});

test("a capacity override is the full-month figure, prorated by the same availability", () => {
  const nov = monthCalendar("2026-11", HOLIDAYS);
  assert.equal(capacityOf({ type: "employee" }, nov, 120), 120);
  assert.equal(capacityOf({ type: "employee", hireDate: "2026-11-16" }, nov, 100), 47.4, "100 × 9/19, one decimal");
});

test("TBA pools have no capacity", () => {
  assert.equal(capacityOf({ type: "tbh" }, monthCalendar("2026-11", HOLIDAYS), 160), 0);
});

/* ------------------------------------------------------ Monday cut-off -- */
test("coverage runs through the Sunday before the most recent Monday", () => {
  assert.deepEqual(coverage(NOW, HOLIDAYS), { covered: "2026-11-22", due: 15, total: 19, prop: 15 / 19 });
  assert.equal(coverage(new Date("2026-11-23T01:00:00Z"), HOLIDAYS).covered, "2026-11-22", "on a Monday: yesterday");
  assert.equal(coverage(new Date("2026-11-22T23:00:00Z"), HOLIDAYS).covered, "2026-11-15", "on a Sunday: the week is not due yet");
  const early = coverage(new Date("2026-12-02T12:00:00Z"), HOLIDAYS);
  assert.equal(early.covered, "2026-11-29");
  assert.equal(early.due, 0, "cut-off falls before the 1st");
});

/* -------------------------------------------------------------- months -- */
test("the envelope describes the year, scenario, current month and cut-off", () => {
  const m = run();
  assert.equal(m.generatedAt, NOW.toISOString());
  assert.equal(m.year, 2026);
  assert.equal(m.scenario, "baseline");
  assert.equal(m.currentMonth, "2026-11");
  assert.equal(m.actualsThrough, "2026-11-22");
  assert.equal(m.lastSync, "2026-11-24T07:00:09.000Z");
  assert.equal(m.months.length, 12);
  assert.deepEqual(m.months.map((x) => x.status),
    [...Array(10).fill("past"), "current", "future"]);
});

test("past month: revenue is timesheet hours × realized rate plus milestones placed", () => {
  const oct = month(run(), "2026-10");
  // 160h × $200 + 100h × $100 = 42,000 T&M; milestone-project hours earn nothing hourly; + 30,000 placed
  assert.equal(oct.revenue.actual, 72000);
  assert.equal(oct.revenue.projected, 72000);
  assert.equal(oct.revenue.planned, 58500, "retained forecast 150h × $190 + the same milestone");
  assert.equal(oct.revenue.target, null);
});

test("past month: utilization is actual hours over capacity, employees and contractors apart", () => {
  const oct = month(run(), "2026-10");
  // Ann 160h + 20h milestone hours; Bo not hired yet (0 capacity). 22 working days.
  assert.deepEqual(oct.utilization.employees, { hours: 180, capacity: 176, pct: 102.3 });
  // Cy 100h on 176h; Di idle on her 120h override
  assert.deepEqual(oct.utilization.contractors, { hours: 100, capacity: 296, pct: 33.8 });
});

test("future month: plan hours × pair rate plus milestones, no actuals", () => {
  const dec = month(run(), "2026-12");
  // 100h × $190 + CRM forecast 10h × $150 + 60h × $90 = 25,900; + 10,000 milestone
  assert.deepEqual(dec.revenue, { projected: 35900, actual: 0, planned: 35900, target: null });
  // 23 weekdays − Christmas = 22 days: Ann 176 + Bo 176
  assert.deepEqual(dec.utilization.employees, { hours: 110, capacity: 352, pct: 31.3 });
  // Cy has left (0); Di 60h on her 120h override
  assert.deepEqual(dec.utilization.contractors, { hours: 60, capacity: 120, pct: 50 });
});

test("current month: actuals to date plus the plan for the remaining working days", () => {
  const nov = month(run(), "2026-11");
  // plan T&M: 152×190 + 38×0 + 76×100 + TBA 19×100 = 38,380 (milestone-project hours excluded)
  assert.equal(nov.revenue.planned, 58380, "pure plan: 38,380 + 20,000 milestone");
  assert.equal(nov.revenue.actual, 25000, "100h × $200 + 50h × $100, timesheets only");
  // 25,000 + 38,380 × 4/19 + 20,000
  assert.equal(nov.revenue.projected, 53080);
  assert.equal(nov.revenue.target, 100000);
});

test("current month: milestones are counted once — not prorated, not doubled", () => {
  const base = month(run(), "2026-11").revenue;
  const ref = reference(); ref.milestones = ref.milestones.filter((x) => x.month !== "2026-11");
  const none = month(computeMetrics({ reference: ref, plan: plan(), now: NOW }), "2026-11").revenue;
  assert.equal(base.projected - none.projected, 20000);
  assert.equal(base.planned - none.planned, 20000);
  assert.equal(base.actual, none.actual, "a placed milestone is not timesheet revenue");
});

test("current month: utilization blends actual hours with the remaining plan share", () => {
  const nov = month(run(), "2026-11");
  // actual 100h; plan Ann 152+19, Bo 38 = 209h × 4/19 = 44h. Capacity Ann 152 + Bo 72 (hired the 16th).
  assert.deepEqual(nov.utilization.employees, { hours: 144, capacity: 224, pct: 64.3 });
  // actual 50h; plan 76h × 4/19 = 16h. Capacity Cy 80 (left the 13th) + Di 120. The TBA pool is in neither.
  assert.deepEqual(nov.utilization.contractors, { hours: 66, capacity: 200, pct: 33 });
});

test("current month with no covered days yet: projected is the plan, actualsThrough is null", () => {
  // Tuesday 3 Nov: the last Monday is the 2nd, so coverage ends Sunday the 1st — no working day is due.
  const m = run(new Date("2026-11-03T12:00:00Z"));
  assert.equal(m.actualsThrough, null);
  const nov = month(m, "2026-11");
  assert.equal(nov.status, "current");
  assert.equal(nov.revenue.projected, 58380);
  assert.equal(nov.revenue.planned, 58380);
  assert.deepEqual(nov.utilization.employees, { hours: 209, capacity: 224, pct: 93.3 });
  // and when the cut-off falls in the previous month altogether
  const dec = run(new Date("2026-12-02T12:00:00Z"));
  assert.equal(dec.actualsThrough, null);
  assert.equal(month(dec, "2026-12").revenue.projected, 35900);
  assert.equal(month(dec, "2026-11").status, "past");
});

test("after the first due Monday the blend takes over", () => {
  const m = run(new Date("2026-11-09T12:00:00Z"));       // Monday: week of the 2nd is now due
  assert.equal(m.actualsThrough, "2026-11-08");
  // 25,000 + 38,380 × 14/19 + 20,000
  assert.equal(month(m, "2026-11").revenue.projected, 73280);
});

test("year selects the twelve months reported; status still follows the clock", () => {
  const m = run(NOW, 2027);
  assert.equal(m.year, 2027);
  assert.equal(m.currentMonth, "2026-11");
  assert.ok(m.months.every((x) => x.status === "future" && x.month.startsWith("2027-")));
});

test("people the roster no longer carries are not counted (as in the UI)", () => {
  const ref = reference(); ref.people = ref.people.filter((p) => p.id !== 3);
  const oct = month(computeMetrics({ reference: ref, plan: plan(), now: NOW }), "2026-10");
  assert.equal(oct.revenue.actual, 62000);
  assert.deepEqual(oct.utilization.contractors, { hours: 0, capacity: 120, pct: 0 });
});

test("lastSync prefers the actuals refresh, ignores failed runs, and is null when never synced", () => {
  assert.equal(lastSync([]), null);
  assert.equal(lastSync([{ source: "ref_actual", at: "2026-11-01T07:00:00Z", ok: false }]), null);
  assert.equal(lastSync([{ source: "ref_person", at: "2026-11-02T07:00:00Z", ok: true },
    { source: "ref_project", at: "2026-11-03T07:00:00Z", ok: true }]), "2026-11-03T07:00:00.000Z");
});

/* ---------------------------------------------------------------- route -- */
const TOKEN = "test-metrics-token-0123456789abcdefghij";       // 39 chars, test only
const bearer = (t) => ({ authorization: `Bearer ${t}` });
const get = (db, headers, query = {}) => call(db, "GET", "/api/metrics", {}, headers, query);
const SESSION = as("tim@tqstarling.com");

test.afterEach(() => { delete process.env.METRICS_TOKEN; });

test("the feed is disabled (404) unless METRICS_TOKEN is set to 32+ characters", async () => {
  const db = fresh();
  delete process.env.METRICS_TOKEN;
  assert.equal((await get(db, ANON)).status, 404);
  assert.equal((await get(db, bearer(""))).status, 404);
  assert.equal((await get(db, SESSION)).status, 404, "a signed-in user does not enable it either");
  process.env.METRICS_TOKEN = "x".repeat(31);
  assert.equal((await get(db, bearer("x".repeat(31)))).status, 404, "a short secret is refused, even when presented");
  process.env.METRICS_TOKEN = "";
  assert.equal((await get(db, bearer(""))).status, 404);
});

test("a missing or wrong token is 401 — with or without a session", async () => {
  const db = fresh();
  process.env.METRICS_TOKEN = TOKEN;
  assert.equal((await get(db, ANON)).status, 401, "no header");
  assert.equal((await get(db, bearer(TOKEN.slice(0, -1) + "X"))).status, 401, "same length, wrong value");
  assert.equal((await get(db, bearer(TOKEN + "x"))).status, 401, "longer");
  assert.equal((await get(db, bearer("short"))).status, 401, "shorter");
  assert.equal((await get(db, { authorization: TOKEN })).status, 401, "not a Bearer header");
  assert.equal((await get(db, { authorization: `Basic ${TOKEN}` })).status, 401, "wrong scheme");
  assert.equal((await get(db, SESSION)).status, 401, "a valid session cookie alone is not enough");
  assert.equal((await get(db, { ...SESSION, ...bearer("wrong-token-wrong-token-wrong-token-1") })).status, 401,
    "a session does not rescue a wrong token");
  const out = await get(db, bearer("nope"));
  assert.ok(!JSON.stringify(out.body).includes(TOKEN), "the secret is never echoed");
});

test("the right token returns the feed with no session at all", async () => {
  const db = fresh();
  process.env.METRICS_TOKEN = TOKEN;
  const out = await get(db, bearer(TOKEN));
  assert.equal(out.status, 200);
  const now = new Date();
  assert.equal(out.body.year, now.getUTCFullYear());
  assert.equal(out.body.scenario, "baseline");
  assert.equal(out.body.currentMonth, `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`);
  assert.equal(out.body.lastSync, null, "nothing synced in an empty database");
  assert.equal(out.body.months.length, 12);
  assert.deepEqual(Object.keys(out.body.months[0]), ["month", "status", "revenue", "utilization"]);
  assert.deepEqual(Object.keys(out.body.months[0].revenue), ["projected", "actual", "planned", "target"]);
  assert.deepEqual(out.body.months[0].utilization.employees, { hours: 0, capacity: 0, pct: 0 });
  assert.equal((await get(db, { authorization: `bearer ${TOKEN}` })).status, 200, "scheme is case-insensitive");
});

test("the roster lists employees and contractors with their assigned project hours", () => {
  const m = computeMetrics({ reference: reference(), plan: plan(), year: 2026, now: NOW });
  assert.deepEqual(m.roster.map((p) => [p.id, p.type]), [["1", "employee"], ["2", "employee"], ["3", "contractor"], ["4", "contractor"]], "TBA pools are not people");
  assert.deepEqual(m.roster[0].assigned, { "2026-10": 150, "2026-11": 171 }, "last month and this month, all real projects");
  assert.deepEqual(m.roster[3], { id: "4", name: "Di", type: "contractor", hireDate: null, endDate: null, capacityOverride: 120, assigned: { "2026-10": 0, "2026-11": 0 } });
  const dec = computeMetrics({ reference: reference(), plan: plan(), year: 2026, now: new Date("2026-12-08T15:00:00Z") });
  assert.equal(dec.roster[0].assigned["2026-12"], 100, "hours forecast on a CRM opportunity are not an assignment");
});

test("the feed reads the stored reference and plan", async () => {
  const db = fresh();
  process.env.METRICS_TOKEN = TOKEN;
  const y = new Date().getUTCFullYear() + 1;                 // next year: every month is forecast
  await db.run("INSERT INTO ref_person (id,name,role,dept,type,active,hire_date,end_date) VALUES (1,'Ann','','','employee',1,NULL,NULL)");
  await db.run("INSERT INTO ref_person (id,name,role,dept,type,active,hire_date,end_date) VALUES (2,'Cy','','','contractor',1,NULL,NULL)");
  await db.run("INSERT INTO ref_project (id,name,client,billable,active,billing_type) VALUES (101,'T&M','',1,1,'tm')");
  await db.run("INSERT INTO ref_project (id,name,client,billable,active,billing_type) VALUES (105,'Fixed','',1,1,'milestone')");
  await db.run("INSERT INTO ref_project (id,name,client,billable,active,billing_type) VALUES (104,'Internal','',0,1,'tm')");
  await db.run("INSERT INTO ref_milestone (id,project_id,name,amount,reached) VALUES (1,105,'Phase 1',12000,0)");
  await db.run("INSERT INTO milestone_month (milestone_id,month,updated_by,updated_at) VALUES (1,?,'t','t')", [`${y}-03-01`]);
  const alloc = (r, t, h) => db.run(
    "INSERT INTO allocation (scenario,resource_key,target_key,month,hours,updated_by,updated_at,version) VALUES ('baseline',?,?,?,?,'t','t',1)", [r, t, `${y}-03-01`, h]);
  await alloc("emp:1", "prj:101", 100); await alloc("emp:2", "prj:101", 40); await alloc("emp:1", "prj:104", 30);
  await db.run("INSERT INTO bill_rate (scenario,resource_key,target_key,rate,updated_by,updated_at,version) VALUES ('baseline','emp:1','prj:101',200,'t','t',1)");
  await db.run("INSERT INTO bill_rate (scenario,resource_key,target_key,rate,updated_by,updated_at,version) VALUES ('baseline','emp:2','prj:101',100,'t','t',1)");
  await db.run("INSERT INTO revenue_target (month,amount,updated_by,updated_at) VALUES (?,50000,'t','t')", [`${y}-03-01`]);

  const out = await get(db, bearer(TOKEN), { year: String(y) });
  assert.equal(out.status, 200);
  const mar = out.body.months[2];
  assert.equal(mar.month, `${y}-03`);
  assert.deepEqual(mar.revenue, { projected: 36000, actual: 0, planned: 36000, target: 50000 });   // 20,000 + 4,000 + 12,000
  assert.equal(mar.utilization.employees.hours, 100, "non-billable project hours stay hidden, as everywhere else");
  assert.equal(mar.utilization.contractors.hours, 40);
  assert.equal(out.body.months[1].revenue.target, null);
  // another scenario has its own (empty) plan; shared milestones still land
  const alt = await get(db, bearer(TOKEN), { year: String(y), scenario: "what-if" });
  assert.equal(alt.body.scenario, "what-if");
  assert.equal(alt.body.months[2].revenue.planned, 12000);
});

test("the feed is GET-only and validates year", async () => {
  const db = fresh();
  process.env.METRICS_TOKEN = TOKEN;
  assert.equal((await call(db, "POST", "/api/metrics", {}, bearer(TOKEN))).status, 405);
  assert.equal((await call(db, "POST", "/api/metrics", {}, ANON)).status, 401, "auth is decided before the method");
  assert.equal((await get(db, bearer(TOKEN), { year: "26" })).status, 400);
  assert.equal((await get(db, bearer(TOKEN), { year: "2026; DROP" })).status, 400);
});

test("the metrics token opens nothing else", async () => {
  const db = fresh();
  process.env.METRICS_TOKEN = TOKEN;
  for (const path of ["/api/plan", "/api/reference", "/api/bootstrap", "/api/me", "/api/audit", "/api/cost", "/api/metrics/", "/api/metricsx"]) {
    const out = await call(db, "GET", path, {}, bearer(TOKEN));
    assert.equal(out.status, 401, `${path} still needs a session`);
  }
  assert.equal((await call(db, "PUT", "/api/allocation", { resourceKey: "emp:1", targetKey: "prj:1", month: "2030-01", hours: 1, version: 0 }, bearer(TOKEN))).status, 401);
  assert.equal((await call(db, "GET", "/api/plan", {}, SESSION)).status, 200, "and session routes work as before");
});
