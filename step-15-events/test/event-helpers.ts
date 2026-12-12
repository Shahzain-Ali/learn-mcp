import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { vi } from "vitest";
import worker from "../src/index";
import { EVENT_DLQ, EVENT_QUEUE } from "../src/event-publisher";
import { eventMessage, type EventMessage } from "../src/events";
import { sign } from "../src/webhook-sign";
import { asOwner, callTool, ownerOne, rpc, type TestUser } from "./helpers";

// ---------------------------------------------------------------------------
// Test helpers for events (step 15).
//
// THE FAKE INTERNET. fetch is replaced (vi.spyOn) so no test touches the
// network. It answers two kinds of request:
//   - DNS over HTTPS (cloudflare-dns.com): from a table of host -> addresses,
//     so a test can make a host resolve to a private address;
//   - POSTs to webhook receivers: each receiver URL has a behaviour (echo the
//     verification challenge, answer 200, 500, 410, a redirect...) and every
//     POST it gets is recorded, with its headers and exact body.
//
// THE QUEUE BY HAND. As for imports (step 12), events go to a queue nobody
// consumes in tests; deliverEvents() hands messages to the Worker's real
// queue() handler, so a test can deliver the same message twice.
// ---------------------------------------------------------------------------

export const EVENTS_CLIENT = { extensions: { "io.modelcontextprotocol/events": {} } };

/** A valid whsec_ secret (32 random bytes). */
export function newSecret(): string {
  return `whsec_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))}`;
}

export type Received = { url: string; headers: Record<string, string>; body: string; json: any };
export type Behaviour = "ok" | "no-echo" | "500" | "410" | "redirect" | "throw";

export type FakeInternet = {
  /** Every POST a receiver got, in order. */
  received: Received[];
  /** POSTs to one receiver URL that were events (not control messages). */
  eventsAt: (url: string) => Received[];
  /** Sets how a receiver answers from now on. */
  behave: (url: string, behaviour: Behaviour) => void;
  /** Makes a host resolve to these addresses. */
  dns: (host: string, addresses: string[]) => void;
  /** All fetch calls (the options include redirect). */
  calls: () => { url: string; init?: RequestInit }[];
  restore: () => void;
};

/** Public addresses for the receivers the tests use, unless a test says otherwise. */
const DEFAULT_DNS: Record<string, string[]> = {
  "hooks.ali.example.com": ["93.184.216.34"],
  "hooks.sara.example.com": ["93.184.216.35"],
  "hooks.dedicated.example.com": ["93.184.216.36"],
  "hooks.other.example.com": ["93.184.216.37"],
};

export function fakeInternet(): FakeInternet {
  const received: Received[] = [];
  const behaviours = new Map<string, Behaviour>();
  const dnsTable = new Map(Object.entries(DEFAULT_DNS));
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const parsed = new URL(url);
    if (parsed.hostname === "cloudflare-dns.com") {
      const name = parsed.searchParams.get("name")!;
      const type = parsed.searchParams.get("type");
      const addresses = (dnsTable.get(name) ?? []).filter((a) => (type === "AAAA" ? a.includes(":") : !a.includes(":")));
      return Response.json({ Status: 0, Answer: addresses.map((data) => ({ type: type === "AAAA" ? 28 : 1, data })) });
    }
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = String(init?.body ?? "");
    let json: any = null;
    try {
      json = JSON.parse(body);
    } catch {
      /* not JSON */
    }
    received.push({ url, headers, body, json });
    const behaviour = behaviours.get(url) ?? "ok";
    if (behaviour === "throw") throw new TypeError("connection refused");
    if (behaviour === "500") return new Response("nope", { status: 500 });
    if (behaviour === "410") return new Response("gone", { status: 410 });
    if (behaviour === "redirect") return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
    if (json?.type === "verification") return behaviour === "no-echo" ? Response.json({ ok: true }) : Response.json({ challenge: json.challenge });
    return new Response(null, { status: 204 });
  });
  return {
    received,
    eventsAt: (url) => received.filter((r) => r.url === url && r.json && !r.json.type),
    behave: (url, behaviour) => void behaviours.set(url, behaviour),
    dns: (host, addresses) => void dnsTable.set(host, addresses),
    calls: () => spy.mock.calls.map(([input, init]) => ({ url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url, init })),
    restore: () => spy.mockRestore(),
  };
}

/** Calls an events/* method as `user`, from a client that declares the extension. */
export const eventsRpc = (user: TestUser, method: string, params: Record<string, unknown>): Promise<any> => rpc(method, params, undefined, user.token, EVENTS_CLIENT);

export const subscribe = (user: TestUser, url: string, secret: string, name = "order.created", extra: Record<string, unknown> = {}) =>
  eventsRpc(user, "events/subscribe", { name, arguments: {}, delivery: { mode: "webhook", url, secret }, cursor: null, ...extra });

export const poll = (user: TestUser, cursor: string | null, name = "order.created", extra: Record<string, unknown> = {}) =>
  eventsRpc(user, "events/poll", { name, arguments: {}, cursor, ...extra });

/** Places one order through the real create_order tool. */
export async function placeOrder(user: TestUser, items: { product_id: number; quantity: number }[], customer_id = 1, order_date?: string): Promise<any> {
  const result = await callTool("create_order", { customer_id, items, ...(order_date ? { order_date } : {}) }, user.token);
  if (result.isError) throw new Error(`create_order failed: ${result.content[0].text}`);
  return result.structuredContent;
}

/** The company's outbox rows, oldest first (read as the owner). */
export const outbox = async (user: TestUser): Promise<any[]> =>
  (await asOwner((db) => db.query("SELECT event_id, name, data, user_id, request_id, published_at FROM event_outbox WHERE org_id = $1 ORDER BY seq", [user.orgId]), user.database)).rows;

/** The queue message create_order sent for one of its events, rebuilt from the outbox row. */
export async function messageFor(user: TestUser, eventId: string): Promise<EventMessage> {
  const row = await ownerOne("SELECT user_id, request_id FROM event_outbox WHERE org_id = $1 AND event_id = $2", [user.orgId, eventId], user.database);
  if (!row) throw new Error(`no event ${eventId} for this company`);
  return eventMessage({ orgId: user.orgId, userId: row.user_id, requestId: row.request_id }, eventId);
}

let messageCount = 0;

/** Hands `bodies` to the Worker's queue() handler as one batch, and returns what it acked and retried. */
export async function deliverEvents(bodies: unknown[], queue = EVENT_QUEUE, attempts = 1) {
  const batch = createMessageBatch(
    queue,
    bodies.map((body) => ({ id: `evt-msg-${++messageCount}`, timestamp: Date.now(), attempts, body })),
  );
  const ctx = createExecutionContext();
  await (worker.queue as ExportedHandlerQueueHandler<Env>)(batch, env, ctx);
  return getQueueResult(batch, ctx);
}

export const deliverEventDeadLetters = (bodies: unknown[]) => deliverEvents(bodies, EVENT_DLQ, 4);

/** Checks a delivery's Standard Webhooks signature the way a receiver must. */
export async function signatureValid(received: Received, secret: string): Promise<boolean> {
  const expected = await sign(secret, received.headers["webhook-id"]!, Number(received.headers["webhook-timestamp"]), received.body);
  return received.headers["webhook-signature"]!.split(" ").includes(expected);
}

/** Sets the company's monthly target in its playbook (as the owner, like an admin's update_company_playbook). */
export async function setTarget(user: TestUser, pkr: number): Promise<void> {
  await asOwner(
    (db) =>
      db.query(
        `INSERT INTO company_playbooks (org_id, monthly_target_pkr, updated_by) VALUES ($1, $2, 'test')
         ON CONFLICT (org_id) DO UPDATE SET monthly_target_pkr = EXCLUDED.monthly_target_pkr`,
        [user.orgId, pkr],
      ),
    user.database,
  );
}
