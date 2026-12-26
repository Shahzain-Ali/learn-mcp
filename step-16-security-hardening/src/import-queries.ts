import type { Statement } from "./statement";

// ---------------------------------------------------------------------------
// SQL for bulk imports (step 12): the tools and the queue consumer. Same rules
// as every other query file: written in full here, values as parameters, $1
// is ALWAYS the company, and every join repeats org_id. All of it runs inside
// forTenant, so row-level security is the second guard behind `org_id = $1`.
// ---------------------------------------------------------------------------

// ---- bulk_import_orders ----

/** $2 import id (a fresh UUID), $3 the user starting it, $4 how many rows. */
export const CREATE_IMPORT_SQL = `
INSERT INTO imports (org_id, import_id, started_by, total_rows)
SELECT $1, $2, $3, $4
 WHERE NOT EXISTS (SELECT 1 FROM imports WHERE org_id = $1 AND import_id = $2)
RETURNING import_id`;

/** Stops a running import: $3 'refused' or 'failed', $4 the reason. Never restarts one that has stopped. */
export const STOP_IMPORT_SQL = `
UPDATE imports SET status = $3, reason = $4
 WHERE org_id = $1 AND import_id = $2 AND status = 'running'
RETURNING status`;

// ---- the queue consumer, all inside ONE transaction per message ----

export const FIND_IMPORT_SQL = `
SELECT import_id, started_by, status, total_rows FROM imports WHERE org_id = $1 AND import_id = $2`;

/** Which of this message's rows ($3 line numbers) are already finished: on a retry, those are skipped. */
export const ROWS_ALREADY_DONE_SQL = `
SELECT row_number FROM import_rows WHERE org_id = $1 AND import_id = $2 AND row_number = ANY($3::int[])`;

export const KNOWN_CUSTOMERS_SQL = `
SELECT c.customer_id FROM customers c WHERE c.org_id = $1 AND c.customer_id = ANY($2::int[])`;

export const KNOWN_PRODUCTS_SQL = `
SELECT p.product_id, p.list_price FROM products p WHERE p.org_id = $1 AND p.product_id = ANY($2::int[])`;

/** The company's highest order id; the consumer numbers its new orders after it (under the orders lock). */
export const LAST_ORDER_ID_SQL = `SELECT coalesce(max(o.order_id), 0)::int AS last FROM orders o WHERE o.org_id = $1`;

/**
 * All of a message's new orders in one statement. The join on imports means
 * nothing is written unless the import belongs to THIS company and is still
 * running. $3 order ids, $4 customer ids, $5 dates, $6 the CSV's order_ref.
 */
export const INSERT_IMPORTED_ORDERS_SQL = `
INSERT INTO orders (org_id, order_id, customer_id, order_date, source_ref)
SELECT i.org_id, x.order_id, x.customer_id, x.order_date, x.source_ref
  FROM unnest($3::int[], $4::int[], $5::date[], $6::text[]) AS x(order_id, customer_id, order_date, source_ref)
  JOIN imports i ON i.org_id = $1 AND i.import_id = $2 AND i.status = 'running'`;

/** $2 order ids, $3 product ids, $4 unit prices, $5 quantities: one line per new order. */
export const INSERT_IMPORTED_ITEMS_SQL = `
INSERT INTO order_items (org_id, order_id, product_id, unit_price, quantity)
SELECT o.org_id, o.order_id, x.product_id, x.unit_price, x.quantity
  FROM unnest($2::int[], $3::int[], $4::int[], $5::int[]) AS x(order_id, product_id, unit_price, quantity)
  JOIN orders o ON o.org_id = $1 AND o.order_id = x.order_id`;

/**
 * Records every row the message finished with, done or failed. ON CONFLICT DO
 * NOTHING is a last guard: a row already recorded is never recorded twice.
 * $3 line numbers, $4 'done'/'failed', $5 reasons, $6 order ids.
 */
export const INSERT_IMPORT_ROWS_SQL = `
INSERT INTO import_rows (org_id, import_id, row_number, status, reason, order_id)
SELECT i.org_id, i.import_id, x.row_number, x.status, x.reason, x.order_id
  FROM unnest($3::int[], $4::text[], $5::text[], $6::int[]) AS x(row_number, status, reason, order_id)
  JOIN imports i ON i.org_id = $1 AND i.import_id = $2
ON CONFLICT (org_id, import_id, row_number) DO NOTHING`;

/** The dead-letter consumer: every row of a message that was never finished becomes failed, with $4 as the reason. */
export const FAIL_LEFTOVER_ROWS_SQL = `
INSERT INTO import_rows (org_id, import_id, row_number, status, reason)
SELECT i.org_id, i.import_id, x.row_number, 'failed', $4
  FROM unnest($3::int[]) AS x(row_number)
  JOIN imports i ON i.org_id = $1 AND i.import_id = $2
ON CONFLICT (org_id, import_id, row_number) DO NOTHING`;

// ---- get_import_status ----

/** The caller's own import: $2 the caller, $3 an import id or NULL for their latest. */
export const IMPORT_STATUS_SQL = `
SELECT i.import_id, i.status, i.reason, i.total_rows,
       to_char(i.created_at AT TIME ZONE 'Asia/Karachi', 'YYYY-MM-DD HH24:MI') AS started_at,
       count(r.row_number) FILTER (WHERE r.status = 'done')::int AS rows_done,
       count(r.row_number) FILTER (WHERE r.status = 'failed')::int AS rows_failed
  FROM imports i
  LEFT JOIN import_rows r ON r.org_id = i.org_id AND r.import_id = i.import_id
 WHERE i.org_id = $1 AND i.started_by = $2 AND ($3::text IS NULL OR i.import_id = $3)
 GROUP BY i.org_id, i.import_id
 ORDER BY i.created_at DESC
 LIMIT 1`;

/** The first failed rows, by line: $3 how many. */
export const FAILED_ROWS_SQL = `
SELECT r.row_number AS line, r.reason FROM import_rows r
 WHERE r.org_id = $1 AND r.import_id = $2 AND r.status = 'failed'
 ORDER BY r.row_number LIMIT $3`;

/** Failed rows counted by kind: the part of the reason before the first ":". */
export const FAILURE_KINDS_SQL = `
SELECT split_part(r.reason, ':', 1) AS kind, count(*)::int AS rows FROM import_rows r
 WHERE r.org_id = $1 AND r.import_id = $2 AND r.status = 'failed'
 GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 10`;

const SAMPLE_IMPORT = "00000000-0000-4000-8000-000000000000";

/** Every statement of the import tools and consumer, for the query check. */
export const IMPORT_STATEMENTS: Statement[] = [
  { name: "bulk_import_orders:create", sql: CREATE_IMPORT_SQL, sample: (org) => [org, SAMPLE_IMPORT, "u", 1], writes: true },
  { name: "import:stop", sql: STOP_IMPORT_SQL, sample: (org) => [org, SAMPLE_IMPORT, "refused", "x"], writes: true },
  { name: "import:find", sql: FIND_IMPORT_SQL, sample: (org) => [org, SAMPLE_IMPORT] },
  { name: "import:rows_already_done", sql: ROWS_ALREADY_DONE_SQL, sample: (org) => [org, SAMPLE_IMPORT, [2, 3]] },
  { name: "import:known_customers", sql: KNOWN_CUSTOMERS_SQL, sample: (org) => [org, [1, 2, 3]] },
  { name: "import:known_products", sql: KNOWN_PRODUCTS_SQL, sample: (org) => [org, [1, 2, 3]] },
  { name: "import:last_order_id", sql: LAST_ORDER_ID_SQL, sample: (org) => [org] },
  { name: "import:insert_orders", sql: INSERT_IMPORTED_ORDERS_SQL, sample: (org) => [org, SAMPLE_IMPORT, [], [], [], []], writes: true },
  { name: "import:insert_items", sql: INSERT_IMPORTED_ITEMS_SQL, sample: (org) => [org, [], [], [], []], writes: true },
  { name: "import:insert_rows", sql: INSERT_IMPORT_ROWS_SQL, sample: (org) => [org, SAMPLE_IMPORT, [], [], [], []], writes: true },
  { name: "import:fail_leftovers", sql: FAIL_LEFTOVER_ROWS_SQL, sample: (org) => [org, SAMPLE_IMPORT, [], "x"], writes: true },
  { name: "get_import_status", sql: IMPORT_STATUS_SQL, sample: (org) => [org, "u", null] },
  { name: "get_import_status:failed_rows", sql: FAILED_ROWS_SQL, sample: (org) => [org, SAMPLE_IMPORT, 10] },
  { name: "get_import_status:failure_kinds", sql: FAILURE_KINDS_SQL, sample: (org) => [org, SAMPLE_IMPORT] },
];
