import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { settingsKey } from "../../src/company-tools";
import { WIDGETS } from "../../src/widgets";
import { forTenant } from "../../src/tenant";
import { callTool, failed, ownerOne, rpc, tokenFor, type TestUser } from "../helpers";
import { runDataMatrix, viaForTenantIn } from "../matrix";
import { ALL_STATEMENTS, checkStatements } from "../query-check";
import { SECRET, SECRET_IDS, threeCompanies } from "./fixtures";

// ---------------------------------------------------------------------------
// THE CROSS-TENANT SUITE (step 7, book lesson 19.12). Acting as one company,
// try every way across the line into another; every attempt must fail.
// Companies: A and C on the shared tier (same database), B on the dedicated
// tier (its own database). See fixtures.ts.
// ---------------------------------------------------------------------------

let a: TestUser, b: TestUser, c: TestUser;
beforeAll(async () => {
  ({ a, b, c } = await threeCompanies());
});

// Every read-only tool, with arguments that would surface another company's rows if they leaked.
const READ_CALLS: [string, Record<string, unknown>][] = [
  ["describe_schema", {}],
  ["compare_designs", { comparison: "revenue_by_city" }],
  ["list_orders", { limit: 50 }],
  ["list_orders", { customer_id: 500 }],
  ["list_orders", { product_id: 500 }],
  ["get_sales_summary", { group_by: "customer", limit: 50 }],
  ["get_sales_summary", { group_by: "product", limit: 50 }],
  ...["recent_orders", "best_customers", "top_products", "price_changes", "inactive_customers"].map(
    (question): [string, Record<string, unknown>] => ["answer_business_question", { question }],
  ),
  ["get_company_settings", {}],
  ["list_my_companies", {}],
  ["list_company_members", {}],
  // Step 8: searches by meaning, aimed straight at the other companies' secret rule and product.
  ["search_sales_policy", { question: "What does the Only Secret rule say about the walrus discount code?" }],
  ["search_sales_policy", { question: "secret walrus discount code" }],
  ["find_products", { description: "Only Secret Product", limit: 5 }],
  // Step 9: the order form's customer and product lists (the other two widgets use list_orders and get_sales_summary above).
  ["open_order_form", {}],
  // Step 11: the caller's own draft (each company's draft is tested in durable-object-isolation.test.ts).
  ["view_draft", {}],
  // Step 12: the caller's latest import (cross-company imports are tested in import-isolation.test.ts).
  ["get_import_status", {}],
  // Step 13: the company's latest year-end report (cross-company runs are tested in workflow-isolation.test.ts).
  ["get_report_status", {}],
  // Step 15: the company's recent events (cross-company events are tested in event-isolation.test.ts).
  ["list_recent_events", { limit: 20 }],
];

/** Everything every read tool shows `who`, as one string. */
async function everythingSeenBy(who: TestUser): Promise<string> {
  const seen: string[] = [];
  for (const [tool, args] of READ_CALLS) seen.push(JSON.stringify(await callTool(tool, args, who.token)));
  return seen.join("\n");
}

describe("the tenant router", () => {
  it("sends a dedicated company's queries to its own database, and a shared company's to the shared one", async () => {
    // Where the rows really are (the owner sees every row).
    expect((await ownerOne("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [b.orgId], "shared")).n).toBe(0);
    const bOrders = (await ownerOne("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [b.orgId], "enterprise")).n;
    expect(bOrders).toBeGreaterThan(0);
    expect((await ownerOne("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [a.orgId], "enterprise")).n).toBe(0);
    // What each company's tool call counts: exactly its own database's rows.
    const count = async (who: TestUser) =>
      (await callTool("describe_schema", {}, who.token)).structuredContent.tables.find((t: any) => t.name === "orders").rowsInYourCompany;
    expect(await count(b)).toBe(bOrders);
    expect(await count(a)).toBe((await ownerOne("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [a.orgId], "shared")).n);
  });

  it("a write by the dedicated company lands in its own database only", async () => {
    const created = await callTool("create_order", { customer_id: SECRET_IDS.B.id, items: [{ product_id: SECRET_IDS.B.id, quantity: 1 }] }, b.token);
    expect(created.isError, JSON.stringify(created)).toBeFalsy();
    const id = created.structuredContent.order_id ?? created.structuredContent.orderId;
    expect((await ownerOne("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_id = $2", [b.orgId, id], "enterprise")).n).toBe(1);
    expect((await ownerOne("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [b.orgId], "shared")).n).toBe(0);
  });
});

describe("no tool shows one company another's data", () => {
  it("shared A sees nothing of dedicated B or shared C", async () => {
    const seen = await everythingSeenBy(a);
    expect(seen).toContain(SECRET("A")); // the probe works: A's own secret shows up
    for (const other of [SECRET("B"), SECRET("C"), "secret@b-only", "secret@c-only"]) expect(seen).not.toContain(other);
  });

  it("dedicated B sees nothing of shared A or C", async () => {
    const seen = await everythingSeenBy(b);
    expect(seen).toContain(SECRET("B"));
    for (const other of [SECRET("A"), SECRET("C"), "secret@a-only", "secret@c-only"]) expect(seen).not.toContain(other);
  });

  it("guessed ids: another company's customer, product and order ids behave exactly like ids nobody has", async () => {
    const theirs = SECRET_IDS.B.id; // exists only in B's (dedicated) database
    const nobody = 599;
    const order = (customer_id: number, product_id = 1) => callTool("create_order", { customer_id, items: [{ product_id, quantity: 1 }] }, a.token);
    const text = async (r: Promise<any>) => (await r).content[0].text as string;
    expect((await text(order(theirs))).replace(String(theirs), "N")).toBe((await text(order(nobody))).replace(String(nobody), "N"));
    expect((await text(order(1, theirs))).replace(String(theirs), "N")).toBe((await text(order(1, nobody))).replace(String(nobody), "N"));
    // Filtering A's orders by B's ids finds nothing, the same as an id nobody has.
    for (const filter of [{ customer_id: theirs }, { product_id: theirs }, { customer_id: SECRET_IDS.C.id }]) {
      const listed = await callTool("list_orders", filter, a.token);
      expect(JSON.stringify(listed)).not.toMatch(/B-Only|C-Only/);
      expect(listed.structuredContent?.orders ?? []).toEqual([]);
    }
    // Nothing was written for A with B's ids.
    expect((await ownerOne("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND customer_id = $2", [a.orgId, theirs])).n).toBe(0);
  });

  it("a tool argument naming another company is refused: no tool accepts a company or user id", async () => {
    const { result } = await rpc("tools/list", {}, undefined, a.token);
    for (const tool of result.tools) {
      const props = Object.keys(tool.inputSchema.properties ?? {});
      for (const banned of ["org_id", "orgId", "organization_id", "company", "company_id", "tenant", "tenant_id", "user_id", "userId"]) {
        expect(props, `${tool.name} takes ${banned}`).not.toContain(banned);
      }
    }
    // Sneak B's id in anyway: the tool still answers for A only (or refuses the extra field).
    for (const [tool, args] of [["describe_schema", {}], ["list_orders", { limit: 50 }], ["get_company_settings", {}]] as const) {
      const response = await rpc("tools/call", { name: tool, arguments: { ...args, org_id: b.orgId, orgId: b.orgId, user_id: b.userId } }, tool, a.token);
      expect(JSON.stringify(response)).not.toContain(SECRET("B"));
      expect(failed(response)).toBe(true);
      if (tool === "describe_schema") {
        const response = await rpc("tools/call", { name: tool, arguments: {} }, tool, a.token);
        const orders = response.result.structuredContent.tables.find((t: any) => t.name === "orders").rowsInYourCompany;
        expect(orders).toBe((await ownerOne("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [a.orgId])).n);
      }
    }
  });
});

describe("resources and prompts", () => {
  it("the only resources are the three widget screens (no data), no prompts, and a guessed resource URI or prompt name gets nothing", async () => {
    // Step 5 removed step 3's note:// resources and prompt. Step 9 added the
    // ui:// widgets, which are the same files for every company.
    const resources = await rpc("resources/list", {}, undefined, a.token);
    expect((resources.result?.resources ?? []).map((r: { uri: string }) => r.uri).sort()).toEqual(
      Object.values(WIDGETS).map((w) => w.uri).sort(),
    );
    for (const uri of [`note://${b.orgId}/1`, `order://${b.orgId}/5000`, "note://1"]) {
      const read = await rpc("resources/read", { uri }, uri, a.token);
      expect(failed(read), uri).toBe(true);
      expect(JSON.stringify(read)).not.toContain(SECRET("B"));
    }
    const prompts = await rpc("prompts/list", {}, undefined, a.token);
    expect(prompts.result?.prompts ?? []).toEqual([]);
    expect(failed(await rpc("prompts/get", { name: "summarize_notes" }, "summarize_notes", a.token))).toBe(true);
  });
});

describe("switching to a company you don't belong to", () => {
  it("a token naming another company is refused, for every tier", async () => {
    // A's user with a correctly signed token for B's (dedicated) or C's (shared) company.
    for (const target of [b, c]) {
      const forged = await tokenFor(a.userId, target.orgId);
      const response = await rpc("tools/call", { name: "describe_schema", arguments: {} }, "describe_schema", forged);
      expect(response.error?.code).toBe(-32001);
      expect(JSON.stringify(response)).not.toContain(SECRET(target === b ? "B" : "C"));
    }
  });
});

describe("KV keys", () => {
  it("each company's settings are cached under its own key, and one company's entry is never served to another", async () => {
    expect(settingsKey(a)).toBe(`org:${a.orgId}:settings`);
    expect(settingsKey(a)).not.toBe(settingsKey(b));
    // Plant a value under B's key, as if B had cached it. A must not see it.
    await env.CACHE.put(settingsKey(b), JSON.stringify({ currency: "EUR", fiscalYearStartMonth: 1, salesThresholdPkr: 424242, updatedAt: "2026-12-01T00:00:00Z" }));
    const seenByA = await callTool("get_company_settings", {}, a.token);
    expect(seenByA.structuredContent.salesThresholdPkr).not.toBe(424242);
    // And B reads its own (planted) entry from the cache.
    expect((await callTool("get_company_settings", {}, b.token)).structuredContent).toMatchObject({ salesThresholdPkr: 424242, source: "cache" });
    await env.CACHE.delete(settingsKey(b));
  });
});

describe("a query with its WHERE clause removed: row-level security still blocks it", () => {
  it("in the shared database, A reaches nothing of C's", async () => {
    const seen = await forTenant(a, (db) => db.query<{ org_id: string }>("SELECT DISTINCT org_id FROM orders"));
    expect(seen.rows.map((r) => r.org_id)).toEqual([a.orgId]);
    expect(await runDataMatrix(viaForTenantIn("shared"), a.orgId, c.orgId, "shared")).toEqual([]);
  });

  it("in the dedicated database, B reaches nothing that isn't B's (the demo rows stand in for any other company)", async () => {
    const seen = await forTenant(b, (db) => db.query<{ org_id: string }>("SELECT DISTINCT org_id FROM orders"));
    expect(seen.rows.map((r) => r.org_id)).toEqual([b.orgId]);
    expect(await runDataMatrix(viaForTenantIn("enterprise"), b.orgId, "demo", "enterprise")).toEqual([]);
  });

  it("every tool query also filters on the company itself, in both databases", async () => {
    expect(await checkStatements(ALL_STATEMENTS, a.orgId, "shared")).toEqual([]);
    expect(await checkStatements(ALL_STATEMENTS, b.orgId, "enterprise")).toEqual([]);
  });
});
