// Keep @better-auth/mcp imported before modules that pull in @modelcontextprotocol/server
// so esbuild runs init_zod() before MCP SDK schemas call z.lazy() at module top level.
import { requireMcpAuth } from "@better-auth/mcp";
import { getAuth, MCP_RESOURCE } from "./auth";
import { audit, outcome, requiredScope } from "./audit";
import { userStateFor } from "./user-state-client";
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
      // Better Auth adds its own OIDC userinfo endpoint when openid is requested.
      const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      const userinfo = `${env.BETTER_AUTH_URL}/api/auth/oauth2/userinfo`;
      if (!audiences.includes(MCP_RESOURCE) || audiences.some(a => a !== MCP_RESOURCE && a !== userinfo)
          || typeof claims.exp !== "number" || claims.exp <= Date.now() / 1000) {
        return new Response("Invalid token", { status: 401, headers: { "WWW-Authenticate": 'Bearer error="invalid_token"' } });
      }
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
      // Authorize the actual RPC, never a client-supplied Mcp-Name header.
      if (verifiedRequest.method !== "POST") return new Response(null, { status: 405 });
      const origin = verifiedRequest.headers.get("Origin");
      const trusted = [env.BETTER_AUTH_URL, "https://claude.ai", "https://chatgpt.com"];
      if (env.BETTER_AUTH_URL.startsWith("http://localhost")) trusted.push("http://localhost:6274");
      if (origin && !trusted.includes(origin)) return new Response("Origin refused", { status: 403 });
      if (Number(verifiedRequest.headers.get("Content-Length")) > 1_500_000) return new Response("Request too large", { status: 413 });
      const body = await verifiedRequest.clone().text();
      if (body.length > 1_500_000) return new Response("Request too large", { status: 413 });
      let rpc: { method?: string; params?: { name?: string }; id?: string | number };
      try { rpc = JSON.parse(body); } catch { return new Response("Invalid JSON", { status: 400 }); }
      if (!rpc || typeof rpc.method !== "string") return new Response("Invalid request", { status: 400 });
      const isTool = rpc.method === "tools/call";
      const name = isTool ? rpc.params?.name : rpc.method;
      if (typeof name !== "string") return new Response("Invalid tool", { status: 400 });
      const scope = requiredScope(name, isTool);
      const scopes = typeof claims.scope === "string" ? claims.scope.split(" ") : [];
      if (!scope || !scopes.includes(scope)) {
        audit(tenant, scope && isTool ? name : "request", "forbidden");
        return Response.json({ jsonrpc: "2.0", id: rpc.id ?? null, error: { code: -32001, message: "Forbidden. Reconnect with the required scope." } },
          { status: 403, headers: { "WWW-Authenticate": 'Bearer error="insufficient_scope", scope="' + (scope ?? "sales") + '"' } });
      }
      if (!(await userStateFor(tenant).allowRequest())) {
        audit(tenant, isTool ? name : "request", "limited");
        return new Response("Rate limit exceeded", { status: 429, headers: { "Retry-After": "60" } });
      }
      const mcpCtx = {
        waitUntil: (promise: Promise<unknown>) => ctx.waitUntil(promise),
        passThroughOnException: () => ctx.passThroughOnException(),
        props: tenant, // ← what currentTenant() reads in every tool
      } as unknown as ExecutionContext; // only these three members are used by the handler
      const clean = new Request(verifiedRequest);
      clean.headers.delete("Authorization");
      const result = await handler(clean, env, mcpCtx);
      if (isTool) ctx.waitUntil(outcome(result.clone()).then(status => audit(tenant, name, status)));
      return result;
    },
    { resource: MCP_RESOURCE },
  )(request);
}
