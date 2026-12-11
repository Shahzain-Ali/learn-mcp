import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { registerAdminTools } from "./admin-tools";
import { registerPrompts } from "./prompts";
import { registerResources } from "./resources";
import { registerTools } from "./tools";

// Created ONCE, when the Worker starts. The handler holds no request data:
// it only knows how to turn each HTTP request into a call to the factory below.
// It lives here rather than in index.ts so tests can import it.
//
// handler.notify publishes list-changed notifications to the clients holding a
// subscriptions/listen stream open on THIS copy of the Worker (an in-memory
// event bus), so a client connected to another copy won't hear them. That is
// fine here: the notification is only a hint to re-list, and every list and
// read still comes fresh from KV.
export const handler = createMcpHandler(
  () => {
    // The factory runs on EVERY request and builds a fresh McpServer for it.
    // index.ts only calls the handler after the token is checked, and the
    // caller's identity rides along with the request (see identity.ts).
    // Nothing here is shared between requests, so any copy of the Worker can
    // answer any request (the 2026-07-28 spec has no sessions).
    const server = new McpServer({ name: "learn-mcp-step-04", version: "1.0.0" });
    // The three MCP primitives, each controlled by a different party:
    registerTools(server, handler.notify); // tools: the model decides when to call them
    registerAdminTools(server); // admin-only tools, checked against the caller's role
    registerResources(server); // resources: the user or app decides what to attach
    registerPrompts(server); // prompts: the user picks one to start a task
    return server;
  },
  { route: "/mcp" },
);
