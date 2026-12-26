https://learn-mcp-step-16.shahzain-en.workers.dev/mcp

# Step 16 — Security hardening

Stockroom's sales assistant checks the OAuth token's issuer, signature, expiry and intended resource. Each tool checks the caller's permissions. The server treats imported text as untrusted data, and React displays customer names as text. Audit logs record the action and outcome without logging credentials. [SECURITY.md](SECURITY.md) maps each threat to its control and tests.

For sensitive actions such as saving an order, the server asks for approval through MCP elicitation or a two-call fallback. Approval is bound to the company, user, tool and validated arguments. A per-user Durable Object prevents reuse. In [the confirmation test](test/hardening.test.ts), changing the quantity from three to four invalidated the original confirmation.

## Tenant isolation

The verified token identifies the company. The server rechecks membership and role in D1, scopes cache keys by company and enforces row-level security in PostgreSQL. Background handlers recheck authority before consequential actions so a removed or demoted user cannot rely on old permissions.

- [ChatGPT](chatgpt.png) showed Bilal's five latest orders totalling PKR 137,660.
- [Claude](claude.png) showed no orders for Sara's company. When asked for Bilal's order #1085, [Claude declined](claude-2.png) without disclosing its details.
- The automated tests cover guessed IDs, injected company names, cache isolation and changes in authority during background work.

## Run, test and deploy

Run these commands from the Step 16 folder in PowerShell. Install dependencies with `npm.cmd ci`. Keep credentials in ignored local files or Wrangler secrets.

- **Local Worker** — Configure `.dev.vars` and `.db.vars` from their examples using a development database. Apply the local D1 migrations with `npx.cmd wrangler d1 migrations apply learn-mcp-step-16-auth --local`. With the development PostgreSQL databases migrated, run `npm.cmd run dev` and connect MCP Inspector to the local `/mcp` endpoint.
- **Full suite** — Start Docker Desktop and run `.\scripts\dev-setup.ps1`. Approve the disposable PostgreSQL container. The full run passed 290 tests. The script typechecks the project and stops the temporary container after testing.
- **Injection test** — Run `.\scripts\dev-setup.ps1 -InjectionOnly`. The [test](test/tenancy/injection.test.ts) puts an instruction to order 500 boxes in a customer name and simulates a model calling `create_order`. The [focused run](injection.png) passed. The write stayed pending and the order count did not change.
- **Deploy** — Verify the Step 16 Cloudflare bindings and remote D1 migrations first. With the production database settings configured, run `.\scripts\production.ps1 -Hyperdrive` first. Verify both Hyperdrive bindings, then run `.\scripts\production.ps1 -Secret` to set secrets and deploy. Review each prompt and enter the two signing secrets through Wrangler. For a code-only redeploy with existing resources, run `npm.cmd run deploy`.

## Reflection

- **What did I learn?** My “show my latest five sales orders” request helped me understand prompt injection. I authorized the server to read five orders. A customer name in the results is business data, even if it sounds like an instruction. I learned why the server must check permissions for each tool and require explicit confirmation before saving a new order.
- **What was challenging?** I initially thought Bilal’s role check would prevent an unwanted order. Walking through his request helped me see the gap. His role answers “Can Bilal create orders?” His confirmation answers “Did Bilal approve this customer, these items, and these quantities?” Both questions matter because a permitted action can still be unintended.
- **What do I want to learn in depth?** I want to learn how the server ties a confirmation to the exact action the user approved. In our test, we requested confirmation for an order with a quantity of three, then changed it to four and reused the original confirmation token. The server refused the confirmation. I want to understand how HMAC protects confirmation state and how the server detects modified arguments, expired confirmations, and replay attempts.
