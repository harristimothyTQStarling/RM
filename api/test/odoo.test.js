"use strict";
/**
 * Odoo transformation logic — the parts that need no live connection.
 * The live field contract is proven separately by scripts/verify-odoo.js.
 */
const test = require("node:test");
const assert = require("node:assert");
const { shapePeople, m2oName, m2oId, Odoo, syncAll, readActuals } = require("../src/odoo");
const { open } = require("../src/db");

/* readActuals derives the ACTUAL bill rate per person×project×month from the
   timesheet's linked sale.order.line: rate = billable revenue / billable hours.
   Non-billable hours (no so_line) count in hours but not in the rate. */
test("readActuals computes realized bill rates from the linked SO lines", async () => {
  const fakeOdoo = {
    searchRead: async (model) => {
      if (model === "account.analytic.line") return [
        { employee_id: [110, "Ken"], project_id: [119, "Bain"], date: "2026-05-10", unit_amount: 100, so_line: [7, "S00043 Bain"] },
        { employee_id: [110, "Ken"], project_id: [119, "Bain"], date: "2026-05-20", unit_amount: 20, so_line: false },   // non-billable
        { employee_id: [110, "Ken"], project_id: [119, "Bain"], date: "2026-06-02", unit_amount: 10, so_line: [8, "S00099"] },
      ];
      if (model === "sale.order.line") return [
        { id: 7, price_unit: 145, qty_delivered_method: "timesheet" },
        { id: 8, price_unit: 200, qty_delivered_method: "timesheet" },
      ];
      return [];
    },
  };
  const out = await readActuals(fakeOdoo, "2026-01-01", "2026-12-31");
  const may = out.find((a) => a.month === "2026-05-01");
  assert.equal(may.hours, 120, "all hours counted, billable or not");
  assert.equal(may.revenue, 14500, "revenue only from the 100 billable hours × $145");
  assert.equal(may.bill_rate, 145, "rate = revenue / billable hours (not total hours)");
  const jun = out.find((a) => a.month === "2026-06-01");
  assert.deepEqual({ h: jun.hours, r: jun.bill_rate }, { h: 10, r: 200 }, "months keep their own rate");
});

/* Fixed-fee guard: on a milestone SO line, price_unit is the PHASE price, not
   an hourly rate — those hours must never be valued hours × price_unit. */
test("readActuals treats milestone-line hours as hours only (no hourly revenue)", async () => {
  const fakeOdoo = {
    searchRead: async (model) => {
      if (model === "account.analytic.line") return [
        { employee_id: [110, "Ken"], project_id: [128, "Advocate"], date: "2026-11-05", unit_amount: 8, so_line: [171, "Phase 2"] },
        { employee_id: [110, "Ken"], project_id: [119, "Bain"], date: "2026-11-06", unit_amount: 10, so_line: [7, "T&M"] },
      ];
      if (model === "sale.order.line") return [
        { id: 171, price_unit: 46500, qty_delivered_method: "milestones" },
        { id: 7, price_unit: 145, qty_delivered_method: "timesheet" },
      ];
      return [];
    },
  };
  const out = await readActuals(fakeOdoo, "2026-01-01", "2026-12-31");
  const ms = out.find((a) => a.project_id === 128);
  assert.deepEqual({ h: ms.hours, rev: ms.revenue, rate: ms.bill_rate }, { h: 8, rev: 0, rate: 0 },
    "8h on a $46,500 milestone is NOT $372,000 of revenue");
  const tm = out.find((a) => a.project_id === 119);
  assert.deepEqual({ h: tm.hours, rev: tm.revenue, rate: tm.bill_rate }, { h: 10, rev: 1450, rate: 145 },
    "T&M lines still price normally");
});

/* readMilestones: milestone-billed projects + each milestone's dollar amount. */
test("readMilestones detects milestone projects and prices their milestones", async () => {
  const { readMilestones } = require("../src/odoo");
  const fakeOdoo = {
    hasFields: async () => ({ quantity_percentage: true }),
    searchRead: async (model, domain) => {
      if (model === "sale.order.line") return [
        { id: 171, price_unit: 46500, product_uom_qty: 1 },
        { id: 172, price_unit: 27000, product_uom_qty: 1 },
      ];
      if (model === "project.project") return [{ id: 128 }];
      if (model === "project.task") return [{ id: 900, project_id: [131, "Other MS Project"] }];
      if (model === "project.milestone") return [
        { id: 2, project_id: [128, "Advocate"], sale_line_id: [171, "Phase 2"], is_reached: false, quantity_percentage: 1 },
        { id: 3, project_id: [128, "Advocate"], sale_line_id: [172, "Phase 3"], is_reached: true, quantity_percentage: 0.5 },
      ];
      return [];
    },
  };
  const out = await readMilestones(fakeOdoo);
  assert.deepEqual([...out.projectIds].sort(), [128, 131], "projects found via sale_line_id AND tasks");
  assert.deepEqual(out.milestones, [
    { id: 2, project_id: 128, name: "", amount: 46500, reached: false, deadline: null },
    { id: 3, project_id: 128, name: "", amount: 13500, reached: true, deadline: null },
  ], "amount = quantity_percentage × line value; reached carried");
});

test("many2one fields decode to id + display name", () => {
  assert.equal(m2oName([12, "Delivery"]), "Delivery");
  assert.equal(m2oId([12, "Delivery"]), 12);
  assert.equal(m2oName(false), "", "unset many2one comes back as false, not null");
  assert.equal(m2oId(false), null);
});

test("people are classified by the HR record's Employee Type field", () => {
  const out = shapePeople([
    { id: 1, name: "Ken Sousa", role: "Engagement Manager", dept: "Delivery", employeeType: "employee" },
    { id: 2, name: "Arvin Visco", role: "Technical Consultant", dept: "Delivery", employeeType: "contractor" },
    { id: 3, name: "Sara Diaz", role: "Developer", dept: "Delivery", employeeType: "freelance" },
    // employee_type wins over the historical Contractor-department rule
    { id: 4, name: "Lee Ford", role: "QA", dept: "Contractor", employeeType: "employee" },
  ]);
  assert.deepEqual(out.map((p) => [p.id, p.type]),
    [[1, "employee"], [2, "contractor"], [3, "contractor"], [4, "employee"]]);
});

test("hr.version layout: employee_type is read from the version record", async () => {
  // TQStarling's Odoo keeps job_title, department AND employee_type on
  // hr.version; hr.employee has none of them. readPeople must still classify
  // from the payroll Employee Type, not the department.
  const { readPeople } = require("../src/odoo");
  const fakeOdoo = {
    hasFields: async (model, names) => Object.fromEntries(names.map((n) => [n,
      model === "hr.version" ? true : n === "current_version_id"])),
    searchRead: async (model) => model === "hr.employee"
      ? [
          { id: 1, name: "Ken Sousa", current_version_id: [11, "v"] },
          { id: 2, name: "Arvin Visco", current_version_id: [12, "v"] },
        ]
      : [
          { id: 11, job_title: "Engagement Manager", department_id: [5, "Delivery"], employee_type: "employee" },
          { id: 12, job_title: "Technical Consultant", department_id: [5, "Delivery"], employee_type: "contractor" },
        ],
  };
  const out = await readPeople(fakeOdoo);
  assert.deepEqual(out.map((p) => [p.name, p.type]),
    [["Ken Sousa", "employee"], ["Arvin Visco", "contractor"]],
    "types come from hr.version employee_type even though both share the Delivery department");
});

test("without an employee_type field, classification falls back to the Contractor department", () => {
  const out = shapePeople([
    { id: 1, name: "Ken Sousa", role: "Engagement Manager", dept: "Delivery" },
    { id: 2, name: "Arvin Visco", role: "Technical Consultant", dept: "Contractor" },
  ]);
  assert.equal(out.find((p) => p.id === 1).type, "employee");
  assert.equal(out.find((p) => p.id === 2).type, "contractor");
});

test("non-delivery departments are excluded", () => {
  const out = shapePeople([
    { id: 1, name: "Ken Sousa", role: "Engagement Manager", dept: "Delivery" },
    { id: 2, name: "Tim Harris", role: "CEO", dept: "Operations" },
    { id: 3, name: "Tim Anderson", role: "Snr Client Director", dept: "Sales and Marketing" },
  ]);
  assert.deepEqual(out.map((p) => p.id), [1], "Operations and Sales are dropped");
});

test("people with no department are dropped, not shown blank", () => {
  const out = shapePeople([
    { id: 1, name: "Ken Sousa", role: "Engagement Manager", dept: "Delivery" },
    { id: 2, name: "Dan Cavanaugh", role: "", dept: "" },
  ]);
  assert.deepEqual(out.map((p) => p.id), [1]);
});

test("template and bot accounts are filtered out", () => {
  const out = shapePeople([
    { id: 1, name: "Template_Employee", role: "", dept: "Delivery" },
    { id: 2, name: "OdooBot", role: "", dept: "Delivery" },
    { id: 3, name: "Ken Sousa", role: "Engagement Manager", dept: "Delivery" },
  ]);
  assert.deepEqual(out.map((p) => p.id), [3]);
});

test("client URL is normalised (trailing slash and /en are stripped)", () => {
  // the URL you actually use in a browser is https://tq-starling.odoo.com/en
  const o = new Odoo({ url: "https://tq-starling.odoo.com/en", db: "d", user: "u", password: "p" });
  assert.equal(o.url, "https://tq-starling.odoo.com", "the /en language prefix would 404 the JSON-RPC endpoint");
  assert.equal(new Odoo({ url: "https://x.odoo.com/", db: "d", user: "u", password: "p" }).url, "https://x.odoo.com");
});

test("configured is false until every credential is present", () => {
  assert.equal(new Odoo({ url: "https://x", db: "d", user: "u" }).configured, false);
  assert.equal(new Odoo({ url: "https://x", db: "d", user: "u", password: "p" }).configured, true);
});

test("a missing config fails fast with a clear message rather than hanging", async () => {
  const o = new Odoo({ url: "", db: "", user: "", password: "" });
  await assert.rejects(() => o.login(), /must all be set/);
});

/* syncAll against a fake Odoo — verifies the sync writes ref_* and, crucially,
   scopes actuals to the synced roster + project list. */
test("syncAll caches reference data and scopes actuals to the roster", async () => {
  const FIX = {
    "hr.employee": [
      { id: 110, name: "Ken Sousa", job_title: "Engagement Manager", department_id: [1, "Delivery"] },
      { id: 2, name: "Tim Harris", job_title: "CEO", department_id: [9, "Operations"] },       // excluded dept
      { id: 47, name: "Arvin Visco", job_title: "Technical Consultant", department_id: [5, "Contractor"] },
    ],
    "project.project": [
      { id: 119, name: "Bain Phase 2B", partner_id: [1, "Bain & Company"] },
      { id: 999, name: "Template internal project", partner_id: false },                       // excluded template
    ],
    "crm.lead": [
      { id: 222, name: "Advocate Health", partner_id: [2, "Advocate Health"], stage_id: [3, "Negotiate"], probability: 50 },
      { id: 5, name: "Old", partner_id: false, stage_id: [9, "Won"], probability: 100 },        // excluded Won
    ],
    "account.analytic.line": [
      { employee_id: [110, "Ken"], project_id: [119, "Bain"], date: "2026-05-10", unit_amount: 10 }, // kept
      { employee_id: [2, "Tim"], project_id: [119, "Bain"], date: "2026-05-11", unit_amount: 5 },    // person never tracked (excluded dept)
      { employee_id: [110, "Ken"], project_id: [999, "Tmpl"], date: "2026-05-12", unit_amount: 3 },  // project never tracked
      { employee_id: [155, "Donald"], project_id: [119, "Bain"], date: "2026-04-02", unit_amount: 8 }, // departed person — history kept
      { employee_id: [110, "Ken"], project_id: [777, "Fin"], date: "2026-03-05", unit_amount: 6 },     // finished project — history kept
    ],
    "resource.calendar.leaves": [
      { id: 71, name: "Independence Day", date_from: "2026-07-03 05:00:00", date_to: "2026-07-03 23:59:59" },
    ],
    "hr.expense": [
      { id: 301, date: "2026-05-14", total_amount: 125.5, state: "paid", department_id: [4, "Risk"], employee_id: [110, "Ken Sousa"], product_id: [7, "Travel"] },
      { id: 302, date: "2026-05-20", total_amount: 60, state: "approved", department_id: false, employee_id: [110, "Ken Sousa"], product_id: false },
      { id: 303, date: false, total_amount: 99, state: "paid", department_id: [4, "Risk"], employee_id: [110, "Ken"], product_id: false },  // dateless -> dropped
    ],
    "account.account": [
      { id: 60, code: "6400" },   // Professional Fees — gna
      { id: 61, code: "6701" },   // Advertising — mkt
      { id: 62, code: "6150" },   // Operations Salary — opscomp
      { id: 63, code: "9999" },   // not in any group — ignored
    ],
    "account.move.line": [
      { id: 901, date: "2026-05-02", debit: 1000, credit: 0, account_id: [60, "6400 Professional Fees"] },
      { id: 902, date: "2026-05-20", debit: 250.5, credit: 100, account_id: [60, "6400 Professional Fees"] },   // gna 2026-05 net 1150.50
      { id: 903, date: "2026-06-01", debit: 75, credit: 0, account_id: [60, "6400 Professional Fees"] },
      { id: 904, date: "2026-05-09", debit: 500, credit: 0, account_id: [61, "6701 Advertising"] },
      { id: 905, date: "2026-05-15", debit: 40000, credit: 1000, account_id: [62, "6150 Operations - Salary"] },
      { id: 906, date: "2026-05-03", debit: 7, credit: 0, account_id: [63, "9999 Other"] },   // unmapped account — ignored
    ],
  };
  const DIRECT = new Set(["name", "active", "job_title", "department_id", "partner_id", "stage_id", "type", "employee_id", "project_id", "date", "unit_amount"]);
  const fakeOdoo = {
    login: async () => 1,
    hasFields: async (_m, names) => Object.fromEntries(names.map((n) => [n, DIRECT.has(n)])),
    searchRead: async (model) => FIX[model] || [],
  };

  const db = open({ driver: "sqlite", file: ":memory:" });
  // Previously synced rows the fresh Odoo read no longer returns (departed /
  // finished). The merge flips them to active=0; their actuals must survive.
  db.run("INSERT INTO ref_person (id,name,role,dept,type,active) VALUES (155,'Donald Lort','TC','Contractor','contractor',1)");
  db.run("INSERT INTO ref_project (id,name,client,billable,active) VALUES (777,'Finished Project','Old Client',1,1)");
  const counts = await syncAll(db, fakeOdoo, { actualsFrom: "2026-01-01", actualsTo: "2026-07-01" });

  assert.equal(counts.ref_person, 2, "Operations person excluded from the roster");
  assert.equal(counts.ref_project, 1, "template project excluded");
  assert.equal(counts.ref_opportunity, 1, "Won opportunity excluded");
  assert.equal(counts.ref_actual, 3, "tracked people/projects keep actuals, departed included; never-tracked ones are dropped");

  const a = await db.all("SELECT employee_id, project_id, month, hours FROM ref_actual ORDER BY employee_id, project_id");
  assert.deepEqual(a, [
    { employee_id: 110, project_id: 119, month: "2026-05-01", hours: 10 },
    { employee_id: 110, project_id: 777, month: "2026-03-01", hours: 6 },   // finished project, history kept
    { employee_id: 155, project_id: 119, month: "2026-04-01", hours: 8 },   // departed person, history kept
  ]);
  const sync = await db.all("SELECT source FROM sync_state ORDER BY source");
  assert.deepEqual(sync.map((s) => s.source), ["ref_actual", "ref_expense", "ref_gl", "ref_holiday", "ref_milestone", "ref_opportunity", "ref_person", "ref_project"]);

  // Accounting overheads: posted journal lines net per group per month;
  // accounts outside the groups are ignored.
  const gl = await db.all("SELECT grp, month, amount FROM ref_gl ORDER BY grp, month");
  assert.deepEqual(gl, [
    { grp: "gna", month: "2026-05-01", amount: 1150.5 },
    { grp: "gna", month: "2026-06-01", amount: 75 },
    { grp: "mkt", month: "2026-05-01", amount: 500 },
    { grp: "opscomp", month: "2026-05-01", amount: 39000 },
  ]);

  // Expenses: dated lines land with their department label; dateless dropped.
  assert.equal(counts.ref_expense, 2);
  const ex = await db.all("SELECT id, month, dept, category, amount FROM ref_expense ORDER BY id");
  assert.deepEqual(ex, [
    { id: 301, month: "2026-05-01", dept: "Risk", category: "Travel", amount: 125.5 },
    { id: 302, month: "2026-05-01", dept: "", category: "", amount: 60 },
  ]);

  // The reference payload carries the capacity-proration inputs to the client.
  const ref = await require("../src/store").getReference(db);
  assert.deepEqual(ref.holidays, [{ name: "Independence Day", from: "2026-07-03", to: "2026-07-03" }]);
  assert.ok(ref.people.every((p) => "hireDate" in p && "endDate" in p), "people expose hireDate/endDate (null when Odoo has no versions)");
});

/* History must keep its names: the sync marks rows Odoo no longer returns as
   inactive instead of deleting them, and backfills names for ids the plan or
   snapshots reference that were lost to the old delete-and-replace sync. */
test("sync keeps departed people / closed opps as inactive rows, and backfills lost names", async () => {
  const DIRECT = new Set(["name", "active", "job_title", "department_id", "partner_id", "stage_id", "type", "employee_id", "project_id", "date", "unit_amount"]);
  const fakeOdoo = {
    login: async () => 1,
    hasFields: async (_m, names) => Object.fromEntries(names.map((n) => [n, DIRECT.has(n)])),
    searchRead: async (model, domain) => {
      if (model === "hr.employee") {
        const idIn = (domain.find((d) => d[0] === "id" && d[1] === "in") || [])[2];
        if (idIn) return idIn.map((id) => ({ id, name: `Archived #${id}` }));   // backfill path (active_test:false)
        return [{ id: 110, name: "Ken Sousa", job_title: "EM", department_id: [1, "Delivery"] }];
      }
      if (model === "crm.lead") {
        const idIn = (domain.find((d) => d[0] === "id" && d[1] === "in") || [])[2];
        if (idIn) return idIn.map((id) => ({ id, name: `Closed Deal #${id}`, partner_id: [9, "Client"], stage_id: [9, "Won"], active: false }));
        return [];
      }
      if (model === "project.project") return [{ id: 119, name: "Bain Phase 2B", partner_id: [1, "Bain"] }];
      return [];
    },
  };
  const db = open({ driver: "sqlite", file: ":memory:" });
  // Previously synced rows that the fresh read no longer returns:
  db.run("INSERT INTO ref_person (id,name,role,dept,type,active) VALUES (155,'Donald Lort','TC','Contractor','contractor',1)");
  db.run("INSERT INTO ref_project (id,name,client,billable,active) VALUES (777,'Finished Project','Old Client',1,1)");
  // Plan history referencing ids with NO ref rows at all (lost to old syncs):
  db.run("INSERT INTO plan_snapshot (snap_date,resource_key,target_key,month,hours,rate) VALUES ('2026-10-01','emp:88','crm:222','2026-11-01',100,150)");

  const counts = await syncAll(db, fakeOdoo, {});
  const lort = await db.get("SELECT name, active FROM ref_person WHERE id=155");
  assert.deepEqual(lort, { name: "Donald Lort", active: 0 }, "departed person kept, inactive");
  const fin = await db.get("SELECT name, active FROM ref_project WHERE id=777");
  assert.deepEqual(fin, { name: "Finished Project", active: 0 }, "gone project kept, inactive");
  assert.deepEqual(counts.backfill, { people: 1, opportunities: 1 });
  assert.deepEqual(await db.get("SELECT name, active FROM ref_person WHERE id=88"), { name: "Archived #88", active: 0 });
  assert.deepEqual(await db.get("SELECT name, active FROM ref_opportunity WHERE id=222"), { name: "Closed Deal #222", active: 0 });

  const ref = await require("../src/store").getReference(db);
  assert.ok(!ref.people.some((p) => p.id === 155 || p.id === 88), "inactive rows stay out of the roster");
  assert.ok(!ref.projects.some((p) => p.id === 777), "inactive projects stay out of the pickers");
});

/* ---- capacity basis inputs: hire dates + company holidays (board-pack parity) ---- */

test("employment window from hr.version: earliest date_version hires, latest version's departure ends", async () => {
  const { readPeople } = require("../src/odoo");
  const fakeOdoo = {
    hasFields: async (model, names) => Object.fromEntries(names.map((n) => [n,
      model === "hr.version" ? true : n === "current_version_id"])),
    searchRead: async (model, domain, fields) => {
      if (model === "hr.employee") return [
        { id: 1, name: "Ken Sousa", current_version_id: [11, "v"] },
        { id: 2, name: "Ian Brown", current_version_id: [31, "v"] },
      ];
      if (fields.includes("date_version")) return [
        { id: 21, employee_id: [1, "Ken"], date_version: "2025-06-01", departure_date: "2026-10-16" }, // latest -> offboarding
        { id: 11, employee_id: [1, "Ken"], date_version: "2024-03-15", departure_date: false },        // earliest -> hire
        { id: 22, employee_id: [1, "Ken"], date_version: false },                                      // unset rows ignored
        // Rehire: an OLD version carries a departure, the newest does not -> no end date.
        { id: 30, employee_id: [2, "Ian"], date_version: "2023-01-09", departure_date: "2024-05-31" },
        { id: 31, employee_id: [2, "Ian"], date_version: "2025-02-03", departure_date: false },
      ];
      return [
        { id: 11, job_title: "Engagement Manager", department_id: [5, "Delivery"], employee_type: "employee" },
        { id: 31, job_title: "Consultant", department_id: [5, "Delivery"], employee_type: "employee" },
      ];
    },
  };
  const out = await readPeople(fakeOdoo);
  const ken = out.find((p) => p.id === 1), ian = out.find((p) => p.id === 2);
  assert.deepEqual([ken.hire_date, ken.end_date], ["2024-03-15", "2026-10-16"]);
  assert.deepEqual([ian.hire_date, ian.end_date], ["2023-01-09", null], "a rehire's stale departure is cleared by the current version");
});

test("readHolidays keeps only valid company-wide rows and normalises datetimes to dates", async () => {
  const { readHolidays } = require("../src/odoo");
  const fakeOdoo = { searchRead: async () => [
    { id: 1, name: "New Year", date_from: "2026-01-01 05:00:00", date_to: "2026-01-01 23:59:59" },
    { id: 2, name: "Broken", date_from: false, date_to: false },            // dropped
    { id: 3, name: "Thanksgiving Day", date_from: "2026-11-26 05:00:00", date_to: "2026-11-27 04:59:59" },   // one day in New York
  ] };
  assert.deepEqual(await readHolidays(fakeOdoo),
    [{ id: 1, name: "New Year", date_from: "2026-01-01", date_to: "2026-01-01" },
     { id: 3, name: "Thanksgiving Day", date_from: "2026-11-26", date_to: "2026-11-26" }]);
});
