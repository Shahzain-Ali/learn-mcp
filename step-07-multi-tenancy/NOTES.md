https://learn-mcp-step-07.shahzain-ali.workers.dev/mcp

# Step 07: Multi-Tenant MCP Servers and Databases

## What I built

The step 6 sales server, made multi-tenant: one deployment serves many companies on a shared tier and one company on a dedicated (enterprise) tier.

- **One tenant context per request** (`src/tenant-context.ts`): the company and user come only from the verified token. Membership, role and tier are re-read from D1 on every call, so a removed member or a demoted admin is affected on their next call. No tool takes a company or user ID.
- **Tenant router** (`src/tenant.ts`): shared-tier companies go through the `HYPERDRIVE` config to `neondb`; the enterprise company goes through `HYPERDRIVE_ENTERPRISE` to its own `stockroom_enterprise` database. Row-level security stays on in both, and no tool knows which tier it uses.
- **Company tools:** `list_my_companies`, `get_company_settings`, `update_company_settings` (admin only), `invite_member` and `remove_member` (admin only).
- **Company picker** at sign-in for people in more than one company, and an `/invite` page where the invited person signs in with the invited email and accepts.
- **Tenant-scoped helpers** for later steps: `tenantKey()` for KV keys, `tenantObjectName()` for Durable Objects, and the `TenantEnvelope` type for background work.
- **Cross-tenant suite** in `test/tenancy/`, with two shared companies and one dedicated company.

## Choices

- The tenants list (each company's tier and database) lives in D1, next to membership, so one query gives the role and the tier.
- The dedicated tier is a second database on the same Neon branch, to stay on the free plan. A real enterprise client would get its own Neon project.
- Invitations check that the signed-in email matches, plus a long random link. The server sends no email, so the email is not verified; this limit is written in `TENANCY.md`.
- Company settings are stored in Neon under row-level security and cached in KV under `org:<orgId>:settings`. The cache is cleared on every update.
- No "close company" tool; `TENANCY.md` describes how a company would be closed. Optional per-company SSO was skipped.

The isolation-model comparison, the decision and the test results are in `TENANCY.md`.

## How to run, test and deploy

```powershell
npm ci
npm run db:migrate        # every tenant database: neondb and stockroom_enterprise
npm test                  # Neon test branch, both databases
npm run dev               # local Worker on http://localhost:8787/mcp
npm run hyperdrive:create # two Hyperdrive configs, caching off ($env:DATABASE_URL, $env:APP_DB_PASSWORD)
npm run tenant:dedicate -- <company id> --remote
npm run deploy
```

## Reflection

- **What I learned:** I learned how one MCP server can serve several companies while keeping their orders and settings separate. Cloudflare Hyperdrive pools connections to Neon Postgres. Shared-tier companies use the same database, so the server sets the company for each transaction, and Postgres uses row-level security to limit which rows it can access. An enterprise company can use the same MCP tools while the server routes its requests through a separate Hyperdrive connection pool to its own database.
- **What was hard and how I got past it:** I had to separate two questions: "Which company am I working in?" and "What can my role do there?" I worked through this by checking my company and role, asking for my five newest orders, and then asking for Sara Mart's orders. That helped me understand why naming another company in a prompt can't switch my access. Asking to set the large-order threshold to 80,000 PKR gave me a concrete example of what an admin can change within their own company.
- **What I will learn next on my own:** I want to test what happens when two companies have similar documents but different policies. The answer should cite a source from my company or say it couldn't find enough evidence.
