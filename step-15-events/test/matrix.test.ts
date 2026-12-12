import { describe, expect, it } from "vitest";
import { callTool, ownerOne } from "./helpers";
import { businessTables, runDataMatrix, twoCompanies, viaForTenant } from "./matrix";
import { ALL_STATEMENTS, checkStatements } from "./query-check";

// ---------------------------------------------------------------------------
// Proof that the data stays apart (book lesson 19.12), with the real code.
// planted-bugs.test.ts shows that these same checks fail when a bug is planted.
// ---------------------------------------------------------------------------

describe("data matrix", () => {
  it("covers every business table", async () => {
    expect(await businessTables()).toHaveLength(18); // step 7 added company_settings, step 8 the two policy tables, step 10 company_playbooks, step 12 imports and import_rows, step 13 reports, step 15 event_outbox
  });

  it("company A can read, write, change and delete nothing of company B's, in any table", async () => {
    const { a, b } = await twoCompanies();
    expect(await runDataMatrix(viaForTenant, a.orgId, b.orgId)).toEqual([]);
  });

  it("no tool shows company A anything of company B's", async () => {
    const { a } = await twoCompanies();
    const calls: [string, Record<string, unknown>][] = [
      ["describe_schema", {}],
      ["compare_designs", { comparison: "revenue_by_city" }],
      ["list_orders", { limit: 50 }],
      ["list_orders", { customer_id: 500 }],
      ["list_orders", { product_id: 500 }],
      ["get_sales_summary", { group_by: "customer", limit: 50 }],
      ["get_sales_summary", { group_by: "product", limit: 50 }],
      ["get_sales_summary", { group_by: "month", from: "2026-12-01" }],
      ["search_sales_policy", { question: "What is the B-Only Secret rule and the walrus discount code?" }],
      ["find_products", { description: "B-Only Secret Product", limit: 5 }],
      ...["recent_orders", "best_customers", "top_products", "price_changes", "inactive_customers"].map(
        (question): [string, Record<string, unknown>] => ["answer_business_question", { question }],
      ),
    ];
    for (const [tool, args] of calls) {
      const text = JSON.stringify(await callTool(tool, args, a.token));
      for (const secret of ["B-Only", "secret@"]) expect(text, `${tool} ${JSON.stringify(args)}`).not.toContain(secret);
    }
    // A's describe_schema counts only A's rows.
    const schema = (await callTool("describe_schema", {}, a.token)).structuredContent;
    const own = await ownerOne("SELECT count(*)::int AS n FROM customers WHERE org_id = $1", [a.orgId]);
    expect(schema.tables.find((t: any) => t.name === "customers").rowsInYourCompany).toBe(own.n);
  });

  it("\"not found\" reads the same for another company's id as for an id nobody has", async () => {
    const { a } = await twoCompanies();
    const order = (customer_id: number, product_id = 1) => callTool("create_order", { customer_id, items: [{ product_id, quantity: 1 }] }, a.token);
    const theirs = (await order(500)).content[0].text; // B's customer
    const nobody = (await order(501)).content[0].text; // nobody's
    expect(theirs.replace("500", "N")).toBe(nobody.replace("501", "N"));
    const theirProduct = (await order(1, 500)).content[0].text;
    const noProduct = (await order(1, 501)).content[0].text;
    expect(theirProduct.replace("500", "N")).toBe(noProduct.replace("501", "N"));
    // And nothing was written.
    expect((await ownerOne("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND customer_id = 500", [a.orgId])).n).toBe(0);
  });
});

describe("query check", () => {
  it("is meaningful: the owner role really bypasses row-level security", async () => {
    expect((await ownerOne("SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user")).rolbypassrls).toBe(true);
  });

  it("every tool statement filters on the company itself, not only through row-level security", async () => {
    const { a } = await twoCompanies();
    expect(ALL_STATEMENTS.length).toBeGreaterThan(25);
    expect(await checkStatements(ALL_STATEMENTS, a.orgId)).toEqual([]);
  });
});
