import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { registerTools } from "./tools";

// Created ONCE, when the Worker starts. The handler holds no request data:
// it only knows how to turn each HTTP request into a call to the factory below.
const handler = createMcpHandler(
  () => {
    // The factory runs on EVERY request and builds a fresh McpServer for it.
    // Nothing here is shared between requests, so any copy of the Worker can
    // answer any request (the 2026-07-28 spec has no sessions).
    const server = new McpServer({ name: "learn-mcp-step-01", version: "1.0.0" });
    registerTools(server);
    return server;
  },
  { route: "/mcp" },
);

export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
