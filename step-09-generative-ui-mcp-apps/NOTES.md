https://learn-mcp-step-09.shahzain-ali.workers.dev/mcp

# Step 09: Generative UI with MCP Apps

## What I built

Three React widgets for the step 8 sales server, built with the standard `@modelcontextprotocol/ext-apps` APIs only (no ChatGPT-only or Claude-only code):

- **Orders table** for `list_orders`. Its **Load more** button calls `list_orders` again through the host (`app.callServerTool`) with the same filters and the next cursor.
- **Sales chart** for `get_sales_summary`: a bar chart by month, product or customer, with a **Show table** switch for exact numbers.
- **Order form** for the new read-only tool `open_order_form`. The user picks a customer and products, sees the total, and presses **Create order**; the form then calls `create_order` through the host.

Each widget is served as a `ui://stockroom/...` resource, and each tool points to its widget in `_meta.ui.resourceUri`. Every tool still returns a text answer, so apps that show no screens still work.

## Choices

- Each widget is bundled into one self-contained HTML file with esbuild (the bundler Wrangler already uses), about 875 KB each, mostly React and the MCP Apps client. Nothing loads from outside, so the host's default block-all content security policy fits.
- A plain SVG chart instead of a chart library, to keep the widgets small.
- A separate `open_order_form` tool, so opening the form never writes anything; only the user's **Create order** press calls `create_order`.
- Colours come from the host's theme variables, with light and dark fallbacks.
- These are fixed screens that the model picks per request (book lesson 20.10); composing screens from parts is step 19.
- Neon branch `step-09` was made from `step-08`. Local dev reuses `dev-08` because step 9 adds no migrations. I deleted `dev-06` to stay within the free plan's 10 branches.

## How to run, test and deploy

```powershell
npm ci
npm run build:widgets     # widgets/dist/*.html
npm run dev               # local Worker (builds the widgets first)
npm test                  # full suite (builds the widgets first)
npx vitest run test/tenancy/widget-isolation.test.ts   # the step's isolation test, on the Neon test branch
npm run deploy            # builds the widgets, then wrangler deploy
```

GitHub Actions (`.github/workflows/step-09.yml`) runs the typecheck and the full suite on every push.

## Tenant isolation

Tenant isolation: the widgets hold no data and no company; each is the same file for every company. Data reaches a widget only inside a tool result, which is already scoped to the company in the user's token. Every call a widget makes (Load more, Create order) goes back through `/mcp` with the user's own token, so the server resolves the company and re-checks the membership again, and row-level security refuses another company's customer or product ids. `test/tenancy/widget-isolation.test.ts` passed 8 of 8 on Neon, and the full suite passed 143 of 143 on a local Postgres. Live test: order #1086, created with the order form in Claude for Sara Mart's company, did not appear in Ali Traders's orders table in ChatGPT.

## Screenshots

`signin.png` (sign-in page), `claude.png` (orders table), `claude-2.png` (sales chart), `claude-3.png` (order created from the form), `claude-4.png` (the new order in the table), `chatgpt.png` (orders table for the other company, without #1086), `chatgpt-2.png` (sales chart). Tested on claude.ai and ChatGPT, not on Claude Desktop.

## Reflection

1. What did I learn? I learned how to connect an MCP tool to a React widget and display my company's sales data inside the chat. The orders table and monthly sales chart are bundled as `ui://` resources. Each tool supplies structured data, so the same widget can display fresh results each time I ask.
2. What was challenging? The confusing part was understanding what "generative UI" meant in practice. Trying "Show my latest orders" and "Chart my sales by month" helped me follow the flow. The model chooses a tool based on my request, and the chat app renders the widget linked to that tool. I define the table columns and chart layout ahead of time.
3. What's next? Learn how to serve reusable skills through MCP. I'd like to turn my monthly sales check into a shared review procedure, then add a company-specific rule, such as flagging orders above 80,000 PKR. That would let me test whether the assistant follows the signed-in company's playbook.
