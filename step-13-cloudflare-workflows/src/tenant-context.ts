import { env } from "cloudflare:workers";
import { getMcpAuthContext } from "agents/mcp/server";
import { ROLES, type Role } from "./auth-config";

// ---------------------------------------------------------------------------
// THE TENANT CONTEXT (step 7): who is calling, for which company, with which
// role, and which isolation tier that company is on. Resolved ONCE per request
// in index.ts, from the verified token plus one D1 lookup, then read by every
// tool through currentTenant(). No tool, resource or prompt takes a company or
// user id as input, so the model can't point a call at another company.
// ---------------------------------------------------------------------------

export const TIERS = ["shared", "dedicated"] as const;
export type Tier = (typeof TIERS)[number];

/** Business databases the Worker can reach, by name. src/tenant.ts maps each to its Hyperdrive binding. */
export const DATABASES = ["shared", "enterprise"] as const;
export type DatabaseName = (typeof DATABASES)[number];

export type TenantContext = {
  orgId: string;
  userId: string;
  role: Role;
  tier: Tier;
  /** Which business database this company's rows live in. Only the tenant router reads it. */
  database: DatabaseName;
  /** One id per MCP request, carried into logs and (later) background work. */
  requestId: string;
};

/**
 * Turns a VERIFIED access token into a TenantContext, or null to refuse the call.
 *
 * - userId comes from the token's `sub`, the company from its `org_id` claim.
 *   Our auth server signed the token, so neither can be changed by the client.
 *   A token speaks for ONE company for its whole life; to work in another
 *   company the user reconnects and picks it at sign-in.
 * - Membership, role and tier are read from D1 on EVERY request, never from the
 *   token: a removed member is refused, and a demoted admin is a member, on
 *   their very next call, even though their token is still valid.
 */
export async function resolveTenant(claims: { sub?: unknown; org_id?: unknown }, requestId: string): Promise<TenantContext | null> {
  const userId = claims.sub;
  const orgId = claims.org_id;
  if (typeof userId !== "string" || typeof orgId !== "string" || !userId || !orgId) return null;

  // One query: membership + role (Better Auth's member table) and tier (our tenants table).
  // No tenants row means the shared tier, the default for every new company.
  const row = await env.AUTH_DB.prepare(
    `SELECT m.role AS role, coalesce(t.tier, 'shared') AS tier, coalesce(t.database, 'shared') AS database
       FROM member m LEFT JOIN tenants t ON t.org_id = m.organizationId
      WHERE m.userId = ? AND m.organizationId = ?`,
  )
    .bind(userId, orgId)
    .first<{ role: string; tier: string; database: string }>();
  // Not (or no longer) a member of that company: refuse.
  if (!row) return null;
  // Fail closed on any value we don't know.
  const role = ROLES.find((r) => r === row.role);
  const tier = TIERS.find((t) => t === row.tier);
  const database = DATABASES.find((d) => d === row.database);
  if (!role || !tier || !database) return null;
  return { orgId, userId, role, tier, database, requestId };
}

/**
 * The tenant context of the current MCP request. index.ts puts it into the
 * request's auth context after checking the token; tools read it here. Throws
 * if it's missing, which only happens if /mcp was wired without auth: better a
 * loud failure than a tool running for no company.
 */
export function currentTenant(): TenantContext {
  const props = getMcpAuthContext()?.props as Partial<TenantContext> | undefined;
  if (!props?.orgId || !props.userId || !props.role || !props.tier || !props.database || !props.requestId) {
    throw new Error("No tenant context on this request. /mcp must be behind requireMcpAuth.");
  }
  return { orgId: props.orgId, userId: props.userId, role: props.role, tier: props.tier, database: props.database, requestId: props.requestId };
}

// ---------------------------------------------------------------------------
// TENANT-SCOPED NAMES. Everything the server stores or sends outside Postgres
// (KV keys, Durable Object names, queue messages, Workflow params, tasks,
// events) carries the company, built only by these helpers, so two companies
// can never share an entry. Later steps reuse them.
// ---------------------------------------------------------------------------

/** One part of a name: no ":" (the separator) and nothing empty, so parts can't run together. */
function part(value: string, what: string): string {
  if (!value || value.includes(":")) throw new Error(`${what} must be non-empty and contain no ":".`);
  return value;
}

/** A KV key for this company: org:<orgId>:<part>:<part>... e.g. tenantKey(ctx, "settings") -> "org:abc:settings". */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("tenantKey needs at least one part after the company.");
  return ["org", part(ctx.orgId, "orgId"), ...parts.map((p) => part(p, "Each key part"))].join(":");
}

/**
 * A Durable Object name. Per user (default): org:<orgId>:user:<userId>.
 * Company-wide state: tenantObjectName(ctx, "company") -> org:<orgId>.
 */
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">, scope: "user" | "company" = "user"): string {
  const company = `org:${part(ctx.orgId, "orgId")}`;
  return scope === "company" ? company : `${company}:user:${part(ctx.userId, "userId")}`;
}

/**
 * What every queue message, Workflow run, task and event carries, so the
 * handler knows which company and person it acts for. The handler must
 * re-check that the user is still a member (with the right role) before it
 * touches data: the work may run long after this request.
 */
export type TenantEnvelope = { orgId: string; userId: string; requestId: string };

export function tenantEnvelope(ctx: TenantContext): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
}

/**
 * AUTHORITY AT RUN TIME: a person's role in a company RIGHT NOW (null = not a
 * member any more) and which business database the company uses. Background
 * work (queue messages, Workflow steps) calls this right before each
 * consequential action, because it may run long after the request that
 * started it and the person may have been removed or demoted since. It never
 * trusts a role carried in a message or captured when the work began.
 */
export async function rightNow(orgId: string, userId: string): Promise<{ role: string | null; database: DatabaseName | undefined }> {
  const row = await env.AUTH_DB.prepare(
    `SELECT coalesce((SELECT t.database FROM tenants t WHERE t.org_id = ?1), 'shared') AS database,
            (SELECT m.role FROM member m WHERE m.organizationId = ?1 AND m.userId = ?2) AS role`,
  )
    .bind(orgId, userId)
    .first<{ database: string; role: string | null }>();
  // Fail closed on a database name the router doesn't know.
  return { role: row?.role ?? null, database: DATABASES.find((d) => d === row?.database) };
}
