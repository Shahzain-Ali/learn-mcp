https://learn-mcp-step-06.shahzain-ali.workers.dev/mcp

# Step 06: Production Data Tools on Neon

## What I built

The step 5 sales server, ready for paying customers. The Worker now reaches Neon only through Hyperdrive, logged in as a role that can't skip row-level security, and every business table is protected by the database itself.

- `list_orders`: orders newest first, one page at a time (default 20, max 50), filtered by date range, customer or product. Keyset pagination with an opaque `next_cursor`.
- `get_sales_summary`: totals by month, product or customer, plus the grand total and how many rows the limit left out. Grouped by product or customer it also gives the ids and today's price that `create_order` needs.
- `create_order`: one existing customer and 1 to 20 existing products. Validated with Zod, saved in one transaction, each line charged at today's `list_price` (copied into `unit_price`). Any member may use it; it never creates customers.
- Kept from step 5: `describe_schema`, `answer_business_question`, `compare_designs`, `list_company_members`.

## Production data access

- **Hyperdrive** (`learn-mcp-step-06-db`, caching **off**) pools the connections to the `step-06` branch. Each tool call opens a cheap connection to Hyperdrive, not a new TLS login to Neon. Caching is off because a cache keyed on the SQL text can't see which company is set, so it could return one company's cached rows to another.
- **Branches:** `step-06` is production, `dev-06` is for local work, and `test` is deleted and rebuilt by every test run.
- **Two roles:** `neondb_owner` runs migrations and seeds. The Worker logs in as `stockroom_app`, created in `db/migrations/0005` with `NOBYPASSRLS` (a role made in the Neon console joins `neon_superuser` and gets BYPASSRLS). It may only SELECT and INSERT orders and order items: no UPDATE, DELETE, TRUNCATE or schema changes. Its password is never committed.
- **Row-level security** (`0006`): ENABLE and FORCE on all 10 tables, one policy for all roles with `USING` and `WITH CHECK (org_id = current_setting('app.tenant_id', true))`. With no company set, nothing is visible or writable.
- **`forTenant()`** (`src/tenant.ts`) is the only way a tool reaches the database: BEGIN, `set_config('app.tenant_id', <company from the token>, true)`, the queries, COMMIT. The `true` makes the company last for this transaction only, so a pooled connection never carries it to the next request.
- **Gaps RLS doesn't cover:** the company is in every key; "not found" reads the same for another company's id as for an id nobody has; neither role may TRUNCATE; no SECURITY DEFINER function or unsafe view is reachable; logs keep only the Postgres error code, never rows or messages.

## Which check catches which bug

| Planted bug | Data matrix | Query check |
| --- | --- | --- |
| 1. A policy with `WITH CHECK (true)` | Catches it: A could write a row for company B | - |
| 2. A query outside `forTenant` | Catches it: with no company set, A can't see its own rows | - |
| 3. A tool query with no `org_id = $1` | Misses it: RLS still hides B's rows, so every answer looks right | Catches it: the SQL has no company filter, and run as the owner (who bypasses RLS) it returns other companies' rows |

The **data matrix** (`test/matrix.ts`) acts as company A against every table it finds in the catalog and tries to read, insert, update and delete company B's rows, then checks every tool's output for B's data. The **query check** (`test/query-check.ts`) looks at the tools' own SQL. `test/planted-bugs.test.ts` plants each bug, shows which check fails, and removes it.

## Run, test and deploy

```powershell
npm ci
Copy-Item .dev.vars.example .dev.vars   # BETTER_AUTH_SECRET
Copy-Item .db.vars.example .db.vars     # owner strings for dev-06 and test, stockroom_app password
npm test                                # 62 tests against the test branch
npm run typecheck
npm run db:migrate                      # dev-06
npx wrangler d1 migrations apply learn-mcp-step-06-auth --local
npm run dev                             # local Hyperdrive -> dev-06; Inspector: http://localhost:8787/mcp
```

Deploy (production strings only in this terminal):

```powershell
$env:DATABASE_URL = "<step-06 owner string>"
$env:APP_DB_PASSWORD = node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
npm run db:migrate
npm run hyperdrive:create               # then put the id in wrangler.jsonc
Remove-Item Env:DATABASE_URL, Env:APP_DB_PASSWORD
npx wrangler d1 migrations apply learn-mcp-step-06-auth --remote
npx wrangler secret put BETTER_AUTH_SECRET
npm run deploy
```

To give a new account the demo sales: `npm run db:seed -- <company id>` with `DATABASE_URL` set to the branch.

## Reflection

- **What I learned:** I learned how an MCP tool records an order in Neon. For Karachi Foods, I checked the customer id, both product ids and their quantities before the order was saved. That made transactions click for me: the order and both of its items are saved together, so if one item fails, no half-finished order is left behind. I also learned how Hyperdrive reuses database connections, and how Postgres row-level security limits each company to its own rows.
- **What was hard and how I got past it:** I understood "show me the next 10 orders", but not how the tool knew where to continue. Asking for the page after order #1066 helped. That order number was my reference point, and the cursor returned by the previous call was the bookmark the tool used to pick up the list from there.
- **What I will learn next on my own:** I will study transactions in more depth, how the server identifies the current company on every tool call, and when companies should share a database or get a dedicated one. As a practical test, I want to create an order as one company, sign in as another, and check that the order stays private.
