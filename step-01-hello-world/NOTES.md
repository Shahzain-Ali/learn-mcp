# Step 01: Hello World: my notes

Live URL: https://learn-mcp-step-01.shahzain-ali.workers.dev/mcp

## What I built

A minimal, stateless remote MCP server for Stockroom, in TypeScript on Cloudflare Workers (Worker `learn-mcp-step-01`), served over Streamable HTTP at `/mcp`. It has two tools:

- `greet(name)`: returns a short greeting for one person.
- `get_time(timezone?)`: returns the current time in UTC or in an IANA timezone.

It uses Cloudflare's stateless `createMcpHandler` (`agents/mcp/server`) with MCP SDK v2 (`@modelcontextprotocol/server` 2.4.0, the version `agents` 0.35.0 lists as its peer dependency). A Vitest test, running in the Workers runtime through `@cloudflare/vitest-plugin`, sends 20 concurrent `greet` calls with different names and checks that each reply carries its own name and no other. Two more tests cover `get_time` with a valid and an invalid timezone.

## How to run, test and deploy (Windows PowerShell)

```powershell
cd E:\learn-mcp\step-01-hello-world
npm ci                  # install the exact versions in package-lock.json
npm run typecheck       # wrangler types && tsc (type-check only, no emit)
npm test                # Vitest in the Workers runtime
npm run dev             # local server at http://localhost:8787/mcp
npx @modelcontextprotocol/inspector   # in a second window: Streamable HTTP, the URL above
npx wrangler login      # once, with the bootcamp Cloudflare account
npm run deploy          # publishes https://learn-mcp-step-01.shahzain-ali.workers.dev/mcp
```

## Decisions

- **One handler, a new `McpServer` per request.** The handler is created once at module level because it holds no request data. Its factory builds a fresh `McpServer` and registers the tools on every request. Nothing about a request is kept in module scope, so any copy of the Worker can answer any request.
- **Zod 4 schemas for every input and output**, wrapped in `z.object(...)`, with limits (`name` is trimmed, 1 to 100 characters; `timezone` up to 64 characters). Each tool returns a short text summary plus `structuredContent`.
- **Annotations.** Both tools are `readOnlyHint: true`, so ChatGPT runs them without asking for confirmation. `greet` is idempotent; `get_time` is not, because its answer changes every second.
- **An invalid timezone returns a recoverable error** (`isError: true`) that names valid examples, instead of silently falling back to UTC, so the model can fix the call.
- **No secrets in this step.** `.dev.vars.example` holds only a comment. The generated `worker-configuration.d.ts` is git-ignored in this folder because `npm run typecheck` rebuilds it.
- **Two operating systems, one folder.** Claude's shell is Linux and mine is Windows, and native packages (workerd, esbuild) differ. Claude installed and tested in its own copy; I run `npm ci` in PowerShell before dev and deploy.
- **workers.dev subdomain:** `shahzain-ali`, short and shared by every step's URL.

## Corrections I needed

- A new `McpServer` is built for every **request**, not for every user: two requests from the same user each get their own instance.
- "Server" means two things here: the deployed Worker at the URL, which is always there, and the `McpServer` object the factory builds for one request and then discards.

## Tenant isolation

Not applicable yet: this step has no users, companies or stored data. Companies and roles arrive in step 4, and the cross-tenant test suite starts in step 7.

## Reflection

- **What I learned:** building `greet` showed me how an MCP tool works end to end: a client sends a name to `/mcp`, the server runs the tool, and the result comes back as a personalized greeting. I also learned that Cloudflare's `createMcpHandler` can be created once while its factory builds a fresh `McpServer` for every request.
- **What was hard and how I got past it:** at first it was confusing that I could share the handler but needed a new server instance each time. Walking through two `greet` calls arriving at the same time made it click: if both shared one server instance, the second could fail to connect while the first was still using it. That is also why the concurrency test sends 20 different names and checks each response against its own input.
- **What I will learn next on my own:** how to make tools easier for a model to use correctly, by practising descriptions that help the model pick the right tool, validating inputs with schemas, and returning structured results and errors the model can act on.

Where we stopped: step 01 built, tested, deployed and checked in Claude and ChatGPT; next is my review, commit, the `step-01-done` tag, push and the form.
