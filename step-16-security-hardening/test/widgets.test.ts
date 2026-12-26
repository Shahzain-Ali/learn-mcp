import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { beforeAll, describe, expect, it } from "vitest";
import { WIDGETS } from "../src/widgets";
import { callTool, rpc, userWithSales, type TestUser } from "./helpers";

// ---------------------------------------------------------------------------
// MCP APPS (step 9): the three screens are served as ui:// resources, the
// right tools point to them, every widget is one self-contained file, and the
// tool results still carry exactly the fields the widgets read
// (widgets/shared/types.ts). Isolation is in tenancy/widget-isolation.test.ts.
// ---------------------------------------------------------------------------

let user: TestUser;
beforeAll(async () => {
  user = await userWithSales("widgets");
});

const LINKS = {
  list_orders: WIDGETS.ordersTable.uri,
  get_sales_summary: WIDGETS.salesChart.uri,
  open_order_form: WIDGETS.orderForm.uri,
  // Step 14: the report task shows its progress, then the report.
  generate_sales_report: WIDGETS.taskStatus.uri,
} as const;

const readResource = async (uri: string, token = user.token) => (await rpc("resources/read", { uri }, uri, token)).result;

describe("ui:// resources", () => {
  it("lists the three widgets as MCP Apps resources", async () => {
    const { result } = await rpc("resources/list", {}, undefined, user.token);
    const byUri = Object.fromEntries(result.resources.map((r: { uri: string; mimeType: string }) => [r.uri, r.mimeType]));
    for (const { uri } of Object.values(WIDGETS)) expect(byUri[uri], uri).toBe(RESOURCE_MIME_TYPE);
    expect(RESOURCE_MIME_TYPE).toBe("text/html;profile=mcp-app");
  });

  it("serves each widget as ONE self-contained HTML file that loads nothing from outside", async () => {
    for (const { uri } of Object.values(WIDGETS)) {
      const [content] = (await readResource(uri)).contents;
      expect(content.uri).toBe(uri);
      expect(content.mimeType).toBe(RESOURCE_MIME_TYPE);
      const html: string = content.text;
      expect(html.startsWith("<!doctype html>"), uri).toBe(true);
      expect(html).toContain('<div id="root"></div>');
      // The iframe's default policy blocks outside scripts, styles and fonts, so none may be referenced.
      expect(html, uri).not.toMatch(/<script[^>]+src=/i);
      expect(html, uri).not.toMatch(/<link[^>]+href=/i);
      expect(html, uri).not.toMatch(/@import\s/i);
      // The size budget from scripts/build-widgets.ts.
      expect(new TextEncoder().encode(html).length, uri).toBeLessThan(1024 * 1024);
    }
  });

  it("an unknown ui:// resource is an error, not a blank widget", async () => {
    const response = await rpc("resources/read", { uri: "ui://stockroom/nope.html" }, "ui://stockroom/nope.html", user.token);
    expect(response.error).toBeTruthy();
  });
});

describe("tools point to their widgets", () => {
  it("list_orders, get_sales_summary, open_order_form and generate_sales_report name their ui:// resource; no other tool does", async () => {
    const { result } = await rpc("tools/list", {}, undefined, user.token);
    for (const tool of result.tools as { name: string; _meta?: { ui?: { resourceUri?: string }; "ui/resourceUri"?: string } }[]) {
      const expected = LINKS[tool.name as keyof typeof LINKS];
      expect(tool._meta?.ui?.resourceUri, tool.name).toBe(expected);
      // The older key, for hosts that still read it (registerAppTool adds it).
      expect(tool._meta?.["ui/resourceUri"], tool.name).toBe(expected);
    }
  });

  it("open_order_form is read-only and its description says the form calls create_order", async () => {
    const { result } = await rpc("tools/list", {}, undefined, user.token);
    const tool = result.tools.find((t: { name: string }) => t.name === "open_order_form");
    expect(tool.annotations).toMatchObject({ readOnlyHint: true });
    expect(tool.description).toContain("calls create_order");
    expect(tool.inputSchema.properties ?? {}).toEqual({}); // no company, no user, nothing
  });
});

describe("tool results carry what the widgets read", () => {
  it("list_orders: orders with date, customer, lines, units and total, plus next_cursor", async () => {
    const result = await callTool("list_orders", { limit: 5 }, user.token);
    expect(result.content[0].text).toContain("order(s), newest first"); // the text answer is still there
    const { orders, next_cursor } = result.structuredContent;
    expect(orders).toHaveLength(5);
    expect(Object.keys(orders[0]).sort()).toEqual(["customer", "customer_id", "lines", "order_date", "order_id", "total_pkr", "units"]);
    expect(typeof next_cursor).toBe("string"); // the demo company has more than 5 orders: Load more appears
  });

  it("get_sales_summary: group_by, total and one row per month, product or customer with revenue", async () => {
    for (const group_by of ["month", "product", "customer"] as const) {
      const data = (await callTool("get_sales_summary", { group_by }, user.token)).structuredContent;
      expect(data.group_by).toBe(group_by);
      expect(Object.keys(data.total).sort()).toEqual(["orders", "revenue_pkr", "units"]);
      expect(data.rows.length).toBeGreaterThan(0);
      for (const row of data.rows) {
        expect(row, group_by).toHaveProperty(group_by);
        expect(typeof row.revenue_pkr).toBe("number");
      }
    }
  });

  it("open_order_form: today, the company's customers and products with prices, and creates nothing", async () => {
    const before = (await callTool("list_orders", { limit: 1 }, user.token)).structuredContent.orders[0];
    const form = await callTool("open_order_form", {}, user.token);
    const data = form.structuredContent;
    expect(data.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(data.customers.length).toBeGreaterThan(0);
    expect(data.products.length).toBeGreaterThan(0);
    expect(Object.keys(data.customers[0]).sort()).toEqual(["city", "customer_id", "name"]);
    expect(Object.keys(data.products[0]).sort()).toEqual(["list_price_pkr", "name", "product_id"]);
    expect(data.lists_cut).toBe(false);
    // The text answer lists the same ids, for apps without screens.
    expect(form.content[0].text).toContain(`${data.customers[0].customer_id}: ${data.customers[0].name}`);
    // Opening the form wrote nothing.
    expect((await callTool("list_orders", { limit: 1 }, user.token)).structuredContent.orders[0]).toEqual(before);
  });

  it("the form's submit (create_order with the picked ids) creates the order the table then shows", async () => {
    const { customers, products } = (await callTool("open_order_form", {}, user.token)).structuredContent;
    const customer = customers[0];
    const [p1, p2] = products;
    // Exactly what widgets/order-form/main.tsx sends: ids and quantities, nothing else.
    const created = await callTool(
      "create_order",
      { customer_id: customer.customer_id, items: [{ product_id: p1.product_id, quantity: 2 }, { product_id: p2.product_id, quantity: 1 }] },
      user.token,
    );
    expect(created.isError, JSON.stringify(created)).toBeFalsy();
    const order = created.structuredContent;
    expect(order.customer).toBe(customer.name);
    expect(order.total_pkr).toBe(p1.list_price_pkr * 2 + p2.list_price_pkr); // the total the form showed
    const newest = (await callTool("list_orders", { limit: 1 }, user.token)).structuredContent.orders[0];
    expect(newest).toMatchObject({ order_id: order.order_id, customer: customer.name, lines: 2, units: 3 });
  });

  it("the table's Load more (list_orders again with next_cursor and the same filters) continues where the page stopped", async () => {
    const first = (await callTool("list_orders", { limit: 3 }, user.token)).structuredContent;
    const second = (await callTool("list_orders", { limit: 3, cursor: first.next_cursor }, user.token)).structuredContent;
    const ids = [...first.orders, ...second.orders].map((o: { order_id: number }) => o.order_id);
    expect(new Set(ids).size).toBe(6); // no order twice
    expect(second.orders[0].order_date <= first.orders.at(-1).order_date).toBe(true);
  });
});
