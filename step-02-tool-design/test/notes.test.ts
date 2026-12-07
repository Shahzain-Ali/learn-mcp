import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Every helper call is a separate HTTP request to /mcp, like a real client.
// If a tool kept notes in the Worker's memory instead of KV, these tests
// would still pass only by luck; reading back through a fresh request and a
// fresh McpServer is what the stateless design must survive.
let nextId = 1;
async function rpc(method: string, params: Record<string, unknown>, name?: string) {
  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Host: "localhost",
      // 2026-07-28 spec: no handshake, so every request names its protocol
      // version and method in headers and in params._meta.
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": method,
      ...(name ? { "Mcp-Name": name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method,
      params: {
        ...params,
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

const callTool = async (name: string, args: Record<string, unknown>) =>
  (await rpc("tools/call", { name, arguments: args }, name)).body.result;

const MISSING_ID = "00000000-0000-4000-8000-000000000000";

describe("notes tools", () => {
  it("create -> get -> list -> delete, each in its own request", async () => {
    const created = await callTool("create_note", {
      title: "Call Ali at Karachi Foods",
      body: "Wants a price list on Friday.",
    });
    expect(created.isError).toBeFalsy();
    const id = created.structuredContent.id;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);

    const got = await callTool("get_note", { id });
    expect(got.structuredContent).toMatchObject({ id, title: "Call Ali at Karachi Foods", body: "Wants a price list on Friday." });

    const listed = await callTool("list_notes", {});
    expect(listed.structuredContent.notes).toContainEqual(expect.objectContaining({ id, title: "Call Ali at Karachi Foods" }));

    const deleted = await callTool("delete_note", { id });
    expect(deleted.structuredContent).toEqual({ id, deleted: true });

    const gone = await callTool("get_note", { id });
    expect(gone.isError).toBe(true);
    expect(gone.content[0].text).toContain("Call list_notes");
  });

  it("deleting an unknown id is a recoverable error, not a silent success", async () => {
    const result = await callTool("delete_note", { id: MISSING_ID });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("nothing was deleted");
  });

  it("refuses invalid input with a message that says how to fix it", async () => {
    const emptyTitle = await callTool("create_note", { title: "   ", body: "x" });
    expect(emptyTitle.isError).toBe(true);
    expect(emptyTitle.content[0].text).toContain("title is required");

    const longTitle = await callTool("create_note", { title: "x".repeat(121), body: "x" });
    expect(longTitle.isError).toBe(true);
    expect(longTitle.content[0].text).toContain("120 characters or fewer");

    const badId = await callTool("get_note", { id: "note-1" });
    expect(badId.isError).toBe(true);
    expect(badId.content[0].text).toContain("list_notes");

    // Real KV may reject an unknown cursor (isError) and local KV returns an
    // empty page; either way the model is told to start again without cursor.
    const badCursor = await callTool("list_notes", { cursor: "not-a-real-cursor" });
    expect(badCursor.content[0].text).toContain("without cursor");
    expect(badCursor.content[0].text).not.toContain("no notes yet");
  });

  it("pages through notes with limit and nextCursor", async () => {
    for (let i = 0; i < 3; i++) await callTool("create_note", { title: `Page note ${i}`, body: "x" });
    const first = await callTool("list_notes", { limit: 2 });
    expect(first.structuredContent.notes).toHaveLength(2);
    expect(first.structuredContent.nextCursor).toEqual(expect.any(String));

    const second = await callTool("list_notes", { limit: 50, cursor: first.structuredContent.nextCursor });
    const ids = [...first.structuredContent.notes, ...second.structuredContent.notes].map((n: { id: string }) => n.id);
    expect(new Set(ids).size).toBe(ids.length); // no note shows up twice
    // The last page leaves nextCursor out (not null), which every client can read.
    expect(second.structuredContent).not.toHaveProperty("nextCursor");
  });

  it("advertises the right annotations so hosts can ask before destructive calls", async () => {
    const { body } = await rpc("tools/list", {});
    const tools = Object.fromEntries(
      body.result.tools.map((t: { name: string; annotations: Record<string, boolean> }) => [t.name, t.annotations]),
    );
    expect(Object.keys(tools).sort()).toEqual(["create_note", "delete_note", "get_note", "list_notes"]);
    expect(tools.list_notes.readOnlyHint).toBe(true);
    expect(tools.get_note.readOnlyHint).toBe(true);
    expect(tools.create_note.readOnlyHint).toBe(false);
    expect(tools.create_note.destructiveHint).toBe(false);
    expect(tools.delete_note.destructiveHint).toBe(true);
  });
});
