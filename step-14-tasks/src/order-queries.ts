import type { Statement } from "./statement";

// ---------------------------------------------------------------------------
// SQL for list_orders, get_sales_summary and create_order. Same rules as
// queries.ts: every statement is written here in full, values travel as
// parameters, $1 is ALWAYS the caller's company and every join repeats org_id.
// ---------------------------------------------------------------------------

// Date range filters shared by the list and the summaries: $2 from, $3 to
// (both inclusive, NULL = open).
const IN_RANGE = "($2::date IS NULL OR o.order_date >= $2::date) AND ($3::date IS NULL OR o.order_date <= $3::date)";

/**
 * One page of orders, newest first. Keyset pagination: the cursor is the
 * (order_date, order_id) of the last order on the previous page, so page 50
 * is as fast as page 1 and an order added meanwhile never shifts a page.
 *   $4 customer_id or NULL, $5 product_id or NULL,
 *   $6 cursor date or NULL, $7 cursor order_id, $8 page size + 1
 */
export const LIST_ORDERS_SQL = `
SELECT o.order_id, to_char(o.order_date, 'YYYY-MM-DD') AS order_date, o.customer_id, c.name AS customer,
       count(*)::int AS lines, sum(i.quantity)::int AS units, sum(i.unit_price * i.quantity)::float8 AS total_pkr
  FROM orders o
  JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
  JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
 WHERE o.org_id = $1 AND ${IN_RANGE}
   AND ($4::int IS NULL OR o.customer_id = $4::int)
   AND ($5::int IS NULL OR EXISTS (SELECT 1 FROM order_items f
                                    WHERE f.org_id = o.org_id AND f.order_id = o.order_id AND f.product_id = $5::int))
   AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::int))
 GROUP BY o.order_id, o.order_date, o.customer_id, c.name
 ORDER BY o.order_date DESC, o.order_id DESC
 LIMIT $8`;

// Each order line of the company in the date range, for the summaries.
const LINES_IN_RANGE = `
  SELECT i.org_id, i.order_id, i.product_id, o.customer_id, o.order_date, i.unit_price, i.quantity
    FROM order_items i
    JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
   WHERE i.org_id = $1 AND ${IN_RANGE}`;

export const SUMMARY_GROUPS = ["month", "product", "customer"] as const;
export type SummaryGroup = (typeof SUMMARY_GROUPS)[number];

// $1 company, $2 from, $3 to, $4 how many groups. `groups` counts every group
// before LIMIT, so the tool can say how many it left out.
export const SUMMARY_SQL: Record<SummaryGroup, string> = {
  month: `
SELECT to_char(s.order_date, 'YYYY-MM') AS month, count(DISTINCT s.order_id)::int AS orders,
       sum(s.quantity)::int AS units, sum(s.unit_price * s.quantity)::float8 AS revenue_pkr,
       count(*) OVER ()::int AS groups
  FROM (${LINES_IN_RANGE}) s
 WHERE s.org_id = $1
 GROUP BY 1 ORDER BY 1
 LIMIT $4`,
  // Every product, even with no sales in the range, so the list doubles as the
  // catalog (ids and today's price) that create_order needs.
  product: `
SELECT p.product_id, p.name AS product, p.list_price AS list_price_pkr, count(DISTINCT s.order_id)::int AS orders,
       coalesce(sum(s.quantity), 0)::int AS units, coalesce(sum(s.unit_price * s.quantity), 0)::float8 AS revenue_pkr,
       count(*) OVER ()::int AS groups
  FROM products p
  LEFT JOIN (${LINES_IN_RANGE}) s ON s.org_id = p.org_id AND s.product_id = p.product_id
 WHERE p.org_id = $1
 GROUP BY p.product_id, p.name, p.list_price
 ORDER BY revenue_pkr DESC, p.name
 LIMIT $4`,
  customer: `
SELECT c.customer_id, c.name AS customer, c.city, count(DISTINCT s.order_id)::int AS orders,
       coalesce(sum(s.quantity), 0)::int AS units, coalesce(sum(s.unit_price * s.quantity), 0)::float8 AS revenue_pkr,
       count(*) OVER ()::int AS groups
  FROM customers c
  LEFT JOIN (${LINES_IN_RANGE}) s ON s.org_id = c.org_id AND s.customer_id = c.customer_id
 WHERE c.org_id = $1
 GROUP BY c.customer_id, c.name, c.city
 ORDER BY revenue_pkr DESC, c.name
 LIMIT $4`,
};

export const SUMMARY_TOTAL_SQL = `
SELECT count(DISTINCT o.order_id)::int AS orders, coalesce(sum(i.quantity), 0)::int AS units,
       coalesce(sum(i.unit_price * i.quantity), 0)::float8 AS revenue_pkr
  FROM orders o
  JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
 WHERE o.org_id = $1 AND ${IN_RANGE}`;

// ---- create_order, all inside ONE transaction (forTenant) ----

// Today in Pakistan, where Stockroom's customers are. $1 is unused by the SQL
// but keeps the "company is $1" rule for every statement.
export const TODAY_SQL = `SELECT to_char((now() AT TIME ZONE 'Asia/Karachi')::date, 'YYYY-MM-DD') AS today, $1::text AS org_id`;

// One create_order at a time per company, so two orders can't take the same
// order_id. The lock is released when the transaction ends.
export const LOCK_ORDERS_SQL = `SELECT pg_advisory_xact_lock(hashtext('orders:' || $1::text))`;

export const FIND_CUSTOMER_SQL = `SELECT c.customer_id, c.name FROM customers c WHERE c.org_id = $1 AND c.customer_id = $2`;

export const FIND_PRODUCTS_SQL = `
SELECT p.product_id, p.name, p.list_price FROM products p WHERE p.org_id = $1 AND p.product_id = ANY($2::int[])`;

export const INSERT_ORDER_SQL = `
INSERT INTO orders (org_id, order_id, customer_id, order_date)
SELECT $1, coalesce(max(o.order_id), 0) + 1, $2, $3::date FROM orders o WHERE o.org_id = $1
RETURNING order_id, to_char(order_date, 'YYYY-MM-DD') AS order_date`;

// unit_price is COPIED from today's list_price, in the same transaction, as
// designed in step 5: a later price change never changes this bill.
export const INSERT_ITEMS_SQL = `
INSERT INTO order_items (org_id, order_id, product_id, unit_price, quantity)
SELECT $1, $2, p.product_id, p.list_price, x.quantity
  FROM unnest($3::int[], $4::int[]) AS x(product_id, quantity)
  JOIN products p ON p.org_id = $1 AND p.product_id = x.product_id
RETURNING product_id, unit_price, quantity`;

// ---- open_order_form (step 9): the choices the order form shows ----
// Only names, ids, cities and prices: what the form needs, nothing more.
// Each list is capped so the widget's payload stays small ($2 = cap + 1, to
// tell whether the list was cut).

export const FORM_CUSTOMERS_SQL = `
SELECT c.customer_id, c.name, c.city FROM customers c WHERE c.org_id = $1 ORDER BY c.name, c.customer_id LIMIT $2`;

export const FORM_PRODUCTS_SQL = `
SELECT p.product_id, p.name, p.list_price AS list_price_pkr FROM products p WHERE p.org_id = $1 ORDER BY p.name, p.product_id LIMIT $2`;

/** Every statement of the order tools, for the query check. */
export const ORDER_STATEMENTS: Statement[] = [
  { name: "list_orders", sql: LIST_ORDERS_SQL, sample: (orgId) => [orgId, null, null, null, null, null, null, 51] },
  { name: "list_orders:customer+cursor", sql: LIST_ORDERS_SQL, sample: (orgId) => [orgId, "2026-01-01", "2026-12-31", 1, null, "2026-09-30", 999999, 51] },
  { name: "list_orders:product", sql: LIST_ORDERS_SQL, sample: (orgId) => [orgId, null, null, null, 1, null, null, 51] },
  ...SUMMARY_GROUPS.map((g) => ({ name: `get_sales_summary:${g}`, sql: SUMMARY_SQL[g], sample: (orgId: string) => [orgId, null, null, 50] })),
  { name: "get_sales_summary:total", sql: SUMMARY_TOTAL_SQL, sample: (orgId) => [orgId, null, null] },
  { name: "create_order:find_customer", sql: FIND_CUSTOMER_SQL, sample: (orgId) => [orgId, 1] },
  { name: "create_order:find_products", sql: FIND_PRODUCTS_SQL, sample: (orgId) => [orgId, [1, 2, 3]] },
  { name: "create_order:insert_order", sql: INSERT_ORDER_SQL, sample: (orgId) => [orgId, 1, "2026-12-01"], writes: true },
  { name: "create_order:insert_items", sql: INSERT_ITEMS_SQL, sample: (orgId) => [orgId, 1, [1], [1]], writes: true },
  { name: "open_order_form:customers", sql: FORM_CUSTOMERS_SQL, sample: (orgId) => [orgId, 201] },
  { name: "open_order_form:products", sql: FORM_PRODUCTS_SQL, sample: (orgId) => [orgId, 201] },
];
