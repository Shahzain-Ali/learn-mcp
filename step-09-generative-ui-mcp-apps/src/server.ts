import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { registerAdminTools } from "./admin-tools";
import { registerCompanyTools } from "./company-tools";
import { registerOrderTools } from "./order-tools";
import { registerPolicyTools } from "./policy-tools";
import { registerSalesTools } from "./sales-tools";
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
    const server = new McpServer({ name: "learn-mcp-step-09", version: "1.0.0" });
    registerSalesTools(server); // read-only sales tools over Neon
    registerOrderTools(server); // paged list, summaries and create_order
    registerAdminTools(server); // admin-only tools, checked against the caller's role
    registerCompanyTools(server); // the company's settings and members (step 7)
    registerPolicyTools(server); // search by meaning: policies and products (step 8)
    registerWidgets(server); // the ui:// screens for list_orders, get_sales_summary and open_order_form (step 9)
    return server;
  },
  { route: "/mcp" },
);
