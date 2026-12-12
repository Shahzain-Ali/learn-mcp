https://learn-mcp-step-14.shahzain-ai.workers.dev/mcp

# Step 14: Long-running work with MCP Tasks

## What I built

- `generate_sales_report` (`src/report-tasks.ts`) builds a sales report over 1 to 36 months on the step 13 Workflow (`SalesReportWorkflow`). For a client that declares the Tasks extension (`io.modelcontextprotocol/tasks`), it answers at once with a task handle. The handle is the Workflow instance id, which is also the `run_id` of the report's row.
- The Tasks methods: `tasks/get` returns the task's status (`working`, `input_required`, `completed`, `failed` or `cancelled`) with a progress message, and the finished report as its result. `tasks/update` takes the answer to the confirmation form. `tasks/cancel` marks the task cancelled and terminates its Workflow run. The server lists the extension in `server/discover`.
- Progress: the Workflow counts the period's orders first, then writes progress after each page it reads (5% to 90%, then 100% when saved).
- Confirmation: a report over 12 months moves to `input_required` with an elicitation form that states its size (months and number of orders). The run waits with `step.waitForEvent` (1 day, then cancelled), continues when the person who started it confirms through `tasks/update`, and is cancelled with a reason if they decline.
- A `TaskStatus` widget (`widgets/task-status/`) shows a progress bar, then the report (revenue by month, top products and customers). In clients without Tasks it follows the report with `get_report_status`.
- Fallback: `start_sales_report`, `get_report_status` and `approve_report` from step 13 still work, and `get_report_status` also reads report tasks.

## Choices I made

- I wrote the `tasks/get`, `tasks/update` and `tasks/cancel` handlers myself, because the MCP TypeScript SDK (2.4.0, and 2.5.0) has no server-side Tasks support yet; the official `@modelcontextprotocol/ext-tasks` package covers the client side.
- A task's whole state lives on its `reports` row and in its Workflow instance, never in the Worker's memory, so any copy of the Worker can answer for any task.
- The key of the confirmation request is an HMAC sealed to the company, the person and the task, so an answer built for someone else doesn't fit.
- Only the person who started a task may answer it; that person or a company admin may cancel it.
- A client without Tasks can't show the confirmation form, so `generate_sales_report` gives it at most 12 months and starts nothing for longer periods (the extension says a server must never return a task handle to a client that didn't declare Tasks).
- Migration `db/migrations/0013_report_tasks.sql` adds the report kind, period, order count, progress and the statuses `awaiting_confirmation`, `completed` and `cancelled`; the connector role may update only the order count, progress and last-change time among the new columns.
- Step 14 has its own Neon branch (`step-14` in the `stockroom-2` project) and its own D1, KV, queues, Hyperdrive configs and Workflow.

## Client support (12 Dec 2026)

- Claude: Anthropic announced Tasks as generally available for Pro, Max and Ultra on 24 Nov 2026. In my tests (claude.ai and Claude Desktop, Pro plan), Claude connected with protocol `2026-07-28` but declared only `io.modelcontextprotocol/ui`, not `io.modelcontextprotocol/tasks` (my server log: `extensions: ['io.modelcontextprotocol/ui'], tasks: false`). So Claude got the fallback: the 6-month report worked, and reports over 12 months were refused, after which Claude split them into 12-month reports.
- ChatGPT: no Tasks support, so the fallback is used: the report is followed with `get_report_status`, and reports over 12 months are refused.
- The Tasks path itself (task handle, progress, `input_required`, confirm, decline, cancel) is covered by the tests.

## How to run, test and deploy

- `npm ci`, then `npm test` (needs `TEST_DATABASE_URL` in `.db.vars`, a test branch the suite may wipe).
- `.\scripts\neon-test.ps1` (dev window): runs `test/tenancy/task-isolation.test.ts` on the Neon test branch.
- First time, in the dev window: `.\scripts\create-resources.ps1` (D1, KV, queues; prints the ids for `wrangler.jsonc`).
- Production, in a separate PowerShell window, from this folder: `.\scripts\prod-files.ps1` (fills and checks the two git-ignored `.wrangler\prod-*.txt` files), then `.\scripts\production.ps1 -Hyperdrive` (first time), `.\scripts\production.ps1 -Secret` (D1 migrations, Neon migrations, auth secret, deploy) and `.\scripts\production.ps1 -SkipDeploy -Seed <company ids>`.
- `.\scripts\git-push.ps1` commits and pushes this step; `.\scripts\git-push.ps1 -Tag` tags it after Actions is green.

## Tenant isolation

Tenant isolation: the company and person come only from the verified token. `tasks/get`, `tasks/update` and `tasks/cancel` look a task up only inside the caller's company (`org_id` in the query, backed by row-level security), so another company's task id gets exactly the same "not found" as a made-up one, nothing is sent to its run, and it is not terminated. Every run's params carry the tenant envelope (company, user, request id), never a role. Proof: 245 of 245 tests locally, `test/tenancy/task-isolation.test.ts` 6 of 6 on the Neon test branch, and `chatgpt-4.png` (Ali Traders asking for Sara Mart's run id gets "not found").

Authority at run time: when the answer to the confirmation arrives, the run's `check confirmation` step checks that it comes from the same company and person, and re-checks in D1 that this person is still a member, before it reads any order. A test removes the user while the task waits in `input_required`, and the task is cancelled with a clear reason instead of continuing.

## Screenshots

- `claude.png`: Claude (Sara Mart) runs the 6-month report (43 orders, 1,541,330 PKR) in the TaskStatus widget.
- `claude-2.png`, `claude-3.png`: Claude gets the fallback for 18 and 24 months (refused over 12 months, then split into 12-month reports).
- `claude-4.png`: Claude Desktop gets the same refusal for 18 months.
- `chatgpt.png`, `chatgpt-3.png`: ChatGPT (Ali Traders's company) runs the 6-month report and follows it with `get_report_status` until it is completed.
- `chatgpt-2.png`: ChatGPT's 18-month request is refused, and nothing is started.
- `chatgpt-4.png`: Ali Traders asks for Sara Mart's run id and gets "not found".

## Reflection

1. What did I learn? When I requested my company's June–November 2026 sales report, I used `get_report_status` to check its progress by run ID. That helped me understand what Step 14 adds to Step 13. The Cloudflare Workflow runs the report, and MCP Tasks gives a client a standard way to track the run and retrieve the finished report. `get_report_status` provides a fallback for clients that need it.
2. What was challenging? I had to understand when checking progress was enough and when the report needed an answer from me. The server pauses a report covering more than 12 months in `input_required`, and confirming it lets the same run continue. In my own Claude and ChatGPT tests, the 18-month request was refused instead, because neither client declared Tasks support, so I saw the pause and the confirmation only in the tests. Comparing that refusal with my six-month report, which finished normally, made the difference clear.
3. What do I want to learn on my own? To test cancellation while an 18-month report is waiting for confirmation. I'll cancel a test run, check that its status becomes `cancelled`, and verify that the underlying Workflow stops without producing a finished report.
