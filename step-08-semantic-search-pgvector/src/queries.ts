import type { Statement } from "./statement";

// ---------------------------------------------------------------------------
// The ten business questions. Every statement is written here, in full: the
// model only picks a name (and sometimes a month). Values travel as $1, $2,
// never pasted into the SQL.
//
// $1 is ALWAYS the caller's company, and every join repeats org_id, so rows of
// two companies can never meet. $2 is a month such as '2026-11', or NULL.
// All money is in PKR.
// ---------------------------------------------------------------------------

export const QUESTION_NAMES = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "recent_orders",
  "average_order_value",
  "units_sold_by_product",
  "inactive_customers",
  "price_changes",
] as const;
export type QuestionName = (typeof QUESTION_NAMES)[number];

type Question = { title: string; takesMonth: boolean; sql: string };

// Each order line of one company, optionally in one month.
const LINES = `
  FROM orders o
  JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id`;
const WHERE = `
 WHERE o.org_id = $1 AND ($2::text IS NULL OR to_char(o.order_date, 'YYYY-MM') = $2)`;
const REVENUE = "sum(i.unit_price * i.quantity)::float8";
const PRODUCT = "JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id";
const CUSTOMER = "JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id";

export const QUESTIONS: Record<QuestionName, Question> = {
  monthly_revenue: {
    title: "Revenue per month",
    takesMonth: true,
    sql: `SELECT to_char(o.order_date, 'YYYY-MM') AS month, count(DISTINCT o.order_id)::int AS orders, ${REVENUE} AS revenue_pkr
${LINES} ${WHERE}
 GROUP BY 1 ORDER BY 1`,
  },
  top_products: {
    title: "Top 10 products by revenue",
    takesMonth: true,
    sql: `SELECT p.name AS product, sum(i.quantity)::int AS units, ${REVENUE} AS revenue_pkr
${LINES} ${PRODUCT} ${WHERE}
 GROUP BY p.product_id, p.name ORDER BY revenue_pkr DESC, p.name LIMIT 10`,
  },
  best_customers: {
    title: "Top 10 customers by spend",
    takesMonth: true,
    sql: `SELECT c.name AS customer, c.city, count(DISTINCT o.order_id)::int AS orders, ${REVENUE} AS revenue_pkr
${LINES} ${CUSTOMER} ${WHERE}
 GROUP BY c.customer_id, c.name, c.city ORDER BY revenue_pkr DESC, c.name LIMIT 10`,
  },
  revenue_by_category: {
    title: "Revenue by product category",
    takesMonth: true,
    sql: `SELECT g.name AS category, g.manager, ${REVENUE} AS revenue_pkr
${LINES} ${PRODUCT}
  JOIN categories g ON g.org_id = p.org_id AND g.category_id = p.category_id ${WHERE}
 GROUP BY g.category_id, g.name, g.manager ORDER BY revenue_pkr DESC`,
  },
  revenue_by_city: {
    title: "Revenue by customer city",
    takesMonth: true,
    sql: `SELECT c.city, count(DISTINCT o.order_id)::int AS orders, ${REVENUE} AS revenue_pkr
${LINES} ${CUSTOMER} ${WHERE}
 GROUP BY c.city ORDER BY revenue_pkr DESC, c.city`,
  },
  recent_orders: {
    title: "10 most recent orders",
    takesMonth: true,
    sql: `SELECT o.order_id, to_char(o.order_date, 'YYYY-MM-DD') AS order_date, c.name AS customer, ${REVENUE} AS total_pkr
${LINES} ${CUSTOMER} ${WHERE}
 GROUP BY o.order_id, o.order_date, c.name ORDER BY o.order_date DESC, o.order_id DESC LIMIT 10`,
  },
  average_order_value: {
    title: "Average order value per month",
    takesMonth: true,
    sql: `SELECT to_char(o.order_date, 'YYYY-MM') AS month, count(DISTINCT o.order_id)::int AS orders,
       round(sum(i.unit_price * i.quantity)::numeric / count(DISTINCT o.order_id))::float8 AS average_order_pkr
${LINES} ${WHERE}
 GROUP BY 1 ORDER BY 1`,
  },
  units_sold_by_product: {
    title: "Units sold per product",
    takesMonth: true,
    sql: `SELECT p.name AS product, sum(i.quantity)::int AS units
${LINES} ${PRODUCT} ${WHERE}
 GROUP BY p.product_id, p.name ORDER BY units DESC, p.name LIMIT 50`,
  },
  inactive_customers: {
    title: "Customers who have not ordered for the longest time",
    takesMonth: false,
    sql: `SELECT c.name AS customer, c.city, to_char(max(o.order_date), 'YYYY-MM-DD') AS last_order
  FROM customers c
  JOIN orders o ON o.org_id = c.org_id AND o.customer_id = c.customer_id
 WHERE c.org_id = $1
 GROUP BY c.customer_id, c.name, c.city ORDER BY max(o.order_date), c.name LIMIT 10`,
  },
  price_changes: {
    title: "Products sold at more than one price",
    takesMonth: false,
    sql: `SELECT p.name AS product, min(i.unit_price)::int AS lowest_sold_pkr, max(i.unit_price)::int AS highest_sold_pkr,
       p.list_price AS list_price_today_pkr
  FROM order_items i ${PRODUCT}
 WHERE i.org_id = $1
 GROUP BY p.product_id, p.name, p.list_price HAVING count(DISTINCT i.unit_price) > 1 ORDER BY p.name LIMIT 50`,
  },
};

/** Every question's statement, for the query check. */
export const QUESTION_STATEMENTS: Statement[] = QUESTION_NAMES.map((name) => ({
  name: `answer_business_question:${name}`,
  sql: QUESTIONS[name].sql,
  sample: (orgId) => (QUESTIONS[name].takesMonth ? [orgId, null] : [orgId]),
}));
