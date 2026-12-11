import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { callTool, mcpRequest, newUser, setRole, tokenFor } from "./helpers";

// ---------------------------------------------------------------------------
// Who may call /mcp, and what each caller can reach. These are the step's
// security promises, so each one has a test.
// ---------------------------------------------------------------------------

describe("signing in", () => {
  it("answers /mcp without a token with 401 and where to sign in", async () => {
    const response = await mcpRequest("tools/list", {}, undefined, "");
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain(
      'resource_metadata="http://localhost/.well-known/oauth-protected-resource/mcp"',
    );
  });

  it("publishes the discovery documents a client follows after the 401", async () => {
    const resource = await (await exports.default.fetch("http://localhost/.well-known/oauth-protected-resource/mcp")).json<{
      resource: string;
      authorization_servers: string[];
    }>();
    expect(resource.resource).toBe("http://localhost/mcp");
    expect(resource.authorization_servers).toEqual(["http://localhost/api/auth"]);

    const server = await (await exports.default.fetch("http://localhost/.well-known/oauth-authorization-server/api/auth")).json<
      Record<string, unknown>
    >();
    // Clients use a Client ID Metadata Document when this is true; registration stays as a fallback.
    expect(server.client_id_metadata_document_supported).toBe(true);
    expect(server.registration_endpoint).toBe("http://localhost/api/auth/oauth2/register");
    expect(server.code_challenge_methods_supported).toEqual(["S256"]);
  });

  it("refuses a tampered token and a token minted for another server", async () => {
    const alice = await newUser("alice");
    const tampered = `${alice.token.slice(0, -2)}xx`;
    expect((await mcpRequest("tools/list", {}, undefined, tampered)).status).toBe(401);

    const otherAudience = await tokenFor(alice.userId, alice.orgId, "https://some-other-server.example/mcp");
    expect((await mcpRequest("tools/list", {}, undefined, otherAudience)).status).toBe(401);
  });

  it("gives every new user their own company, with them as admin", async () => {
    const alice = await newUser("alice");
    const bob = await newUser("bob");
    expect(alice.orgId).not.toBe(bob.orgId);
    const row = await env.AUTH_DB.prepare(`SELECT role FROM member WHERE userId = ?`).bind(alice.userId).first<{ role: string }>();
    expect(row?.role).toBe("admin");
  });
});

describe("tenant isolation", () => {
  it("never lets one user see, read or delete another user's note", async () => {
    const alice = await newUser("alice");
    const bob = await newUser("bob");
    const note = await callTool("create_note", { title: "Alice's price list", body: "Secret discount: 12%." }, alice.token);
    const id = note.structuredContent.id;

    const read = await callTool("get_note", { id }, bob.token);;
    expect(read.isError).toBe(true);
    expect(JSON.stringify(read)).not.toContain("Secret discount");

    const deleted = await callTool("delete_note", { id }, bob.token);
    expect(deleted.isError).toBe(true);

    const listed = await callTool("list_notes", { limit: 50 }, bob.token);
    expect(listed.structuredContent.notes.map((n: { id: string }) => n.id)).not.toContain(id);

    // Alice's note is untouched.
    expect((await callTool("get_note", { id }, alice.token)).structuredContent.body).toBe("Secret discount: 12%.");
  });

  it("keeps two users in the SAME company apart too", async () => {
    const admin = await newUser("admin");
    const colleague = await newUser("colleague");
    // Move the colleague into the admin's company as a member.
    await env.AUTH_DB.prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`)
      .bind(crypto.randomUUID(), admin.orgId, colleague.userId, new Date().toISOString())
      .run();
    const colleagueToken = await tokenFor(colleague.userId, admin.orgId);

    const note = await callTool("create_note", { title: "Admin only", body: "Payroll draft." }, admin.token);
    const read = await callTool("get_note", { id: note.structuredContent.id }, colleagueToken);
    expect(read.isError).toBe(true);
  });

  it("stores notes under org:<orgId>:user:<userId>:note:<id>", async () => {
    const alice = await newUser("alice");
    const note = await callTool("create_note", { title: "Key check", body: "x" }, alice.token);
    const key = `org:${alice.orgId}:user:${alice.userId}:note:${note.structuredContent.id}`;
    expect(await env.NOTES.get(key)).not.toBeNull();
  });

  it("refuses a token for a company the user does not belong to", async () => {
    const alice = await newUser("alice");
    const bob = await newUser("bob");
    // A validly signed token claiming Bob's company for Alice: membership check says no.
    const forged = await tokenFor(alice.userId, bob.orgId);
    expect((await mcpRequest("tools/list", {}, undefined, forged)).status).toBe(403);
  });

  it("locks out a removed member on their next call, even with a valid token", async () => {
    const alice = await newUser("alice");
    expect((await mcpRequest("tools/list", {}, undefined, alice.token)).status).toBe(200);
    await env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ?`).bind(alice.userId).run();
    expect((await mcpRequest("tools/list", {}, undefined, alice.token)).status).toBe(403);
  });
});

describe("roles", () => {
  it("lets an admin list their own company's members, and nobody else's", async () => {
    const alice = await newUser("alice");
    await newUser("bob"); // another company
    const result = await callTool("list_company_members", {}, alice.token);
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.members).toHaveLength(1);
    expect(result.structuredContent.members[0]).toMatchObject({ name: "alice", role: "admin" });
  });

  it("refuses list_company_members for a member with a 403-style error", async () => {
    const alice = await newUser("alice");
    await setRole(alice.userId, alice.orgId, "member");
    const result = await callTool("list_company_members", {}, alice.token);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("403 Forbidden");
    expect(result.structuredContent).toBeUndefined();
  });

  it("applies a role change on the next call, without a new token", async () => {
    const alice = await newUser("alice");
    await setRole(alice.userId, alice.orgId, "member");
    expect((await callTool("list_company_members", {}, alice.token)).isError).toBe(true);
    await setRole(alice.userId, alice.orgId, "admin");
    expect((await callTool("list_company_members", {}, alice.token)).isError).toBeFalsy();
  });
});
