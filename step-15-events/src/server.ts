import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { registerAdminTools } from "./admin-tools";
import { registerCompanyTools } from "./company-tools";
import { registerDraftTools } from "./draft-tools";
import { registerEventProtocol } from "./event-protocol";
import { registerImportTools } from "./import-tools";
import { registerOrderTools } from "./order-tools";
import { registerPlaybookTools } from "./playbook-tools";
import { registerPolicyTools } from "./policy-tools";
import { registerReportTasks } from "./report-tasks";
import { registerReportTools } from "./report-tools";
import { registerSalesTools } from "./sales-tools";
import { registerSkills } from "./skills";
import { registerWidgets } from "./widgets";

// Created ONCE, when the Worker starts. The handler holds no request data:
// it only knows how to turn each HTTP request into a call to the factory below.
// It lives here rather than in index.ts so tests can import it.
//
export const handler = createMcpHandler(
  () => {
    // The factory runs on EVERY request and builds a fresh McpServer for it.
    // index.ts only calls the handler after the token is checked, and the
    // caller's tenant context rides along with the request (see tenant-context.ts).
    // Nothing here is shared between requests, so any copy of the Worker can
    // answer any request (the 2026-07-28 spec has no sessions).
    const server = new McpServer({ name: "learn-mcp-step-15", version: "1.0.0" });
    registerSalesTools(server); // read-only sales tools over Neon
    registerOrderTools(server); // paged list, summaries and create_order
    registerAdminTools(server); // admin-only tools, checked against the caller's role
    registerCompanyTools(server); // the company's settings and members (step 7)
    registerPolicyTools(server); // search by meaning: policies and products (step 8)
    registerWidgets(server); // the ui:// screens for list_orders, get_sales_summary and open_order_form (step 9)
    registerPlaybookTools(server); // each company's playbook: read, and change (admins only) (step 10)
    registerSkills(server); // Skills over MCP: the shared review skill + the caller's own company-playbook (step 10)
    registerDraftTools(server); // draft orders in the caller's own UserState Durable Object (step 11)
    registerImportTools(server); // bulk order imports through the order-imports queue (step 12)
    registerReportTools(server); // year-end reports as a durable Workflow run, with approval (step 13)
    registerReportTasks(server); // the same Workflow as standard MCP tasks: generate_sales_report, tasks/get, tasks/update, tasks/cancel (step 14)
    registerEventProtocol(server); // MCP events: events/list, events/poll, events/subscribe (webhooks), and the list_recent_events fallback (step 15)
    return server;
  },
  { route: "/mcp" },
);
