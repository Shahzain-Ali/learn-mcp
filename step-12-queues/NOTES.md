https://learn-mcp-step-12.shahzain-ai.workers.dev/mcp

# Step 12: Background Work with Queues

## What I built

- **`bulk_import_orders`** (company admins only): takes CSV text, checks the header and the size limits (1,000 rows, 200 KB), records the import in the `imports` table in Neon, splits the rows into messages of 50, each carrying the tenant envelope `{ orgId, userId, requestId }`, sends them to the `learn-mcp-step-12-order-imports` queue and returns an import ID straight away.
- **The queue consumer** (`queue()` in the same Worker, `src/import-consumer.ts`): for every message it re-checks the envelope, that the import belongs to that company and was started by that user, and that the user is still an admin of the company (read from D1 at that moment). It writes the valid orders through the tenant router (`forTenant`, so row-level security applies) and records every row in `import_rows`, done or failed with a reason. The key `(org_id, import_id, row_number)` is written in the same transaction as the order, so a retried or duplicated message never creates a duplicate order.
- **Retries and the dead-letter queue:** a temporary error (database not reachable) retries the message up to 3 times with a growing delay, then it moves to `learn-mcp-step-12-order-imports-dlq`. That queue's consumer marks the message's unfinished rows failed, so the import still finishes. Bad rows, a malformed message or a user who lost the right to import are not retried.
- **`get_import_status`:** rows done, rows failed, rows waiting and whether the import is finished, for the caller's own imports only. It lists the first 10 failed rows with their CSV line and counts the rest by kind, so the answer stays small.

## Choices

- One CSV row is one order with one product, so every batch is independent of the others and can run in any order and be retried on its own.
- Only admins may import, and the role is checked again before every batch.
- The consumer takes up to 5 messages, or waits up to 5 seconds, per call.
- The queue names carry the step number, so a later step that copies this config never takes this step's messages.
- A new `source_ref` column on `orders` keeps the CSV's own order number.
- A Queue, not a Workflow: an import is many independent pieces of work. A Workflow (step 13) suits one job with ordered steps and waits.

## File uploads (looking ahead)

Today the CSV travels as text inside the tool call, so it passes through the model's context and has to stay small. Once clients support MCP's File Uploads extension, `bulk_import_orders` would give the client a pre-signed upload URL in Cloudflare R2 under `org:<orgId>:imports/<importId>.csv`, the client would send the file there directly, the tool would take the upload's reference instead of the CSV text, and the consumer would read the rows from R2. The file would never pass through the model, so the size limit could go up.

## How to run, test and deploy

- `npm ci`, then `npm test` (needs `TEST_DATABASE_URL` in `.db.vars`, see `.db.vars.example`).
- Create the resources once: `npx wrangler queues create learn-mcp-step-12-order-imports`, `npx wrangler queues create learn-mcp-step-12-order-imports-dlq`, `npx wrangler d1 create learn-mcp-step-12-auth`, `npx wrangler kv namespace create learn-mcp-step-12-cache`.
- Production, in a separate PowerShell window: `.\scripts\production.ps1 -Hyperdrive` (first time), `.\scripts\production.ps1 -Secret` (migrations, the auth secret, deploy), `.\scripts\production.ps1 -SkipDeploy -Seed <company ids>`.
- Test file: `samples/orders-import.csv` (12 rows: 7 good, 5 bad on lines 5, 6, 7, 8 and 12).
- The queues are in the Cloudflare dashboard under Storage & Databases, Queues.

## Tenant isolation

**Tenant isolation:** every queue message carries the tenant envelope, and before writing the consumer checks that the import belongs to that company and that user, then writes through `forTenant` under row-level security. `test/tenancy/import-isolation.test.ts` shows that a message naming another company writes into neither company, another company's customer and product ids read as unknown, and nobody can see an import they didn't start (`claude-3.png` shows Sara Mart refused Ali Traders' import ID).

**Authority at run time:** tests remove the user, and demote them to member, in the middle of an import. The batches already written stay, and the remaining batches are refused and not written, with the reason shown by `get_import_status`.

## Results

- 208 of 208 tests passed locally (Postgres 16 with pgvector 0.8.1). `import-isolation.test.ts` passed 7 of 7 on the Neon test branch.
- GitHub Actions runs the full suite on every push (`.github/workflows/step-12.yml`).
- Screenshots: `claude.png`, `claude-2.png`, `claude-3.png` (Sara Mart in Claude), `chatgpt.png`, `chatgpt-2.png` (Ali Traders in ChatGPT).
- Workers Free plan: queue messages are kept for 24 hours.

## Reflection

- **What I learned:** Importing my company's past orders from a CSV showed me how Cloudflare Queues handles background work. The MCP tool splits the rows into batches, adds them to the queue, and returns an import ID. The same Worker's `queue()` handler processes those batches in the background and saves the orders in Neon, so I can keep using the chat while the import runs.
- **What was hard and how I got past it:** I initially expected a notification when the import finished. Asking "How is that import going? Show me the failed rows" helped me understand what the import ID is for. It confirms that the job was accepted and gives `get_import_status` a way to look up how many rows succeeded, which rows failed, and why.
- **What I will learn next on my own:** I want to test what happens when the queue delivers the same batch twice. I'll process a small batch, replay it with the same import ID and row numbers, and check that the order count in Neon stays the same and the import's rows aren't recorded twice. That would let me verify idempotency myself: a retry can finish the work without creating duplicate orders.
