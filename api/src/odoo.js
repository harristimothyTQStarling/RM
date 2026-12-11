"use strict";
/**
 * Odoo read-only client + reference sync.
 *
 * Target: Odoo Online 19.0 Enterprise at https://tq-starling.odoo.com (db
 * "tq-starling") — both confirmed against the live server's unauthenticated
 * version/database endpoints. Public HTTPS, so Railway reaches it directly.
 *
 * Uses Odoo's external JSON-RPC API with a READ-ONLY service account. We only
 * ever call `search_read` / `fields_get`; nothing here can write to the ERP.
 *
 * Results are cached into the ref_* tables (see db/schema.postgres.sql) so a page
 * load never blocks on Odoo and the planner survives an Odoo outage.
 *
 * !! FIELD CONTRACT — VERIFY BEFORE TRUSTING !!
 * Odoo 18+ moved job title / department onto the employee "version" record
 * (hr.version). Whether hr.employee still exposes them as related fields varies
 * by version and install. `scripts/verify-odoo.js` enumerates the real fields via
 * fields_get and reports which path this instance supports; readPeople() below
 * handles BOTH and prefers whichever is present, so it degrades rather than
 * silently returning blank roles.
 */

const { clearDepartedForecast, clearLostOpportunity } = require("./store");

const DEFAULT_TIMEOUT = 20000;

// Actor recorded in the audit log for changes the sync makes on its own.
const SYSTEM_USER = { upn: "system@odoo-sync" };

class OdooError extends Error {
  constructor(msg, code) { super(msg); this.name = "OdooError"; this.code = code; }
}

class Odoo {
  constructor(opts = {}) {
    this.url = (opts.url || process.env.ODOO_URL || "").replace(/\/+$/, "").replace(/\/en$/, "");
    this.db = opts.db || process.env.ODOO_DB;
    this.user = opts.user || process.env.ODOO_USER;
    this.password = opts.password || process.env.ODOO_PASSWORD;
    this.uid = null;
  }

  get configured() { return !!(this.url && this.db && this.user && this.password); }

  async #rpc(service, method, args) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), DEFAULT_TIMEOUT);
    let res;
    try {
      res = await fetch(`${this.url}/jsonrpc`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method: "call", params: { service, method, args }, id: Date.now() }),
        signal: ctl.signal,
      });
    } catch (e) {
      throw new OdooError(`cannot reach Odoo at ${this.url}: ${e.message}`, "unreachable");
    } finally { clearTimeout(t); }
    if (!res.ok) throw new OdooError(`Odoo HTTP ${res.status}`, "http");
    const body = await res.json();
    if (body.error) {
      const m = body.error.data?.message || body.error.message || "unknown Odoo error";
      throw new OdooError(m, body.error.data?.name || "rpc");
    }
    return body.result;
  }

  /** Authenticate the service account; returns the uid. */
  async login() {
    if (!this.configured) throw new OdooError("ODOO_URL / ODOO_DB / ODOO_USER / ODOO_PASSWORD must all be set", "config");
    const uid = await this.#rpc("common", "login", [this.db, this.user, this.password]);
    if (!uid) throw new OdooError("Odoo rejected the service account (check user/password/db)", "auth");
    this.uid = uid;
    return uid;
  }

  /** Low-level model call. Read-only by convention — only pass read methods. */
  async call(model, method, args = [], kwargs = {}) {
    if (!this.uid) await this.login();
    return this.#rpc("object", "execute_kw", [this.db, this.uid, this.password, model, method, args, kwargs]);
  }

  searchRead(model, domain = [], fields = [], opts = {}) {
    return this.call(model, "search_read", [domain, fields], { limit: 0, ...opts });
  }
  fieldsOf(model) { return this.call(model, "fields_get", [], { attributes: ["string", "type"] }); }
  async hasFields(model, names) {
    const f = await this.fieldsOf(model);
    return Object.fromEntries(names.map((n) => [n, !!f[n]]));
  }
}

/* --------------------------------------------------------------- readers -- */
/* many2one fields come back as [id, "Display Name"] or false. */
const m2oName = (v) => (Array.isArray(v) ? v[1] : "") || "";
const m2oId = (v) => (Array.isArray(v) ? v[0] : null);

const EXCLUDED_DEPTS = ["Operations", "Sales and Marketing"];
const isContractor = (dept) => String(dept || "").trim() === "Contractor";

/**
 * Active people with role + department, excluding the non-delivery departments.
 * Handles both field layouts (see the note at the top of this file).
 */
async function readPeople(odoo) {
  const avail = await odoo.hasFields("hr.employee", ["job_title", "department_id", "current_version_id", "employee_type"]);
  const direct = avail.job_title && avail.department_id;
  const typeField = avail.employee_type ? ["employee_type"] : [];

  let people;
  if (direct) {
    const rows = await odoo.searchRead("hr.employee", [["active", "=", true]],
      ["name", "job_title", "department_id", ...typeField]);
    people = shapePeople(rows.map((r) => ({
      id: r.id, name: r.name, role: r.job_title || "", dept: m2oName(r.department_id),
      employeeType: r.employee_type || "",
    })));
  } else {
    // Fallback: role/department live on the employee's current hr.version record —
    // and in this layout (TQStarling's Odoo included) employee_type does too, so
    // read it from whichever model actually has it.
    const vAvail = await odoo.hasFields("hr.version", ["employee_type"]);
    const vTypeField = vAvail.employee_type ? ["employee_type"] : [];
    const emps = await odoo.searchRead("hr.employee", [["active", "=", true]], ["name", "current_version_id", ...typeField]);
    const versionIds = emps.map((e) => m2oId(e.current_version_id)).filter(Boolean);
    const versions = versionIds.length
      ? await odoo.searchRead("hr.version", [["id", "in", versionIds]], ["job_title", "department_id", ...vTypeField])
      : [];
    const byVersion = new Map(versions.map((v) => [v.id, v]));
    people = shapePeople(emps.map((e) => {
      const v = byVersion.get(m2oId(e.current_version_id)) || {};
      return { id: e.id, name: e.name, role: v.job_title || "", dept: m2oName(v.department_id), employeeType: v.employee_type || e.employee_type || "" };
    }));
  }
  const emp = await readEmploymentDates(odoo, people.map((p) => p.id));
  return people.map((p) => {
    const e = emp.get(p.id) || {};
    return { ...p, hire_date: e.hire || null, end_date: e.end || null };
  });
}

/** Employment window per employee, from hr.version — the same basis the
 *  board-pack utilization report uses:
 *    hire = earliest date_version (contract_date_start is often blank, so it is
 *           deliberately NOT used)
 *    end  = departure_date on the LATEST version — a rehired person's current
 *           version has no departure, which correctly clears an older one.
 *  Missing model/field degrades to "no dates". */
async function readEmploymentDates(odoo, empIds) {
  if (!empIds.length) return new Map();
  let avail;
  try { avail = await odoo.hasFields("hr.version", ["date_version", "employee_id", "departure_date"]); }
  catch { return new Map(); }
  if (!avail.date_version || !avail.employee_id) return new Map();
  const fields = ["employee_id", "date_version", ...(avail.departure_date ? ["departure_date"] : [])];
  // active_test:false — an archived (departed) employee's version rows may be
  // archived with them, and the departure_date lives exactly there.
  const rows = await odoo.searchRead("hr.version", [["employee_id", "in", empIds]], fields, { context: { active_test: false } });
  const m = new Map();
  for (const r of rows) {
    const id = m2oId(r.employee_id); if (!id) continue;
    const d = r.date_version ? String(r.date_version).slice(0, 10) : null;
    const dep = r.departure_date ? String(r.departure_date).slice(0, 10) : null;
    const e = m.get(id) || { hire: null, end: null, latest: null };
    if (d && (!e.hire || d < e.hire)) e.hire = d;
    if (d && (!e.latest || d > e.latest)) { e.latest = d; e.end = dep; }
    m.set(id, e);
  }
  return m;
}

/** The calendar date, in the company's time zone, of an Odoo datetime. Odoo
 *  stores datetimes in UTC ("2026-11-27 04:59:59" is the end of Nov 26 in New
 *  York), so taking the first ten characters can land on the wrong day. */
function companyDate(value) {
  const s = String(value || "");
  if (!/^\d{4}-\d{2}-\d{2}/.test(s)) return "";
  if (s.length === 10) return s;                                  // already a plain date
  const t = new Date(s.replace(" ", "T").replace(/Z?$/, "Z"));
  if (isNaN(t)) return s.slice(0, 10);
  return new Intl.DateTimeFormat("en-CA", { timeZone: process.env.COMPANY_TZ || "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(t);
}

/** Company-wide public holidays: resource_calendar_leaves rows with no resource
 *  and time_type='leave'. Used client-side to prorate monthly capacity. */
async function readHolidays(odoo) {
  const rows = await odoo.searchRead("resource.calendar.leaves",
    [["resource_id", "=", false], ["time_type", "=", "leave"]],
    ["name", "date_from", "date_to"]);
  return rows
    .map((r) => ({
      id: r.id,
      name: String(r.name || "").trim(),
      date_from: companyDate(r.date_from),
      date_to: companyDate(r.date_to || r.date_from),
    }))
    .filter((h) => /^\d{4}-\d{2}-\d{2}$/.test(h.date_from));
}

function shapePeople(list) {
  return list
    .filter((p) => p.dept && !EXCLUDED_DEPTS.includes(p.dept))       // must have a department
    .filter((p) => !/^Template_|^OdooBot$/i.test(p.name))            // template/bot rows
    .map((p) => ({ ...p, type: personType(p), active: true }));
}

/** Employee vs contractor comes from the HR record's Employee Type selection
 *  (hr.employee.employee_type: employee / contractor / freelance / …). Older
 *  databases without that field fall back to the historical rule — membership
 *  of the "Contractor" department. TBA pools are app-side and unaffected. */
function personType(p) {
  const t = String(p.employeeType || "").trim().toLowerCase();
  if (t) return (t === "contractor" || t === "freelance") ? "contractor" : "employee";
  return isContractor(p.dept) ? "contractor" : "employee";
}

/** Active delivery projects, excluding templates/test rows. */
async function readProjects(odoo) {
  const rows = await odoo.searchRead("project.project", [["active", "=", true]], ["name", "partner_id"]);
  return rows
    .filter((r) => !/^template|^s\d+ - template|test project|^customer care$/i.test(String(r.name).trim()))
    .map((r) => ({
      id: r.id,
      name: String(r.name).replace(/\s+/g, " ").trim(),
      client: m2oName(r.partner_id),
      billable: !/non-billable|internal|website/i.test(r.name),
      active: true,
    }));
}

/** Open pipeline: opportunities that are neither Won nor Lost. Also carries the
 *  CRM planning window (expected start / projected months — Studio fields, so
 *  their presence is verified rather than assumed) for forecast cross-checks. */
async function readOpportunities(odoo) {
  const PLAN_FIELDS = ["x_studio_expected_start_date", "x_studio_projected_number_of_months"];
  const avail = await odoo.hasFields("crm.lead", PLAN_FIELDS);
  const fields = ["name", "partner_id", "stage_id", "probability", "expected_revenue", "tag_ids",
    ...PLAN_FIELDS.filter((f) => avail[f])];
  const rows = await odoo.searchRead("crm.lead",
    [["active", "=", true], ["type", "=", "opportunity"]], fields);
  // Resolve tag names (Commit / Expected / Upside buckets) in one batched read.
  const tagIds = [...new Set(rows.flatMap((r) => Array.isArray(r.tag_ids) ? r.tag_ids : []))];
  const tagName = new Map();
  if (tagIds.length) {
    try { (await odoo.searchRead("crm.tag", [["id", "in", tagIds]], ["name"]))
      .forEach((t) => tagName.set(t.id, String(t.name || "").trim())); }
    catch { /* no crm.tag access — pipeline rows fall into Untagged */ }
  }
  return rows
    .map((r) => ({
      id: r.id,
      name: String(r.name).replace(/\s+/g, " ").trim(),
      client: m2oName(r.partner_id),
      stage: m2oName(r.stage_id),
      active: true,
      // Odoo returns false for unset fields; store null / 0 instead.
      expected_start: r.x_studio_expected_start_date || null,
      expected_months: Number(r.x_studio_projected_number_of_months) || 0,
      expected_revenue: Number(r.expected_revenue) || 0,
      probability: Number(r.probability) || 0,
      tags: (Array.isArray(r.tag_ids) ? r.tag_ids : []).map((id) => tagName.get(id)).filter(Boolean).join(","),
    }))
    .filter((o) => !/^(won|lost)$/i.test(o.stage));
}

/**
 * Fetch specific opportunities by id INCLUDING archived (Won/Lost) ones.
 * readOpportunities() drops closed opps, so once an opp closes we can no longer
 * see its name/client through the normal path — but a closed opp still carries
 * forecast awaiting manual mapping, and the UI flag needs its name. active_test:false
 * lifts Odoo's default "active = true" filter.
 */
async function readOppsByIds(odoo, ids) {
  if (!ids.length) return [];
  const rows = await odoo.searchRead("crm.lead", [["id", "in", ids]],
    ["name", "partner_id", "stage_id", "active", "probability"], { context: { active_test: false } });
  // Won-ness comes from the stage model's is_won flag, not the stage NAME —
  // renaming "Won" in Odoo must not change planner behavior. If the stage read
  // fails, fall back to the name heuristic (won === null means "unknown").
  let wonStages = null;
  try {
    const sids = [...new Set(rows.map((r) => m2oId(r.stage_id)).filter(Boolean))];
    if (sids.length) {
      wonStages = new Set();
      (await odoo.searchRead("crm.stage", [["id", "in", sids]], ["is_won"]))
        .forEach((s) => { if (s.is_won) wonStages.add(s.id); });
    }
  } catch { wonStages = null; }
  return rows.map((r) => ({
    id: r.id,
    name: String(r.name || "").replace(/\s+/g, " ").trim(),
    client: m2oName(r.partner_id),
    stage: m2oName(r.stage_id) || "Closed",
    // Lost detection needs both: Odoo's "mark as lost" archives the lead and
    // zeroes probability while the STAGE stays wherever the deal died.
    active: r.active !== false,
    probability: Number(r.probability) || 0,
    won: wonStages && wonStages.size ? wonStages.has(m2oId(r.stage_id)) : null,
  }));
}

/**
 * Actual timesheet hours AND realized bill rates per employee/project/month.
 *
 * The rate comes from the timesheet's linked Sales Order Item
 * (account.analytic.line.so_line -> sale.order.line.price_unit): that is the
 * price each logged hour was actually billed at. Per cell we accumulate total
 * hours, billable hours (those carrying an SO line) and billable revenue
 * Σ(hours × price_unit), then bill_rate = revenue / billable hours — the true
 * rate on billed work. Hours without an SO line are non-billable: they count in
 * `hours` but neither in revenue nor in the rate.
 *
 * Only TIME-BILLED SO lines (qty_delivered_method='timesheet') price this way.
 * On a fixed-fee milestone line, price_unit is the PHASE price — 8h on a
 * $46,500 milestone is not $372,000 of revenue — so hours linked to any other
 * delivery method count as hours only; their revenue comes from the milestone
 * schedule, not the timesheet.
 */
async function readActuals(odoo, from, to) {
  const rows = await odoo.searchRead("account.analytic.line",
    [["date", ">=", from], ["date", "<", to], ["project_id", "!=", false], ["employee_id", "!=", false]],
    ["employee_id", "project_id", "date", "unit_amount", "so_line"]);

  // one batched fetch of every referenced SO line's unit price + billing method
  const solIds = [...new Set(rows.map((r) => m2oId(r.so_line)).filter(Boolean))];
  const priceBySol = new Map();
  if (solIds.length) {
    const sols = await odoo.searchRead("sale.order.line", [["id", "in", solIds]], ["price_unit", "qty_delivered_method"]);
    sols.forEach((s) => { if (s.qty_delivered_method === "timesheet") priceBySol.set(s.id, Number(s.price_unit) || 0); });
  }

  const agg = new Map();   // key -> {hours, billable, revenue}
  for (const r of rows) {
    const h = Number(r.unit_amount) || 0;
    if (h <= 0) continue;
    const key = `${m2oId(r.employee_id)}|${m2oId(r.project_id)}|${String(r.date).slice(0, 7)}-01`;
    const a = agg.get(key) || { hours: 0, billable: 0, revenue: 0 };
    a.hours += h;
    const sol = m2oId(r.so_line);
    if (sol && priceBySol.has(sol)) { a.billable += h; a.revenue += h * priceBySol.get(sol); }
    agg.set(key, a);
  }
  const r2 = (n) => Math.round(n * 100) / 100;
  return [...agg].map(([k, a]) => {
    const [employee_id, project_id, month] = k.split("|");
    return {
      employee_id: +employee_id, project_id: +project_id, month,
      hours: r2(a.hours),
      bill_rate: a.billable > 0 ? r2(a.revenue / a.billable) : 0,
      revenue: r2(a.revenue),
    };
  });
}

/**
 * Employee expenses (hr.expense), approved onward — draft and refused lines
 * are excluded. Each line keeps the department Odoo stamped on it (the
 * employee's practice), its expense-date month and its category, feeding the
 * P&L's "Practice expenses" rows. Volume is small, so no date window: the
 * client only renders months inside the app's planning window anyway.
 */
const EXPENSE_STATES = ["approved", "posted", "in_payment", "paid", "done"];
async function readExpenses(odoo) {
  const rows = await odoo.searchRead("hr.expense",
    [["state", "in", EXPENSE_STATES]],
    ["date", "total_amount", "state", "department_id", "employee_id", "product_id"]);
  return rows
    .map((r) => ({
      id: r.id,
      month: r.date ? `${String(r.date).slice(0, 7)}-01` : null,
      dept: m2oName(r.department_id) || "",
      employee: m2oName(r.employee_id) || "",
      category: m2oName(r.product_id) || "",
      amount: Math.round((Number(r.total_amount) || 0) * 100) / 100,
      state: String(r.state || ""),
    }))
    .filter((x) => x.month && x.amount);
}

/**
 * Overhead actuals from Odoo accounting: posted journal-entry lines on fixed
 * account groups, netted (debit - credit) per group per month.
 *   gna     - core G&A: deliberately excludes compensation accounts (cost
 *             cards carry fully loaded people cost), medical/life insurance
 *             (inside those loaded costs), travel & entertainment (would
 *             double-count the hr.expense practice-expense rows) and
 *             advertising/conferences (their own group below).
 *   mkt     - Sales & Marketing opex: advertising + conferences.
 *   opscomp - Operations & Sales compensation: people outside the planner
 *             roster (no cost cards), so their payroll comes from the G/L.
 * Each group feeds a P&L row for closed + current months; future months stay
 * manual plan entries.
 */
const GL_GROUPS = {
  gna: [
    "6260",          // Staff Training
    "6285",          // Workers Compensation Insurance
    "6300",          // Recruitment Costs
    "6400", "6401", "6404", "6405",   // Professional / Audit / Legal / Filing fees
    "6500", "6502",  // IT Software and Consumables / Cloud Services
    "6600", "6606",  // General Expenses / Mobile Phones & Internet
    "6900", "6910", "6920",           // Insurance / Bad Debt / Bank Charges
  ],
  mkt: ["6701", "6705"],              // Advertising & Marketing / Conferences
  opscomp: [
    "6110", "6120", "6130", "6140", "6150",   // Operations bonus/contractor/taxes/pension/salary
    "6210", "6230", "6240", "6250",           // Sales bonus/taxes/pension/salary
  ],
};
async function readGl(odoo) {
  const allCodes = Object.values(GL_GROUPS).flat();
  const accts = await odoo.searchRead("account.account", [["code", "in", allCodes]], ["code"]);
  const grpOf = new Map();   // account id -> group key
  accts.forEach((a) => {
    const code = String(a.code || "");
    const g = Object.keys(GL_GROUPS).find((k) => GL_GROUPS[k].includes(code));
    if (g) grpOf.set(a.id, g);
  });
  const ids = [...grpOf.keys()];
  if (!ids.length) return [];
  const rows = await odoo.searchRead("account.move.line",
    [["account_id", "in", ids], ["parent_state", "=", "posted"]],
    ["date", "debit", "credit", "account_id"]);
  const agg = new Map();   // "grp|month" -> net
  rows.forEach((r) => {
    if (!r.date) return;
    const g = grpOf.get(m2oId(r.account_id));
    if (!g) return;
    const key = `${g}|${String(r.date).slice(0, 7)}-01`;
    agg.set(key, (agg.get(key) || 0) + (Number(r.debit) || 0) - (Number(r.credit) || 0));
  });
  return [...agg]
    .map(([key, amount]) => { const [grp, month] = key.split("|"); return { grp, month, amount: Math.round(amount * 100) / 100 }; })
    .filter((x) => x.amount);
}

/**
 * Fixed-fee milestone billing: which projects are milestone-billed, and the
 * milestones themselves. A project is milestone-billed when any sale order
 * line backing it (via project.sale_line_id or its tasks' sale_line_id) has
 * qty_delivered_method='milestones'. Each milestone's amount is its share
 * (quantity_percentage, default 100%) of its SO line's value. Read-only; the
 * month a milestone's revenue lands in is planner knowledge kept app-side.
 */
async function readMilestones(odoo) {
  const sols = await odoo.searchRead("sale.order.line",
    [["qty_delivered_method", "=", "milestones"]], ["price_unit", "product_uom_qty"]);
  if (!sols.length) return { milestones: [], projectIds: new Set() };
  const valBySol = new Map(sols.map((s) => [s.id, (Number(s.price_unit) || 0) * (Number(s.product_uom_qty) || 1)]));
  const solIds = [...valBySol.keys()];

  const projectIds = new Set();
  try {
    (await odoo.searchRead("project.project", [["sale_line_id", "in", solIds]], ["id"]))
      .forEach((p) => projectIds.add(p.id));
  } catch { /* field layout without project.sale_line_id — tasks still cover it */ }
  try {
    (await odoo.searchRead("project.task", [["sale_line_id", "in", solIds]], ["project_id"]))
      .forEach((t) => { const id = m2oId(t.project_id); if (id) projectIds.add(id); });
  } catch { /* ditto */ }

  const avail = await odoo.hasFields("project.milestone", ["quantity_percentage", "deadline"]);
  const fields = ["name", "project_id", "sale_line_id", "is_reached",
    ...(avail.quantity_percentage ? ["quantity_percentage"] : []),
    ...(avail.deadline ? ["deadline"] : [])];
  const mss = await odoo.searchRead("project.milestone", [["sale_line_id", "in", solIds]], fields);
  const milestones = mss
    .map((m) => {
      const pct = (m.quantity_percentage == null || m.quantity_percentage === false) ? 1 : Number(m.quantity_percentage);
      return {
        id: m.id,
        project_id: m2oId(m.project_id),
        name: String(m.name || "").replace(/\s+/g, " ").trim(),
        amount: Math.round(pct * (valBySol.get(m2oId(m.sale_line_id)) || 0) * 100) / 100,
        reached: !!m.is_reached,
        // The Odoo due date: the planner's DEFAULT month placement — an in-app
        // placement overrides it, see getReference.
        deadline: m.deadline ? String(m.deadline).slice(0, 10) : null,
      };
    })
    .filter((m) => m.project_id);
  milestones.forEach((m) => projectIds.add(m.project_id));
  return { milestones, projectIds };
}

/* ------------------------------------------------------------------ sync -- */
/**
 * Merge a fresh Odoo read into an identity table (people / projects / opps)
 * WITHOUT deleting history: fresh rows are upserted, and rows Odoo no longer
 * returns are marked active = 0 rather than removed. Plan history (snapshots,
 * audit, the Changes view) refers to these ids long after a person departs or
 * an opportunity closes — deleting the row deleted the only copy of the name.
 */
async function syncMerge(db, table, rows, columns) {
  await db.tx(async () => {
    for (const r of rows) {
      const vals = columns.map((c) => { const v = r[c]; return typeof v === "boolean" ? (v ? 1 : 0) : v; });
      const sets = columns.filter((c) => c !== "id").map((c) => `${c}=excluded.${c}`).join(", ");
      await db.run(
        `INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})
         ON CONFLICT (id) DO UPDATE SET ${sets}`,
        vals
      );
    }
    const ids = rows.map((r) => r.id);
    if (ids.length) await db.run(`UPDATE ${table} SET active = 0 WHERE id NOT IN (${ids.map(() => "?").join(",")})`, ids);
    else await db.run(`UPDATE ${table} SET active = 0`);
    await db.run("DELETE FROM sync_state WHERE source = ?", [table]);
    await db.run(
      "INSERT INTO sync_state (source, synced_at, row_count, ok, message) VALUES (?,?,?,?,?)",
      [table, new Date().toISOString(), rows.length, 1, null]
    );
  });
  return rows.length;
}

/**
 * Heal names already lost to the old delete-and-replace sync: any emp:/crm: id
 * the plan or its snapshots reference that has no ref row anymore is fetched
 * from Odoo by id (archived records included) and stored inactive, so the
 * Changes view can name it. Idempotent; a no-op once every id resolves.
 */
async function backfillNames(db, odoo) {
  const out = { people: 0, opportunities: 0 };
  const rkeys = (await db.all("SELECT DISTINCT resource_key AS k FROM allocation UNION SELECT DISTINCT resource_key FROM plan_snapshot")).map((r) => String(r.k));
  const tkeys = (await db.all("SELECT DISTINCT target_key AS k FROM allocation UNION SELECT DISTINCT target_key FROM plan_snapshot")).map((r) => String(r.k));
  const ids = (list, pre) => list.filter((k) => k.startsWith(pre)).map((k) => parseInt(k.slice(pre.length), 10)).filter(Number.isInteger);

  const haveEmp = new Set((await db.all("SELECT id FROM ref_person")).map((r) => Number(r.id)));
  const missEmp = ids(rkeys, "emp:").filter((id) => !haveEmp.has(id));
  if (missEmp.length) {
    const rows = await odoo.searchRead("hr.employee", [["id", "in", missEmp]], ["name"], { context: { active_test: false } });
    for (const r of rows) {
      await db.run("INSERT INTO ref_person (id, name, role, dept, type, active) VALUES (?,?,?,?,?,0)",
        [r.id, String(r.name || `Employee #${r.id}`), "", "", "employee"]);
      out.people++;
    }
  }
  // Refresh employment dates for people no longer in the active roster but still
  // referenced by the plan: their exit date drives the "no longer with us" guard,
  // and the last roster sync that saw them predates their departure.
  const inact = (await db.all("SELECT id FROM ref_person WHERE active = 0")).map((r) => Number(r.id));
  const refd = new Set(ids(rkeys, "emp:"));
  const want = inact.filter((id) => refd.has(id));
  if (want.length) {
    const dates = await readEmploymentDates(odoo, want);
    for (const [id, e] of dates) {
      if (!e.hire && !e.end) continue;
      await db.run("UPDATE ref_person SET hire_date = COALESCE(?, hire_date), end_date = COALESCE(?, end_date) WHERE id = ?",
        [e.hire || null, e.end || null, id]);
      out.dates = (out.dates || 0) + 1;
    }
  }

  const haveOpp = new Set((await db.all("SELECT id FROM ref_opportunity")).map((r) => Number(r.id)));
  const missOpp = ids(tkeys, "crm:").filter((id) => !haveOpp.has(id));
  if (missOpp.length) {
    const opps = await readOppsByIds(odoo, missOpp);
    for (const o of opps) {
      await db.run("INSERT INTO ref_opportunity (id, name, client, stage, active) VALUES (?,?,?,?,0)",
        [o.id, o.name, o.client || "", o.stage || "Closed"]);
      out.opportunities++;
    }
  }
  return out;
}

/** Replace a ref_ table's contents inside one transaction. */
async function replaceAll(db, table, rows, columns) {
  await db.tx(async () => {
    await db.run(`DELETE FROM ${table}`);
    for (const r of rows) {
      // booleans are stored as SMALLINT 0/1 in both schemas — node:sqlite won't
      // bind a JS boolean, and Postgres won't accept 1 for a BOOLEAN column, so
      // one integer representation keeps a single code path working on both.
      const vals = columns.map((c) => { const v = r[c]; return typeof v === "boolean" ? (v ? 1 : 0) : v; });
      await db.run(
        `INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
        vals
      );
    }
    await db.run("DELETE FROM sync_state WHERE source = ?", [table]);
    await db.run(
      "INSERT INTO sync_state (source, synced_at, row_count, ok, message) VALUES (?,?,?,?,?)",
      [table, new Date().toISOString(), rows.length, 1, null]
    );
  });
  return rows.length;
}

/* --------------------------------------------------- closed-CRM reconcile -- */
/**
 * After the reference cache is refreshed, deal with forecast that is still parked
 * on a CRM opportunity which has since CLOSED in Odoo:
 *
 *   - confidently LOST  -> the deal never becomes work: its forecast is removed
 *     from the plan entirely (clearLostOpportunity) and the opp retires. "Lost"
 *     means the stage is literally Lost, or the lead is archived with
 *     probability 0 and a non-won stage (Odoo's "mark as lost" archives and
 *     zeroes probability while the stage stays wherever the deal died).
 *   - anything else (won, archived oddly, or Odoo unreachable) -> FLAG it
 *     (needs_project=1) so an editor maps it to the delivery project by hand.
 *     The sync NEVER moves forecast between targets: a name-based auto-match
 *     can land a won deal on the wrong same-client project, so moving hours is
 *     a human decision (mapOpportunityToProject, via the needs-project banner
 *     and the Mismatches worklist).
 *
 * "Closed" is inferred structurally: a crm target that still has allocations but
 * is no longer in the freshly-synced OPEN opportunity set. Best-effort and
 * idempotent — a failure on one opp doesn't block the others or the sync.
 */
const oppLooksWon = (o) => o.won === true || (o.won == null && /won/i.test(String(o.stage || "")));
const oppIsLost = (o) => !!o && (
  /^lost$/i.test(String(o.stage || "")) ||
  (o.active === false && !(Number(o.probability) > 0) && !oppLooksWon(o))
);

async function reconcileClosedCrm(db, odoo, openOppIds) {
  const rows = await db.all("SELECT DISTINCT target_key FROM allocation WHERE target_key LIKE 'crm:%'");
  const crmIds = rows.map((r) => parseInt(String(r.target_key).slice(4), 10)).filter(Number.isInteger);
  const closedIds = crmIds.filter((id) => !openOppIds.has(id));
  const result = { flagged: 0, lost: 0, closed: closedIds.length };
  if (!closedIds.length) return result;

  let details = [];
  try { details = await readOppsByIds(odoo, closedIds); } catch { details = []; }
  const byId = new Map(details.map((o) => [o.id, o]));

  for (const id of closedIds) {
    // The fetch-failure placeholder carries no active/probability, so it can
    // never read as lost — on uncertainty we flag, never delete.
    const opp = byId.get(id) || { id, name: `Closed opportunity #${id}`, client: "", stage: "Closed" };
    try {
      if (oppIsLost(opp)) {
        await clearLostOpportunity(db, SYSTEM_USER, id, opp);
        result.lost++;
        continue;
      }
      // Keep the forecast where it is; retain the opp (active=1) so the UI can
      // render it, tagged needs_project. Upsert because replaceAll may have
      // deleted it moments ago (open-opp refresh) or a prior flag may exist.
      await db.run(
        `INSERT INTO ref_opportunity (id, name, client, stage, active, needs_project)
         VALUES (?,?,?,?,1,1)
         ON CONFLICT (id) DO UPDATE SET
           name=excluded.name, client=excluded.client, stage=excluded.stage,
           active=1, needs_project=1`,
        [id, opp.name, opp.client || "", opp.stage || "Closed"]
      );
      result.flagged++;
    } catch (e) {
      result.error = (result.error || 0) + 1;   // leave for the next sync to retry
    }
  }
  return result;
}

/**
 * The actuals fetch window: previous + current year (floored at 2026, the
 * planner's first year), END-EXCLUSIVE at next Jan 1. The old current-year-only
 * window had two bugs: the first sync of a new year replaced ref_actual with
 * only the new year's rows (wiping last year's history from every view), and
 * `date < Dec 31` dropped New Year's Eve timesheets all year.
 */
function actualsWindow(now = new Date()) {
  const y = now.getUTCFullYear();
  return { actualsFrom: `${Math.max(2026, y - 1)}-01-01`, actualsTo: `${y + 1}-01-01` };
}

/**
 * Circuit breaker: a SUCCESSFUL but wrong Odoo answer (the API user losing HR
 * or project access can return a near-empty list instead of an error) must not
 * cascade — the merge would mass-deactivate, and the departed-forecast cleanup
 * would then clear everyone's open-month hours. If a fresh list shrinks more
 * than 30% against the cache, abort the sync before anything is written.
 * Small caches (<10 rows: demos, fresh installs) are exempt.
 */
async function guardShrink(db, table, freshCount, label) {
  const row = await db.get(`SELECT COUNT(*) AS n FROM ${table} WHERE active = 1`);
  const cached = Number(row && row.n) || 0;
  if (cached >= 10 && freshCount < cached * 0.7) {
    throw new OdooError(
      `sync aborted: Odoo returned ${freshCount} ${label} but ${cached} are cached ` +
      `(-${Math.round((1 - freshCount / cached) * 100)}%). Refusing to mass-deactivate — ` +
      `check the Odoo API user's access, then retry. Nothing was changed.`);
  }
}

/** Full reference refresh. Safe to run on a schedule; each set is independent. */
async function syncAll(db, odoo, { actualsFrom, actualsTo } = {}) {
  const out = {};
  await odoo.login();
  const people = await readPeople(odoo);
  const projects = await readProjects(odoo);
  const opps = await readOpportunities(odoo);
  // All three reads above must succeed before anything is written, and none may
  // have shrunk implausibly (people and projects drive destructive follow-ups;
  // the open pipeline shrinks legitimately when deals close, so opps are exempt).
  await guardShrink(db, "ref_person", people.length, "people");
  await guardShrink(db, "ref_project", projects.length, "projects");
  out.ref_person = await syncMerge(db, "ref_person", people, ["id", "name", "role", "dept", "type", "active", "hire_date", "end_date"]);
  // Milestone billing detection BEFORE the project refresh, so billing_type
  // lands with the projects. If the read fails, keep each project's previously
  // detected type rather than silently reverting everything to T&M.
  let msProjects = null;
  try {
    const ms = await readMilestones(odoo);
    msProjects = ms.projectIds;
    out.ref_milestone = await replaceAll(db, "ref_milestone", ms.milestones, ["id", "project_id", "name", "amount", "reached", "deadline"]);
  } catch (e) { out.ref_milestone = `skipped (${e.message})`; }
  if (msProjects) {
    projects.forEach((p) => { p.billing_type = msProjects.has(p.id) ? "milestone" : "tm"; });
  } else {
    const prev = new Map((await db.all("SELECT id, billing_type FROM ref_project")).map((r) => [Number(r.id), r.billing_type]));
    projects.forEach((p) => { p.billing_type = prev.get(p.id) || "tm"; });
  }
  out.ref_project = await syncMerge(db, "ref_project", projects, ["id", "name", "client", "billable", "active", "billing_type"]);
  // Holidays feed capacity proration; an install without the resource module
  // just keeps whatever was cached rather than failing the whole sync.
  try { out.ref_holiday = await replaceAll(db, "ref_holiday", await readHolidays(odoo), ["id", "name", "date_from", "date_to"]); }
  catch (e) { out.ref_holiday = `skipped (${e.message})`; }
  // Employee expenses feed the P&L's practice-expense rows; an API user
  // without expense access keeps the cached rows rather than failing the sync.
  try { out.ref_expense = await replaceAll(db, "ref_expense", await readExpenses(odoo), ["id", "month", "dept", "employee", "category", "amount", "state"]); }
  catch (e) { out.ref_expense = `skipped (${e.message})`; }
  // Overhead actuals (G&A / marketing opex / Operations & Sales comp) from
  // accounting feed P&L rows; same graceful skip when the API user lacks
  // accounting access.
  try { out.ref_gl = await replaceAll(db, "ref_gl", await readGl(odoo), ["grp", "month", "amount"]); }
  catch (e) { out.ref_gl = `skipped (${e.message})`; }
  // An opp that is open again is by definition not awaiting a project mapping,
  // so the merge clears the flag; reconcile re-flags closed ones right after.
  out.ref_opportunity = await syncMerge(db, "ref_opportunity", opps.map((o) => ({ ...o, needs_project: 0 })),
    ["id", "name", "client", "stage", "active", "needs_project", "expected_start", "expected_months",
     "expected_revenue", "probability", "tags"]);
  if (actualsFrom && actualsTo) {
    // Keep only actuals for people/projects we actually show. Odoo returns
    // timesheet lines for everyone (incl. "Internal" admin time and non-delivery
    // staff); storing those would bloat ref_actual and inflate any totals with
    // rows nothing renders. Scope to ref_person/ref_project AFTER the merge,
    // not the fresh active-only roster: departed people and finished projects
    // stay in those tables as active=0 rows, and their timesheet history must
    // survive the replaceAll below.
    const personIds = new Set((await db.all("SELECT id FROM ref_person")).map((r) => Number(r.id)));
    const projectIds = new Set((await db.all("SELECT id FROM ref_project")).map((r) => Number(r.id)));
    const actuals = (await readActuals(odoo, actualsFrom, actualsTo))
      .filter((a) => personIds.has(a.employee_id) && projectIds.has(a.project_id));
    out.ref_actual = await replaceAll(db, "ref_actual", actuals, ["employee_id", "project_id", "month", "hours", "bill_rate", "revenue"]);
  }
  // Flag forecast stranded on opportunities that have since closed, for MANUAL
  // mapping — the sync never moves forecast between targets itself. Runs after
  // the open-opp refresh so the "still open?" test uses fresh data.
  out.reconcile = await reconcileClosedCrm(db, odoo, new Set(opps.map((o) => o.id)));
  // Heal ids whose names were lost to the old delete-and-replace sync.
  try { out.backfill = await backfillNames(db, odoo); }
  catch (e) { out.backfill = `skipped (${e.message})`; }
  // Leftover open-month forecast past someone's exit is noise nobody can work:
  // clear it (runs AFTER backfillNames so freshly-learned exit dates count).
  try { out.departed = await clearDepartedForecast(db, SYSTEM_USER); }
  catch (e) { out.departed = `skipped (${e.message})`; }
  return out;
}

/**
 * The one way to run a sync: in-process mutex (manual clicks, the nightly run
 * and the assistant tool all funnel through here, so two refreshes can't
 * interleave their delete-and-replace steps), the standard actuals window, and
 * a "sync_run" row in sync_state recording how the last run ended — the UI's
 * staleness warning reads it. A busy rejection carries e.busy = true.
 */
let SYNC_RUNNING = false;
async function runSync(db, odoo) {
  if (SYNC_RUNNING) {
    const e = new OdooError("an Odoo sync is already running — try again in a minute");
    e.busy = true;
    throw e;
  }
  SYNC_RUNNING = true;
  const mark = async (ok, message) => {
    try {
      await db.run("DELETE FROM sync_state WHERE source = ?", ["sync_run"]);
      await db.run("INSERT INTO sync_state (source, synced_at, row_count, ok, message) VALUES (?,?,?,?,?)",
        ["sync_run", new Date().toISOString(), 0, ok ? 1 : 0, message]);
    } catch { /* recording must never mask the sync result */ }
  };
  try {
    const counts = await syncAll(db, odoo, actualsWindow());
    await mark(true, null);
    return counts;
  } catch (e) {
    await mark(false, String(e.message || e).slice(0, 300));
    throw e;
  } finally {
    SYNC_RUNNING = false;
  }
}

module.exports = {
  Odoo, OdooError, syncAll, runSync, actualsWindow, reconcileClosedCrm,
  readPeople, readProjects, readOpportunities, readOppsByIds, readActuals,
  readEmploymentDates, readHolidays, readMilestones, readExpenses, readGl, backfillNames,
  shapePeople, m2oName, m2oId,
};
