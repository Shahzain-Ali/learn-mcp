import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Sends one JSON-RPC tools/call to the Worker's /mcp endpoint and returns the parsed reply.
async function callTool(name: string, args: Record<string, unknown>, id: number) {
  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Host: "localhost",
      // 2026-07-28 spec: no handshake, so every request names its protocol
      // version, method and tool in headers and in params._meta.
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/call",
      "Mcp-Name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const text = await response.text();
  // The server may answer as plain JSON or as one Server-Sent Event.
  const json = text.startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:")) ?? "").slice(5);
  return { status: response.status, body: JSON.parse(json) };
}

describe("stateless /mcp server", () => {
  it("answers 20 concurrent greet calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `User${i}`);
    const replies = await Promise.all(names.map((name, i) => callTool("greet", { name }, i + 1)));
    replies.forEach((reply, i) => {
      expect(reply.status).toBe(200);
      expect(reply.body.id).toBe(i + 1);
      expect(reply.body.result.structuredContent.greeting).toContain(`Hello, ${names[i]}!`);
      // No other request's name leaked into this reply.
      for (const other of names) {
        if (other !== names[i]) expect(reply.body.result.content[0].text).not.toContain(`${other}!`);
      }
    });
  });

  it("get_time returns a recoverable error for an invalid timezone", async () => {
    const reply = await callTool("get_time", { timezone: "Mars/Olympus" }, 99);
    expect(reply.body.result.isError).toBe(true);
    expect(reply.body.result.content[0].text).toContain("not a valid IANA timezone");
  });

  it("get_time works for a valid timezone", async () => {
    const reply = await callTool("get_time", { timezone: "Asia/Karachi" }, 100);
    expect(reply.body.result.isError).toBeFalsy();
    expect(reply.body.result.structuredContent.timezone).toBe("Asia/Karachi");
  });
});
