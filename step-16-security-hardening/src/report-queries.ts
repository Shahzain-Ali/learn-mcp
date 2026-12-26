// ---------------------------------------------------------------------------
// SQL for reports: the year-end tools (step 13), the report tasks (step 14) and
// the Workflow both share. Same
// rules as every query: org_id = $1 in every statement (row-level security is
// the second guard), run only through forTenant, values only as parameters.
// ---------------------------------------------------------------------------

/** The statuses a report can have (db/migrations/0012_reports.sql, 0013_report_tasks.sql). */
export const REPORT_STATUSES = ["running", "awaiting_approval", "published", "refused", "expired", "failed", "awaiting_confirmation", "completed", "cancelled"] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

/** Statuses after which nothing changes any more. */
export const FINISHED_STATUSES: readonly ReportStatus[] = ["published", "refused", "expired", "failed", "completed", "cancelled"];

/** 'year_end': start_sales_report, approved and published. 'task': generate_sales_report, followed as an MCP task (step 14). */
export type ReportKind = "year_end" | "task";

/**
 * Records a new report, unless this company already has an unfinished one for
 * that year (the partial unique index): then nothing is inserted and the
 * caller looks that one up instead.
 */
export const CREATE_REPORT_SQL = `
INSERT INTO reports (org_id, run_id, year, started_by, period_start, months)
VALUES ($1, $2, $3, $4, make_date($3, 1, 1), 12)
ON CONFLICT (org_id, year) WHERE kind = 'year_end' AND status IN ('running', 'awaiting_approval') DO NOTHING
RETURNING run_id`;

/**
 * Records a report task (step 14): $5 = first day of the period, $6 = months.
 * Over 12 months it starts as awaiting_confirmation: the Workflow counts the
 * orders, then waits for the starter to confirm the size before reading them.
 */
export const CREATE_TASK_SQL = `
INSERT INTO reports (org_id, run_id, year, started_by, kind, period_start, months, status, stage)
VALUES ($1, $2, extract(year FROM $5::date)::int, $3, 'task', $5::date, $4,
        CASE WHEN $4 > 12 THEN 'awaiting_confirmation' ELSE 'running' END, 'counting orders')`;

/** One report task of this company, for tasks/get, tasks/update and tasks/cancel. Year-end runs are not tasks. */
export const TASK_SQL = `
SELECT run_id, started_by, status, stage, summary, reason, period_start::text AS period_start, months, order_count, progress,
       to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
       to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at
  FROM reports
 WHERE org_id = $1 AND run_id = $2 AND kind = 'task'`;

/** How many orders a period holds ($2 first day, $3 first day after it). */
export const COUNT_ORDERS_SQL = `
SELECT count(*)::int AS orders FROM orders WHERE org_id = $1 AND order_date >= $2::date AND order_date < $3::date`;

/** Saves the order count. Only once (a replayed step writes the same value anyway). */
export const SET_COUNT_SQL = `
UPDATE reports SET order_count = $3, updated_at = now()
 WHERE org_id = $1 AND run_id = $2 AND order_count IS NULL`;

/** A task over 12 months has counted its orders and now waits for its starter's answer. */
export const SET_WAITING_STAGE_SQL = `
UPDATE reports SET stage = 'waiting for you to confirm the size', updated_at = now()
 WHERE org_id = $1 AND run_id = $2 AND status = 'awaiting_confirmation'`;

/** The starter confirmed the size: the task starts reading orders. Only from awaiting_confirmation. */
export const CONFIRM_TASK_SQL = `
UPDATE reports SET status = 'running', stage = 'confirmed, reading orders', updated_at = now()
 WHERE org_id = $1 AND run_id = $2 AND status = 'awaiting_confirmation'`;

/** Saves a task's totals and completes it. Idempotent like SAVE_REPORT_SQL. */
export const COMPLETE_TASK_SQL = `
UPDATE reports
   SET summary = $3::jsonb, status = 'completed', stage = 'completed', progress = 100, updated_at = now()
 WHERE org_id = $1 AND run_id = $2 AND kind = 'task' AND status IN ('running', 'completed')`;

/** This company's unfinished report for a year, if any. */
export const OPEN_REPORT_SQL = `
SELECT run_id, status, started_by FROM reports
 WHERE org_id = $1 AND year = $2 AND status IN ('running', 'awaiting_approval')`;

/** One report of this company ($2 = run id), or its latest when $2 is NULL. */
export const REPORT_SQL = `
SELECT run_id, year, kind, period_start::text AS period_start, months, progress, started_by, status, stage, summary, reason, approved_by,
       to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS started_at,
       to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS published_at
  FROM reports
 WHERE org_id = $1 AND ($2::text IS NULL OR run_id = $2)
 ORDER BY created_at DESC
 LIMIT 1`;

/** The run's current status and starter (the Workflow reads it before each write). */
export const RUN_SQL = `SELECT status, started_by, kind FROM reports WHERE org_id = $1 AND run_id = $2`;

/** What the run is doing now and how far it is ($4, 0-100). Only while it is still running, so a finished run keeps its last stage. */
export const SET_STAGE_SQL = `
UPDATE reports SET stage = $3, progress = $4, updated_at = now() WHERE org_id = $1 AND run_id = $2 AND status = 'running'`;

/**
 * One page of the period's orders ($2 first day, $3 first day after it) with
 * their lines, by order id after a cursor ($4), at most $5 orders. month is
 * the month's number within the period, from 1 ($6 = the period's first month
 * as year * 12 + month - 1). Keyset paging (order_id > cursor), not OFFSET, so a
 * retried page reads exactly the same orders and a new order can't shift pages.
 */
export const ORDER_PAGE_SQL = `
WITH page AS (
  SELECT o.order_id, o.order_date, o.customer_id
    FROM orders o
   WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < $3::date AND o.order_id > $4
   ORDER BY o.order_id
   LIMIT $5
)
SELECT pg.order_id, (extract(year FROM pg.order_date)::int * 12 + extract(month FROM pg.order_date)::int - $6::int) AS month,
       c.customer_id, c.name AS customer, c.city,
       p.product_id, p.name AS product, i.quantity, i.unit_price
  FROM page pg
  JOIN customers c ON c.org_id = $1 AND c.customer_id = pg.customer_id
  -- LEFT JOINs: an order with no lines still counts as a page row, so a
  -- short page really means the last page.
  LEFT JOIN order_items i ON i.org_id = $1 AND i.order_id = pg.order_id
  LEFT JOIN products p ON p.org_id = $1 AND p.product_id = i.product_id
 ORDER BY pg.order_id, p.product_id`;

/**
 * Saves the totals and moves the run to awaiting_approval. Running it again
 * writes the same values (the totals come from saved step results), and once
 * the run has moved on it changes nothing: idempotent.
 */
export const SAVE_REPORT_SQL = `
UPDATE reports
   SET summary = $3::jsonb, status = 'awaiting_approval', stage = 'waiting for a company admin to approve', progress = 100, updated_at = now()
 WHERE org_id = $1 AND run_id = $2 AND kind = 'year_end' AND status IN ('running', 'awaiting_approval')`;

/**
 * Publishes the run. Only from awaiting_approval, so a second run of the same
 * step finds it already published and changes nothing (published_at keeps the
 * first time).
 */
export const PUBLISH_REPORT_SQL = `
UPDATE reports
   SET status = 'published', stage = 'published', approved_by = $3, published_at = now(), updated_at = now()
 WHERE org_id = $1 AND run_id = $2 AND status = 'awaiting_approval'`;

/**
 * Ends an unfinished run with a reason: refused, expired or failed (year-end),
 * cancelled or failed (task; the table's check refuses any other mix). A
 * finished run is left alone.
 */
export const END_REPORT_SQL = `
UPDATE reports SET status = $3, stage = $3, reason = $4, updated_at = now()
 WHERE org_id = $1 AND run_id = $2 AND status IN ('running', 'awaiting_approval', 'awaiting_confirmation')`;
