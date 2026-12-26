import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { currentTenant } from "./tenant-context";
import { QUESTION_NAMES, QUESTIONS } from "./queries";
import type { Statement } from "./statement";
import type { Db } from "./tenant";
import { asLines, errorResult, runTool } from "./tool-result";

// ---------------------------------------------------------------------------
// Three read-only tools over the sales database. None accepts SQL, a company
// id or a user id. Each handler takes the company from currentTenant() (the
// verified token), runs inside forTenant (via runTool), and still passes the
// company as $1 to every query: row-level security is the second guard.
// ---------------------------------------------------------------------------

const READ_ONLY = { readOnlyHint: true, openWorldHint: false };
const BUSINESS_TABLES = ["categories", "customers", "products", "orders", "order_items"] as const;

const Rows = z.array(z.record(z.string(), z.union([z.string(), z.number()])));

const DescribeSchemaOutput = z.object({
  tables: z.array(
    z.object({
      name: z.string(),
      rowsInYourCompany: z.number(),
      columns: z.array(z.object({ name: z.string(), type: z.string() })),
      keys: z.array(z.string()).describe("Primary, foreign and unique keys, as Postgres defines them."),
    }),
  ),
  designNotes: z.array(z.string()),
});

const DESIGN_NOTES = [
  "Third normal form: each fact is stored once. A customer's city is only in customers; a category's manager is only in categories.",
  "order_items.unit_price is a copy kept on purpose: the price charged that day. products.list_price is today's price.",
  "org_id (the company) is part of every primary and foreign key, so a row cannot point at another company's row.",
];

// The table name comes from the fixed list above, never from input.
const countRowsSql = (table: string) => `SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`;

async function describeSchema(client: Db, orgId: string) {
  const names = [...BUSINESS_TABLES];
  const columns = await client.query<{ table_name: string; column_name: string; data_type: string }>(
    `SELECT table_name, column_name, data_type FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ANY($1) ORDER BY table_name, ordinal_position`,
    [names],
  );
  const keys = await client.query<{ table_name: string; definition: string }>(
    `SELECT r.relname AS table_name, pg_get_constraintdef(k.oid) AS definition
       FROM pg_constraint k
       JOIN pg_class r ON r.oid = k.conrelid
       JOIN pg_namespace n ON n.oid = r.relnamespace
      WHERE n.nspname = 'public' AND r.relname = ANY($1) AND k.contype IN ('p', 'f', 'u')
      ORDER BY r.relname, k.contype DESC, definition`,
    [names],
  );
  const tables = [];
  for (const name of names) {
    const count = await client.query<{ n: number }>(countRowsSql(name), [orgId]);
    tables.push({
      name,
      rowsInYourCompany: count.rows[0]!.n,
      columns: columns.rows.filter((c) => c.table_name === name).map((c) => ({ name: c.column_name, type: c.data_type })),
      keys: keys.rows.filter((k) => k.table_name === name).map((k) => k.definition),
    });
  }
  const text = tables
    .map((t) => `${t.name} (${t.rowsInYourCompany} rows): ${t.columns.map((c) => c.name).join(", ")}\n  ${t.keys.join("\n  ")}`)
    .join("\n");
  return { text: `${text}\n\n${DESIGN_NOTES.join("\n")}`, data: { tables, designNotes: DESIGN_NOTES } };
}

const COMPARISONS = ["total_revenue", "revenue_by_city", "revenue_by_product"] as const;

// The same question asked of the spreadsheet. Like SUM in a spreadsheet, it can
// only add rows whose price and quantity are single numbers, so rows holding
// "a; b" silently drop out.
const SINGLE_VALUE = "unit_price ~ '^[0-9]+$' AND quantity ~ '^[0-9]+$'";
const FLAT_REVENUE = `coalesce(sum(CASE WHEN ${SINGLE_VALUE} THEN unit_price::int * quantity::int END), 0)::float8 AS revenue_pkr`;
const NORMAL_REVENUE = "coalesce(sum(i.unit_price * i.quantity), 0)::float8 AS revenue_pkr";

const COMPARE_SQL: Record<(typeof COMPARISONS)[number], { flat: string; normalized: string }> = {
  total_revenue: {
    flat: `SELECT ${FLAT_REVENUE} FROM staging.flat_sales WHERE org_id = $1`,
    normalized: `SELECT ${NORMAL_REVENUE} FROM order_items i WHERE i.org_id = $1`,
  },
  revenue_by_city: {
    flat: `SELECT customer_city AS city, ${FLAT_REVENUE} FROM staging.flat_sales WHERE org_id = $1 GROUP BY 1 ORDER BY 2 DESC, 1`,
    normalized: `SELECT c.city, ${NORMAL_REVENUE}
      FROM orders o
      JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
     WHERE o.org_id = $1 GROUP BY 1 ORDER BY 2 DESC, 1`,
  },
  revenue_by_product: {
    flat: `SELECT product_name AS product, ${FLAT_REVENUE} FROM staging.flat_sales WHERE org_id = $1 GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 30`,
    normalized: `SELECT p.name AS product, ${NORMAL_REVENUE}
      FROM order_items i
      JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
     WHERE i.org_id = $1 GROUP BY p.product_id, p.name ORDER BY 2 DESC, 1 LIMIT 30`,
  },
};

const CompareOutput = z.object({
  comparison: z.string(),
  flat: Rows.describe("The answer from the old spreadsheet table."),
  normalized: Rows.describe("The answer from the normalized tables."),
  anomalies: z.object({
    customersWithSeveralCities: z.array(
      z.object({
        customer: z.string(),
        cities: z.array(z.object({ city: z.string(), rows: z.number(), orderIds: z.string() })),
      }),
    ),
    rowsWithSeveralProductsInOneCell: z.number(),
    productsTypedWithSeveralPrices: z.number(),
  }),
});

// For each customer spelled with more than one city: which city, how often, on which orders.
const CITY_ANOMALY_SQL = `SELECT customer_name AS customer, customer_city AS city, count(*)::int AS rows,
              CASE WHEN count(DISTINCT order_id) <= 5 THEN string_agg(DISTINCT order_id::text, ', ') ELSE 'many' END AS order_ids
         FROM staging.flat_sales
        WHERE org_id = $1 AND customer_email IN (
              SELECT customer_email FROM staging.flat_sales WHERE org_id = $1
               GROUP BY customer_email HAVING count(DISTINCT customer_city) > 1)
        GROUP BY 1, 2 ORDER BY 1, 3 DESC`;

// Rows with several products in one cell, and products typed with several prices.
const COUNT_ANOMALY_SQL = `SELECT (SELECT count(*) FROM staging.flat_sales WHERE org_id = $1 AND product_name LIKE '%;%')::int AS multi,
              (SELECT count(*) FROM (SELECT product_name FROM staging.flat_sales
                 WHERE org_id = $1 AND product_name NOT LIKE '%;%'
                 GROUP BY product_name HAVING count(DISTINCT unit_price) > 1) AS p)::int AS prices`;

async function compareDesigns(client: Db, orgId: string, comparison: (typeof COMPARISONS)[number]) {
  const flat = (await client.query(COMPARE_SQL[comparison].flat, [orgId])).rows;
  const normalized = (await client.query(COMPARE_SQL[comparison].normalized, [orgId])).rows;

  const cityRows = (
    await client.query<{ customer: string; city: string; rows: number; order_ids: string }>(
      CITY_ANOMALY_SQL,
      [orgId],
    )
  ).rows;
  const customersWithSeveralCities = [...new Set(cityRows.map((r) => r.customer))].map((customer) => ({
    customer,
    cities: cityRows.filter((r) => r.customer === customer).map((r) => ({ city: r.city, rows: r.rows, orderIds: r.order_ids })),
  }));

  const counts = (
    await client.query<{ multi: number; prices: number }>(
      COUNT_ANOMALY_SQL,
      [orgId],
    )
  ).rows[0]!;

  const anomalies = {
    customersWithSeveralCities,
    rowsWithSeveralProductsInOneCell: counts.multi,
    productsTypedWithSeveralPrices: counts.prices,
  };
  const cityText = customersWithSeveralCities
    .map((c) => `${c.customer}: ${c.cities.map((x) => `${x.city} on ${x.rows} row(s) (orders ${x.orderIds})`).join("; ")}`)
    .join("\n");
  const text = [
    `Spreadsheet (flat table):\n${asLines(flat)}`,
    `Normalized tables:\n${asLines(normalized)}`,
    `Customers with more than one city in the spreadsheet:\n${cityText || "none"}`,
    `Rows with several products in one cell (left out of spreadsheet totals): ${counts.multi}`,
    `Products typed with more than one price: ${counts.prices}`,
  ].join("\n\n");
  return { text, data: { comparison, flat, normalized, anomalies } };
}

export function registerSalesTools(server: McpServer): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Returns the sales database design: its tables, columns, primary and foreign keys, how many rows the signed-in user's company has in each, and why it is designed that way. Use it when the user asks how their data is organised, or to explain the schema.",
      inputSchema: z.object({}).strict(),
      outputSchema: DescribeSchemaOutput,
      annotations: READ_ONLY,
    },
    async () => {
      const tenant = currentTenant();
      const { orgId } = tenant;
      return runTool("describe_schema", tenant, (db) => describeSchema(db, orgId));
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answers one of ten fixed questions about the signed-in user's company's sales (amounts in PKR). Use it for revenue, orders, products, categories, cities, customers and prices. For \"who bought the most last month\" use best_customers with month set to last month. Questions: monthly_revenue, top_products (by revenue), best_customers, revenue_by_category, revenue_by_city, recent_orders, average_order_value, units_sold_by_product, inactive_customers (longest since last order), price_changes.",
      inputSchema: z.object({
        question: z.enum(QUESTION_NAMES).describe("Which question to answer."),
        month: z
          .string()
          .regex(/^\d{4}-(0[1-9]|1[0-2])$/, { error: "month must look like 2026-11 (year-month)." })
          .optional()
          .describe("Limit to one month, for example \"2026-11\". Leave out for all time. Not accepted by inactive_customers or price_changes."),
      }).strict(),
      outputSchema: z.object({ question: z.string(), title: z.string(), month: z.string().nullable(), rows: Rows }),
      annotations: READ_ONLY,
    },
    async ({ question, month }) => {
      const tenant = currentTenant();
      const { orgId } = tenant;
      const { title, takesMonth, sql } = QUESTIONS[question];
      if (month && !takesMonth) {
        return errorResult(`${question} covers all time. Call it again without month.`);
      }
      return runTool("answer_business_question", tenant, async (db) => {
        const { rows } = await db.query(sql, takesMonth ? [orgId, month ?? null] : [orgId]);
        const heading = `${title}${month ? ` in ${month}` : ""} (PKR)`;
        const text = rows.length ? `${heading}:\n${asLines(rows)}` : `${heading}: no sales found for your company.`;
        return { text, data: { question, title, month: month ?? null, rows } };
      });
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare spreadsheet and database",
      description:
        "Asks the same question of the old flat spreadsheet table and of the normalized tables, for the signed-in user's company, and reports the problems the spreadsheet causes (a customer with two cities, several products in one cell, several prices). Use it when the user asks why the old spreadsheet was wrong or disagreed with itself, or why normalization matters.",
      inputSchema: z.object({ comparison: z.enum(COMPARISONS).describe("Which question to ask both designs.") }).strict(),
      outputSchema: CompareOutput,
      annotations: READ_ONLY,
    },
    async ({ comparison }) => {
      const tenant = currentTenant();
      const { orgId } = tenant;
      return runTool("compare_designs", tenant, (db) => compareDesigns(db, orgId, comparison));
    },
  );
}

/** Every statement these tools run on business tables, for the query check. */
export const SALES_TOOL_STATEMENTS: Statement[] = [
  ...BUSINESS_TABLES.map((table) => ({ name: `describe_schema:count:${table}`, sql: countRowsSql(table), sample: (orgId: string) => [orgId] })),
  ...COMPARISONS.flatMap((c) => [
    { name: `compare_designs:${c}:flat`, sql: COMPARE_SQL[c].flat, sample: (orgId: string) => [orgId] },
    { name: `compare_designs:${c}:normalized`, sql: COMPARE_SQL[c].normalized, sample: (orgId: string) => [orgId] },
  ]),
  { name: "compare_designs:city_anomalies", sql: CITY_ANOMALY_SQL, sample: (orgId) => [orgId] },
  { name: "compare_designs:count_anomalies", sql: COUNT_ANOMALY_SQL, sample: (orgId) => [orgId] },
];
