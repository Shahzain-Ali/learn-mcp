https://learn-mcp-step-11.shahzain-ai.workers.dev/mcp

# Step 11: Per-user state with Durable Objects

## What I built

- **`UserState` Durable Object** (`src/user-state.ts`): one object per signed-in user per company. It holds the user's draft order and the times of their write calls in the last minute, in the object's own SQLite-backed storage.
- **Draft order tools** (`src/draft-tools.ts`): `add_to_draft` (set the customer, add a product, change or remove a quantity), `view_draft` (read-only, with today's prices), `clear_draft` and `submit_draft`. `submit_draft` writes the order to Neon with the same `createOrder` logic as `create_order`, and clears the draft only after the order is saved.
- **Per-user write limit** (`src/rate-limit.ts`): at most 20 write calls per user in any 60 seconds. It is the first check in every tool that isn't read-only (the 6 earlier write tools and the 3 draft write tools). Past the limit the tool is not run, and the model gets a recoverable error with the number of seconds to wait.
- **Alarm**: every change to the draft moves the object's alarm to 24 hours later. When it fires, it clears a draft nobody touched for 24 hours and keeps only the last minute's call times, so an idle user's object stores nothing.

## Choices

- The object's name is `org:<orgId>:user:<userId>`, built by the step 7 `tenantObjectName` helper from the verified token, in `userStateFor()`, the only way tools reach an object. The same user in two companies gets two objects.
- The limit check reads and saves the count with no `await` in between, and the object handles one call at a time, so the limit is exact even for truly simultaneous calls. It is a sliding minute, not a calendar minute.
- Every write tool counts, and `submit_draft` counts once. View tools never count.
- `submit_draft` first marks the draft as "being submitted", so two submits at the same moment can't create two orders. If an item is added while the order is being saved, the draft is kept.
- Ids are checked against the company's own rows in Neon before they go into a draft, and prices are fixed when the order is submitted.
- Step 11 adds no Neon migration: the new state lives in the Durable Object, not in Neon.
- Step 11 is deployed to a second Cloudflare account, because the first account had used 9 of the Free plan's 10 Hyperdrive configs and this step needs 2. That is why its URL uses the `shahzain-ai` subdomain. Steps 1 to 10 stay on the first account.

## How to run, test and deploy

```powershell
npm ci
npm test                 # full suite; needs TEST_DATABASE_URL in .db.vars (see .db.vars.example)
npx vitest run test/tenancy/durable-object-isolation.test.ts   # this step's isolation test
npm run dev              # local server at http://localhost:8787/mcp
```

Production, in a separate PowerShell window: fill `.wrangler\prod-database-url.txt` and `.wrangler\prod-app-password.txt` (git-ignored), then run `.\scripts\production.ps1 -Secret` (D1 and Neon migrations, the auth secret, deploy) and `.\scripts\production.ps1 -SkipDeploy -Seed <company id>` for demo data. The Durable Object is in the Cloudflare dashboard under Storage & databases, Durable Objects.

## Testing

- 190 of 190 tests pass locally (Postgres 16 with pgvector), including `user-state.test.ts` (14), `rate-limit.test.ts` (2) and `durable-object-isolation.test.ts` (9). The full suite runs in GitHub Actions on every push.
- In Claude (`claude.png` to `claude-5.png`, signed in as Ali Traders) and ChatGPT (`chatgpt.png` to `chatgpt-8.png`, signed in as Sara Mart), a draft for Karachi Foods was built over several messages (5 Black Tea, then 3 more and 2 Basmati Rice: 16,800 PKR) and submitted as order 1086. 40 `add_to_draft` calls showed the rate-limit error.
- Claude ran the 40 "parallel" calls about 2 seconds apart, so 23 worked: calls older than 60 seconds dropped out of the window, and never more than 20 ran in any 60 seconds. The unit test with truly simultaneous calls lets exactly 20 of 25 through.

**Tenant isolation:** every Durable Object is named from the verified company and user (`org:<orgId>:user:<userId>`), never from tool input, and the cross-tenant suite still passes (190/190 locally; `durable-object-isolation.test.ts` 9/9 on Neon).

## Reflection

1. **What I learned:** I learned how a Cloudflare Durable Object keeps a draft order across messages. I started a Karachi Foods draft with 5 units of Black Tea, then asked to add 3 more and 2 units of Basmati Rice. Each call uses my company and user IDs to reach the same `UserState` object, so even a different Worker instance can pick up the draft where I left it.
2. **What was hard and how I got past it:** I found it harder to reason about 40 updates arriving together than about two messages arriving in order. I asked for 40 parallel `add_to_draft` calls, each adding one unit of salt. That gave me a concrete way to check both the rate limit and the draft: if 12 calls succeed, the salt quantity should increase by exactly 12. Every call goes through the same per-user counter, and rejected calls should leave the quantity unchanged.
3. **What I will learn next on my own:** I want to learn how to test the 24-hour draft expiry without waiting a full day. I'll create drafts for two test users, trigger the expiry alarm for one, and check that only that user's draft is cleared.
