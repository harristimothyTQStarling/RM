"use strict";
/**
 * Company metrics feed — monthly revenue and utilization, computed server-side.
 *
 * A faithful PORT of the browser formulas in web/index.html (which stay the
 * source of truth for the UI and are deliberately not refactored to use this):
 *
 *   calFor / capOf            -> monthCalendar / capacityOf
 *   alloc / rateAt / msRev    -> actual vs plan hours, realized vs pair rate, milestones
 *   companyMonthRevenue       -> "Plan revenue" on the Revenue vs Target tab
 *   renderKpis sumFor         -> utilization, employees and contractors kept apart
 *   mtdCoverage               -> the Monday timesheet cut-off for the current month
 *
 * Pure functions over the SAME shapes the browser receives — store.getReference()
 * and store.getPlan() — plus an injected clock, so every number is unit-testable
 * without a database.
 *
 * Where this differs from the browser (by design or by necessity):
 *   - "Now" is UTC here (like store.currentMonthStart); the browser uses the
 *     viewer's local clock. They disagree only around midnight / month rollover.
 *   - A month is past/current/future purely by comparison with the current
 *     month. The browser additionally clamps to its fixed Jan 2026–Dec 2027
 *     horizon.
 *   - The CURRENT month is a blend (actuals to the cut-off + plan for the rest);
 *     the browser shows the pure plan for the current month. The pure plan is
 *     still reported as revenue.planned.
 *   - ref_actual is aggregated per MONTH, so current-month actuals cannot be
 *     cut at the coverage date: they are everything synced so far this month.
 */

const HOURS_PER_DAY = 8;
const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const monthOf = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
const r2 = (n) => Math.round(n * 100) / 100;
const pct1 = (hours, cap) => (cap ? Math.round((hours / cap) * 1000) / 10 : 0);

/** Weekdays of a month and which of them are company holidays (browser: calFor). */
function monthCalendar(mkey, holidays = []) {
  const [y, mo] = mkey.split("-").map(Number);
  const dim = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const days = [];
  for (let d = 1; d <= dim; d++) {
    const dow = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
    if (dow > 0 && dow < 6) days.push(`${mkey}-${pad(d)}`);
  }
  const hol = new Set();
  holidays.forEach((h) => {
    const to = h.to || h.from;
    days.forEach((ds) => { if (ds >= h.from && ds <= to) hol.add(ds); });
  });
  return { days, hol };
}

/** Working days of a month: weekdays minus company holidays. */
const workingDays = (cal) => cal.days.filter((d) => !cal.hol.has(d));

/**
 * One person's available hours in a month (browser: capOf).
 *   8h × (weekdays − holidays), counted day by day inside hireDate..endDate.
 *   A capacity override is the person's FULL-month capacity, prorated by the
 *   same availability. TBA pools are demand-only: 0.
 */
function capacityOf(person, cal, override) {
  if (person.type === "tbh") return 0;
  const workdays = cal.days.length - cal.hol.size;
  let avail = 0;
  for (const ds of cal.days) {
    if (!cal.hol.has(ds) && !(person.hireDate && ds < person.hireDate) && !(person.endDate && ds > person.endDate)) avail++;
  }
  if (!avail) return 0;
  if (override !== undefined && override !== null && override !== "") {
    return Math.round(Number(override) * (avail / Math.max(workdays, 1)) * 10) / 10;
  }
  return avail * HOURS_PER_DAY;
}

/**
 * Timesheet coverage of the current month (browser: mtdCoverage). Timesheets
 * are due MONDAYS for the prior week, so the covered date is the Sunday before
 * the most recent Monday; `due` is the month's working days on or before it.
 */
function coverage(now, holidays = []) {
  const cov = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - ((now.getUTCDay() + 6) % 7) - 1));
  const covered = ymd(cov);
  const work = workingDays(monthCalendar(monthOf(now), holidays));
  const due = work.filter((d) => d <= covered).length;
  return { covered, due, total: work.length, prop: work.length ? due / work.length : 0 };
}

/** Last successful Odoo sync: the actuals refresh when recorded (it is what
 *  these numbers depend on), else the newest successful source; null if none. */
function lastSync(sync = []) {
  const ok = sync.filter((s) => s && s.ok && s.at);
  if (!ok.length) return null;
  const act = ok.find((s) => s.source === "ref_actual");
  const at = act ? act.at : ok.map((s) => String(s.at)).sort().pop();
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? String(at) : d.toISOString();
}

/* Same id mapping the browser applies to the API's composite keys. */
const fromResKey = (k) => (k.startsWith("tbh:") ? "tbh-" + k.slice(4) : k.slice(4));
const fromTgtKey = (k) => (k.startsWith("crm:") ? "crm-" + k.slice(4) : k.slice(4));

/** Index reference + plan the way bootstrap() does in the browser. */
function buildIndex(reference, plan) {
  const ix = {
    // allPeople(): the synced roster plus the scenario's TBA pools
    people: (reference.people || []).map((p) => ({ ...p, id: String(p.id) }))
      .concat((plan.tbh || []).map((t) => ({ id: "tbh-" + t.tbhKey, type: "tbh" }))),
    holidays: reference.holidays || [],
    billing: new Map(),      // project / "crm-<id>" -> billing type
    msProjects: [],          // ids in ALL_PROJECTS that are milestone-billed
    milestones: reference.milestones || [],
    actHours: new Map(), actRate: new Map(), actProj: new Map(),
    plan: new Map(),         // pid -> Map(jid -> Map(month -> hours))
    rates: new Map(),        // "pid|jid" -> $/hr
    capacity: new Map(),     // pid -> full-month override hours
    targets: new Map(),
  };
  (reference.projects || []).forEach((p) => ix.billing.set(String(p.id), p.billingType || "tm"));
  (reference.opportunities || []).forEach((o) => ix.billing.set("crm-" + o.id, o.billingType || "tm"));
  ix.billing.forEach((bt, id) => { if (bt === "milestone") ix.msProjects.push(id); });

  (reference.actuals || []).forEach((a) => {
    const k = `${a.employeeId}|${a.projectId}|${a.month}`;
    ix.actHours.set(k, a.hours);
    if (a.billRate) ix.actRate.set(k, a.billRate);
    const e = String(a.employeeId);
    if (!ix.actProj.has(e)) ix.actProj.set(e, new Set());
    ix.actProj.get(e).add(String(a.projectId));
  });
  (plan.allocations || []).forEach((a) => {
    if (!(a.hours > 0)) return;
    const pid = fromResKey(a.resourceKey), jid = fromTgtKey(a.targetKey);
    if (!ix.plan.has(pid)) ix.plan.set(pid, new Map());
    const byProj = ix.plan.get(pid);
    if (!byProj.has(jid)) byProj.set(jid, new Map());
    byProj.get(jid).set(a.month, a.hours);
  });
  (plan.rates || []).forEach((r) => { if (r.rate > 0) ix.rates.set(`${fromResKey(r.resourceKey)}|${fromTgtKey(r.targetKey)}`, Number(r.rate) || 0); });
  (plan.capacity || []).forEach((c) => ix.capacity.set(fromResKey(c.resourceKey), c.hoursPerMonth));
  (plan.targets || []).forEach((t) => ix.targets.set(t.month, t.amount));
  // Practice targets override the legacy company row: a month with any
  // per-dept rows uses their SUM as its target (same rule as the UI).
  const deptSum = new Map();
  (plan.targetsDept || []).forEach((t) => deptSum.set(t.month, (deptSum.get(t.month) || 0) + (Number(t.amount) || 0)));
  deptSum.forEach((amt, month) => ix.targets.set(month, amt));

  ix.isMs = (jid) => ix.billing.get(String(jid)) === "milestone";
  // personProjects(): forecast projects UNION projects with logged actuals
  ix.projectsOf = (pid) => {
    const ids = new Set(ix.plan.has(pid) ? ix.plan.get(pid).keys() : []);
    const ap = ix.actProj.get(pid); if (ap) ap.forEach((x) => ids.add(x));
    return [...ids];
  };
  ix.planHours = (pid, jid, k) => (ix.plan.has(pid) && ix.plan.get(pid).has(jid) && ix.plan.get(pid).get(jid).get(k)) || 0;
  ix.actualHours = (pid, jid, k) => ix.actHours.get(`${pid}|${jid}|${k}`) || 0;
  // msRev(): milestone amounts placed in the month
  ix.msRev = (jid, k) => ix.milestones.reduce((t, m) => t + (String(m.projectId) === String(jid) && m.month === k ? m.amount : 0), 0);
  return ix;
}

/** Milestone (fixed-fee) revenue placed in a month, over milestone-billed projects. */
const milestoneRevenue = (ix, k) => ix.msProjects.reduce((t, id) => t + ix.msRev(id, k), 0);

/** T&M revenue of a month. basis "actual": timesheet hours × realized rate (how
 *  the browser values a closed month); "plan": forecast hours × pair rate.
 *  Milestone projects are excluded — their revenue is the schedule. */
function tmRevenue(ix, k, basis) {
  let t = 0;
  ix.people.forEach((p) => ix.projectsOf(p.id).forEach((j) => {
    if (ix.isMs(j)) return;
    t += basis === "actual"
      ? ix.actualHours(p.id, j, k) * (ix.actRate.get(`${p.id}|${j}|${k}`) || 0)
      : ix.planHours(p.id, j, k) * (ix.rates.get(`${p.id}|${j}`) || 0);
  }));
  return t;
}

/** Hours and capacity of one worker type in a month (browser: renderKpis sumFor,
 *  no department filter). */
function typeTotals(ix, type, k, cal) {
  let actual = 0, planned = 0, capacity = 0;
  ix.people.filter((p) => p.type === type).forEach((p) => {
    ix.projectsOf(p.id).forEach((j) => { actual += ix.actualHours(p.id, j, k); planned += ix.planHours(p.id, j, k); });
    capacity += capacityOf(p, cal, ix.capacity.get(p.id));
  });
  return { actual, planned, capacity };
}

/**
 * Who is expected to log time (for a timesheets-on-time check by the reader):
 * employees and contractors, not TBA pools, each with the hours assigned to
 * them on real projects (CRM opportunities excluded) last month and this month.
 */
function roster(ix, now) {
  const cur = monthOf(now);
  const prev = monthOf(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)));
  const assignedIn = (pid, k) => r2(ix.projectsOf(pid).reduce((t, j) => t + (String(j).startsWith("crm-") ? 0 : ix.planHours(pid, j, k)), 0));
  return ix.people.filter((p) => p.type === "employee" || p.type === "contractor").map((p) => {
    const ov = ix.capacity.get(p.id);
    return {
      id: p.id, name: p.name || "", type: p.type, hireDate: p.hireDate || null, endDate: p.endDate || null,
      capacityOverride: ov !== undefined && ov !== null && ov !== "" ? Number(ov) : null,
      assigned: { [prev]: assignedIn(p.id, prev), [cur]: assignedIn(p.id, cur) },
    };
  });
}

/**
 * The feed. `reference` = store.getReference(), `plan` = store.getPlan(scenario).
 *
 *   past     revenue = timesheet hours × realized rate + milestones placed
 *            utilization = actual hours / capacity
 *   future   revenue = forecast hours × pair rate + milestones placed
 *            utilization = forecast hours / capacity
 *   current  actual    = timesheet revenue synced so far this month
 *            planned   = the pure plan (what the UI shows today)
 *            projected = actual + plan T&M × (working days after the cut-off ÷
 *                        working days in the month) + milestones, counted once
 *            utilization = (actual hours + forecast hours × that same share) / capacity
 *            Before the first covered working day: projected = planned.
 */
function computeMetrics({ reference, plan, year, now = new Date() }) {
  const ix = buildIndex(reference || {}, plan || {});
  const currentMonth = monthOf(now);
  const y = Number(year) || now.getUTCFullYear();
  const cov = coverage(now, ix.holidays);
  const covered = cov.due > 0;                       // at least one due working day this month
  const remaining = cov.total ? (cov.total - cov.due) / cov.total : 0;

  const months = [];
  for (let mo = 1; mo <= 12; mo++) {
    const k = `${y}-${pad(mo)}`;
    const status = k < currentMonth ? "past" : k === currentMonth ? "current" : "future";
    const cal = monthCalendar(k, ix.holidays);
    const ms = milestoneRevenue(ix, k);
    const planTm = tmRevenue(ix, k, "plan");
    const actTm = status === "future" ? 0 : tmRevenue(ix, k, "actual");
    const planned = planTm + ms;

    let actual, projected;
    if (status === "past") { actual = actTm + ms; projected = actual; }
    else if (status === "future") { actual = 0; projected = planned; }
    else { actual = actTm; projected = covered ? actTm + planTm * remaining + ms : planned; }

    const util = (type) => {
      const t = typeTotals(ix, type, k, cal);
      const hours = status === "past" ? t.actual
        : status === "future" ? t.planned
        : covered ? t.actual + t.planned * remaining : t.planned;
      return { hours: r2(hours), capacity: r2(t.capacity), pct: pct1(hours, t.capacity) };
    };

    months.push({
      month: k, status,
      revenue: {
        projected: Math.round(projected), actual: Math.round(actual), planned: Math.round(planned),
        target: ix.targets.has(k) && ix.targets.get(k) != null ? Number(ix.targets.get(k)) : null,
      },
      utilization: { employees: util("employee"), contractors: util("contractor") },
    });
  }

  return {
    generatedAt: now.toISOString(),
    year: y,
    scenario: (plan && plan.scenario) || "baseline",
    currentMonth,
    actualsThrough: covered ? cov.covered : null,
    lastSync: lastSync((reference && reference.sync) || []),
    months,
    roster: roster(ix, now),
  };
}

module.exports = { computeMetrics, monthCalendar, workingDays, capacityOf, coverage, lastSync, HOURS_PER_DAY };
