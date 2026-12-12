https://learn-mcp-step-15.shahzain-ai.workers.dev/mcp

# Step 15: Events

## What I built

Stockroom can now notify a sales team when someone places an order or the company reaches its monthly sales target. In ChatGPT, I created a Lahore Mart order in one chat and received the matching alert in a separate monitoring chat.

- `order.created` records the order ID, date, customer name, item count and total in PKR. Both `create_order` and `submit_draft` use this path. Bulk CSV imports skip these alerts to avoid flooding subscribers.
- `sales.threshold_reached` fires when an order takes monthly revenue from below the target to at or above it. The target comes from the company playbook. A missing or zero target uses the default of PKR 500,000.

## Choices I made

- **Save first, deliver later.** Neon saves the order and its event in `event_outbox` in one transaction. A rollback leaves neither behind. After commit, a Cloudflare Queue handles delivery so a slow webhook cannot hold up the order. A scheduled job checks for unpublished events every two minutes in case the first queue send failed.
- **One Durable Object per company.** A company-wide alert needs to reach every subscriber. I used `CompanyEvents`, named `org:<orgId>`, because I cannot enumerate the individual `UserState` objects. The trade-off is that all subscription traffic for a busy company goes through one object. It tracks subscriptions, threshold announcements and successful deliveries by subscription ID and event ID.
- **Retries and missed events.** A retry skips subscribers already marked as delivered. Receivers can also use the stable event ID to ignore a repeat. Webhooks do not replay history. Clients can catch up with `events/poll` or `list_recent_events` using their last cursor. I left streaming push out to avoid holding open a connection per subscriber.
- **Webhook verification.** The callback must echo a signed challenge before activation. The Worker signs deliveries with the subscriber's secret, checks the HTTPS destination again before sending and refuses redirects. One limitation remains. The Worker cannot pin the outgoing connection to the exact IP address it checked, so a DNS change between lookup and connection is a residual risk.

## Client support and live tests — 13 December 2026

I checked the [MCP client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) and [OpenAI's webhook documentation](https://developers.openai.com/plugins/build/mcp-events).

**Claude, Sara Mart.** I used the `list_recent_events` fallback. Claude retrieved the events by cursor. I did not verify native delivery in Claude.

**ChatGPT, Ali Trader.** The first monitoring request did not activate a subscription. I added `capabilities.events` to `server/discover` alongside `capabilities.extensions["io.modelcontextprotocol/events"]` and tested both declarations. After redeploying and refreshing the connector, I activated an `order.created` webhook in a Work chat with scheduled polling disabled. A separate chat created order #1088 for Lahore Mart. The monitoring chat received the matching PKR 9,600 alert at 1:14 AM PKT without a follow-up prompt.

**Threshold and cursor checks.** Each company started December with PKR 4,800 in sales after the first test order. I set a temporary target of PKR 5,800. Order #1087 added PKR 2,400, bringing sales to PKR 7,200. Each company saw one new order event and one threshold event. I reset each target to zero, leaving a playbook record where none existed before. Each history then had three distinct event IDs. Reading again from the returned cursor gave zero new events.

## Tenant isolation

The verified connection determines the company. The scheduled job lists companies in D1 and reads each outbox in a separate transaction under that company's row-level security. The delivery handler checks the queue message against the saved event and rechecks each subscriber's membership before sending. Removing the person who placed an order does not undo that order. A removed subscriber loses access to future deliveries.

I created Sara Mart's Lahore Mart order #1088 for **PKR 7,200** in Claude. Ali Trader saw zero new events after cursor `c1.6`. Its existing PKR 7,200 entry was a monthly sales total. Later, Ali Trader's own order #1088 was for **PKR 9,600**. Order IDs are company-scoped, so I compared the amounts and the sequence of events as well as the IDs.

## How to run, test and deploy

1. From `step-15-events`, run `npm ci`. Configure the ignored `.dev.vars` and `.db.vars` from their examples. Use a separate, disposable Neon branch for `TEST_DATABASE_URL` because the suite rebuilds its business tables.
2. Run `npm run typecheck` and `npm test`. Run `npm run dev` and check the local `/mcp` endpoint with MCP Inspector.
3. For the focused tests, run `npm test -- test/events.test.ts` and then `.\scripts\neon-test.ps1`. Run them separately because they share the test branch.
4. For a fresh deployment, run `.\scripts\create-resources.ps1` and set the D1 and KV IDs in `wrangler.jsonc`. In a separate production window, verify the Step 15 Neon host in `.\scripts\prod-files.ps1` before running it. Run `.\scripts\production.ps1 -Hyperdrive`, set both Hyperdrive IDs, then run `.\scripts\production.ps1 -Secret`. After signup, seed the two demo companies with `.\scripts\production.ps1 -SkipDeploy -Seed <aliId>,<saraId>`. For the discovery update I redeployed with `.\scripts\production.ps1`.

The initial full run reported **280/280** passing. The Neon event-isolation run passed **7/7** in 224.72 seconds. After the discovery change, typecheck and **28/28** focused Events tests passed in the updated build. The focused suite used a simulated webhook receiver to check signatures, challenge verification, duplicate handling and retries. The separate ChatGPT alert verified live delivery.

## Screenshots

| Evidence | Screenshots |
| --- | --- |
| Claude retrieved the order and threshold events, then checked the cursor | [Order](claude.png) · [Threshold](claude-2.png) · [Cursor](claude-3.png) |
| Sara Mart's order stayed out of Ali Trader's history | [Sara Mart order](claude-4.png) · [Ali Trader history](chatgpt-3.png) · [Cursor check](chatgpt-4.png) |
| ChatGPT showed both events and the target reset | [Threshold test](chatgpt-2.png) |
| ChatGPT delivered the alert to the monitoring chat | [Subscription](chatgpt-5.png) · [Order confirmation](chatgpt-6.png) · [Webhook alert](chatgpt.png) |

## Project defence

Recording link pending.

## Reflection

- **What I learned.** I learned how creating an order can trigger a notification in chat. The server saves the order and its `order.created` event in the same database transaction. A queue then handles delivery to subscribers. My test case was Lahore Mart's order #1088 for four bags of Basmati Rice. The alert showed the customer name, order ID and PKR 9,600 total.
- **What was hard and how I got past it.** The tricky part was proving that the webhook actually delivered the alert. Finding the order with `list_recent_events` would only show that the server recorded it. I requested a native webhook subscription and used a separate chat to place the order. The monitoring chat received the matching order ID without anyone asking it to check again.
- **What I will learn next on my own.** I want to test duplicate handling with a live webhook receiver I control. I'll replay a test event with the same event ID and check that it produces only one alert. Then I'll create a second order with the same customer and total but a new event ID. That one should produce its own alert.
