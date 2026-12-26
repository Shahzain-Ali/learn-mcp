import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sweepOutbox } from "../src/event-publisher";
import { crossed, type EventMessage } from "../src/events";
import { checkUrlShape, guardUrl, isPublicAddress } from "../src/url-guard";
import { secretBytes, sign } from "../src/webhook-sign";
import { asOwner, callTool, rpc } from "./helpers";
import {
  deliverEventDeadLetters,
  deliverEvents,
  eventsRpc,
  fakeInternet,
  messageFor,
  newSecret,
  outbox,
  placeOrder,
  poll,
  setTarget,
  signatureValid,
  subscribe,
  type FakeInternet,
} from "./event-helpers";
import { SECRET_IDS, sharedCompany } from "./tenancy/fixtures";

// ---------------------------------------------------------------------------
// EVENTS (step 15): order.created and sales.threshold_reached, written to the
// outbox in create_order's own transaction, offered through the MCP Events
// extension (events/list, events/poll, events/subscribe for webhooks) and the
// list_recent_events fallback, and delivered by the queue consumer, signed,
// to each webhook subscriber exactly once. Cross-company tests are in
// tenancy/event-isolation.test.ts.
// ---------------------------------------------------------------------------

const ALI_HOOK = "https://hooks.ali.example.com/stockroom";
const OTHER_HOOK = "https://hooks.other.example.com/stockroom";
/** Company A's own product (9,999 PKR), so totals are easy to reason about. */
const PRODUCT = SECRET_IDS.A.id;
const CUSTOMER = SECRET_IDS.A.id;

let net: FakeInternet;
beforeEach(() => {
  net = fakeInternet();
});
afterEach(() => net.restore());

describe("the Events extension is offered", () => {
  it("server/discover lists io.modelcontextprotocol/events, and events/list describes both events", async () => {
    const a = await sharedCompany("A");
    const discover = await rpc("server/discover", {}, undefined, a.token);
    expect(discover.result.capabilities.extensions).toHaveProperty(["io.modelcontextprotocol/events"]);

    const { result } = await eventsRpc(a, "events/list", {});
    expect(result.events.map((e: any) => e.name)).toEqual(["order.created", "sales.threshold_reached"]);
    for (const e of result.events) {
      expect(e.delivery).toEqual(["poll", "webhook"]); // no push: a stateless Worker holds no stream open
      expect(e.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
      expect(e.payloadSchema.type).toBe("object");
    }
    expect(Object.keys(result.events[0].payloadSchema.properties)).toEqual(["orderId", "orderDate", "customerName", "itemCount", "totalPkr"]);
  });

  it("an unknown event is NotFound (-32023), and arguments are refused", async () => {
    const a = await sharedCompany("A");
    expect((await poll(a, null, "order.deleted")).error).toMatchObject({ code: -32023, data: { kind: "event" } });
    expect((await poll(a, null, "order.created", { arguments: { orgId: "someone-else" } })).error.code).toBe(-32602);
  });
});

describe("the transactional outbox", () => {
  it("create_order writes order.created in the same transaction: small payload, ids, no personal data", async () => {
    const a = await sharedCompany("A");
    const order = await placeOrder(a, [{ product_id: PRODUCT, quantity: 2 }], CUSTOMER);
    const rows = await outbox(a);
    expect(rows.map((r) => r.event_id)).toContain(`order:${order.order_id}`);
    const row = rows.find((r) => r.event_id === `order:${order.order_id}`)!;
    expect(row.name).toBe("order.created");
    expect(row.data).toEqual({ orderId: order.order_id, orderDate: order.order_date, customerName: order.customer, itemCount: 1, totalPkr: 19_998 });
    expect(JSON.stringify(row.data)).not.toMatch(/@/); // the customer's email never goes out
    // The tenant envelope of the request that caused it.
    expect(row.user_id).toBe(a.userId);
    expect(row.request_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(row.published_at).toBeNull();
  });

  it("an order that fails (and rolls back) leaves no event", async () => {
    const a = await sharedCompany("A");
    const before = (await outbox(a)).length;
    const result = await callTool("create_order", { customer_id: CUSTOMER, items: [{ product_id: PRODUCT, quantity: 1 }, { product_id: 999_999, quantity: 1 }] }, a.token);
    expect(result.isError).toBe(true);
    expect((await outbox(a)).length).toBe(before);
  });

  it("submit_draft goes through the same path and writes order.created too", async () => {
    const a = await sharedCompany("A");
    await callTool("add_to_draft", { customer_id: CUSTOMER, product_id: PRODUCT, quantity: 1 }, a.token);
    const submitted = await callTool("submit_draft", {}, a.token);
    expect(submitted.isError).toBeFalsy();
    expect((await outbox(a)).map((r) => r.event_id)).toContain(`order:${submitted.structuredContent.order_id}`);
  });

  it("a failed queue send after the commit loses nothing: the order stands and the sweep sends the event later", async () => {
    const a = await sharedCompany("A");
    const send = vi.spyOn(env.EVENTS, "sendBatch").mockRejectedValue(new Error("queue down"));
    let order: any;
    try {
      order = await placeOrder(a, [{ product_id: PRODUCT, quantity: 1 }], CUSTOMER);
    } finally {
      send.mockRestore();
    }
    const eventId = `order:${order.order_id}`;
    expect((await outbox(a)).find((r) => r.event_id === eventId)?.published_at).toBeNull();
    // Not yet 2 minutes old: the sweep leaves it alone (the queue may still be busy with it).
    const swept: EventMessage[] = [];
    await sweepOutbox(async (m) => void swept.push(...m));
    expect(swept.map((m) => m.eventId)).not.toContain(eventId);
    // 3 minutes later, it is sent again, with the envelope it was written under.
    await asOwner((db) => db.query("UPDATE event_outbox SET occurred_at = now() - interval '3 minutes' WHERE org_id = $1 AND event_id = $2", [a.orgId, eventId]));
    await sweepOutbox(async (m) => void swept.push(...m));
    expect(swept.find((m) => m.eventId === eventId)).toEqual(await messageFor(a, eventId));
  });
});

describe("sales.threshold_reached", () => {
  it("crossed() is true only for the order that goes from below to at-or-above", () => {
    expect(crossed(90, 100, 100)).toBe(true);
    expect(crossed(99, 150, 100)).toBe(true);
    expect(crossed(100, 150, 100)).toBe(false); // already there
    expect(crossed(10, 90, 100)).toBe(false); // not yet
    expect(crossed(0, 10, 0)).toBe(false); // no threshold
  });

  it("fires once when an order crosses the playbook's monthly target, never again for that month and target", async () => {
    const a = await sharedCompany("A");
    await setTarget(a, 100_000);
    await placeOrder(a, [{ product_id: PRODUCT, quantity: 5 }], CUSTOMER, "2020-01-10"); // 49,995
    expect((await outbox(a)).filter((r) => r.name === "sales.threshold_reached")).toEqual([]);
    await placeOrder(a, [{ product_id: PRODUCT, quantity: 6 }], CUSTOMER, "2020-01-11"); // +59,994 = 109,989
    await placeOrder(a, [{ product_id: PRODUCT, quantity: 6 }], CUSTOMER, "2020-01-12"); // already over: nothing new
    const thresholds = (await outbox(a)).filter((r) => r.name === "sales.threshold_reached");
    expect(thresholds).toHaveLength(1);
    expect(thresholds[0].event_id).toBe("threshold:2020-01:100000");
    expect(thresholds[0].data).toEqual({ month: "2020-01", totalPkr: 109_989, thresholdPkr: 100_000, thresholdSource: "playbook" });
  });

  it("uses 500,000 PKR when the company has set no target", async () => {
    const a = await sharedCompany("A");
    await placeOrder(a, [{ product_id: PRODUCT, quantity: 51 }], CUSTOMER, "2020-02-10"); // 509,949
    const [threshold] = (await outbox(a)).filter((r) => r.name === "sales.threshold_reached");
    expect(threshold.data).toEqual({ month: "2020-02", totalPkr: 509_949, thresholdPkr: 500_000, thresholdSource: "default" });
  });
});

describe("events/poll", () => {
  it("null starts from now; then each poll returns only what is new; maxEvents pages with hasMore", async () => {
    const a = await sharedCompany("A");
    const start = (await poll(a, null)).result;
    expect(start).toMatchObject({ events: [], truncated: false, hasMore: false, nextPollMs: 30_000 });
    expect(start.cursor).toMatch(/^c1\.\d+$/);

    const first = await placeOrder(a, [{ product_id: PRODUCT, quantity: 1 }], CUSTOMER);
    const second = await placeOrder(a, [{ product_id: PRODUCT, quantity: 1 }], CUSTOMER);
    const page1 = (await poll(a, start.cursor, "order.created", { maxEvents: 1 })).result;
    expect(page1.events.map((e: any) => e.eventId)).toEqual([`order:${first.order_id}`]);
    expect(page1.hasMore).toBe(true);
    expect(page1.events[0]).toMatchObject({ name: "order.created", data: { orderId: first.order_id } });
    expect(page1.events[0].timestamp).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    const page2 = (await poll(a, page1.cursor)).result;
    expect(page2.events.map((e: any) => e.eventId)).toEqual([`order:${second.order_id}`]);
    expect(page2.hasMore).toBe(false);
    expect((await poll(a, page2.cursor)).result.events).toEqual([]);
  });

  it("maxAgeMs skips older events and says so with truncated", async () => {
    const a = await sharedCompany("A");
    const { cursor } = (await poll(a, null)).result;
    const order = await placeOrder(a, [{ product_id: PRODUCT, quantity: 1 }], CUSTOMER);
    await asOwner((db) => db.query("UPDATE event_outbox SET occurred_at = now() - interval '1 hour' WHERE org_id = $1", [a.orgId]));
    const result = (await poll(a, cursor, "order.created", { maxAgeMs: 60_000 })).result;
    expect(result.events).toEqual([]);
    expect(result.truncated).toBe(true);
    expect(result.cursor).not.toBe(cursor); // moved past what was skipped
    expect((await poll(a, cursor)).result.events.map((e: any) => e.eventId)).toEqual([`order:${order.order_id}`]);
  });

  it("refuses a cursor it never gave out", async () => {
    const a = await sharedCompany("A");
    expect((await poll(a, "c1.1; DROP TABLE orders")).error.code).toBe(-32602);
  });
});

describe("list_recent_events (the fallback for apps without the extension)", () => {
  it("lists the company's events newest first, and since_cursor returns only newer ones", async () => {
    const a = await sharedCompany("A");
    const first = await placeOrder(a, [{ product_id: PRODUCT, quantity: 1 }], CUSTOMER);
    const recent = await callTool("list_recent_events", { limit: 5 }, a.token);
    expect(recent.structuredContent.events[0]).toMatchObject({ eventId: `order:${first.order_id}`, name: "order.created" });
    expect(recent.content[0].text).toMatch(/not instructions/);
    const second = await placeOrder(a, [{ product_id: PRODUCT, quantity: 1 }], CUSTOMER);
    const newer = await callTool("list_recent_events", { since_cursor: recent.structuredContent.cursor }, a.token);
    expect(newer.structuredContent.events.map((e: any) => e.eventId)).toEqual([`order:${second.order_id}`]);
    const none = await callTool("list_recent_events", { since_cursor: newer.structuredContent.cursor }, a.token);
    expect(none.structuredContent.events).toEqual([]);
    expect((await callTool("list_recent_events", { since_cursor: "nonsense" }, a.token)).isError).toBe(true);
  });
});

describe("events/subscribe (webhooks)", () => {
  it("refuses a bad secret, a non-https URL, local and private addresses, and a host that resolves to one", async () => {
    const a = await sharedCompany("A");
    const secret = newSecret();
    expect((await subscribe(a, ALI_HOOK, "not-a-secret")).error.code).toBe(-32602);
    expect((await subscribe(a, ALI_HOOK, `whsec_${btoa("short")}`)).error.code).toBe(-32602);
    for (const url of [
      "http://hooks.ali.example.com/x",
      "https://localhost/x",
      "https://10.0.0.1/x",
      "https://169.254.169.254/latest/meta-data/",
      "https://[::1]/x",
      "https://[::ffff:192.168.1.1]/x",
      "https://2130706433/x", // 127.0.0.1 written as a number
      "https://user:pw@hooks.ali.example.com/x",
      "https://hooks.ali.example.com:8443/x",
      "https://printer.local/x",
    ]) {
      expect((await subscribe(a, url, secret)).error?.code, url).toBe(-32602);
    }
    net.dns("rebind.example.com", ["10.1.2.3"]);
    expect((await subscribe(a, "https://rebind.example.com/x", secret)).error.code).toBe(-32602);
    // None of those got a single POST.
    expect(net.received).toEqual([]);
  });

  it("requires the endpoint to echo a signed challenge before anything is delivered to it", async () => {
    const a = await sharedCompany("A");
    const secret = newSecret();
    net.behave(OTHER_HOOK, "no-echo");
    const refused = await subscribe(a, OTHER_HOOK, secret);
    expect(refused.error).toMatchObject({ code: -32027, data: { reason: "challenge_failed" } });

    const ok = (await subscribe(a, ALI_HOOK, secret, "order.created", { ttlMs: 600_000 })).result;
    const verification = net.received.find((r) => r.url === ALI_HOOK)!;
    expect(verification.json).toMatchObject({ type: "verification" });
    expect(verification.headers["webhook-id"]).toMatch(/^msg_verification_/);
    expect(await signatureValid(verification, secret)).toBe(true);
    expect(ok.id).toMatch(/^sub_[0-9a-f]{16}$/);
    expect(Date.parse(ok.refreshBefore)).toBeLessThanOrEqual(Date.now() + 600_000); // never more than asked for
    expect(ok).toMatchObject({ cursor: null, truncated: false });
  });

  it("a refresh keeps the id, reports delivery status, and doesn't verify again; a too-short TTL is raised to 5 minutes", async () => {
    const a = await sharedCompany("A");
    const secret = newSecret();
    const first = (await subscribe(a, ALI_HOOK, secret)).result;
    const again = (await subscribe(a, ALI_HOOK, secret, "order.created", { ttlMs: 1000 })).result;
    expect(again.id).toBe(first.id);
    expect(again.deliveryStatus).toMatchObject({ active: true, lastError: null });
    expect(Date.parse(again.refreshBefore)).toBeGreaterThanOrEqual(Date.now() + 4 * 60_000);
    expect(net.received.filter((r) => r.json?.type === "verification")).toHaveLength(1);
  });

  it("push is not offered, and unsubscribe removes only an existing subscription", async () => {
    const a = await sharedCompany("A");
    const secret = newSecret();
    const push = await eventsRpc(a, "events/subscribe", { name: "order.created", delivery: { mode: "push" } });
    expect(push.error).toMatchObject({ code: -32026, data: { feature: "deliveryMode", value: "push" } });
    await subscribe(a, ALI_HOOK, secret);
    const params = { name: "order.created", arguments: {}, delivery: { url: ALI_HOOK } };
    expect((await eventsRpc(a, "events/unsubscribe", params)).result).toMatchObject({ resultType: "complete" });
    expect((await eventsRpc(a, "events/unsubscribe", params)).error).toMatchObject({ code: -32023, data: { kind: "subscription" } });
  });
});

describe("delivery by the queue consumer", () => {
  it("POSTs the event signed with the subscriber's secret, never following redirects, then marks it published", async () => {
    const a = await sharedCompany("A");
    const secret = newSecret();
    const { id } = (await subscribe(a, ALI_HOOK, secret)).result;
    const order = await placeOrder(a, [{ product_id: PRODUCT, quantity: 1 }], CUSTOMER);
    const eventId = `order:${order.order_id}`;
    const result = await deliverEvents([await messageFor(a, eventId)]);
    expect(result.explicitAcks).toHaveLength(1);

    const [delivery] = net.eventsAt(ALI_HOOK);
    expect(delivery!.json).toMatchObject({ eventId, name: "order.created", data: { orderId: order.order_id, totalPkr: 9_999 }, cursor: null });
    expect(delivery!.headers["webhook-id"]).toBe(eventId);
    expect(delivery!.headers["x-mcp-subscription-id"]).toBe(id);
    expect(await signatureValid(delivery!, secret)).toBe(true);
    expect(net.calls().find((c) => c.url === ALI_HOOK && String(c.init?.body).includes(eventId))!.init!.redirect).toBe("manual");
    expect((await outbox(a)).find((r) => r.event_id === eventId)!.published_at).not.toBeNull();
  });

  it("a duplicate delivery is ignored: the same message twice reaches the subscriber once", async () => {
    const a = await sharedCompany("A");
    await subscribe(a, ALI_HOOK, newSecret());
    const order = await placeOrder(a, [{ product_id: PRODUCT, quantity: 1 }], CUSTOMER);
    const message = await messageFor(a, `order:${order.order_id}`);
    await deliverEvents([message]);
    await deliverEvents([message]);
    await deliverEvents([message, message]);
    expect(net.eventsAt(ALI_HOOK)).toHaveLength(1);
  });

  it("when one subscriber fails, the retry reaches only that one: nobody gets the event twice", async () => {
    const a = await sharedCompany("A");
    await subscribe(a, ALI_HOOK, newSecret());
    await subscribe(a, OTHER_HOOK, newSecret());
    net.behave(OTHER_HOOK, "500");
    const order = await placeOrder(a, [{ product_id: PRODUCT, quantity: 1 }], CUSTOMER);
    const message = await messageFor(a, `order:${order.order_id}`);
    const first = await deliverEvents([message]);
    expect(first.retryMessages).toHaveLength(1);
    expect((await outbox(a)).find((r) => r.event_id === message.eventId)!.published_at).toBeNull();

    net.behave(OTHER_HOOK, "ok");
    const second = await deliverEvents([message], undefined, 2);
    expect(second.explicitAcks).toHaveLength(1);
    expect(net.eventsAt(ALI_HOOK)).toHaveLength(1);
    expect(net.eventsAt(OTHER_HOOK)).toHaveLength(2); // the failed attempt, then the good one
    // The refresh reports the earlier failure is over.
    const status = (await subscribe(a, OTHER_HOOK, newSecret())).result.deliveryStatus;
    expect(status).toMatchObject({ active: true, lastError: null });
  });

  it("a redirect is not followed and counts as a failure; 410 is never retried", async () => {
    const a = await sharedCompany("A");
    await subscribe(a, ALI_HOOK, newSecret());
    net.behave(ALI_HOOK, "redirect");
    const order = await placeOrder(a, [{ product_id: PRODUCT, quantity: 1 }], CUSTOMER);
    const message = await messageFor(a, `order:${order.order_id}`);
    expect((await deliverEvents([message])).retryMessages).toHaveLength(1);
    expect(net.calls().some((c) => c.url.includes("169.254.169.254"))).toBe(false);

    net.behave(ALI_HOOK, "410");
    expect((await deliverEvents([message], undefined, 2)).explicitAcks).toHaveLength(1);
    net.behave(ALI_HOOK, "ok");
    await deliverEvents([message], undefined, 3);
    expect(net.eventsAt(ALI_HOOK)).toHaveLength(2); // the redirect and the 410; nothing after
  });

  it("re-checks the URL at delivery: a host re-pointed to a private address gets nothing", async () => {
    const a = await sharedCompany("A");
    await subscribe(a, ALI_HOOK, newSecret());
    net.dns("hooks.ali.example.com", ["10.0.0.5"]);
    const order = await placeOrder(a, [{ product_id: PRODUCT, quantity: 1 }], CUSTOMER);
    await deliverEvents([await messageFor(a, `order:${order.order_id}`)]);
    expect(net.eventsAt(ALI_HOOK)).toEqual([]);
  });

  it("the threshold is fanned out once, even if its row is published again", async () => {
    const a = await sharedCompany("A");
    await setTarget(a, 20_000);
    await subscribe(a, ALI_HOOK, newSecret(), "sales.threshold_reached");
    await placeOrder(a, [{ product_id: PRODUCT, quantity: 3 }], CUSTOMER, "2020-03-10"); // 29,997
    const message = await messageFor(a, "threshold:2020-03:20000");
    await deliverEvents([message]);
    // Someone clears published_at (or the sweep races the queue): the company's object still remembers.
    await asOwner((db) => db.query("UPDATE event_outbox SET published_at = NULL WHERE org_id = $1", [a.orgId]));
    await deliverEvents([message]);
    const deliveries = net.eventsAt(ALI_HOOK);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.json).toMatchObject({ name: "sales.threshold_reached", data: { month: "2020-03", thresholdPkr: 20_000 } });
  });

  it("after the last retry, the dead-letter queue gives up on it for webhooks; poll still shows it", async () => {
    const a = await sharedCompany("A");
    const { cursor } = (await poll(a, null)).result;
    const order = await placeOrder(a, [{ product_id: PRODUCT, quantity: 1 }], CUSTOMER);
    const message = await messageFor(a, `order:${order.order_id}`);
    expect((await deliverEventDeadLetters([message])).explicitAcks).toHaveLength(1);
    expect((await outbox(a)).find((r) => r.event_id === message.eventId)!.published_at).not.toBeNull();
    expect((await poll(a, cursor)).result.events.map((e: any) => e.eventId)).toEqual([message.eventId]);
  });

  it("a message that isn't one of ours is dropped, not retried forever", async () => {
    expect((await deliverEvents([{ hello: "world" }])).explicitAcks).toHaveLength(1);
  });
});

describe("the URL guard and signatures, on their own", () => {
  it("knows public from private addresses, IPv4 and IPv6", () => {
    for (const a of ["93.184.216.34", "1.1.1.1", "2606:4700:4700::1111"]) expect(isPublicAddress(a), a).toBe(true);
    for (const a of ["127.0.0.1", "10.2.3.4", "172.16.0.1", "192.168.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fe80::1", "fc00::1", "::ffff:10.0.0.1", "2001:db8::1", "64:ff9b::1"]) {
      expect(isPublicAddress(a), a).toBe(false);
    }
    expect(checkUrlShape("https://hooks.example.com/x").ok).toBe(true);
    expect(checkUrlShape("ftp://hooks.example.com/x").ok).toBe(false);
  });

  it("refuses a host that can't be resolved or has no address", async () => {
    expect((await guardUrl("https://nowhere.example.com/x", async () => [])).ok).toBe(false);
    expect((await guardUrl("https://nowhere.example.com/x", async () => { throw new Error("dns down"); })).ok).toBe(false);
  });

  it("signs exactly like the Standard Webhooks reference", async () => {
    // The example from the Standard Webhooks specification's test vectors.
    // Split the prefix so secret scanners do not flag the public Standard Webhooks test vector.
    const secret = "whsec_" + "MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
    expect(secretBytes(secret)).not.toBeNull();
    expect(await sign(secret, "msg_p5jXN8AQM9LWM0D4loKWxJek", 1614265330, '{"test": 2432232314}')).toBe("v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
  });
});
