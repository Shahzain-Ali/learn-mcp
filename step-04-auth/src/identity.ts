import { env } from "cloudflare:workers";
import { getMcpAuthContext } from "agents/mcp/server";
import { ROLES, type Role } from "./auth-config";

// Who is calling: the three facts every tool may trust.
export type Identity = { userId: string; orgId: string; role: Role };

/**
 * Turns a VERIFIED access token into an Identity, or null to refuse the call.
 *
 * - userId comes from the token's `sub` and orgId from its `org_id` claim.
 *   The token is signed by our auth server, so neither can be changed by the
 *   client or by a tool argument.
 * - The role is looked up in D1 on EVERY request, never read from the token,
 *   so removing someone from their company, or demoting them, takes effect on
 *   their very next call even though their token is still valid.
 */
export async function identityFromClaims(claims: { sub?: unknown; org_id?: unknown }): Promise<Identity | null> {
  const userId = claims.sub;
  const orgId = claims.org_id;
  if (typeof userId !== "string" || typeof orgId !== "string") return null;

  const row = await env.AUTH_DB.prepare(`SELECT role FROM member WHERE userId = ? AND organizationId = ?`)
    .bind(userId, orgId)
    .first<{ role: string }>();
  // Not (or no longer) a member of that company: refuse.
  if (!row) return null;
  // Fail closed on a role we don't know.
  const role = ROLES.find((r) => r === row.role);
  return role ? { userId, orgId, role } : null;
}

/**
 * The caller of the current MCP request. index.ts puts the Identity into the
 * request's auth context after checking the token; tools read it here.
 * Throws if it's missing, which can only happen if /mcp was wired without
 * auth: better a loud failure than a tool running with no owner.
 */
export function currentIdentity(): Identity {
  const props = getMcpAuthContext()?.props as Partial<Identity> | undefined;
  if (!props?.userId || !props.orgId || !props.role) {
    throw new Error("No signed-in identity on this request. /mcp must be behind requireMcpAuth.");
  }
  return { userId: props.userId, orgId: props.orgId, role: props.role };
}
