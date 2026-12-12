import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { tenantObjectName } from "../src/tenant-context";
import { WRITE_LIMIT } from "../src/user-state";
import { callTool, ownerOne, rpc, userWithSales, type TestUser } from "./helpers";

// ---------------------------------------------------------------------------
// EVERY WRITE TOOL IS RATE LIMITED (step 11). Any tool that is not read-only
// must call writeLimit() first. This test finds the write tools from the
// server's own tool list (readOnlyHint: false), so a new write tool that
// forgets the limit, or has no sample call below, fails here.
// ---------------------------------------------------------------------------

/** Valid arguments for every write tool. A new write tool must be added here. */
const SAMPLE_CALLS: Record<string, Record<string, unknown>> = {
  create_order: { customer_id: 1, items: [{ product_id: 1, quantity: 1 }] },
  update_company_settings: { sales_threshold_pkr: 123_456 },
  invite_member: { email: "new.rep@stockroom.test", role: "member" },
  remove_member: { email: "nobody@stockroom.test" },
  add_policy_document: { documentId: "limit-check", text: "# Limit check\n1. A rule." },
  update_company_playbook: { product_terms: "Written past the limit." },
  add_to_draft: { product_id: 1, quantity: 1 },
  clear_draft: {},
  submit_draft: {},
  bulk_import_orders: { csv: "order_ref,order_date,customer_id,product_id,quantity,unit_price_pkr\nLIMIT-1,2026-01-05,1,1,1,\n" },
  start_sales_report: { year: 2026 },
  // Step 14: the report task (12 months, so no confirmation is needed).
  generate_sales_report: { months: 12 },
  approve_report: { run_id: "00000000-0000-4000-8000-000000000000" },
};

const exhaust = async (user: TestUser) => {
  const stub = env.USER_STATE.get(env.USER_STATE.idFromName(tenantObjectName(user)));
  for (let i = 0; i < WRITE_LIMIT; i++) await stub.hitWriteLimit();
};

describe("the write limit covers every write tool", () => {
  it("every tool that isn't read-only refuses past the limit and does nothing", async () => {
    const admin = await userWithSales("admin");
    const { result } = await rpc("tools/list", {}, undefined, admin.token);
    const writeTools: string[] = result.tools.filter((t: any) => t.annotations?.readOnlyHint !== true).map((t: any) => t.name);
    expect(writeTools.sort()).toEqual(Object.keys(SAMPLE_CALLS).sort());

    // Something for clear_draft and submit_draft to act on.
    const customer = (await ownerOne("SELECT min(customer_id) AS id FROM customers WHERE org_id = $1", [admin.orgId])).id;
    await callTool("add_to_draft", { customer_id: customer, product_id: 1, quantity: 1 }, admin.token);
    const orders = (await ownerOne("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [admin.orgId])).n;

    await exhaust(admin);
    for (const tool of writeTools) {
      const response = await callTool(tool, SAMPLE_CALLS[tool]!, admin.token);
      expect(response.isError, tool).toBe(true);
      expect(response.content[0].text, tool).toMatch(new RegExp(`Rate limit reached.*${tool} was NOT run\\. Try again in \\d+ seconds`));
    }
    // None of them ran.
    expect((await ownerOne("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [admin.orgId])).n).toBe(orders);
    expect(await ownerOne("SELECT 1 AS found FROM company_settings WHERE org_id = $1 AND sales_threshold_pkr = 123456", [admin.orgId])).toBeUndefined();
    expect(await ownerOne("SELECT 1 AS found FROM policy_documents WHERE org_id = $1 AND document_id = 'limit-check'", [admin.orgId])).toBeUndefined();
    expect((await ownerOne("SELECT count(*)::int AS n FROM imports WHERE org_id = $1", [admin.orgId])).n).toBe(0);
    expect((await ownerOne("SELECT count(*)::int AS n FROM reports WHERE org_id = $1", [admin.orgId])).n).toBe(0);
    expect((await callTool("view_draft", {}, admin.token)).structuredContent.items).toEqual([expect.objectContaining({ quantity: 1 })]);
  });

  it("read-only tools are never counted", async () => {
    const rep = await userWithSales("rep");
    for (let i = 0; i < WRITE_LIMIT + 5; i++) expect((await callTool("view_draft", {}, rep.token)).isError).toBeFalsy();
    expect((await callTool("add_to_draft", { product_id: 1, quantity: 1 }, rep.token)).isError).toBeFalsy();
  });
});
