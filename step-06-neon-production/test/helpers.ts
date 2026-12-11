import { env, exports } from "cloudflare:workers";
import { Client } from "pg";
import { copyDemoData } from "../scripts/seed";
import { getAuth, MCP_RESOURCE } from "../src/auth";
import { close, connect, type Db } from "../src/tenant";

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
    body: { payload: { iss: `${env.BETTER_AUTH_URL}/api/auth`, sub: userId, org_id: orgId, aud: audience, azp: "test-client", scope: "sales" } },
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

// ---------------------------------------------------------------------------
// Database helpers. Tools only ever use forTenant (stockroom_app, company set).
// Tests also need two other doors, named so nobody mistakes them for it.
// ---------------------------------------------------------------------------

/** The OWNER role of the test branch (BYPASSRLS on Neon): sets up and inspects data. */
export async function asOwner<T>(run: (db: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.OWNER_DATABASE_URL });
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
export const ownerOne = async (sql: string, params: unknown[] = []): Promise<any> =>
  (await asOwner((db) => db.query(sql, params))).rows[0];

/** The connector role with NO company set: what a query outside forTenant gets. */
export async function withoutTenant<T>(run: (db: Db) => Promise<T>): Promise<T> {
  const client = await connect();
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
