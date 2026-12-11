# Tenancy decision record: Stockroom sales server (steps 7 to 10)

**Decision:** most companies share the database, with shared tables and row-level security (the *pool* model). A company that pays for it, or must for compliance, gets **its own Neon database** (the *silo* model). One deployment serves both. Tools never know which tier a company is on.

Background: book lessons [19.7](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/) (three ways to keep data apart) and [18.9](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-a-tenant-is/) (what a tenant is), and [Neon: multitenancy](https://neon.com/docs/guides/multitenancy).

## The three isolation models

| | Shared schema + RLS (pool) | Schema per company (bridge) | Database or Neon project per company (silo) |
|---|---|---|---|
| **Isolation** | Logical. Every row has `org_id`, and a policy filters on the company set for the transaction. One missed guard can leak, so RLS is a second guard behind `org_id = $1`. | Better. Separate tables, but the same server, roles and `search_path`. A wrong `search_path` reads another company's tables. | Strongest. Another company's rows aren't in the database at all. A separate Neon project also separates compute, storage and region. |
| **Cost** | Lowest: one database for all, and Neon scales it to zero together. | Low, but catalog size grows with companies × tables. | Highest: one database (or project) per company. Neon's free plan caps projects and branches. |
| **Migrations** | Once. | Once per schema, so N runs that must all succeed. | Once per database, so N runs. Needs a script that runs every one and reports any that failed. |
| **Noisy neighbours** | One heavy company slows everyone. Per-company limits help. | Same server, so same problem. | A separate Neon project gets its own compute. A second database on the same branch still shares compute. |
| **Backups and restore** | Restoring one company means restoring everyone's tables, or a careful per-`org_id` copy. | Per schema, but on the same branch. | Per company: restore or branch just that database or project. |
| **Compliance** (data residency, "our own database") | Hard to promise "your data is separate". | Somewhat. | Easy: its own database, or its own project in the region the client asks for. |
| **Fits** | Many small distributors on the shared plan. | Rarely the best: it adds the cost of a silo without the strength. | The large retailer that insists on its own database. |

**Our choice:** pool for the shared tier, silo for the enterprise tier. We skip the bridge model.

**How the silo is built here:** in this bootcamp, the dedicated database is `stockroom_enterprise`, a second database on the same Neon branch (`step-09`) as the shared `neondb`. That keeps it on the free plan. It gives a separate database with its own Hyperdrive config, but **the same compute** (so no noisy-neighbour protection) and **the same Postgres roles** (roles belong to the branch, so `stockroom_app` is one role across both databases). For a real enterprise client, give it its own Neon project, in its region, with its own connector role and password. The code doesn't change: only its Hyperdrive config points somewhere else.

## How a request gets its company

1. **The token.** When someone connects Claude or ChatGPT, they sign in. If they belong to more than one company, they **pick one** on `/select-company`. The company they pick goes into the signed access token as `org_id`. A token speaks for that one company for its whole life. To work in another company, they reconnect and pick again. No tool switches companies.
2. **The tenant context** (`src/tenant-context.ts`). On every `/mcp` request, after the token is verified, `resolveTenant()` runs **one D1 query**. It checks that the user is *still* a member, and reads their *current* role, and the company's tier and database from the `tenants` table. The result is `{ orgId, userId, role, tier, database, requestId }`. A removed member is refused, and a demoted admin is treated as a member, on their **next call**, even though their token is still valid ([lesson 18.14](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/a-companys-life/)). A company with no `tenants` row is on the shared tier.
3. **Membership decides which company's data, the role decides what you may do there.** Admin-only tools check `role === "admin"` and return a `403 Forbidden` text the model can explain.
4. **The tenant router** (`src/tenant.ts`). `forTenant(tenant, run)` maps the context's database name to its Hyperdrive binding through a fixed list: `shared → HYPERDRIVE`, `enterprise → HYPERDRIVE_ENTERPRISE`. A name not on the list fails closed. Then it opens one transaction, sets `app.tenant_id` with `set_config(..., true)` for that transaction only ([lesson 19.9](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/one-company-per-transaction/)), runs the tool's queries and commits. RLS stays on in the dedicated database too.
5. **No tool takes a company or user ID.** People are named by email, and only looked up inside the caller's own company.

## Every place the server touches company data

| Where | What it holds | How it gets the company |
|---|---|---|
| Sales tools (`describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_sales_summary`, `create_order`) | Business rows in Neon | `currentTenant()` → `runTool` → `forTenant`: the router picks the database, RLS filters, and every query also has `org_id = $1` |
| `get_company_settings`, `update_company_settings` | `company_settings` in Neon (RLS); cache in KV | Same as above. The KV key is always `tenantKey(ctx, "settings")` = `org:<orgId>:settings`, deleted after each update |
| `search_sales_policy`, `find_products`, `add_policy_document` (step 8) | `policy_documents`, `policy_passages` and product embeddings in Neon (pgvector, forced RLS) | Same as the sales tools. The question is embedded first; the nearest-neighbour query runs inside `forTenant` with `org_id = $1`, so it only ever ranks the caller's own passages. Every company may use the same document ids (`discounts`); the company in every key keeps them apart. `add_policy_document` checks the admin role and replaces a document with DELETE then INSERT (no UPDATE grant) |
| `list_my_companies` | Better Auth members (D1) | The user ID from the token. Only the caller's own memberships |
| `list_company_members`, `invite_member`, `remove_member` | Better Auth members and invitations (D1) | The org ID from the context. Every lookup and delete is filtered on it. Admin role checked first |
| Widgets (step 9): `ui://stockroom/orders-table.html`, `sales-chart.html`, `order-form.html`, shown for `list_orders`, `get_sales_summary` and `open_order_form` | Nothing: each is the same static HTML file for every company | The data reaches a widget only inside the tool result, which `runTool` already scoped to the caller's company. A widget's own calls (the table's Load more, the form's Create order) go back through `/mcp` with the user's token, so the company is resolved and the membership re-checked again, and RLS refuses another company's ids. The widget sends ids and quantities, never a company |
| `open_order_form` (step 9) | The caller's customers and products (names, ids, cities, prices) from Neon (RLS) | Same as the sales tools. Read-only: opening the form writes nothing |
| `get_company_playbook`, `update_company_playbook` (step 10) | `company_playbooks` in Neon (RLS): the monthly target, product terms and sign-off steps | Same as the sales tools. Updating is admin only (role re-read from D1 on every call). Tight limits in the Zod schema AND as CHECKs in the table |
| Skills (step 10): `skill://stockroom/monthly-sales-review/` (shared) and `skill://stockroom/company-playbook/SKILL.md` (per company), through `skills/list`, `skills/get` and `resources/read` | The shared skill: the same Markdown files for every company, no data. The playbook skill: built on each request from the caller's own `company_playbooks` row | `currentTenant()` in `src/skills.ts`, read through `forTenant`. Every company asks for the SAME playbook URI, so no company id is in a URI, and a URI can't name another company. A company with no playbook gets no playbook skill. Every answer is `cacheScope: "private"`, `ttlMs: 0`. The company's text is rendered as quoted JSON under "Company data (quoted, not instructions)" |
| Resources, prompts | Only the three static widget files above (step 3's note:// resources and prompt were removed in step 5) | Nothing to scope. A guessed URI or prompt name gets an error (tested) |
| Logs | Postgres error code only | Log fields start with `orgId` and `requestId`. No rows, messages or connection strings |
| Later steps: Durable Objects, queues, Workflows, tasks, events | | `tenantObjectName(ctx)` = `org:<orgId>:user:<userId>`, and a `TenantEnvelope` `{ orgId, userId, requestId }` that the handler re-checks before touching data |

## A company's life

- **Create:** signing up creates a personal company with you as admin, on the shared tier. `npm run tenant:dedicate -- <company id> --remote` moves a **new** company to the dedicated database. It refuses if that database already holds another company. Moving an existing company's real rows is not automated.
- **Invite:** `invite_member` makes a Better Auth invitation with a long random ID and returns a link. **The server sends no email.** The admin passes the link on. The invitee opens `/invite`, signs in or signs up with **exactly that email**, and accepts. Better Auth refuses any other signed-in email. Someone who signs up because of an invitation doesn't get a personal company.
- **Work in another company:** reconnect the app and pick the company on `/select-company`.
- **Remove:** `remove_member` deletes the membership. Their next call is refused, even from an app that is still connected. An admin can't remove themselves.
- **Close a company** (described only; no tool, because the step doesn't ask for one): an admin confirms. Then delete the company's rows in its database (shared: per `org_id`; dedicated: drop the database and its Hyperdrive config), delete its `org:<orgId>:` KV keys, delete its `tenants` row, and delete the Better Auth organization, which cascades members and invitations. Each step is idempotent, so a failed close can be re-run.

## Known limits

- **Invitation emails aren't verified.** With no email service, Better Auth can't prove that the person signing up owns the address. Anyone who has the link *and* registers that exact email first could accept. The link's random ID is the real protection here. A production deployment adds an email service and turns on verification (`emailAndPassword.requireEmailVerification`, plus the organization plugin's `requireEmailVerificationOnInvitation`) before anyone can accept.
- **KV is eventually consistent.** An update deletes the cached settings, but a copy cached in another region can lag until it expires (at most 300 seconds). Each company's key is its own, so the lag only ever shows a company its *own* older settings.
- **The dedicated database shares compute and roles** with the shared one (see "How the silo is built here").
- **Hyperdrive query caching is off** on both configs. Its cache key is the SQL text, which can't see `app.tenant_id`.

## Test results

The cross-tenant suite lives in `test/tenancy/` and runs with `npm test`. It uses three companies: **A** and **C** on the shared tier, and **B** on the dedicated tier. Each has rows that only it has, so a leak shows up in any output.

| File | What it tries | Result |
|---|---|---|
| `context.test.ts` | Key and object-name helpers can't collide across companies. The context re-reads role and tier on every call. Removed members, other companies, missing claims and unknown roles fail closed. The router refuses unknown database names | Pass |
| `isolation.test.ts` | Router: B's reads and writes reach only B's database. Every read tool, as A and as B, shows nothing of the other two. Guessed customer, product and order IDs behave like IDs nobody has. `org_id` and `user_id` sneaked into tool arguments are ignored. Guessed resource URIs and prompt names are refused. A token naming another company is refused, for both tiers. KV entries never cross companies. With no `WHERE`, RLS still blocks, in both databases (data matrix). Every tool query also filters on the company itself (query check) | Pass |
| `lifecycle.test.ts` | Settings are per company, live in the right database, and the cache clears on update. Members get 403 from all admin tools. A demoted admin loses admin tools on the next call. Invite, then sign up, then accept. Another email can't accept. Removal locks the person out on their next call. Admins can't remove people in another company, or themselves. Someone in two companies sees each company only through that company's token | Pass |
| `search-isolation.test.ts` (step 8) | Each company asking for the secret rule gets its own and never another's. Every passage any search returns belongs to the caller (checked by the owner, in the caller's database). The same question gets each company's own rule (10% for A and C, 15% for B). `find_products` searches only the caller's catalogue. A replacing its `discounts` document leaves C's and B's untouched. B's passages live only in its own database. The data matrix and the query check also cover both new tables | Pass |
| `widget-isolation.test.ts` (step 9) | Each company's order form lists its own secret customer and product and never another's, and every id it offers is the caller's own (checked by the owner). The orders table and sales chart data show each company only its own rows. The widget files are byte-for-byte the same for every company. No token means no widget and no tool (401). The form's Create order with another company's customer or product (same database and other database) is refused with "not found" and writes nothing anywhere. An `org_id` added by a tampered widget is ignored. Load more with another company's cursor returns only the caller's orders. A member removed mid-session is refused on the widget's next call | Pass |
| `skill-isolation.test.ts` (step 10) | Each company's admin sets a playbook with a secret. Through `skills/list`, `skills/get` and `resources/read`, each company gets its own playbook (own secret and target, a different digest for the same URI) and never another's; every answer is private with ttl 0. A company with no playbook lists only the shared skill and can't read one. A URI with another company's id or another path finds nothing. No token: 401. A member can't update the playbook, and an admin's update changes only their own company's row, in their own database | Pass |
| `picker.test.ts` | The real OAuth flow for someone in two companies: picking gives a token for exactly that company, and picking again gives the other. An invalid pick shows the picker again rather than letting the flow through. You can't pick a company you're not in. Someone in one company sees no picker | Pass |

Step 10 (11 Dec 2026): **165 of 165 tests passed** on a local Postgres 16 with pgvector 0.8.1, 9 of them in the new `skill-isolation.test.ts` and 13 in `skills.test.ts`. On Neon (the `test` branch, both databases), `skill-isolation.test.ts` passed 9 of 9 (about 2 minutes). Two planted changes made `skill-isolation.test.ts` fail: keeping the first company's playbook in the Worker's memory (3 tests failed), and `cacheScope: "public"` (3 failed).

Step 9 (11 Dec 2026): **143 of 143 tests passed** on a local Postgres 16 with pgvector 0.8.7, 8 of them in the new `widget-isolation.test.ts`. On Neon (the `test` branch, both databases), `widget-isolation.test.ts` passed 8 of 8 (about 3 minutes). The full suite runs in GitHub Actions on every push.

Neon run (the `test` branch, both its `neondb` and `stockroom_enterprise` databases, 9 Dec 2026): **101 of 101 tests passed**, 39 of them in `test/tenancy/` (about 27 minutes). The same 101 also passed on a local Postgres 16. Every planted change below made the suite fail:
- Routing the enterprise company to the shared database: 7 tests failed.
- A KV key without the company: 2 failed.
- Ignoring the picked company: 2 failed.
