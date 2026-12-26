import { describe, expect, it } from "vitest";
import { QUESTION_NAMES } from "../src/queries";
import { copyDemoData } from "../scripts/seed";
import { asOwner, callTool, newUser, ownerOne, rpc, userWithSales, type TestUser } from "./helpers";

// ---------------------------------------------------------------------------
// The sales tools against a real Postgres. Each test user has their own new
// company, so tests never see each other's rows.
// ---------------------------------------------------------------------------

const ask = (user: TestUser, question: string, month?: string) =>
  callTool("answer_business_question", { question, ...(month ? { month } : {}) }, user.token);

const one = ownerOne;

describe("tool list", () => {
  it("offers the sales, company, policy, playbook and draft tools; only the thirteen write tools are not read-only", async () => {
    const alice = await newUser("alice");
    const { result } = await rpc("tools/list", {}, undefined, alice.token);
    expect(result.tools.map((t: { name: string }) => t.name).sort()).toEqual([
      "add_policy_document",
      "add_to_draft",
      "answer_business_question",
      "approve_report",
      "bulk_import_orders",
      "clear_draft",
      "compare_designs",
      "create_order",
      "describe_schema",
      "find_products",
      "generate_sales_report",
      "get_company_playbook",
      "get_company_settings",
      "get_import_status",
      "get_report_status",
      "get_sales_summary",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "list_orders",
      "list_recent_events",
      "open_order_form",
      "remove_member",
      "search_sales_policy",
      "start_sales_report",
      "submit_draft",
      "update_company_playbook",
      "update_company_settings",
      "view_draft",
    ]);
    // Step 11 adds the draft tools: view_draft reads, the other three write (and are rate limited).
    const WRITES = ["create_order", "update_company_settings", "invite_member", "remove_member", "add_policy_document", "update_company_playbook", "add_to_draft", "clear_draft", "submit_draft", "bulk_import_orders", "start_sales_report", "approve_report", "generate_sales_report"];
    // Step 12 adds bulk_import_orders (writes, not destructive: it only adds orders) and get_import_status (reads).
    // Step 14 adds generate_sales_report (write: it records a report task).
    // Step 15 adds list_recent_events (reads).
    // Step 13 adds start_sales_report and approve_report (write, not destructive: a report is only added or published) and get_report_status (reads).
    for (const tool of result.tools) {
      expect(tool.annotations.readOnlyHint, tool.name).toBe(!WRITES.includes(tool.name));
    }
    // Only remove_member, add_policy_document (it replaces a document) and clear_draft (it deletes the draft) destroy something.
    for (const tool of result.tools.filter((t: any) => WRITES.includes(t.name))) {
      expect(tool.annotations.destructiveHint, tool.name).toBe(["remove_member", "add_policy_document", "clear_draft"].includes(tool.name));
    }
    // Calling these twice does something twice (a second order, more units), so they are not idempotent.
    for (const name of ["create_order", "add_to_draft", "submit_draft", "bulk_import_orders", "start_sales_report"]) {
      expect(result.tools.find((t: any) => t.name === name).annotations.idempotentHint, name).toBe(false);
    }
    const create = result.tools.find((t: any) => t.name === "create_order");
    expect(create.annotations).toMatchObject({ destructiveHint: false, idempotentHint: false, openWorldHint: false });
    // No tool takes SQL, a company or a user.
    const inputs = result.tools.flatMap((t: any) => Object.keys(t.inputSchema.properties ?? {}));
    for (const banned of ["sql", "query", "org_id", "orgId", "company", "company_id", "user_id", "userId"]) {
      expect(inputs, banned).not.toContain(banned);
    }
  });
});

describe("normalization", () => {
  it("keeps every order line and every rupee from flat to 3NF", async () => {
    const stage = await one("SELECT count(*)::int AS lines, sum(unit_price * quantity)::int AS revenue FROM staging.sales_1nf WHERE org_id = 'demo'");
    const final = await one("SELECT count(*)::int AS lines, sum(unit_price * quantity)::int AS revenue FROM order_items WHERE org_id = 'demo'");
    expect(final).toEqual(stage);
    // More lines than spreadsheet rows, because the crowded cells were split.
    const flat = await one("SELECT count(*)::int AS rows FROM staging.flat_sales WHERE org_id = 'demo'");
    expect(final.lines).toBeGreaterThan(flat.rows);
  });

  it("stores each customer once, with one city", async () => {
    const row = await one("SELECT city FROM customers WHERE org_id = 'demo' AND name = 'Karachi Foods'");
    expect(row.city).toBe("Karachi");
  });

  it("refuses a row that points at another company's row", async () => {
    // Company 'intruder' has no customer 1, even though 'demo' does.
    await expect(
      asOwner((db) => db.query("INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ('intruder', 1, 1, '2026-01-01')")),
    ).rejects.toThrow(/foreign key/);
  });
});

describe("answer_business_question", () => {
  it("runs all ten questions and returns rows", async () => {
    const alice = await userWithSales("alice");
    for (const question of QUESTION_NAMES) {
      const result = await ask(alice, question);
      expect(result.isError, question).toBeFalsy();
      expect(result.structuredContent.rows.length, question).toBeGreaterThan(0);
    }
  });

  it("limits to a month, and the months add up to the total", async () => {
    const alice = await userWithSales("alice");
    const all = (await ask(alice, "monthly_revenue")).structuredContent.rows;
    expect(all).toHaveLength(12);
    const november = (await ask(alice, "monthly_revenue", "2026-11")).structuredContent.rows;
    expect(november).toEqual([all.find((r: any) => r.month === "2026-11")]);
    const total = await one("SELECT sum(unit_price * quantity)::float8 AS t FROM order_items WHERE org_id = $1", [alice.orgId]);
    expect(all.reduce((sum: number, r: any) => sum + r.revenue_pkr, 0)).toBe(total.t);
  });

  it("explains a bad month and a month it can't use", async () => {
    const alice = await newUser("alice");
    const bad = await ask(alice, "monthly_revenue", "November");
    expect(bad.isError).toBe(true);
    const unused = await ask(alice, "price_changes", "2026-11");
    expect(unused.isError).toBe(true);
    expect(unused.content[0].text).toContain("without month");
  });

});

describe("describe_schema", () => {
  it("shows the five tables with the company in their keys", async () => {
    const alice = await userWithSales("alice");
    const { tables } = (await callTool("describe_schema", {}, alice.token)).structuredContent;
    expect(tables.map((t: any) => t.name)).toEqual(["categories", "customers", "products", "orders", "order_items"]);
    for (const table of tables) expect(table.keys.join(), table.name).toContain("PRIMARY KEY (org_id");
    expect(tables.find((t: any) => t.name === "customers").rowsInYourCompany).toBe(10);
  });
});

describe("compare_designs", () => {
  it("shows the two cities and the revenue the spreadsheet loses", async () => {
    const alice = await userWithSales("alice");
    const cities = (await callTool("compare_designs", { comparison: "revenue_by_city" }, alice.token)).structuredContent;
    expect(cities.anomalies.customersWithSeveralCities).toHaveLength(1);
    const [karachi] = cities.anomalies.customersWithSeveralCities;
    expect(karachi.customer).toBe("Karachi Foods");
    expect(karachi.cities.map((c: any) => c.city)).toEqual(["Karachi", "Lahore"]);
    expect(cities.anomalies.rowsWithSeveralProductsInOneCell).toBe(5);

    const total = (await callTool("compare_designs", { comparison: "total_revenue" }, alice.token)).structuredContent;
    expect(total.flat[0].revenue_pkr).toBeLessThan(total.normalized[0].revenue_pkr);

    const products = await callTool("compare_designs", { comparison: "revenue_by_product" }, alice.token);
    expect(products.isError).toBeFalsy();
  });
});

describe("tenant isolation", () => {
  it("shows a company only its own sales, even if the call names another company", async () => {
    const alice = await userWithSales("alice");
    await asOwner((db) => db.query("INSERT INTO customers VALUES ($1, 500, 'Alice Secret Client', 'secret@client.example', 'Sukkur')", [alice.orgId]));
    const bob = await newUser("bob"); // a company with no sales

    for (const question of QUESTION_NAMES) {
      // Check strict rejection separately from a valid empty-company query.
      const denied = await rpc("tools/call", { name: "answer_business_question", arguments: { question, org_id: alice.orgId } }, "answer_business_question", bob.token);
      expect(Boolean(denied.error || denied.result?.isError)).toBe(true);
      const result = await callTool("answer_business_question", { question }, bob.token);
      expect(result.structuredContent.rows, question).toEqual([]);
    }
    const schema = await callTool("describe_schema", {}, bob.token);
    expect(schema.structuredContent.tables.every((t: any) => t.rowsInYourCompany === 0)).toBe(true);

    const compared = await callTool("compare_designs", { comparison: "revenue_by_city" }, bob.token);
    expect(compared.structuredContent.flat).toEqual([]);
    expect(compared.structuredContent.normalized).toEqual([]);
    expect(compared.structuredContent.anomalies.customersWithSeveralCities).toEqual([]);
    expect(JSON.stringify(compared)).not.toContain("Karachi Foods");
  });

  it("keeps two companies' numbers apart", async () => {
    const alice = await userWithSales("alice");
    const carol = await userWithSales("carol");
    const before = (await ask(carol, "revenue_by_city")).structuredContent.rows;
    await asOwner((db) => db.query("UPDATE order_items SET quantity = quantity * 100 WHERE org_id = $1", [alice.orgId]));
    expect((await ask(carol, "revenue_by_city")).structuredContent.rows).toEqual(before);
  });
});

describe("copyDemoData", () => {
  it("is safe to run twice and refuses the demo company", async () => {
    const alice = await userWithSales("alice");
    expect(await asOwner((db) => copyDemoData(db, alice.orgId))).toBe(0);
    await expect(asOwner((db) => copyDemoData(db, "demo"))).rejects.toThrow(/your own company/);
  });
});
