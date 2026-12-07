Live URL: https://learn-mcp-step-02.shahzain-ali.workers.dev/mcp

# Step 02: Designing Good Tools: my notes

## What I built

The step 1 server now offers four notes tools instead of `greet` and `get_time`:

| Tool | What it does | Annotations |
|---|---|---|
| `create_note` | saves a note (`title` 1–120 chars, `body` 1–2,000) and returns it with a server-made id | not read-only, not destructive |
| `list_notes` | lists notes (id, title, date), 20 per page by default, with `limit` and `cursor` | `readOnlyHint` |
| `get_note` | reads one note in full by id | `readOnlyHint` |
| `delete_note` | deletes one note by id | `destructiveHint` |

Every tool returns structured content plus a short text summary. Bad input or an unknown id returns `isError` with a message that tells the model how to fix the call (for example "Call list_notes to see the notes that exist").

`src/bad-tools.ts` holds a deliberately bad version of `create_note`, and `TOOL-DESIGN.md` compares it with the good one.

## Choices I made

- **Notes live in Workers KV (binding `NOTES`), not in memory.** Cloudflare may answer each request from a different copy of the Worker, so memory can't keep notes between calls.
- **The server makes each note's id** (a UUID), so ids never collide and the model can't overwrite a note by choosing a key.
- **Title and date are stored as KV metadata**, so `list_notes` needs one KV call instead of one read per note.
- **`nextCursor` is left out on the last page instead of being `null`**, because a `["string","null"]` type is less portable across MCP clients (the Inspector warned about it).
- **The bad tool is not registered**, so it can't confuse the model during testing.
- **The tools reach KV through `import { env } from "cloudflare:workers"`**, because `createMcpHandler`'s factory doesn't receive `env`. This keeps the handler created once, at module level.

## How to run, test and deploy

```powershell
cd step-02-tool-design
npx wrangler kv namespace create learn-mcp-step-02-notes   # once; put the id in wrangler.jsonc
npm ci
npm run typecheck
npm test                                                   # 5 tests in the Workers runtime
npm run dev                                                # local KV; Inspector at http://localhost:8787/mcp
npm run deploy
```

## Testing in Claude and ChatGPT

All five test prompts picked the right tool in both clients (create, create, list, get, delete). ChatGPT used the server only after I turned it on with `@learn-mcp-step-02` once per chat; Claude found it by itself. Neither client asked me to approve `delete_note`: `destructiveHint` is only a hint, and the client decides whether to ask.

## Reflection

1. **What I learned.** I went from one `greet` tool to four notes tools backed by Cloudflare Workers KV. Trying prompts like "Jot down that I need to send Hamid the overdue invoice" and "What notes do I have?" showed me why tool descriptions and input schemas matter. The model has to turn everyday language into the right tool call, and KV lets it retrieve notes saved during earlier requests.
2. **What was challenging.** The duplicate Karachi Foods note made deletion trickier than creation. "Remove one copy" describes what I want, but the delete tool needs a specific note ID. Walking through the list-then-delete flow helped me understand why each note needs its own ID and why I should verify which note was removed.
3. **What's next.** In Step 03, I want to learn when to expose information as an MCP resource and when to package a reusable workflow as a prompt. Using the notes app as an example, I'd like to see how providing a note as context differs from calling a tool to look it up.
