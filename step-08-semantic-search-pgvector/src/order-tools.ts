import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { currentTenant } from "./tenant-context";
import {
  FIND_CUSTOMER_SQL,
  FIND_PRODUCTS_SQL,
  INSERT_ITEMS_SQL,
  INSERT_ORDER_SQL,
  LIST_ORDERS_SQL,
  LOCK_ORDERS_SQL,
  SUMMARY_GROUPS,
  SUMMARY_SQL,
  SUMMARY_TOTAL_SQL,
  TODAY_SQL,
} from "./order-queries";
import type { Db } from "./tenant";
import { asLines, runTool, ToolError, type ToolOutput } from "./tool-result";

// ---------------------------------------------------------------------------
// Production data tools: a paged list, small summaries and one write.
// Like every sales tool, none takes SQL, a company or a user: the company comes
// from the verified token (currentTenant) and runTool runs the queries inside
// forTenant, one transaction with the company set.
// ---------------------------------------------------------------------------

const PAGE_DEFAULT = 20;
const PAGE_MAX = 50;

const IsoDate = z.iso.date({ error: "Use a date like 2026-11-30 (year-month-day)." });
const Id = z.number().int().positive().max(2_147_483_647);

// ---- the cursor: where the previous page stopped ----

const Cursor = z.object({ d: IsoDate, id: Id });
type Cursor = z.infer<typeof Cursor>;

// base64url of {"d":"2026-11-30","id":1234}. Opaque to the model, and it holds
// only a date and one of the caller's own order ids, never a company.
function encodeCursor(cursor: Cursor): string {
  return btoa(JSON.stringify(cursor)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
function decodeCursor(text: string): Cursor {
  try {
    return Cursor.parse(JSON.parse(atob(text.replaceAll("-", "+").replaceAll("_", "/"))));
  } catch {
    throw new ToolError("That cursor is not valid. Call list_orders again without cursor to start from the newest order.");
  }
}

// ---- list_orders ----

const DateRange = {
  from: IsoDate.optional().describe("Only orders on or after this date, e.g. \"2026-11-01\"."),
  to: IsoDate.optional().describe("Only orders on or before this date, e.g. \"2026-11-30\"."),
};

const ListOrdersInput = z
  .object({
    ...DateRange,
    customer_id: Id.optional().describe("Only this customer's orders. Ids come from get_sales_summary with group_by \"customer\"."),
    product_id: Id.optional().describe("Only orders containing this product. Ids come from get_sales_summary with group_by \"product\"."),
    limit: z.number().int().min(1).max(PAGE_MAX).default(PAGE_DEFAULT).describe(`Orders per page, 1 to ${PAGE_MAX}.`),
    cursor: z.string().max(200).optional().describe("next_cursor from the previous page. Leave out for the first page."),
  })
  .refine((v) => !v.from || !v.to || v.from <= v.to, { error: "from must be on or before to.", path: ["to"] });

const OrderRow = z.object({
  order_id: z.number(),
  order_date: z.string(),
  customer_id: z.number(),
  customer: z.string(),
  lines: z.number(),
  units: z.number(),
  total_pkr: z.number(),
});
const ListOrdersOutput = z.object({
  orders: z.array(OrderRow),
  next_cursor: z.string().nullable().describe("Pass this as cursor to get the next page. null when there are no more orders."),
});

async function listOrders(db: Db, orgId: string, input: z.infer<typeof ListOrdersInput>): Promise<ToolOutput> {
  const after = input.cursor ? decodeCursor(input.cursor) : null;
  // Ask for one extra row: if it comes back, there is another page.
  const { rows } = await db.query<z.infer<typeof OrderRow>>(LIST_ORDERS_SQL, [
    orgId,
    input.from ?? null,
    input.to ?? null,
    input.customer_id ?? null,
    input.product_id ?? null,
    after?.d ?? null,
    after?.id ?? null,
    input.limit + 1,
  ]);
  const orders = rows.slice(0, input.limit);
  const last = orders.at(-1);
  const next_cursor = rows.length > input.limit && last ? encodeCursor({ d: last.order_date, id: last.order_id }) : null;
  const text = orders.length
    ? `${orders.length} order(s), newest first (PKR):\n${asLines(orders)}\n${next_cursor ? "More orders: call list_orders again with cursor = next_cursor and the same filters." : "No more orders."}`
    : "No orders match these filters.";
  return { text, data: { orders, next_cursor } };
}

// ---- get_sales_summary ----

const SummaryInput = z
  .object({
    group_by: z.enum(SUMMARY_GROUPS).describe("month: one row per month. product: one row per product (also lists product ids and today's price). customer: one row per customer (also lists customer ids)."),
    ...DateRange,
    limit: z.number().int().min(1).max(PAGE_MAX).default(PAGE_DEFAULT).describe(`Most rows to return, 1 to ${PAGE_MAX}. Biggest revenue first for product and customer.`),
  })
  .refine((v) => !v.from || !v.to || v.from <= v.to, { error: "from must be on or before to.", path: ["to"] });

const SummaryOutput = z.object({
  group_by: z.enum(SUMMARY_GROUPS),
  from: z.string().nullable(),
  to: z.string().nullable(),
  total: z.object({ orders: z.number(), units: z.number(), revenue_pkr: z.number() }),
  rows: z.array(z.record(z.string(), z.union([z.string(), z.number()]))),
  rows_left_out: z.number().describe("Groups not returned because of limit."),
});

async function salesSummary(db: Db, orgId: string, input: z.infer<typeof SummaryInput>): Promise<ToolOutput> {
  const range = [orgId, input.from ?? null, input.to ?? null];
  const total = (await db.query<{ orders: number; units: number; revenue_pkr: number }>(SUMMARY_TOTAL_SQL, range)).rows[0]!;
  const { rows } = await db.query<Record<string, string | number> & { groups: number }>(SUMMARY_SQL[input.group_by], [...range, input.limit]);
  const rows_left_out = rows.length ? rows[0]!.groups - rows.length : 0;
  const clean = rows.map(({ groups: _groups, ...row }) => row);
  const period = `${input.from ?? "the start"} to ${input.to ?? "today"}`;
  const text = [
    `Sales by ${input.group_by}, ${period} (PKR). Total: ${total.orders} orders, ${total.units} units, ${total.revenue_pkr} PKR.`,
    clean.length ? asLines(clean) : "No rows.",
    rows_left_out ? `${rows_left_out} more ${input.group_by} row(s) left out; raise limit (max ${PAGE_MAX}) or narrow the dates.` : "",
  ].filter(Boolean).join("\n");
  return {
    text,
    data: { group_by: input.group_by, from: input.from ?? null, to: input.to ?? null, total, rows: clean, rows_left_out },
  };
}

// ---- create_order ----

const CreateOrderInput = z.object({
  customer_id: Id.describe("An existing customer's id (see get_sales_summary with group_by \"customer\"). This tool never creates customers."),
  items: z
    .array(
      z.object({
        product_id: Id.describe("An existing product's id (see get_sales_summary with group_by \"product\")."),
        quantity: z.number().int().min(1).max(10_000).describe("Units, 1 to 10,000."),
      }),
    )
    .min(1, { error: "An order needs at least one item." })
    .max(20, { error: "At most 20 different products per order." })
    .refine((items) => new Set(items.map((i) => i.product_id)).size === items.length, {
      error: "Each product may appear once; add the quantities together instead.",
    }),
  order_date: IsoDate.optional().describe("The order's date. Leave out for today (Pakistan time). Can't be in the future."),
});

const CreateOrderOutput = z.object({
  order_id: z.number(),
  order_date: z.string(),
  customer_id: z.number(),
  customer: z.string(),
  items: z.array(z.object({ product_id: z.number(), product: z.string(), unit_price_pkr: z.number(), quantity: z.number(), line_total_pkr: z.number() })),
  total_pkr: z.number(),
});

async function createOrder(db: Db, orgId: string, input: z.infer<typeof CreateOrderInput>): Promise<ToolOutput> {
  const today = (await db.query<{ today: string }>(TODAY_SQL, [orgId])).rows[0]!.today;
  const orderDate = input.order_date ?? today;
  if (orderDate > today) throw new ToolError(`order_date ${orderDate} is in the future. Use ${today} or earlier.`);

  await db.query(LOCK_ORDERS_SQL, [orgId]);

  // "Not found" reads the same whether the id doesn't exist or belongs to
  // another company: row-level security hides the other company's row, and
  // the message never hints which it was (book lesson 19.10).
  const customer = (await db.query<{ customer_id: number; name: string }>(FIND_CUSTOMER_SQL, [orgId, input.customer_id])).rows[0];
  if (!customer) {
    throw new ToolError(`Customer ${input.customer_id} was not found. Use get_sales_summary with group_by "customer" to see customer ids. No order was created.`);
  }
  const ids = input.items.map((i) => i.product_id);
  const products = (await db.query<{ product_id: number; name: string; list_price: number }>(FIND_PRODUCTS_SQL, [orgId, ids])).rows;
  const missing = ids.filter((id) => !products.some((p) => p.product_id === id));
  if (missing.length) {
    throw new ToolError(`Product(s) ${missing.join(", ")} not found. Use get_sales_summary with group_by "product" to see product ids. No order was created.`);
  }

  const order = (await db.query<{ order_id: number; order_date: string }>(INSERT_ORDER_SQL, [orgId, customer.customer_id, orderDate])).rows[0]!;
  const inserted = (
    await db.query<{ product_id: number; unit_price: number; quantity: number }>(INSERT_ITEMS_SQL, [
      orgId,
      order.order_id,
      ids,
      input.items.map((i) => i.quantity),
    ])
  ).rows;
  // Belt and braces: every item must have been written, or the whole order is rolled back.
  if (inserted.length !== input.items.length) throw new Error("create_order wrote fewer items than asked");

  const items = inserted.map((r) => ({
    product_id: r.product_id,
    product: products.find((p) => p.product_id === r.product_id)!.name,
    unit_price_pkr: r.unit_price,
    quantity: r.quantity,
    line_total_pkr: r.unit_price * r.quantity,
  }));
  const total_pkr = items.reduce((sum, i) => sum + i.line_total_pkr, 0);
  const text = `Created order ${order.order_id} for ${customer.name} on ${order.order_date}, total ${total_pkr} PKR:\n${asLines(items)}`;
  return { text, data: { order_id: order.order_id, order_date: order.order_date, customer_id: customer.customer_id, customer: customer.name, items, total_pkr } };
}

export function registerOrderTools(server: McpServer): void {
  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "Lists the signed-in user's company's orders, newest first, one page at a time (amounts in PKR). Filter by date range, customer or product. Each order shows its date, customer, number of lines, units and total. When next_cursor is not null there are more orders: call again with cursor = next_cursor and the same filters. Use it to browse or look up orders; use get_sales_summary for totals.",
      inputSchema: ListOrdersInput,
      outputSchema: ListOrdersOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (input) => {
      const tenant = currentTenant();
      const { orgId } = tenant;
      return runTool("list_orders", tenant, (db) => listOrders(db, orgId, input));
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Sales summary",
      description:
        "Totals of the signed-in user's company's sales (orders, units, revenue in PKR) by month, product or customer, optionally between two dates, plus the grand total. group_by product also gives each product's id and today's list price; group_by customer gives each customer's id and city. Use it for totals and to find the ids that list_orders and create_order need.",
      inputSchema: SummaryInput,
      outputSchema: SummaryOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (input) => {
      const tenant = currentTenant();
      const { orgId } = tenant;
      return runTool("get_sales_summary", tenant, (db) => salesSummary(db, orgId, input));
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Records a new order for the signed-in user's company: one existing customer and 1 to 20 existing products with quantities. Each item is charged at the product's list price today. The order and all its items are saved together or not at all. Get customer and product ids from get_sales_summary first, and confirm the order with the user before calling, because each call creates a new order.",
      inputSchema: CreateOrderInput,
      outputSchema: CreateOrderOutput,
      // Adds data, never changes or deletes it; calling twice makes two orders.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input) => {
      const tenant = currentTenant();
      const { orgId } = tenant;
      return runTool("create_order", tenant, (db) => createOrder(db, orgId, input));
    },
  );
}
