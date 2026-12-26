import { env, exports } from "cloudflare:workers";
import { Client } from "pg";
import { copyDemoData } from "../scripts/seed";
import { getAuth, MCP_RESOURCE } from "../src/auth";
import { close, connect, type Db } from "../src/tenant";
import type { DatabaseName } from "../src/tenant-context";

// ---------------------------------------------------------------------------
// Test helpers. Every MCP call is its own HTTP request to /mcp with a bearer
// token, exactly like Claude or ChatGPT after sign-in, so each test also goes
// through the real token check in index.ts (requireMcpAuth + tenant-context.ts).
// ---------------------------------------------------------------------------

/** A signed-up user, their company, a token for it, and which database the company's rows live in. */
export type TestUser = { userId: string; orgId: string; token: string; database: DatabaseName };

let userCount = 0;

/** Signs up a new user (which creates their own company, with them as admin) and returns a token for them. */
export async function newUser(label = "user"): Promise<TestUser> {
  const email = `${label}-${++userCount}-${crypto.randomUUID().slice(0, 8)}@example.test`;
  const { user } = await getAuth().api.signUpEmail({ body: { name: label, email, password: "correct-horse-battery" } });
  const orgId = await companyOf(user.id);
  // Every new company starts on the shared tier (no row in the tenants table).
  return { userId: user.id, orgId, token: await tokenFor(user.id, orgId), database: "shared" };
}

/**
 * An access token shaped like the ones our OAuth server issues: signed with its
 * own keys (the jwt plugin), audience = /mcp, and the company in org_id. Tests
 * use this instead of clicking through the sign-in pages.
 */
export async function tokenFor(userId: string, orgId: string, audience = MCP_RESOURCE, scope = "sales sales:write sales:admin"): Promise<string> {
  const { token } = await getAuth().api.signJWT({
    // iss is the auth server's own URL, as in a real token (the verifier checks it).
    body: { payload: { iss: `${env.BETTER_AUTH_URL}/api/auth`, sub: userId, org_id: orgId, aud: audience, azp: "test-client", scope } },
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
/**
 * clientCapabilities: what this request says the client supports (2026-07-28:
 * per request, no handshake). Step 14 passes TASKS_CLIENT to act as a client
 * with the MCP Tasks extension.
 */
export function mcpRequest(method: string, params: Record<string, unknown>, name?: string, token = currentToken, clientCapabilities: Record<string, unknown> = {}): Promise<Response> {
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
          "io.modelcontextprotocol/clientCapabilities": clientCapabilities,
        },
      },
    }),
  });
}

// `any` because JSON-RPC results are loosely shaped and each test reads only the fields it checks.
export async function rpc(method: string, params: Record<string, unknown>, name?: string, token?: string, clientCapabilities?: Record<string, unknown>): Promise<any> {
  const text = await (await mcpRequest(method, params, name, token ?? currentToken, clientCapabilities)).text();
  // The server may answer as plain JSON or as one Server-Sent Event.
  const json = text.startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:")) ?? "").slice(5);
  const reply = JSON.parse(json);
  // Simulate an approving user in the existing workflow tests. Security tests use mcpRequest directly.
  const challenge = reply.result?._meta?.confirmationToken;
  if (method === "tools/call" && name && challenge && !(params.arguments as Record<string, unknown>)?.confirmation) {
    return rpc(method, { ...params, arguments: { ...(params.arguments as object), confirmation: { token: challenge, answer: name.toUpperCase() } } }, name, token, clientCapabilities);
  }
  return reply;
}

// `any` for the same reason as rpc().
export const callTool = async (name: string, args: Record<string, unknown>, token?: string): Promise<any> =>
  (await rpc("tools/call", { name, arguments: args }, name, token)).result;

// ---------------------------------------------------------------------------
// Database helpers. Tools only ever use forTenant (stockroom_app, company set).
// Tests also need two other doors, named so nobody mistakes them for it.
// ---------------------------------------------------------------------------

/** The OWNER role of the test branch (BYPASSRLS on Neon): sets up and inspects data, in the shared database or the enterprise one. */
export async function asOwner<T>(run: (db: Client) => Promise<T>, database: DatabaseName = "shared"): Promise<T> {
  const url = database === "enterprise" ? env.OWNER_ENTERPRISE_DATABASE_URL : env.OWNER_DATABASE_URL;
  const client = new Client({ connectionString: url });
  client.on("error", () => undefined);
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

/** First row of a query run as the owner. */
// `any` for the same reason as rpc(): each test reads only the fields it checks.
export const ownerOne = async (sql: string, params: unknown[] = [], database: DatabaseName = "shared"): Promise<any> =>
  (await asOwner((db) => db.query(sql, params), database)).rows[0];

/** The connector role with NO company set: what a query outside forTenant gets. */
export async function withoutTenant<T>(run: (db: Db) => Promise<T>, database: DatabaseName = "shared"): Promise<T> {
  const client = await connect(database);
  try {
    return await run(client);
  } finally {
    await close(client);
  }
}

/** A new user whose company has a copy of the demo sales. */
export async function userWithSales(label: string): Promise<TestUser> {
  const user = await newUser(label);
  await asOwner((db) => copyDemoData(db, user.orgId));
  return user;
}

/** True when a tool call failed, either as a protocol error or a tool error. */
// `any`: a JSON-RPC response, as rpc() returns it.
export const failed = (response: any): boolean => Boolean(response.error || response.result?.isError);

/** The text a failed tool call shows the model. */
export const failureText = (response: any): string => response.error?.message ?? response.result?.content?.[0]?.text ?? "";
