-- TQStarling Resource Planner — local dev schema (SQLite).
-- Mirrors db/schema.sql exactly in shape and semantics so the SAME handler code
-- and the SAME concurrency logic run locally and on Azure SQL. Only the dialect
-- differs (INTEGER PRIMARY KEY vs IDENTITY, TEXT dates vs DATE/DATETIME2).

CREATE TABLE IF NOT EXISTS allocation (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  scenario     TEXT NOT NULL DEFAULT 'baseline',
  resource_key TEXT NOT NULL,            -- 'emp:110' | 'tbh:resource-3'
  target_key   TEXT NOT NULL,            -- 'prj:119' | 'crm:222'
  month        TEXT NOT NULL,            -- 'YYYY-MM-01'
  hours        REAL NOT NULL CHECK (hours >= 0),
  updated_by   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  version      INTEGER NOT NULL DEFAULT 1,
  UNIQUE (scenario, resource_key, target_key, month)
);
CREATE INDEX IF NOT EXISTS IX_Allocation_scenario_month ON allocation (scenario, month);

CREATE TABLE IF NOT EXISTS capacity_override (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  scenario        TEXT NOT NULL DEFAULT 'baseline',
  resource_key    TEXT NOT NULL,
  hours_per_month REAL NOT NULL CHECK (hours_per_month >= 0),
  updated_by      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  version         INTEGER NOT NULL DEFAULT 1,
  UNIQUE (scenario, resource_key)
);

CREATE TABLE IF NOT EXISTS bill_rate (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  scenario      TEXT NOT NULL DEFAULT 'baseline',
  resource_key  TEXT NOT NULL,
  target_key    TEXT NOT NULL,
  rate          REAL NOT NULL CHECK (rate > 0),
  updated_by    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  version       INTEGER NOT NULL DEFAULT 1,
  UNIQUE (scenario, resource_key, target_key)
);

CREATE TABLE IF NOT EXISTS tbh (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  scenario    TEXT NOT NULL DEFAULT 'baseline',
  tbh_key     TEXT NOT NULL,
  name        TEXT NOT NULL,
  role        TEXT NOT NULL DEFAULT '',
  dept        TEXT NOT NULL DEFAULT '',
  shore       TEXT NOT NULL DEFAULT '',   -- see db/schema.postgres.sql

  start_month TEXT,
  capacity    REAL,
  updated_by  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  UNIQUE (scenario, tbh_key)
);

CREATE TABLE IF NOT EXISTS import_map (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  scenario    TEXT NOT NULL DEFAULT 'baseline',
  kind        TEXT NOT NULL CHECK (kind IN ('person','project')),
  source_name TEXT NOT NULL,
  target_key  TEXT NOT NULL,
  updated_by  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  UNIQUE (scenario, kind, source_name)
);

CREATE TABLE IF NOT EXISTS proposed_hire (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  scenario     TEXT NOT NULL DEFAULT 'baseline',
  resource_key TEXT NOT NULL,
  target_key   TEXT NOT NULL,
  name         TEXT NOT NULL,
  updated_by   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  UNIQUE (scenario, resource_key, target_key)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         TEXT NOT NULL,
  actor      TEXT NOT NULL,
  entity     TEXT NOT NULL,
  entity_key TEXT NOT NULL,
  action     TEXT NOT NULL,
  old_value  TEXT,
  new_value  TEXT
);
CREATE INDEX IF NOT EXISTS IX_AuditLog_at ON audit_log (at DESC);

-- Planner Assistant trail: every write the agent proposed and what the user
-- decided. The data change itself is audited in audit_log by the stores (actor
-- = the signed-in user); this table adds the "via assistant" attribution.
CREATE TABLE IF NOT EXISTS agent_log (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  at       TEXT NOT NULL,
  actor    TEXT NOT NULL,
  tool     TEXT NOT NULL,
  input    TEXT,
  decision TEXT NOT NULL,            -- 'approved' | 'declined'
  status   INTEGER,                  -- HTTP status of the execution; NULL if declined
  result   TEXT
);
CREATE INDEX IF NOT EXISTS IX_AgentLog_at ON agent_log (at DESC);

-- ---------------------------------------------------------------------------
-- Odoo reference cache (mirrors the ref_* tables in db/schema.postgres.sql).
-- Cached rather than queried live so a page load never blocks on Odoo and the
-- app keeps working if Odoo is briefly unreachable.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ref_person (
  id        INTEGER PRIMARY KEY,
  name      TEXT NOT NULL,
  role      TEXT NOT NULL DEFAULT '',
  dept      TEXT NOT NULL DEFAULT '',
  type      TEXT NOT NULL DEFAULT 'employee',
  active    INTEGER NOT NULL DEFAULT 1,
  hire_date TEXT,                            -- earliest hr_version.date_version (YYYY-MM-DD)
  end_date  TEXT                             -- departure_date on the latest hr_version
);

-- Company-wide public holidays (resource_calendar_leaves rows with no resource,
-- time_type='leave'). Used to prorate monthly capacity, matching the board-pack
-- utilization basis: available = 8h x weekdays - company holidays.
CREATE TABLE IF NOT EXISTS ref_holiday (
  id        INTEGER PRIMARY KEY,             -- odoo resource_calendar_leaves.id
  name      TEXT NOT NULL DEFAULT '',
  date_from TEXT NOT NULL,                   -- YYYY-MM-DD
  date_to   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ref_project (
  id       INTEGER PRIMARY KEY,
  name     TEXT NOT NULL,
  client   TEXT NOT NULL DEFAULT '',
  billable INTEGER NOT NULL DEFAULT 1,
  active   INTEGER NOT NULL DEFAULT 1,
  -- 'tm' | 'milestone', detected from the sale order lines backing the project
  -- (qty_delivered_method='milestones'); billing_override can force either.
  billing_type TEXT NOT NULL DEFAULT 'tm'
);

-- Fixed-fee milestones synced read-only from Odoo (project.milestone joined to
-- its sale order line for the amount). A milestone's revenue lands in its Odoo
-- due date's month — no in-app override.
CREATE TABLE IF NOT EXISTS ref_milestone (
  id         INTEGER PRIMARY KEY,         -- odoo project_milestone.id
  project_id INTEGER NOT NULL,
  name       TEXT NOT NULL DEFAULT '',
  amount     REAL NOT NULL DEFAULT 0,     -- quantity_percentage x line price x qty
  reached    INTEGER NOT NULL DEFAULT 0,
  deadline   TEXT                         -- odoo due date; THE month placement
);

-- LEGACY (no longer read): in-app placement from before due dates were synced.
CREATE TABLE IF NOT EXISTS milestone_month (
  milestone_id INTEGER PRIMARY KEY,       -- ref_milestone.id
  month        TEXT NOT NULL,             -- 'YYYY-MM-01'
  updated_by   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

-- Editor override of a target's billing type ('tm' | 'milestone'); absence
-- means "use what the sync detected". Works for projects AND CRM opps.
CREATE TABLE IF NOT EXISTS billing_override (
  target_key TEXT PRIMARY KEY,            -- 'prj:128' | 'crm:222'
  btype      TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ref_opportunity (
  id     INTEGER PRIMARY KEY,
  name   TEXT NOT NULL,
  client TEXT NOT NULL DEFAULT '',
  stage  TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  -- see db/schema.postgres.sql: closed opp whose forecast has no matching project yet
  needs_project INTEGER NOT NULL DEFAULT 0,
  expected_start  TEXT,                     -- CRM expected start date (YYYY-MM-DD)
  expected_months INTEGER NOT NULL DEFAULT 0,
  expected_revenue REAL NOT NULL DEFAULT 0, -- CRM expected revenue (pipeline spread)
  probability      REAL NOT NULL DEFAULT 0,
  tags             TEXT NOT NULL DEFAULT '' -- comma-joined CRM tag names (Commit/Expected/Upside)
);

CREATE TABLE IF NOT EXISTS ref_actual (
  employee_id INTEGER NOT NULL,
  project_id  INTEGER NOT NULL,
  month       TEXT NOT NULL,
  hours       REAL NOT NULL,
  bill_rate   REAL NOT NULL DEFAULT 0,   -- see db/schema.postgres.sql
  revenue     REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (employee_id, project_id, month)
);

-- RETIRED (kept so existing files open; no endpoint reads or writes it):
-- per-month imported costs, replaced by the cost_rate card below.
CREATE TABLE IF NOT EXISTS ref_cost (
  employee_id INTEGER NOT NULL,      -- Odoo person id (ref_person.id)
  month       TEXT NOT NULL,         -- 'YYYY-MM-01'
  cost        REAL NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'actual',
  PRIMARY KEY (employee_id, month)
);

-- RETIRED (kept so existing files open; see cost_card): the single-card-per-
-- person layout, migrated into cost_card (effective 2026-01-01) on first boot.
CREATE TABLE IF NOT EXISTS cost_rate (
  employee_id INTEGER PRIMARY KEY,   -- Odoo person id (ref_person.id)
  annual      REAL,
  biweekly    REAL,
  monthly     REAL,
  hourly      REAL,
  updated_by  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

-- RETIRED (kept so existing files open; see cost_card): projected cost of an
-- unfilled TBA seat, migrated into cost_card ('tbh:' keys) on first boot.
CREATE TABLE IF NOT EXISTS cost_rate_tbh (
  tbh_key    TEXT PRIMARY KEY,
  annual     REAL,
  biweekly   REAL,
  monthly    REAL,
  hourly     REAL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Fully loaded cost cards, entered in-app by the costing role (COSTING_UPNS)
-- and only ever served to it — one row per resource per EFFECTIVE DATE, so a
-- raise lands as a new revision and history stays intact. resource_key is
-- 'emp:<ref_person.id>' or 'tbh:<tbh_key>'. A month's cost uses the latest
-- revision whose effective month <= that month (the earliest revision covers
-- months before it); within a revision: monthly, else annual / 12, else
-- bi-weekly x 26/12, else hourly x that month's hours.
CREATE TABLE IF NOT EXISTS cost_card (
  resource_key TEXT NOT NULL,
  effective    TEXT NOT NULL,        -- 'YYYY-MM-DD'
  annual       REAL,
  biweekly     REAL,
  monthly      REAL,
  hourly       REAL,
  updated_by   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (resource_key, effective)
);

-- Daily snapshot of the baseline plan (allocations + pair rates), written by
-- the nightly job and lazily on demand. The Changes view diffs two snapshot
-- dates; the audit_log supplies the who/when detail between them.
CREATE TABLE IF NOT EXISTS plan_snapshot (
  snap_date    TEXT NOT NULL,             -- YYYY-MM-DD (state at the time taken)
  resource_key TEXT NOT NULL,
  target_key   TEXT NOT NULL,
  month        TEXT NOT NULL,             -- YYYY-MM-01
  hours        REAL NOT NULL,
  rate         REAL NOT NULL DEFAULT 0,   -- pair bill rate at snapshot time
  PRIMARY KEY (snap_date, resource_key, target_key, month)
);
CREATE INDEX IF NOT EXISTS IX_PlanSnapshot_date ON plan_snapshot (snap_date);

-- Company monthly revenue targets, entered in-app by editors. One row per
-- month; the Revenue vs Target report compares the plan against these.
CREATE TABLE IF NOT EXISTS revenue_target (
  month      TEXT PRIMARY KEY,          -- 'YYYY-MM-01'
  amount     REAL NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Per-practice (department) monthly revenue targets. When any practice rows
-- exist for a month, the company total for that month is their SUM and the
-- legacy revenue_target row above is ignored; months without practice rows
-- keep showing the legacy company-level amount.
CREATE TABLE IF NOT EXISTS revenue_target_dept (
  month      TEXT NOT NULL,             -- 'YYYY-MM-01'
  dept       TEXT NOT NULL,             -- Odoo department (practice) name
  amount     REAL NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (month, dept)
);

-- Employee expenses synced read-only from Odoo (hr.expense, approved onward),
-- replaced wholesale on every sync. Feeds the P&L's practice-expense rows;
-- served aggregated (month x practice) through the PNL_UPNS-gated endpoint.
CREATE TABLE IF NOT EXISTS ref_expense (
  id       INTEGER PRIMARY KEY,
  month    TEXT NOT NULL,               -- 'YYYY-MM-01' (expense date's month)
  dept     TEXT NOT NULL DEFAULT '',    -- Odoo department (practice) label
  employee TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  amount   REAL NOT NULL,
  state    TEXT NOT NULL DEFAULT ''
);

-- Overhead actuals synced from Odoo accounting (posted journal lines netted
-- per month), replaced wholesale on every sync. Groups: 'gna' (core G&A),
-- 'mkt' (advertising + conferences), 'opscomp' (Operations & Sales comp —
-- people outside the planner roster). Feed the P&L's synced rows for closed
-- + current months.
CREATE TABLE IF NOT EXISTS ref_gl (
  grp    TEXT NOT NULL,
  month  TEXT NOT NULL,                 -- 'YYYY-MM-01'
  amount REAL NOT NULL,
  PRIMARY KEY (grp, month)
);

-- RETIRED (kept so existing files open; superseded by ref_gl):
CREATE TABLE IF NOT EXISTS ref_gna (
  month  TEXT PRIMARY KEY,              -- 'YYYY-MM-01'
  amount REAL NOT NULL
);

-- Monthly operating expenses by category, entered on the P&L Report tab
-- (PNL_UPNS only). Company-level: the P&L subtracts these from gross margin.
CREATE TABLE IF NOT EXISTS opex (
  month      TEXT NOT NULL,             -- 'YYYY-MM-01'
  category   TEXT NOT NULL,
  amount     REAL NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (month, category)
);

CREATE TABLE IF NOT EXISTS sync_state (
  source    TEXT PRIMARY KEY,
  synced_at TEXT NOT NULL,
  row_count INTEGER NOT NULL DEFAULT 0,
  ok        INTEGER NOT NULL DEFAULT 1,
  message   TEXT
);
