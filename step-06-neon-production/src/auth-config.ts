import { betterAuth, type BetterAuthOptions } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "./cimd-fetch";

// ---------------------------------------------------------------------------
// Better Auth is our OAuth authorization server. It runs inside this Worker
// and keeps users, sessions, companies and OAuth clients in D1 (AUTH_DB).
//
// This file only BUILDS the config, with no Worker imports, so Better Auth's
// CLI (`npx auth generate`, see auth.cli.ts) can read the same plugin list to
// generate the D1 schema. auth.ts creates the real instance from env.
// ---------------------------------------------------------------------------

export type AuthSettings = {
  // The public origin of this Worker, e.g. https://learn-mcp-step-06.<you>.workers.dev
  // (http://localhost:8787 in .dev.vars for local dev).
  baseURL: string;
  // Signs session cookies and the OAuth query. A secret: .dev.vars locally,
  // `wrangler secret put BETTER_AUTH_SECRET` in production.
  secret: string;
  // The database: the D1 binding in the Worker (Better Auth recognises it and
  // talks to it directly), an in-memory SQLite for the schema CLI.
  database: BetterAuthOptions["database"];
};

// The MCP endpoint is the "protected resource". Every access token is minted
// for exactly this URL (its audience), so a token for another server is refused.
export const mcpResourceFor = (baseURL: string) => `${baseURL}/mcp`;

// The two roles a person can have inside their company.
export const ROLES = ["member", "admin"] as const;
export type Role = (typeof ROLES)[number];

export function createAuth({ baseURL, secret, database }: AuthSettings) {
  // The oldest company the user is a member of, or null.
  // Read through Better Auth's own database adapter, so it works on any database.
  const firstCompanyOf = async (userId: string): Promise<string | null> => {
    const { adapter } = await auth.$context;
    const [row] = await adapter.findMany<{ organizationId: string }>({
      model: "member",
      where: [{ field: "userId", value: userId }],
      sortBy: { field: "createdAt", direction: "asc" },
      limit: 1,
    });
    return row?.organizationId ?? null;
  };

  const auth = betterAuth({
    baseURL,
    secret,
    database,
    // People sign in with email + password on our own /login page.
    // Bootcamp only: no email service, so no verification email.
    emailAndPassword: { enabled: true, requireEmailVerification: false, minPasswordLength: 10 },

    plugins: [
      // Signs access tokens as JWTs and publishes the public keys (JWKS), so
      // /mcp can check a token without a database lookup.
      jwt(),

      // Companies (tenants), members and roles. The person who creates a
      // company is its "admin" (the plugin's default would be "owner").
      organization({ creatorRole: "admin" }),

      // The OAuth 2.1 server for MCP: /oauth2/authorize, /oauth2/token, the
      // discovery metadata, and token audience bound to MCP_RESOURCE.
      mcp({
        resource: mcpResourceFor(baseURL),
        // Where the user signs in, and where they allow the app to connect.
        loginPage: "/login",
        consentPage: "/consent",
        // Our only scope beyond OAuth's own. Per-tool rights come from the
        // role in D1, not from scopes, so a demotion works on the next call.
        scopes: ["openid", "profile", "email", "offline_access", "sales"],
        // Fallback only: clients that can't use Client ID Metadata Documents may
        // still register themselves (Dynamic Client Registration). The 2026-07-28
        // spec deprecates it but still allows it.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,

        // Which company this connection is for. Better Auth stores the user's
        // consent per company ("reference"), and we copy it into the token below.
        postLogin: {
          page: "/login",
          // In this step everyone belongs to exactly one company (their personal
          // one), so there is nothing to choose. A company picker comes later.
          shouldRedirect: () => false,
          consentReferenceId: async ({ user, session }) => {
            const orgId = (session as { activeOrganizationId?: string | null }).activeOrganizationId ?? (await firstCompanyOf(user.id));
            // Fail closed: no company, no token.
            if (!orgId) throw new Error("This account does not belong to a company.");
            return orgId;
          },
        },
        // The company chosen at sign-in goes into the token as org_id. The token
        // is signed, so a tool call can't change it. The role is NOT put in the
        // token: it is looked up in D1 on every request (see identity.ts).
        customAccessTokenClaims: ({ referenceId }) => (referenceId ? { org_id: referenceId } : {}),
      }),

      // Client ID Metadata Documents: the client's id is an https URL of a JSON
      // file describing it (ChatGPT uses https://chatgpt.com/oauth/client.json).
      // The profile pins the draft the 2026-07-28 MCP spec uses.
      cimd({ fetchClientMetadataResource, metadataProfile: "mcp-2026-07-28" }),
    ],

    databaseHooks: {
      user: {
        create: {
          // First sign-up: give the person their own company, with them as admin.
          after: async (user) => {
            await auth.api.createOrganization({
              body: {
                name: `${user.name || user.email}'s company`,
                // Unique and not guessable from the email.
                slug: `co-${crypto.randomUUID()}`,
                userId: user.id,
              },
            });
          },
        },
      },
      session: {
        create: {
          // Every new session starts in the user's company, so the OAuth flow
          // above knows which company to put in the token.
          before: async (session) => ({
            data: { ...session, activeOrganizationId: await firstCompanyOf(session.userId) },
          }),
        },
      },
    },
  });
  return auth;
}
