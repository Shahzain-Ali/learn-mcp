https://learn-mcp-step-04.shahzain-ali.workers.dev/mcp

# Step 04: Authorization with Better Auth and D1

## What I built

The notes server from steps 2 and 3, now behind OAuth sign-in. Every user belongs to a company (tenant) with a role, `member` or `admin`; signing up creates a personal company with the user as its admin. Notes stay in Workers KV under `org:<orgId>:user:<userId>:note:<noteId>`, so each user only sees their own notes. A new admin-only tool, `list_company_members`, lists the people in the caller's own company and returns a `403 Forbidden` error to members.

## Choices

- **Sign-in:** email and password on our own `/login` page, with an Allow/Deny `/consent` page. No SSO in this step (the optional prompt was skipped).
- **Better Auth plugins:** `mcp()` is the OAuth server and serves the discovery metadata, `cimd()` accepts Client ID Metadata Documents, `jwt()` signs the access tokens, and `organization()` keeps companies, members and roles in D1. Dynamic Client Registration is on only as the fallback the 2026-07-28 spec still allows.
- **Where the company comes from:** the company chosen at sign-in is written into the signed token as `org_id`. Tools never take a user or company ID as input.
- **Where the role comes from:** looked up in D1 on every request, not stored in the token, so removing or demoting someone takes effect on their next call.
- **Token checks on `/mcp`:** signature, issuer, expiry, and an audience that must be exactly this server's `/mcp` URL. No token gives `401` with the `resource_metadata` link that starts sign-in.
- **Own CIMD fetcher:** Better Auth's fetcher needs Node's `dns` and `https`, which Workers don't have. Ours allows https only, refuses redirects (301, 302, 303, 307, 308), lets `304 Not Modified` through and limits size and time.

## Run, test and deploy

```powershell
npm ci
Copy-Item .dev.vars.example .dev.vars   # then put a random secret in BETTER_AUTH_SECRET
npx wrangler d1 migrations apply learn-mcp-step-04-auth --local
npm test                                # 37 tests
npm run dev                             # Inspector: http://localhost:8787/mcp

npx wrangler d1 migrations apply learn-mcp-step-04-auth --remote
npx wrangler secret put BETTER_AUTH_SECRET
npm run deploy
```

The D1 schema is generated from the plugin list with `npm run auth:generate`.

## Which client registration Claude and ChatGPT used

Both used Client ID Metadata Documents, not Dynamic Client Registration. The live `oauthClient` table shows `https://claude.ai/oauth/mcp-oauth-client-metadata` and `https://chatgpt.com/oauth/client.json`, both with `clientDiscoveryId = cimd`.

## One change I made to Claude's proposal and why

I compared two ways to verify the member restriction. An automated test would give me a quick, repeatable check. A second account would let me demonstrate the denial live in Claude. I selected an automated test to verify the admin-only `list_company_members` tool. The automated test simulates a signed-in member and checks that the tool returns `403 Forbidden`.

## Reflection

- **What I learned:** Saving the Karachi Foods follow-up and then asking "List my notes" helped me understand what "my" means in the app. After sign-in, the server uses my company ID and user ID to find my notes in Workers KV. When I asked "Who is in my company?", the server also checked my role, because only an admin can list company members.
- **What was hard and how I got past it:** My admin account could list the company roster, but that only tested the admin case. Thinking through the same request as a regular member helped me understand what else I needed to verify: a signed-in member should receive `403 Forbidden` when asking for the roster.
- **What I will learn next on my own:** Connect the MCP server to Neon Postgres, design related tables for sales data, and expose read-only tools. I want to understand how a tool could answer "What has Karachi Foods ordered?" by linking a customer to their orders.
