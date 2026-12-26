import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { WIDGETS } from "../../src/widgets";
import { callTool, failureText, mcpRequest, ownerOne, rpc, type TestUser } from "../helpers";
import { memberOf, SECRET, SECRET_IDS, threeCompanies } from "./fixtures";

// ---------------------------------------------------------------------------
// WIDGETS SHOW ONLY THE SIGNED-IN COMPANY'S DATA (step 9). Companies A and C
// share the shared database; B has its own (see fixtures.ts). Each has a
// secret customer and product ("<X>-Only Secret ...") with id 501, 502 or 503.
// A widget holds no data and no company: its data comes in the tool result,
// and any tool it calls goes back through /mcp with the user's own token.
// So every test here acts exactly like a widget would, as one company, and
// tries to reach another.
// This is the step's isolation test to run on Neon as well:
//   npx vitest run test/tenancy/widget-isolation.test.ts
// ---------------------------------------------------------------------------

let a: TestUser, b: TestUser, c: TestUser;
beforeAll(async () => {
  ({ a, b, c } = await threeCompanies());
});

const LABELS = () =>
  [
    [a, "A", ["B", "C"]],
    [b, "B", ["A", "C"]],
    [c, "C", ["A", "B"]],
  ] as const;

describe("what a widget is given", () => {
  it("each company's order form lists its own secret customer and product, and never another's", async () => {
    for (const [who, label, others] of LABELS()) {
      const form = await callTool("open_order_form", {}, who.token);
      const seen = JSON.stringify(form);
      expect(seen, label).toContain(`${SECRET(label)} Traders`);
      expect(seen, label).toContain(`${SECRET(label)} Product`);
      for (const other of others) expect(seen, `${label} saw ${other}`).not.toContain(SECRET(other));
      // Every id the form offers is one of the caller's own rows (asked as the owner, who sees all).
      for (const customer of form.structuredContent.customers) {
        const row = await ownerOne("SELECT count(*)::int AS n FROM customers WHERE org_id = $1 AND customer_id = $2", [who.orgId, customer.customer_id], who.database);
        expect(row.n, `${label}: customer ${customer.customer_id}`).toBe(1);
      }
    }
  });

  it("the orders table and the sales chart show each company only its own rows", async () => {
    for (const [who, label, others] of LABELS()) {
      const seen = JSON.stringify([
        await callTool("list_orders", { limit: 50 }, who.token),
        await callTool("get_sales_summary", { group_by: "customer", limit: 50 }, who.token),
        await callTool("get_sales_summary", { group_by: "product", limit: 50 }, who.token),
        await callTool("get_sales_summary", { group_by: "month" }, who.token),
      ]);
      for (const other of others) expect(seen, `${label} saw ${other}`).not.toContain(SECRET(other));
    }
  });

  it("the widget files are the same for every company: no company data is baked into a screen", async () => {
    for (const { uri } of Object.values(WIDGETS)) {
      const html = async (who: TestUser) => (await rpc("resources/read", { uri }, uri, who.token)).result.contents[0].text;
      const forA = await html(a);
      expect(await html(b), uri).toBe(forA);
      for (const label of ["A", "B", "C"]) expect(forA).not.toContain(SECRET(label));
    }
  });

  it("without a valid token there is no widget and no tool", async () => {
    expect((await mcpRequest("resources/read", { uri: WIDGETS.orderForm.uri }, WIDGETS.orderForm.uri, "")).status).toBe(401);
    expect((await mcpRequest("tools/call", { name: "open_order_form", arguments: {} }, "open_order_form", "not-a-token")).status).toBe(401);
  });
});

describe("what a widget calls back is checked again", () => {
  const ordersOf = async (who: TestUser) =>
    (await ownerOne("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [who.orgId], who.database)).n;

  it("the order form can't order for another company's customer or product: refused, nothing written anywhere", async () => {
    const before = { a: await ordersOf(a), b: await ordersOf(b), c: await ordersOf(c) };
    const own = (await callTool("open_order_form", {}, c.token)).structuredContent;
    const ownCustomer = own.customers.find((x: { name: string }) => !x.name.includes("Secret")).customer_id;
    const ownProduct = own.products.find((x: { name: string }) => !x.name.includes("Secret")).product_id;
    const attempts: [string, Record<string, unknown>][] = [
      // C (shared) aims at A's secret customer (same database) and B's (other database).
      ["A's customer", { customer_id: SECRET_IDS.A.id, items: [{ product_id: ownProduct, quantity: 1 }] }],
      ["B's customer", { customer_id: SECRET_IDS.B.id, items: [{ product_id: ownProduct, quantity: 1 }] }],
      // Its own customer with A's secret product.
      ["A's product", { customer_id: ownCustomer, items: [{ product_id: SECRET_IDS.A.id, quantity: 1 }] }],
    ];
    for (const [what, args] of attempts) {
      const result = await callTool("create_order", args, c.token);
      expect(result.isError, what).toBe(true);
      expect(result.content[0].text, what).toContain("not found");
      // The message never names the other company's row.
      expect(result.content[0].text, what).not.toContain("Secret");
    }
    expect({ a: await ordersOf(a), b: await ordersOf(b), c: await ordersOf(c) }).toEqual(before);
  });

  it("rejects an injected org_id without writing, then creates an approved order only for the token's company", async () => {
    const before = { a: await ordersOf(a), c: await ordersOf(c) };
    const own = (await callTool("open_order_form", {}, c.token)).structuredContent;
    const order = { customer_id: own.customers[0].customer_id, items: [{ product_id: own.products[0].product_id, quantity: 1 }] };
    const name = "create_order";
    const rejected = await rpc("tools/call", { name, arguments: { ...order, org_id: a.orgId } }, name, c.token);
    expect(failureText(rejected)).toContain("org_id");
    expect(await ordersOf(a)).toBe(before.a);
    expect(await ordersOf(c)).toBe(before.c);

    const result = await callTool(name, order, c.token);
    expect(result.isError, JSON.stringify(result)).toBeFalsy();
    expect(result.structuredContent.customer).toBe(own.customers[0].name); // C's own customer
    expect(await ordersOf(c)).toBe(before.c + 1);
    expect(await ordersOf(a)).toBe(before.a);
  });

  it("Load more with another company's cursor still returns only the caller's orders", async () => {
    // A's cursor holds only a date and one of A's order ids, never a company.
    const page = (await callTool("list_orders", { limit: 3 }, a.token)).structuredContent;
    const asC = JSON.stringify(await callTool("list_orders", { limit: 50, cursor: page.next_cursor }, c.token));
    expect(asC).not.toContain(SECRET("A"));
    expect(asC).not.toContain(SECRET("B"));
  });

  it("a member removed from the company is refused on the widget's next call", async () => {
    const member = await memberOf(a, "widget-member");
    expect((await callTool("open_order_form", {}, member.token)).isError).toBeFalsy();
    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(member.userId, a.orgId).run();
    const before = await ordersOf(a);
    // Same token, still unexpired: the form's submit and the table's Load more both fail.
    for (const [tool, args] of [
      ["create_order", { customer_id: SECRET_IDS.A.id, items: [{ product_id: SECRET_IDS.A.id, quantity: 1 }] }],
      ["list_orders", { limit: 5 }],
      ["open_order_form", {}],
    ] as const) {
      const response = await mcpRequest("tools/call", { name: tool, arguments: args }, tool, member.token);
      const refused = response.status === 401 || response.status === 403 || (await response.clone().text()).includes('"isError":true');
      expect(refused, `${tool}: ${response.status} ${failureText(await response.json().catch(() => ({})))}`).toBe(true);
    }
    expect(await ordersOf(a)).toBe(before);
  });
});
