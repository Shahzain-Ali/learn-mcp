import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eventMessage } from "../../src/events";
import { callTool, tokenFor, type TestUser } from "../helpers";
import {
  deliverEvents,
  eventsRpc,
  fakeInternet,
  messageFor,
  newSecret,
  outbox,
  placeOrder,
  poll,
  signatureValid,
  subscribe,
  type FakeInternet,
} from "../event-helpers";
import { memberOf, SECRET_IDS, threeCompanies } from "./fixtures";

// ---------------------------------------------------------------------------
// EVENT ISOLATION (step 15): events and subscriptions never cross companies.
// Three companies: A and C share the shared database, B is dedicated (its own
// database). Each subscribes a webhook of its own; each orders; each must hear
// only its own events, by webhook, by events/poll and by list_recent_events.
// Also: a forged queue message can't deliver another company's event, nobody
// can remove another's subscription, a removed member stops receiving, the
// same person in two companies gets two separate subscriptions, and a
// duplicate delivery is ignored.
// ---------------------------------------------------------------------------

const HOOK = { A: "https://hooks.ali.example.com/a", B: "https://hooks.dedicated.example.com/b", C: "https://hooks.sara.example.com/c" } as const;

let a: TestUser;
let b: TestUser;
let c: TestUser;
let net: FakeInternet;
const secrets = { A: newSecret(), B: newSecret(), C: newSecret() };

beforeAll(async () => {
  ({ a, b, c } = await threeCompanies());
});
beforeEach(() => {
  net = fakeInternet();
});
afterEach(() => net.restore());

const own = (label: keyof typeof SECRET_IDS) => [{ product_id: SECRET_IDS[label].id, quantity: 1 }];

describe("webhooks reach only subscribers in the event's own company", () => {
  it("A's order reaches A's webhook only; B's (dedicated database) reaches B's only", async () => {
    for (const [user, label] of [[a, "A"], [b, "B"], [c, "C"]] as const) expect((await subscribe(user, HOOK[label], secrets[label])).result.id).toMatch(/^sub_/);

    const orderA = await placeOrder(a, own("A"), SECRET_IDS.A.id);
    await deliverEvents([await messageFor(a, `order:${orderA.order_id}`)]);
    const orderB = await placeOrder(b, own("B"), SECRET_IDS.B.id);
    await deliverEvents([await messageFor(b, `order:${orderB.order_id}`)]);

    expect(net.eventsAt(HOOK.A).map((r) => r.json.data.orderId)).toEqual([orderA.order_id]);
    expect(net.eventsAt(HOOK.B).map((r) => r.json.data.orderId)).toEqual([orderB.order_id]);
    expect(net.eventsAt(HOOK.C)).toEqual([]);
    // Each signed with its own subscriber's secret, and only that one.
    expect(await signatureValid(net.eventsAt(HOOK.A)[0]!, secrets.A)).toBe(true);
    expect(await signatureValid(net.eventsAt(HOOK.A)[0]!, secrets.C)).toBe(false);
    // The dedicated company's event row is in its own database, not the shared one.
    expect((await outbox(b)).map((r) => r.event_id)).toContain(`order:${orderB.order_id}`);
  });

  it("a forged or crossed-over queue message delivers nothing", async () => {
    await subscribe(c, HOOK.C, secrets.C);
    const orderA = await placeOrder(a, own("A"), SECRET_IDS.A.id);
    const real = await messageFor(a, `order:${orderA.order_id}`);
    // C's company on A's event: not found in C's company (row-level security + org_id = $1).
    const crossed = eventMessage({ orgId: c.orgId, userId: c.userId, requestId: real.envelope.requestId }, real.eventId);
    // A's company and event, but someone else's envelope.
    const forged = eventMessage({ orgId: a.orgId, userId: c.userId, requestId: "forged" }, real.eventId);
    const result = await deliverEvents([crossed, forged]);
    expect(result.explicitAcks).toHaveLength(2); // dropped, not retried
    expect(net.eventsAt(HOOK.C)).toEqual([]);
    expect(net.eventsAt(HOOK.A)).toEqual([]);
  });
});

describe("events/poll and list_recent_events show only the caller's company", () => {
  it("C never sees A's or B's events, even with A's cursor", async () => {
    const startA = (await poll(a, null)).result.cursor;
    const startC = (await poll(c, null)).result.cursor;
    const orderA = await placeOrder(a, own("A"), SECRET_IDS.A.id);
    await placeOrder(b, own("B"), SECRET_IDS.B.id);
    const orderC = await placeOrder(c, own("C"), SECRET_IDS.C.id);

    // Order ids are per company (A and C can both have order 5004), so each
    // order is told apart by its customer: each company's own secret customer.
    const customers = (events: any[]) => events.map((e) => e.data.customerName);
    expect(customers((await poll(a, startA)).result.events)).toEqual([orderA.customer]);
    expect(orderA.customer).toMatch(/A-Only Secret/);
    // A's cursor in C's hands is just a position in C's own stream.
    for (const cursor of [startA, startC, "c1.0"]) {
      const seenByC = customers((await poll(c, cursor)).result.events).join(" ");
      expect(seenByC, cursor).not.toMatch(/A-Only Secret|B-Only Secret/);
    }
    expect(customers((await poll(c, startC)).result.events)).toEqual([orderC.customer]);

    // The fallback tool: the same rule.
    const recentC = (await callTool("list_recent_events", { limit: 20 }, c.token)).structuredContent.events;
    const customerNames = recentC.map((e: any) => e.data.customerName ?? "").join(" ");
    expect(customerNames).toMatch(/C-Only Secret/);
    expect(customerNames).not.toMatch(/A-Only Secret|B-Only Secret/);
    const recentB = (await callTool("list_recent_events", { limit: 20 }, b.token)).structuredContent.events.map((e: any) => e.data.customerName ?? "").join(" ");
    expect(recentB).not.toMatch(/A-Only Secret|C-Only Secret/);
  });
});

describe("subscriptions belong to one member of one company", () => {
  it("another company can't remove (or even find) A's subscription", async () => {
    await subscribe(a, HOOK.A, secrets.A);
    const params = { name: "order.created", arguments: {}, delivery: { url: HOOK.A } };
    expect((await eventsRpc(c, "events/unsubscribe", params)).error.code).toBe(-32023);
    // A's subscription still works.
    const orderA = await placeOrder(a, own("A"), SECRET_IDS.A.id);
    await deliverEvents([await messageFor(a, `order:${orderA.order_id}`)]);
    expect(net.eventsAt(HOOK.A).map((r) => r.json.data.orderId)).toEqual([orderA.order_id]);
  });

  it("the same person in two companies gets two separate subscriptions, each hearing only its own company", async () => {
    // A's admin also joins C as a member, with a token for C.
    await env.AUTH_DB.prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`)
      .bind(crypto.randomUUID(), c.orgId, a.userId, new Date().toISOString())
      .run();
    const aInC: TestUser = { ...c, userId: a.userId, token: await tokenFor(a.userId, c.orgId) };
    const url = "https://hooks.other.example.com/one-person";
    const inA = (await subscribe(a, url, secrets.A)).result.id;
    const inC = (await subscribe(aInC, url, secrets.C)).result.id;
    expect(inA).not.toBe(inC);

    const orderC = await placeOrder(c, own("C"), SECRET_IDS.C.id);
    await deliverEvents([await messageFor(c, `order:${orderC.order_id}`)]);
    const got = net.eventsAt(url);
    expect(got).toHaveLength(1);
    expect(got[0]!.headers["x-mcp-subscription-id"]).toBe(inC);
    expect(await signatureValid(got[0]!, secrets.C)).toBe(true);
  });

  it("a member removed from the company stops receiving at once, and is told the subscription ended", async () => {
    const member = await memberOf(a, "leaver");
    const url = "https://hooks.other.example.com/leaver";
    await subscribe(member, url, secrets.A);
    await subscribe(a, HOOK.A, secrets.A);
    await env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ? AND organizationId = ?`).bind(member.userId, a.orgId).run();

    const orderA = await placeOrder(a, own("A"), SECRET_IDS.A.id);
    await deliverEvents([await messageFor(a, `order:${orderA.order_id}`)]);
    expect(net.eventsAt(url)).toEqual([]); // no event for someone who left
    expect(net.received.filter((r) => r.url === url && r.json?.type === "terminated")).toHaveLength(1);
    expect(net.eventsAt(HOOK.A).map((r) => r.json.data.orderId)).toContain(orderA.order_id);
    // And their old token can't subscribe or poll any more.
    expect((await subscribe(member, url, secrets.A)).error).toBeTruthy();
  });
});

describe("a duplicate delivery is ignored", () => {
  it("the same event delivered twice reaches each subscriber once", async () => {
    await subscribe(c, HOOK.C, secrets.C);
    const orderC = await placeOrder(c, own("C"), SECRET_IDS.C.id);
    const message = await messageFor(c, `order:${orderC.order_id}`);
    await deliverEvents([message, message]);
    await deliverEvents([message]);
    expect(net.eventsAt(HOOK.C).filter((r) => r.json.eventId === message.eventId)).toHaveLength(1);
  });
});
