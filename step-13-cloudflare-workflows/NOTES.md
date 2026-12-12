https://learn-mcp-step-13.shahzain-ai.workers.dev/mcp

# Step 13: Durable jobs with Cloudflare Workflows

## What I built

- A `generate_sales_report` Workflow (`src/report-workflow.ts`, class `SalesReportWorkflow`, bound as `REPORT_WORKFLOW` in the same Worker that serves `/mcp`). One run builds one company's year-end report as durable steps: `read orders page N` (50 orders per page, keyset paging), `compute totals` (by month, product and customer), `save report`, `wait for approval` (`step.waitForEvent`, 7 days, then the report expires) and `check approval and publish`. Each step's result is saved, a failed step is retried (3 retries, 5 s backoff), and a step that keeps failing marks the report failed.
- Three tools (`src/report-tools.ts`): `start_sales_report` returns a `run_id` straight away; `get_report_status` shows the status, the current stage, any reason, and the totals once saved; `approve_report` (company admins only) sends the approval event to the run.
- A `reports` table in Neon (`db/migrations/0012_reports.sql`) with row-level security forced and UPDATE granted only on the columns a run changes.

## Choices I made

- A Workflow, not a Queue or a Durable Object, because this is one job with ordered steps, a wait for a person and a status to check.
- The tool makes the `run_id` (it is also the Workflow instance id), so a retried step can never make a new one.
- At most one unfinished report per company and year (a partial unique index); asking again returns the same run.
- Reports are company-wide, so an admin can see and approve a member's report.
- Every step is idempotent: the page reads only read, `compute totals` is pure, and save, publish and end each update one row from a fixed status.
- Step 13 uses a new Neon project (`stockroom-2`, branch `step-13`), because the first project had all 10 of its free branches. `npm run db:migrate` now creates `stockroom_enterprise` when it is missing, and `scripts/production.ps1 -Hyperdrive` runs the migrations before it creates the two Hyperdrive configs.

## How to run, test and deploy

- `npm ci`, then `npm test` (needs `TEST_DATABASE_URL` in `.db.vars`, a test branch the suite may wipe).
- Production, in a separate PowerShell window, from this folder: fill `.wrangler\prod-database-url.txt` and `.wrangler\prod-app-password.txt`, then `.\scripts\production.ps1 -Hyperdrive` (first time), `.\scripts\production.ps1 -Secret` (D1 migrations, Neon migrations, auth secret, deploy) and `.\scripts\production.ps1 -SkipDeploy -Seed <company ids>`.
- Runs can be watched in the Cloudflare dashboard under Workflows, `learn-mcp-step-13-sales-report`.

## Tenant isolation

Tenant isolation: every Workflow run's params carry the tenant envelope (company, user, request id), never a role. Every step re-reads the person's rights in D1 and runs its queries through the tenant router for that company only. `get_report_status` and `approve_report` find runs only inside the caller's company, so another company's run id is "not found", like a made-up one, and no approval event is sent for it. Proof: 227 of 227 tests locally, `test/tenancy/workflow-isolation.test.ts` 8 of 8 on a Neon test branch, and `chatgpt-3.png` (Ali Traders asking for Sara Mart's run id gets "not found").

Authority at run time: right before publishing, the run checks that the approver is still an admin and the starter still a member. A test demotes the approver between approval and publish, and the report is not published (it ends as refused with the reason).

## Screenshots

- `claude.png`, `claude-2.png`, `claude-3.png`: Claude (Sara Mart) starts the 2026 report, checks it, approves it, and it is published.
- `chatgpt.png`, `chatgpt-2.png`, `chatgpt-3.png`: ChatGPT (Ali Traders) does the same, then asks for the other company's run id and is refused.

## Reflection

1. What did I learn? Starting my company's 2026 year-end sales report showed me how a Cloudflare Workflow carries one job across several tool calls. The start tool returns a run ID, and the workflow reads orders from Neon, calculates totals by month, product, and customer, and waits for approval before publishing. Each `step.do` saves its result so the workflow can resume from the last completed step.
2. What was challenging? I was initially unsure how a Cloudflare Workflow differed from the sales-review skill I built earlier. Using a run ID to request approval made the difference clear. The skill gives the model instructions for preparing a review. The workflow tracks a specific report, remembers that it is waiting, and resumes when `approve_report` sends the approval event for that run.
3. What will I learn next on my own? What happens if Neon saves the report but the workflow is interrupted before it records that the save step finished. I'll simulate that interruption in a test, let the step retry, and check that the run still has exactly one report and still requires approval before publication.
