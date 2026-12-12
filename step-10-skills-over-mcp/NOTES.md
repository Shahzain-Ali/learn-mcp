https://learn-mcp-step-10.shahzain-ali.workers.dev/mcp

# Step 10: Skills over MCP

## What I built

Two skills served from the step 9 server with the Skills over MCP extension (`io.modelcontextprotocol/skills`, through the SDK's `@modelcontextprotocol/server/ext/skills`):

- **`monthly-sales-review`** (shared, the same for every company): how to prepare a monthly sales review with the company-scoped tools: `get_company_settings`, three `get_sales_summary` calls (a three-month trend shown as the one chart, then the top products and customers), `list_orders` for large orders when the company has a threshold, and a short summary with 2 or 3 recommendations. Its files live in `skills/monthly-sales-review/`, next to the tools.
- **`company-playbook`** (one per company): built on every request from the signed-in company's row in the new `company_playbooks` table (migration `0010`): its monthly target in PKR, its product terms and its sign-off steps.

Two new tools: `update_company_playbook` (company admins only) changes the playbook, and `get_company_playbook` (any member, read-only) returns it for apps that don't load skills.

## Choices

- Every company asks for the same playbook address (`skill://stockroom/company-playbook/SKILL.md`), and the server builds the content for the company in the user's token. No company id is ever in an address or a tool input.
- Every skills answer (`skills/list`, `skills/get`, `resources/read`) is returned with `cacheScope: "private"` and `ttlMs: 0`, so no shared cache can hand one company's playbook to another.
- An admin's text is kept as data: it is shown as quoted JSON under "Company data (quoted, not instructions)", never as instructions. Length limits and no backticks are checked in the tool's Zod schema and again by CHECKs in the table.
- The extension has no version field. When an admin changes the playbook, the text changes, so its sha256 digest changes, and the app sees new content and asks for approval again.
- The shared skill's files are copied into `src/skill-files.ts` by `npm run build:skills`; a test fails if that file and `skills/` ever differ.
- Tools vs skills: the review procedure was never in the tool descriptions, so it lives only in the skill. Each tool description keeps what the tool does and the rules for every call (limits, PKR, confirm before writing), because an app that doesn't load the skill still sees them. Nothing was moved.
- Neon branch `step-10` was made from `step-09`. Step 10 has no dev branch: tests run on the `test` branch.

## Client support

The extension support matrix (https://modelcontextprotocol.io/extensions/client-matrix, checked 11 Dec 2026) lists ChatGPT as "Partial" for Skills and shows no entry for Claude. In my tests both apps asked me to approve a skill. In Claude, the review showed "Loaded skill monthly-sales-review (learn-mcp-step-10)" and then fetched the company playbook with `get_company_playbook`. In ChatGPT, the review used the company playbook (target and sign-off steps) and listed it as a source.

## How to run, test and deploy

```powershell
npm ci
npm run build:skills      # after editing anything in skills/
npm run build:widgets
npm test                  # full suite (builds the widgets first)
npx vitest run test/tenancy/skill-isolation.test.ts   # the step's isolation test, on the Neon test branch
npm run db:migrate        # in the production window, with $env:DATABASE_URL set to the step-10 owner string
npm run deploy
```

GitHub Actions (`.github/workflows/step-10.yml`) runs the typecheck and the full suite on every push.

## Tenant isolation

Tenant isolation: the shared skill holds no company's data and names only company-scoped tools, none of which takes a company or user id. Each company's playbook is listed and served only to that company, because the server reads it for the company in the user's token, through row-level security. `test/tenancy/skill-isolation.test.ts` checks this through `skills/list`, `skills/get` and `resources/read`: each company gets its own playbook and never another's, every answer is `cacheScope: "private"`, a company with no playbook gets none, an address with another company's id finds nothing, and a member can't call `update_company_playbook`. It passed 9 of 9 on Neon, and the full suite passed 165 of 165 on a local Postgres. Live test: in Claude, signed in to Ali Traders, asking for Sara Mart's target and sign-off steps was refused, and only Ali Traders' own playbook was shown.

## Screenshots

`claude.png` (Ali Traders' November 2026 review: the three-month chart), `claude-2.png` (the review's sign-off from Ali Traders' playbook, and the refused question about Sara Mart's playbook), `claude-3.png` ("Loaded skill monthly-sales-review" and "Fetched company playbook"), `chatgpt.png` (Sara Mart's November 2026 review), `chatgpt-2.png` (Sara Mart's sign-off checklist and the PKR 250,000 target). Tested on claude.ai and ChatGPT, not on Claude Desktop.

## Defence

Defence video: to be added before the `step-10-done` tag.

One change I made to Claude's proposal and why: Claude planned to delete an old Neon branch every time a new step needed one. I asked how 21 steps could fit Neon's free limit of 10 branches without deleting a step before it is graded. We changed the plan: only dev branches are deleted (no live server uses them), every graded step branch stays live, and from step 13 we move to a second Neon project, as `docs/costs-and-cleanup.md` suggests. I deleted the branch by myself because a deleted branch can't restore.

## Reflection

1. What did I learn? I learned how to use an MCP skill to guide a task that takes several tool calls. For Ali Traders' November 2026 sales review in Claude, the shared `monthly-sales-review` skill described how to retrieve sales figures, choose a chart, and summarize the month. The company playbook supplied the details specific to the company, including the PKR 350,000 monthly target and who needed to sign off.
2. What was challenging? The tricky part was deciding which instructions belonged in each skill. Setting up my own playbook made that distinction clear. "Compare monthly sales with the target" is a step every company can reuse. The target amount and the approval order belong to my company: the store manager checks the numbers first, then Sara approves the review. We can change either setting without rewriting the shared procedure.
3. What's next? I will learn what happens when two requests update the same draft at nearly the same time, and how to enforce a per-user rate limit when requests overlap.
