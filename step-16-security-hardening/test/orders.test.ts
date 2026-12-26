import { describe, expect, it } from "vitest";
import { callTool, failed, failureText, newUser, ownerOne, rpc, setRole, userWithSales, type TestUser } from "./helpers";

// ---------------------------------------------------------------------------
// list_orders, get_sales_summary and create_order, through /mcp, as a signed-in
// user, so every call goes through the token check, forTenant and Hyperdrive.
// ---------------------------------------------------------------------------

const call = (user: TestUser, name: string, args: Record<string, unknown>) => rpc("tools/call", { name, arguments: args }, name, user.token);

async function allPages(user: TestUser, args: Record<string, unknown>) {
  const seen: any[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 100; page++) {
    const result = await callTool("list_orders", { ...args, ...(cursor ? { cursor } : {}) }, user.token);
    expect(result.isError).toBeFalsy();
    seen.push(...result.structuredContent.orders);
    cursor = result.structuredContent.next_cursor ?? undefined;
    if (!cursor) return seen;
  }
  throw new Error("list_orders never ended");
}

describe("list_orders", () => {
  it("pages through every order exactly once, newest first", async () => {
    const alice = await userWithSales("alice");
    const orders = await allPages(alice, { limit: 7 });
    const { n } = await ownerOne("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [alice.orgId]);
    expect(orders).toHaveLength(n);
    expect(new Set(orders.map((o) => o.order_id)).size).toBe(n);
    const keys = orders.map((o) => `${o.order_date}#${String(o.order_id).padStart(9, "0")}`);
    expect(keys).toEqual([...keys].sort().reverse());
  });

  it("keeps a page small and says when there is more", async () => {
    const alice = await userWithSales("alice");
    const first = (await callTool("list_orders", {}, alice.token)).structuredContent;
    expect(first.orders).toHaveLength(20); // the default page size
    expect(first.next_cursor).toEqual(expect.any(String));
    const big = await call(alice, "list_orders", { limit: 500 });
    expect(failed(big)).toBe(true); // at most 50 per page
  });

  it("filters by date, customer and product", async () => {
    const alice = await userWithSales("alice");
    const november = await allPages(alice, { from: "2026-11-01", to: "2026-11-30" });
    expect(november.length).toBeGreaterThan(0);
    expect(november.every((o) => o.order_date.startsWith("2026-11"))).toBe(true);

    const karachi = await ownerOne("SELECT customer_id FROM customers WHERE org_id = $1 AND name = 'Karachi Foods'", [alice.orgId]);
    const theirs = await allPages(alice, { customer_id: karachi.customer_id });
    const { n } = await ownerOne("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND customer_id = $2", [alice.orgId, karachi.customer_id]);
    expect(theirs).toHaveLength(n);
    expect(theirs.every((o) => o.customer === "Karachi Foods")).toBe(true);

    const tea = await ownerOne("SELECT product_id FROM products WHERE org_id = $1 AND name = 'Black Tea 950g'", [alice.orgId]);
    const withTea = await allPages(alice, { product_id: tea.product_id });
    const t = await ownerOne("SELECT count(DISTINCT order_id)::int AS n FROM order_items WHERE org_id = $1 AND product_id = $2", [alice.orgId, tea.product_id]);
    expect(withTea).toHaveLength(t.n);
  });

  it("explains a bad cursor or a backwards date range", async () => {
    const alice = await userWithSales("alice");
    const bad = await callTool("list_orders", { cursor: "not-a-cursor" }, alice.token);
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toContain("without cursor");
    expect(failed(await call(alice, "list_orders", { from: "2026-11-30", to: "2026-11-01" }))).toBe(true);
    expect(failed(await call(alice, "list_orders", { from: "30/11/2026" }))).toBe(true);
  });
});

describe("get_sales_summary", () => {
  it("totals by month add up to the grand total", async () => {
    const alice = await userWithSales("alice");
    const s = (await callTool("get_sales_summary", { group_by: "month" }, alice.token)).structuredContent;
    expect(s.rows).toHaveLength(12);
    expect(s.rows.reduce((sum: number, r: any) => sum + r.revenue_pkr, 0)).toBe(s.total.revenue_pkr);
    const { t } = await ownerOne("SELECT sum(unit_price * quantity)::float8 AS t FROM order_items WHERE org_id = $1", [alice.orgId]);
    expect(s.total.revenue_pkr).toBe(t);
  });

  it("lists products with ids and today's price, and says how many it left out", async () => {
    const alice = await userWithSales("alice");
    const all = (await callTool("get_sales_summary", { group_by: "product", limit: 50 }, alice.token)).structuredContent;
    expect(all.rows_left_out).toBe(0);
    expect(all.rows[0]).toMatchObject({ product_id: expect.any(Number), product: expect.any(String), list_price_pkr: expect.any(Number) });
    const top3 = (await callTool("get_sales_summary", { group_by: "product", limit: 3 }, alice.token)).structuredContent;
    expect(top3.rows).toEqual(all.rows.slice(0, 3));
    expect(top3.rows_left_out).toBe(all.rows.length - 3);
  });

  it("limits customers to a date range", async () => {
    const alice = await userWithSales("alice");
    const s = (await callTool("get_sales_summary", { group_by: "customer", from: "2026-11-01", to: "2026-11-30" }, alice.token)).structuredContent;
    const nov = (await callTool("get_sales_summary", { group_by: "month", from: "2026-11-01", to: "2026-11-30" }, alice.token)).structuredContent;
    expect(nov.rows.map((r: any) => r.month)).toEqual(["2026-11"]);
    expect(s.total).toEqual(nov.total);
    expect(s.rows.reduce((sum: number, r: any) => sum + r.revenue_pkr, 0)).toBe(s.total.revenue_pkr);
  });
});

describe("create_order", () => {
  async function ids(user: TestUser) {
    const customer = await ownerOne("SELECT customer_id FROM customers WHERE org_id = $1 ORDER BY customer_id LIMIT 1", [user.orgId]);
    const products = (await ownerOne(
      "SELECT array_agg(product_id ORDER BY product_id) AS ids FROM (SELECT product_id FROM products WHERE org_id = $1 ORDER BY product_id LIMIT 2) p",
      [user.orgId],
    )).ids as number[];
    return { customer_id: customer.customer_id as number, products };
  }
  const orderCount = async (user: TestUser) => (await ownerOne("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [user.orgId])).n;

  it("saves the order and its items together, at today's list price", async () => {
    const alice = await userWithSales("alice");
    const { customer_id, products } = await ids(alice);
    const before = await orderCount(alice);
    const result = await callTool(
      "create_order",
      { customer_id, items: [{ product_id: products[0], quantity: 3 }, { product_id: products[1], quantity: 5 }], order_date: "2026-12-01" },
      alice.token,
    );
    expect(result.isError).toBeFalsy();
    const order = result.structuredContent;
    expect(await orderCount(alice)).toBe(before + 1);
    expect(order.order_date).toBe("2026-12-01");
    for (const item of order.items) {
      const p = await ownerOne("SELECT list_price FROM products WHERE org_id = $1 AND product_id = $2", [alice.orgId, item.product_id]);
      expect(item.unit_price_pkr).toBe(p.list_price);
    }
    expect(order.total_pkr).toBe(order.items.reduce((s: number, i: any) => s + i.line_total_pkr, 0));

    // The new order is the newest one in list_orders.
    const newest = (await callTool("list_orders", { limit: 1 }, alice.token)).structuredContent.orders[0];
    expect(newest).toMatchObject({ order_id: order.order_id, total_pkr: order.total_pkr, lines: 2 });

    // A later price change never changes this bill.
    await ownerOne("UPDATE products SET list_price = list_price * 2 WHERE org_id = $1 AND product_id = $2 RETURNING 1", [alice.orgId, products[0]]);
    const after = (await callTool("list_orders", { limit: 1 }, alice.token)).structuredContent.orders[0];
    expect(after.total_pkr).toBe(order.total_pkr);
  });

  it("writes nothing when one item is wrong (one transaction)", async () => {
    const alice = await userWithSales("alice");
    const { customer_id, products } = await ids(alice);
    const before = await orderCount(alice);
    const result = await callTool("create_order", { customer_id, items: [{ product_id: products[0], quantity: 1 }, { product_id: 999_999, quantity: 1 }] }, alice.token);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Product(s) 999999 not found");
    expect(await orderCount(alice)).toBe(before);
  });

  it("refuses bad input with a message the model can act on", async () => {
    const alice = await userWithSales("alice");
    const { customer_id, products } = await ids(alice);
    const cases = [
      { customer_id, items: [] },
      { customer_id, items: [{ product_id: products[0], quantity: 0 }] },
      { customer_id, items: [{ product_id: products[0], quantity: 1 }, { product_id: products[0], quantity: 2 }] },
      { customer_id: -1, items: [{ product_id: products[0], quantity: 1 }] },
      { customer_id, items: [{ product_id: products[0], quantity: 1 }], order_date: "2026-13-01" },
    ];
    for (const args of cases) expect(failed(await call(alice, "create_order", args)), JSON.stringify(args)).toBe(true);

    const future = await callTool("create_order", { customer_id, items: [{ product_id: products[0], quantity: 1 }], order_date: "2099-01-01" }, alice.token);
    expect(future.isError).toBe(true);
    expect(future.content[0].text).toContain("in the future");
    const noCustomer = await callTool("create_order", { customer_id: 777_777, items: [{ product_id: products[0], quantity: 1 }] }, alice.token);
    expect(noCustomer.content[0].text).toContain("Customer 777777 was not found");
    expect(failureText(await call(alice, "create_order", { customer_id, items: [] }))).toMatch(/at least one item/);
  });

  it("lets a member (not only an admin) record an order, and numbers orders per company", async () => {
    const alice = await userWithSales("alice");
    await setRole(alice.userId, alice.orgId, "member");
    const { customer_id, products } = await ids(alice);
    const { max } = await ownerOne("SELECT max(order_id)::int AS max FROM orders WHERE org_id = $1", [alice.orgId]);
    const result = await callTool("create_order", { customer_id, items: [{ product_id: products[0], quantity: 2 }] }, alice.token);
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.order_id).toBe(max + 1);
  });

  it("works for a company with no orders yet", async () => {
    const bob = await newUser("bob");
    await ownerOne("INSERT INTO categories VALUES ($1, 1, 'Grains', 'Ayesha Khan') RETURNING 1", [bob.orgId]);
    await ownerOne("INSERT INTO customers VALUES ($1, 1, 'First Client', 'first@client.example', 'Multan') RETURNING 1", [bob.orgId]);
    await ownerOne("INSERT INTO products VALUES ($1, 1, 1, 'Rice 1kg', 300) RETURNING 1", [bob.orgId]);
    const result = await callTool("create_order", { customer_id: 1, items: [{ product_id: 1, quantity: 4 }] }, bob.token);
    expect(result.structuredContent).toMatchObject({ order_id: 1, total_pkr: 1200 });
  });
});
