import { requireMcpAuth } from "@better-auth/mcp";
import { getAuth, MCP_RESOURCE } from "./auth";
import { resolveTenant } from "./tenant-context";
import { servePage } from "./pages";
import { handler } from "./server";
import { handleDeadLetters, handleImportBatch } from "./import-consumer";
import { IMPORT_DLQ, IMPORT_QUEUE } from "./import-queue";
import { EVENT_DLQ, EVENT_QUEUE, handleEventBatch, handleEventDeadLetters, sweepOutbox } from "./event-publisher";

// Step 11: the Durable Object class must be exported from the Worker's main
// module so Cloudflare can run it. It is bound as env.USER_STATE (wrangler.jsonc).
export { UserState } from "./user-state";
// Step 13: the generate_sales_report Workflow class, also run by this Worker.
// It is bound as env.REPORT_WORKFLOW (wrangler.jsonc).
export { SalesReportWorkflow } from "./report-workflow";
// Step 15: one CompanyEvents Durable Object per company: its members' webhook
// subscriptions. Bound as env.COMPANY_EVENTS (wrangler.jsonc).
export { CompanyEvents } from "./company-events";

// ---------------------------------------------------------------------------
// The Worker's entry point. Four kinds of request:
//   /mcp            the MCP server, only with a valid access token
//   /api/auth/*     Better Auth: sign-in, OAuth authorize/token/consent, JWKS
//   /.well-known/*  discovery metadata, so clients find where to sign in
//   /login, /consent  the two pages a person sees while connecting
// ---------------------------------------------------------------------------

// Endpoints that browser-based MCP clients (such as the MCP Inspector) call
// directly. None of them reads cookies, so allowing any origin is safe. Every
// other /api/auth route uses the session cookie and gets NO CORS headers.
const PUBLIC_OAUTH_PATHS = ["/api/auth/oauth2/token", "/api/auth/oauth2/register", "/api/auth/jwks"];
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, MCP-Protocol-Version",
};

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);

    if (pathname === "/mcp") return protectedMcp(request, env, ctx);

    const isPublicOAuth = pathname.startsWith("/.well-known/") || PUBLIC_OAUTH_PATHS.includes(pathname);
    if (isPublicOAuth && request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
      const response = await getAuth().handler(request);
      if (!isPublicOAuth) return response;
      const withCors = new Response(response.body, response);
      for (const [name, value] of Object.entries(CORS_HEADERS)) withCors.headers.set(name, value);
      return withCors;
    }

    return servePage(request) ?? new Response("Not found", { status: 404 });
  },

  // Step 12: the queue consumers live in this same Worker. Cloudflare calls
  // queue() with a batch from one queue; batch.queue says which.
  async queue(batch) {
    if (batch.queue === IMPORT_QUEUE) return handleImportBatch(batch);
    if (batch.queue === IMPORT_DLQ) return handleDeadLetters(batch);
    // Step 15: events from the outbox, and the ones that kept failing.
    if (batch.queue === EVENT_QUEUE) return handleEventBatch(batch);
    if (batch.queue === EVENT_DLQ) return handleEventDeadLetters(batch);
    // Not ours: acknowledge so it isn't retried forever, and say so in the logs.
    console.error("Message from an unknown queue; dropped", { queue: batch.queue, messages: batch.messages.length });
  },

  // Step 15: the outbox sweep, on the cron in wrangler.jsonc. Events whose
  // queue send failed after their order committed are sent again here.
  async scheduled(_controller, _env, ctx) {
    ctx.waitUntil(sweepOutbox());
  },
} satisfies ExportedHandler<Env>;

// requireMcpAuth checks the bearer token's signature (against our own JWKS),
// issuer, audience (must be exactly MCP_RESOURCE) and expiry. With no token or
// a bad one, it answers 401 with a WWW-Authenticate header pointing at
// /.well-known/oauth-protected-resource/mcp, which starts the client's sign-in.
function protectedMcp(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  return requireMcpAuth(    // ← THIS checks the token
    getAuth(),
    async (verifiedRequest, claims) => {
      // ← THE TENANT CONTEXT, once per request: company and user from the
      // verified token; membership, role and tier re-read from D1 right now.
      const tenant = await resolveTenant(claims, crypto.randomUUID());
      if (!tenant) {
        // A valid token, but the user is no longer a member of that company.
        return Response.json(
          { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Forbidden: your account is not a member of this company any more. Reconnect to sign in again." } },
          { status: 403 },
        );
      }
      // The MCP handler exposes ctx.props to tools through getMcpAuthContext().
      // We pass a fresh context object rather than changing the runtime's.
      const mcpCtx = {
        waitUntil: (promise: Promise<unknown>) => ctx.waitUntil(promise),
        passThroughOnException: () => ctx.passThroughOnException(),
        props: tenant, // ← what currentTenant() reads in every tool
      } as unknown as ExecutionContext; // only these three members are used by the handler
      return handler(verifiedRequest, env, mcpCtx); // Token is valid and the user is a member, so pass the request (with its tenant context) to the MCP server, which runs the tool.
    },
    { resource: MCP_RESOURCE },
  )(request);
}
