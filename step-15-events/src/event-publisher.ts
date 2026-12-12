import { env } from "cloudflare:workers";
import { CompanyEvents, type DeliveryError, type Subscription } from "./company-events";
import { EVENT_BY_ID_SQL, EventMessage, MARK_PUBLISHED_SQL, WAITING_EVENTS_SQL, ThresholdReachedData, eventMessage, toOccurrence, type EventOccurrence, type OccurrenceRow } from "./events";
import { errorCode, forEachTenant, forTenant, type Db } from "./tenant";
import { DATABASES, rightNow, tenantEnvelope, tenantObjectName, type TenantContext, type TenantEnvelope } from "./tenant-context";
import { runTool, type ToolOutput } from "./tool-result";
import { guardUrl, type Resolver } from "./url-guard";
import { randomToken, signedHeaders } from "./webhook-sign";

// ---------------------------------------------------------------------------
// PUBLISHING EVENTS (step 15): from the outbox to the subscribers.
//
//   runOrderWrite   runs create_order / submit_draft in ONE transaction (order
//                   + outbox rows), and only AFTER the commit sends the new
//                   event ids to the events queue. If that send fails the
//                   order still stands and its events wait in the outbox.
//   sweepOutbox     the cron (every 2 minutes): events still unpublished after
//                   2 minutes go to the queue again. Runs as a service, with no
//                   person behind it, company by company under row-level security.
//   handleEventBatch the queue consumer: for each message, checks the
//                   envelope against the event's own row, then POSTs the event,
//                   signed, to every live webhook subscriber IN THAT COMPANY,
//                   each re-checked as a member right before the POST. A
//                   message that couldn't reach everyone is retried, and the
//                   "delivered" marks make sure nobody gets it twice.
//   handleEventDeadLetters  after 3 retries: stamps the event as published
//                   (given up) so the sweep stops sending it. Poll and
//                   list_recent_events still show it.
//
// A slow or broken client only ever slows this consumer, never a tool call.
// ---------------------------------------------------------------------------

export const EVENT_QUEUE = "learn-mcp-step-15-events";
export const EVENT_DLQ = "learn-mcp-step-15-events-dlq";
/** How long one webhook POST may take before it counts as a timeout. */
export const DELIVERY_TIMEOUT_MS = 5000;

/** The company's CompanyEvents object, named from the company id alone. The only way code reaches one. */
export function companyEventsFor(tenant: Pick<TenantContext, "orgId">): DurableObjectStub<CompanyEvents> {
  return env.COMPANY_EVENTS.get(env.COMPANY_EVENTS.idFromName(tenantObjectName({ orgId: tenant.orgId, userId: "-" }, "company")));
}

/** Sends event ids to the queue. Never throws: a failed send is picked up by the sweep. */
export async function queueEvents(envelope: TenantEnvelope, eventIds: string[]): Promise<boolean> {
  if (eventIds.length === 0) return true;
  try {
    await env.EVENTS.sendBatch(eventIds.map((id) => ({ body: eventMessage(envelope, id) })));
    return true;
  } catch (error) {
    console.error("Events could not be queued; the sweep will send them", { orgId: envelope.orgId, requestId: envelope.requestId, count: eventIds.length, code: errorCode(error) });
    return false;
  }
}

/** A tool that saves an order: one transaction for the order and its events, then the events to the queue. */
export async function runOrderWrite(tool: string, tenant: TenantContext, run: (db: Db) => Promise<ToolOutput & { events: string[] }>) {
  let events: string[] = [];
  const result = await runTool(tool, tenant, async (db) => {
    const output = await run(db);
    events = output.events;
    return { text: output.text, data: output.data };
  });
  // Only here is the transaction committed (runTool returned without an error).
  if (!("isError" in result) && events.length) await queueEvents(tenantEnvelope(tenant), events);
  return result;
}

// ---- the sweep ----

type Waiting = { event_id: string; user_id: string; request_id: string };

/**
 * Sends every event still unpublished after 2 minutes back to the queue.
 * It runs with no person behind it, so it acts as a SERVICE: it lists the
 * companies from the auth database, then asks each company for its own
 * waiting events under that company's row-level security. No query ever
 * reaches across companies. Returns how many events it sent.
 */
export async function sweepOutbox(send: (messages: EventMessage[]) => Promise<void> = async (m) => void (await env.EVENTS.sendBatch(m.map((body) => ({ body }))))): Promise<number> {
  const companies = (
    await env.AUTH_DB.prepare(`SELECT o.id AS org_id, coalesce(t.database, 'shared') AS database FROM organization o LEFT JOIN tenants t ON t.org_id = o.id`).all<{ org_id: string; database: string }>()
  ).results;
  let sent = 0;
  for (const database of DATABASES) {
    const orgIds = companies.filter((c) => c.database === database).map((c) => c.org_id);
    const waiting = await forEachTenant(database, orgIds, async (orgId, db) => (await db.query<Waiting>(WAITING_EVENTS_SQL, [orgId])).rows);
    const messages = [...waiting].flatMap(([orgId, rows]) => rows.map((w) => eventMessage({ orgId, userId: w.user_id, requestId: w.request_id }, w.event_id)));
    // sendBatch takes at most 100 messages per call.
    for (let i = 0; i < messages.length; i += 100) await send(messages.slice(i, i + 100));
    sent += messages.length;
  }
  // The audit trail says who did it: the service, not a person.
  console.log("Outbox sweep", { service: "outbox-sweep", companies: companies.length, sent });
  return sent;
}

// ---- the consumer ----

type EventRow = OccurrenceRow & { user_id: string; request_id: string; published: boolean };

/** What happened to one subscriber for one event. */
export type Outcome = "delivered" | "duplicate" | "failed" | "gave_up" | "removed_member" | "blocked_url";

export type DeliveryDeps = { resolve?: Resolver; now?: () => number };

/** Handles one batch from the events queue. */
export async function handleEventBatch(batch: MessageBatch<unknown>, deps: DeliveryDeps = {}): Promise<void> {
  for (const message of batch.messages) {
    const parsed = EventMessage.safeParse(message.body);
    if (!parsed.success) {
      console.error("Event message dropped: not a valid message", { id: message.id });
      message.ack();
      continue;
    }
    try {
      const done = await publishOne(parsed.data, deps);
      if (done) message.ack();
      else message.retry({ delaySeconds: Math.min(60, 10 * message.attempts) });
    } catch (error) {
      console.error("Event publish failed; will retry", { orgId: parsed.data.envelope.orgId, requestId: parsed.data.envelope.requestId, eventId: parsed.data.eventId, code: errorCode(error) });
      message.retry({ delaySeconds: Math.min(60, 10 * message.attempts) });
    }
  }
}

/**
 * Publishes one event. Returns true when it is finished with (every
 * subscriber got it, or was given up on), false to retry later.
 */
export async function publishOne(message: EventMessage, deps: DeliveryDeps = {}): Promise<boolean> {
  const { orgId, userId, requestId } = message.envelope;
  // Which database the company uses, right now. No company = nothing to publish.
  const { database } = await rightNow(orgId, userId);
  if (!database) {
    console.error("Event dropped: unknown company database", { orgId, requestId, eventId: message.eventId });
    return true;
  }
  const tenant = { orgId, database };
  // THE ENVELOPE CHECK: the event must exist IN THIS COMPANY (row-level
  // security plus org_id = $1) and have been written under this same envelope.
  // A forged or crossed-over message finds nothing and delivers nothing.
  const row = await forTenant(tenant, async (db) => (await db.query<EventRow>(EVENT_BY_ID_SQL, [orgId, message.eventId])).rows[0]);
  if (!row || row.user_id !== userId || row.request_id !== requestId) {
    console.error("Event dropped: no such event for this envelope", { orgId, requestId, eventId: message.eventId });
    return true;
  }
  if (row.published) return true; // already done (a duplicate message)

  const events = companyEventsFor({ orgId });
  const occurrence = toOccurrence(row);
  // The threshold guard: one fan-out per month and threshold, whatever the queue does.
  if (occurrence.name === "sales.threshold_reached") {
    const data = ThresholdReachedData.parse(occurrence.data);
    // A retry of the SAME message must still reach the subscribers it missed,
    // so the claim is keyed to the event: claiming twice for one event is fine.
    const first = await events.claimThreshold(data.month, data.thresholdPkr);
    if (!first && !(await anyPending(events, occurrence))) {
      await markPublished(tenant, message.eventId);
      return true;
    }
  }

  const subscribers = await events.subscribersOf(occurrence.name);
  let allDone = true;
  for (const subscription of subscribers) {
    const outcome = await deliverTo(events, orgId, subscription, occurrence, deps);
    if (outcome === "failed") allDone = false;
  }
  if (allDone) await markPublished(tenant, message.eventId);
  return allDone;
}

/** Whether some live subscriber hasn't got this event yet (so a retry still has work to do). */
async function anyPending(events: DurableObjectStub<CompanyEvents>, occurrence: EventOccurrence): Promise<boolean> {
  for (const s of await events.subscribersOf(occurrence.name)) if (!(await events.wasDelivered(s.id, occurrence.eventId))) return true;
  return false;
}

async function markPublished(tenant: { orgId: string; database: (typeof DATABASES)[number] }, eventId: string): Promise<void> {
  await forTenant(tenant, (db) => db.query(MARK_PUBLISHED_SQL, [tenant.orgId, eventId]));
}

/** One event to one subscriber, with every check right before the POST. */
export async function deliverTo(
  events: DurableObjectStub<CompanyEvents>,
  orgId: string,
  subscription: Subscription,
  occurrence: EventOccurrence,
  deps: DeliveryDeps = {},
): Promise<Outcome> {
  if (await events.wasDelivered(subscription.id, occurrence.eventId)) return "duplicate";

  // AUTHORITY AT DELIVERY TIME: still a member of this company, right now?
  const { role } = await rightNow(orgId, subscription.userId);
  if (!role) {
    const removed = await events.removeMember(subscription.userId);
    for (const s of removed) await sendTerminated(s, "You are no longer a member of this company.", deps);
    console.log("Subscriptions ended: member removed", { orgId, subscriptions: removed.length });
    return "removed_member";
  }

  // The URL again, now: its host may point somewhere else since subscribe time.
  const guard = await guardUrl(subscription.url, deps.resolve);
  if (!guard.ok) {
    await events.recordDelivery(subscription.id, occurrence.eventId, "connection_refused");
    console.warn("Delivery skipped: callback URL failed the check", { orgId, subscriptionId: subscription.id, reason: guard.reason });
    return "blocked_url";
  }

  const body = JSON.stringify({ ...occurrence, cursor: null }); // serialized ONCE: the signature covers these exact bytes
  const error = await post(subscription, occurrence.eventId, body, deps);
  if (error === "gave_up") {
    await events.giveUp(subscription.id, occurrence.eventId);
    return "gave_up";
  }
  await events.recordDelivery(subscription.id, occurrence.eventId, error);
  return error === null ? "delivered" : "failed";
}

/** The secrets that sign right now: the current one, plus the previous during a rotation. */
function signingSecrets(subscription: Subscription, now: number): string[] {
  return subscription.previousSecret && (subscription.previousUntil ?? 0) > now ? [subscription.secret, subscription.previousSecret] : [subscription.secret];
}

/** POSTs one signed body. null = accepted (2xx); "gave_up" = refused for good (410/413). */
export async function post(subscription: Subscription, webhookId: string, body: string, deps: DeliveryDeps = {}): Promise<DeliveryError | "gave_up" | null> {
  const now = deps.now?.() ?? Date.now();
  const headers = await signedHeaders(signingSecrets(subscription, now), webhookId, body, subscription.id, now);
  let response: Response;
  try {
    // redirect "manual": a 3xx is NOT followed (it could point at an internal address).
    response = await fetch(subscription.url, { method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS) });
  } catch (error) {
    return error instanceof Error && error.name === "TimeoutError" ? "timeout" : "connection_refused";
  }
  await response.body?.cancel(); // we never read the receiver's body (no response oracle)
  if (response.status >= 200 && response.status < 300) return null;
  if (response.status === 410 || response.status === 413) return "gave_up";
  // 3xx (not followed) is reported as http_4xx, the closest category the extension allows.
  return response.status >= 500 ? "http_5xx" : "http_4xx";
}

/** Tells a subscriber its subscription has ended (best effort, signed like any delivery). */
async function sendTerminated(subscription: Subscription, reason: string, deps: DeliveryDeps): Promise<void> {
  const guard = await guardUrl(subscription.url, deps.resolve);
  if (!guard.ok) return;
  const body = JSON.stringify({ type: "terminated", error: { code: -32024, message: "Forbidden", data: { reason } } });
  await post(subscription, `msg_terminated_${randomToken(12)}`, body, deps).catch(() => undefined);
}

/** After the last retry: the event is given up on for webhooks, so the sweep stops sending it. */
export async function handleEventDeadLetters(batch: MessageBatch<unknown>): Promise<void> {
  for (const message of batch.messages) {
    const parsed = EventMessage.safeParse(message.body);
    if (parsed.success) {
      const { orgId, userId, requestId } = parsed.data.envelope;
      try {
        const { database } = await rightNow(orgId, userId);
        if (database) await markPublished({ orgId, database }, parsed.data.eventId);
        console.error("Event given up after retries; still visible to poll and list_recent_events", { orgId, requestId, eventId: parsed.data.eventId });
      } catch (error) {
        console.error("Dead-letter event could not be marked", { orgId, requestId, eventId: parsed.data.eventId, code: errorCode(error) });
        message.retry();
        continue;
      }
    }
    message.ack();
  }
}
