# Step 00: Readiness check: my notes

Live URL: none. Step 00 sets up my environment and deploys nothing.

## What I did

- Forked `panaversity/learn-mcp` to `Shahzain-Ali/learn-mcp` and cloned it to `E:\learn-mcp` with GitHub Desktop (`origin` = my fork, `upstream` = the bootcamp).
- Set up the Claude project "MCP CCDV-F Bootcamp" with my local folder, my GitHub fork and the instruction "Never commit or push: I review, commit and push in GitHub Desktop."
- Took the seven checks one at a time, with Claude checking each answer against the README's answer key.

## Tool versions (Windows PowerShell)

| Tool | Version | Note |
| --- | --- | --- |
| Node.js | v24.23.0 | Was v24.12.0, older than the required 24.22.1, so I upgraded with the Node 24 LTS installer |
| npm | 11.6.2 | |
| git | 2.52.0.windows.1 | |
| Wrangler (`npx wrangler --version`) | 4.171.0 | |

## The seven checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Yes, once this commit, the `step-00-done` tag and the push are on my fork | Nothing extra |
| 2. The terminal | Yes, after a correction: an environment variable lives in one terminal window (session) until it is closed, not in a folder | Nothing extra |
| 3. Reading TypeScript | Yes, after a wording fix: validation fails, so `parsed.success` is false and the early return runs | Nothing extra |
| 4. HTTP, JSON and APIs | Yes: `200 OK`, `application/json; charset=utf-8`, `"default_branch": "main"`, 404 for a missing repo | Nothing extra |
| 5. SQL basics | Yes, with a hint on `JOIN` and the order SQL runs its clauses in (FROM/JOIN, WHERE, GROUP BY, SELECT). Result: `Karachi Foods | 500` | Worked through the query step by step with Claude; book 19.3 for review |
| 6. Keeping secrets safe | Yes, after a correction: locally from `.dev.vars`, in production from `wrangler secret put NEON_URL`; after a leak, rotate first (new key and revoke the old one) | Nothing extra |
| 7. Working with Claude in a Claude project | Yes: plan before acting, each command approved by me, `build-mcp-server` started myself (answer: a remote server over Streamable HTTP), Claude's access checked against my settings, no commits by Claude | Nothing extra |

## Decisions

- **Least access for Claude.** An instruction is not a permission, so I turned the GitHub connector off in this chat (Option 2). I will review each step's needs and grant access per step.
- **Line endings.** Claude's Linux shell showed about 50 files as modified, but the only difference was CRLF vs LF. GitHub Desktop's Changes tab was clean, so there was nothing to commit or fix.
- **Only `NOTES.md` changes** in this step; the bootcamp's `README.md` files stay untouched.

## One change I made to Claude's proposal

Claude asked all its questions in one message. I changed that to one question at a time, so each answer was checked and corrected before moving on and gaps didn't pile up. It caught three slips while they were still fresh (checks 2, 3 and 6).

## Tenant isolation

Not applicable yet. Step 00 has no server or data. Companies and roles arrive in step 4, and cross-tenant tests start in step 7.

## Reflection

- **What I learned:** why we use a remote MCP server over Streamable HTTP, that `.dev.vars` is Cloudflare's local equivalent of an `.env` file, and how to set production secrets with `wrangler secret put`.
- **What was hard and how I got past it:** nothing was particularly difficult, but SQL's execution order and how `JOIN` works took time. What helped most was walking through each step with an example: `FROM` and `JOIN`, then `WHERE`, then `GROUP BY`, and finally `SELECT`.
- **What I will learn next on my own:** practise `JOIN` and `GROUP BY` with a few examples of my own, using book lesson 19.3, before step 5.
