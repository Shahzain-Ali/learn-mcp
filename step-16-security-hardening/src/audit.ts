import type { TenantContext } from "./tenant-context";

const write = new Set(["create_order", "add_to_draft", "clear_draft", "submit_draft",
  "start_sales_report", "generate_sales_report", "tasks/update", "tasks/cancel"]);
const admin = new Set(["update_company_settings", "list_company_members", "invite_member", "remove_member",
  "update_company_playbook", "bulk_import_orders", "add_policy_document", "approve_report",
  "events/subscribe", "events/unsubscribe"]);
const read = new Set(["list_orders", "get_sales_summary", "open_order_form", "list_my_companies", "get_company_settings",
  "view_draft", "get_company_playbook", "get_import_status", "search_sales_policy", "find_products",
  "get_report_status", "describe_schema", "answer_business_question", "compare_designs", "list_recent_events"]);

export function requiredScope(name: string, isTool: boolean) {
  if (admin.has(name)) return "sales:admin";
  if (write.has(name)) return "sales:write";
  return !isTool || read.has(name) ? "sales" : null;
}

export function audit(tenant: TenantContext, tool: string, result: string) {
  console.info("MCP audit", {
    orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId,
    tool, at: new Date().toISOString(), result,
  });
}

export async function outcome(response: Response) {
  if (!response.ok) return "http-" + response.status;
  const text = await response.text();
  if (text.includes('"confirmationToken"') || text.includes('"input_required"')) return "pending";
  if (/"isError"\s*:\s*true|"error"\s*:/.test(text)) return "refused";
  return "ok";
}
