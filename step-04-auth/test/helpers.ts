import { env, exports } from "cloudflare:workers";
import { getAuth, MCP_RESOURCE } from "../src/auth";

// ---------------------------------------------------------------------------
// Test helpers. Every MCP call is its own HTTP request to /mcp with a bearer
// token, exactly like Claude or ChatGPT after sign-in, so each test also goes
// through the real token check in index.ts (requireMcpAuth + identity.ts).
// ---------------------------------------------------------------------------

export type TestUser = { userId: string; orgId: string; token: string };

let userCount = 0;

/** Signs up a new user (which creates their own company, with them as admin) and returns a token for them. */
export async function newUser(label = "user"): Promise<TestUser> {
  const email = `${label}-${++userCount}-${crypto.randomUUID().slice(0, 8)}@example.test`;
  const { user } = await getAuth().api.signUpEmail({ body: { name: label, email, password: "correct-horse-battery" } });
  const orgId = await companyOf(user.id);
  return { userId: user.id, orgId, token: await tokenFor(user.id, orgId) };
}

/**
 * An access token shaped like the ones our OAuth server issues: signed with its
 * own keys (the jwt plugin), audience = /mcp, and the company in org_id. Tests
 * use this instead of clicking through the sign-in pages.
 */
export async function tokenFor(userId: string, orgId: string, audience = MCP_RESOURCE): Promise<string> {
  const { token } = await getAuth().api.signJWT({
    // iss is the auth server's own URL, as in a real token (the verifier checks it).
    body: { payload: { iss: `${env.BETTER_AUTH_URL}/api/auth`, sub: userId, org_id: orgId, aud: audience, azp: "test-client", scope: "notes" } },
  });
  return token;
}

export async function companyOf(userId: string): Promise<string> {
  const row = await env.AUTH_DB.prepare(`SELECT organizationId FROM member WHERE userId = ?`).bind(userId).first<{ organizationId: string }>();
  if (!row) throw new Error(`user ${userId} has no company`);
  return row.organizationId;
}

/** Changes a user's role in a company straight in D1, as an admin screen would. */
export async function setRole(userId: string, orgId: string, role: "admin" | "member"): Promise<void> {
  await env.AUTH_DB.prepare(`UPDATE member SET role = ? WHERE userId = ? AND organizationId = ?`).bind(role, userId, orgId).run();
}

// The token used by rpc() and callTool() below. Each test file picks its user.
let currentToken: string | undefined;
export function actAs(user: TestUser): void {
  currentToken = user.token;
}

let nextId = 1;
export function mcpRequest(method: string, params: Record<string, unknown>, name?: string, token = currentToken): Promise<Response> {
  return exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Host: "localhost",
      // 2026-07-28 spec: no handshake, so every request names its protocol
      // version and method in headers and in params._meta.
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": method,
      // The spec puts the tool or prompt name, or the resource URI, here.
      ...(name ? { "Mcp-Name": name } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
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
}

// `any` because JSON-RPC results are loosely shaped and each test reads only the fields it checks.
export async function rpc(method: string, params: Record<string, unknown>, name?: string, token?: string): Promise<any> {
  const text = await (await mcpRequest(method, params, name, token ?? currentToken)).text();
  // The server may answer as plain JSON or as one Server-Sent Event.
  const json = text.startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:")) ?? "").slice(5);
  return JSON.parse(json);
}

// `any` for the same reason as rpc().
export const callTool = async (name: string, args: Record<string, unknown>, token?: string): Promise<any> =>
  (await rpc("tools/call", { name, arguments: args }, name, token)).result;
