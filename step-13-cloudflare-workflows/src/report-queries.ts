// ---------------------------------------------------------------------------
// SQL for year-end reports (step 13): the three tools and the Workflow. Same
// rules as every query: org_id = $1 in every statement (row-level security is
// the second guard), run only through forTenant, values only as parameters.
// ---------------------------------------------------------------------------

/** The statuses a report can have (db/migrations/0012_reports.sql). */
export const REPORT_STATUSES = ["running", "awaiting_approval", "published", "refused", "expired", "failed"] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

/** Statuses after which nothing changes any more. */
export const FINISHED_STATUSES: readonly ReportStatus[] = ["published", "refused", "expired", "failed"];

/**
 * Records a new report, unless this company already has an unfinished one for
 * that year (the partial unique index): then nothing is inserted and the
 * caller looks that one up instead.
 */
export const CREATE_REPORT_SQL = `
INSERT INTO reports (org_id, run_id, year, started_by)
VALUES ($1, $2, $3, $4)
ON CONFLICT (org_id, year) WHERE status IN ('running', 'awaiting_approval') DO NOTHING
RETURNING run_id`;

/** This company's unfinished report for a year, if any. */
export const OPEN_REPORT_SQL = `
SELECT run_id, status, started_by FROM reports
 WHERE org_id = $1 AND year = $2 AND status IN ('running', 'awaiting_approval')`;

/** One report of this company ($2 = run id), or its latest when $2 is NULL. */
export const REPORT_SQL = `
SELECT run_id, year, started_by, status, stage, summary, reason, approved_by,
       to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS started_at,
       to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS published_at
  FROM reports
 WHERE org_id = $1 AND ($2::text IS NULL OR run_id = $2)
 ORDER BY created_at DESC
 LIMIT 1`;

/** The run's current status and starter (the Workflow reads it before each write). */
export const RUN_SQL = `SELECT status, started_by FROM reports WHERE org_id = $1 AND run_id = $2`;

/** What the run is doing now. Only while it is still running, so a finished run keeps its last stage. */
export const SET_STAGE_SQL = `
UPDATE reports SET stage = $3 WHERE org_id = $1 AND run_id = $2 AND status = 'running'`;

/**
 * One page of the year's orders with their lines, by order id after a cursor
 * ($4), at most $5 orders. Keyset paging (order_id > cursor), not OFFSET, so a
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
SELECT pg.order_id, extract(month FROM pg.order_date)::int AS month,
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
   SET summary = $3::jsonb, status = 'awaiting_approval', stage = 'waiting for a company admin to approve'
 WHERE org_id = $1 AND run_id = $2 AND status IN ('running', 'awaiting_approval')`;

/**
 * Publishes the run. Only from awaiting_approval, so a second run of the same
 * step finds it already published and changes nothing (published_at keeps the
 * first time).
 */
export const PUBLISH_REPORT_SQL = `
UPDATE reports
   SET status = 'published', stage = 'published', approved_by = $3, published_at = now()
 WHERE org_id = $1 AND run_id = $2 AND status = 'awaiting_approval'`;

/** Ends an unfinished run as refused, expired or failed, with a reason. A finished run is left alone. */
export const END_REPORT_SQL = `
UPDATE reports SET status = $3, stage = $3, reason = $4
 WHERE org_id = $1 AND run_id = $2 AND status IN ('running', 'awaiting_approval')`;
