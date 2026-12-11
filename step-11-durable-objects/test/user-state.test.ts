import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { tenantObjectName } from "../src/tenant-context";
import { DRAFT_TTL_MS, WINDOW_MS, WRITE_LIMIT, type Draft, type UserState } from "../src/user-state";
import { callTool, failed, failureText, ownerOne, userWithSales, type TestUser } from "./helpers";

// ---------------------------------------------------------------------------
// STEP 11: the UserState Durable Object. A draft order built over several
// tool calls (each call is its own HTTP request, like separate chat messages),
// submitted to Neon, cleaned up by an alarm, and an exact per-user limit.
// ---------------------------------------------------------------------------

/** The user's own object, exactly as the tools reach it. */
const stateOf = (user: TestUser) => env.USER_STATE.get(env.USER_STATE.idFromName(tenantObjectName(user)));

/** A customer and two products of the user's own company (demo data). */
async function ids(user: TestUser) {
  const customer = (await ownerOne("SELECT customer_id FROM customers WHERE org_id = $1 ORDER BY customer_id LIMIT 1", [user.orgId])).customer_id as number;
  const rows = await ownerOne("SELECT array_agg(product_id ORDER BY product_id) AS ids FROM products WHERE org_id = $1", [user.orgId]);
  return { customer, products: rows.ids as number[] };
}

const orderCount = async (user: TestUser) => (await ownerOne("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [user.orgId])).n as number;

describe("a draft order over several messages", () => {
  it("keeps the customer and products between calls, adds quantities up, changes and removes a product", async () => {
    const rep = await userWithSales("rep");
    const { customer, products } = await ids(rep);

    expect((await callTool("view_draft", {}, rep.token)).structuredContent.has_draft).toBe(false);
    await callTool("add_to_draft", { customer_id: customer }, rep.token); // "it's for this customer"
    await callTool("add_to_draft", { product_id: products[0], quantity: 5 }, rep.token); // "add 5 of the tea"
    await callTool("add_to_draft", { product_id: products[0], quantity: 3 }, rep.token); // "3 more"
    const added = await callTool("add_to_draft", { product_id: products[1], quantity: 2 }, rep.token);
    expect(added.isError).toBeFalsy();

    const view = (await callTool("view_draft", {}, rep.token)).structuredContent;
    expect(view.customer.customer_id).toBe(customer);
    expect(view.items.map((i: any) => [i.product_id, i.quantity])).toEqual([
      [products[0], 8],
      [products[1], 2],
    ]);
    expect(view.items.every((i: any) => typeof i.product === "string" && i.line_total_pkr === i.list_price_pkr * i.quantity)).toBe(true);
    expect(view.estimated_total_pkr).toBe(view.items.reduce((s: number, i: any) => s + i.line_total_pkr, 0));
    expect(view.ready_to_submit).toBe(true);
    expect(Date.parse(view.expires_at) - Date.parse(view.updated_at)).toBe(DRAFT_TTL_MS);

    await callTool("add_to_draft", { product_id: products[0], quantity: 4, replace_quantity: true }, rep.token);
    await callTool("add_to_draft", { product_id: products[1], quantity: 0, replace_quantity: true }, rep.token);
    const after = (await callTool("view_draft", {}, rep.token)).structuredContent;
    expect(after.items.map((i: any) => [i.product_id, i.quantity])).toEqual([[products[0], 4]]);
  });

  it("refuses unknown ids, impossible quantities and bad input, and leaves the draft as it was", async () => {
    const rep = await userWithSales("rep");
    const { products } = await ids(rep);
    await callTool("add_to_draft", { product_id: products[0], quantity: 9_000 }, rep.token);

    const unknown = await callTool("add_to_draft", { product_id: 999_999, quantity: 1 }, rep.token);
    expect(unknown.isError).toBe(true);
    expect(failureText({ result: unknown })).toMatch(/not found.*The draft was not changed/s);
    const tooMany = await callTool("add_to_draft", { product_id: products[0], quantity: 2_000 }, rep.token);
    expect(failureText({ result: tooMany })).toMatch(/most per product is 10000/);
    for (const args of [{}, { product_id: products[0] }, { quantity: 1 }, { product_id: products[0], quantity: 0 }, { product_id: products[0], quantity: -1 }]) {
      expect(failed({ result: await callTool("add_to_draft", args, rep.token) }), JSON.stringify(args)).toBe(true);
    }
    const view = (await callTool("view_draft", {}, rep.token)).structuredContent;
    expect(view.items).toEqual([expect.objectContaining({ product_id: products[0], quantity: 9_000 })]);
    expect(view.ready_to_submit).toBe(false);
    expect(view.missing).toContain("a customer");
  });

  it("holds at most 20 different products, like create_order", async () => {
    const rep = await userWithSales("rep");
    const stub = stateOf(rep);
    for (let id = 1; id <= 20; id++) expect((await stub.changeDraft({ add: { product_id: id, quantity: 1 } })).ok).toBe(true);
    const full = await stub.changeDraft({ add: { product_id: 21, quantity: 1 } });
    expect(full).toMatchObject({ ok: false });
    expect((await stub.getDraft())!.items).toHaveLength(20);
  });

  it("clear_draft throws the draft away", async () => {
    const rep = await userWithSales("rep");
    const { products } = await ids(rep);
    await callTool("add_to_draft", { product_id: products[0], quantity: 1 }, rep.token);
    expect((await callTool("clear_draft", {}, rep.token)).structuredContent).toEqual({ cleared: true });
    expect((await callTool("clear_draft", {}, rep.token)).structuredContent).toEqual({ cleared: false });
    expect((await callTool("view_draft", {}, rep.token)).structuredContent.has_draft).toBe(false);
  });
});

describe("submit_draft", () => {
  it("writes the order to Neon like create_order, then clears the draft", async () => {
    const rep = await userWithSales("rep");
    const { customer, products } = await ids(rep);
    await callTool("add_to_draft", { customer_id: customer, product_id: products[0], quantity: 2 }, rep.token);
    await callTool("add_to_draft", { product_id: products[1], quantity: 1 }, rep.token);
    const before = await orderCount(rep);

    const submitted = await callTool("submit_draft", {}, rep.token);
    expect(submitted.isError, failureText({ result: submitted })).toBeFalsy();
    const order = submitted.structuredContent;
    expect(order.customer_id).toBe(customer);
    expect(order.items.map((i: any) => [i.product_id, i.quantity])).toEqual([
      [products[0], 2],
      [products[1], 1],
    ]);
    expect(submitted.content[0].text).toMatch(/The draft was cleared/);
    expect(await orderCount(rep)).toBe(before + 1);
    const saved = await ownerOne("SELECT count(*)::int AS n FROM order_items WHERE org_id = $1 AND order_id = $2", [rep.orgId, order.order_id]);
    expect(saved.n).toBe(2);
    expect((await callTool("view_draft", {}, rep.token)).structuredContent.has_draft).toBe(false);
    // Nothing left to submit: no second order.
    expect((await callTool("submit_draft", {}, rep.token)).isError).toBe(true);
    expect(await orderCount(rep)).toBe(before + 1);
  });

  it("creates nothing and KEEPS the draft when the order can't be saved", async () => {
    const rep = await userWithSales("rep");
    const { customer, products } = await ids(rep);
    // No customer yet.
    await callTool("add_to_draft", { product_id: products[0], quantity: 1 }, rep.token);
    expect(failureText({ result: await callTool("submit_draft", {}, rep.token) })).toMatch(/no customer yet/);
    // A product that disappeared after it was added (written straight into the object).
    await callTool("add_to_draft", { customer_id: customer }, rep.token);
    await stateOf(rep).changeDraft({ add: { product_id: 999_999, quantity: 1 } });
    const before = await orderCount(rep);
    const failedSubmit = await callTool("submit_draft", {}, rep.token);
    expect(failureText({ result: failedSubmit })).toMatch(/999999 not found.*The draft was kept/s);
    expect(await orderCount(rep)).toBe(before);
    const kept = await stateOf(rep).getDraft();
    expect(kept!.items).toHaveLength(2);
    // The failed submit released its claim: the next submit fails for the same reason, not "already being submitted".
    expect(failureText({ result: await callTool("submit_draft", {}, rep.token) })).toMatch(/not found/);
    expect((await callTool("view_draft", {}, rep.token)).structuredContent.missing).toContain("product 999999 no longer exists: remove it");
  });

  it("two submits at the same moment create ONE order", async () => {
    const rep = await userWithSales("rep");
    const { customer, products } = await ids(rep);
    await callTool("add_to_draft", { customer_id: customer, product_id: products[0], quantity: 1 }, rep.token);
    const before = await orderCount(rep);
    const results = await Promise.all([1, 2, 3].map(() => callTool("submit_draft", {}, rep.token)));
    expect(results.filter((r) => !r.isError)).toHaveLength(1);
    expect(await orderCount(rep)).toBe(before + 1);
  });

  it("keeps an item added while the order was being saved", async () => {
    const rep = await userWithSales("rep");
    const { customer, products } = await ids(rep);
    const stub = stateOf(rep);
    await stub.changeDraft({ customer_id: customer, add: { product_id: products[0]!, quantity: 1 } });
    const claim = await stub.beginSubmit();
    expect(claim.ok).toBe(true);
    await stub.changeDraft({ add: { product_id: products[1]!, quantity: 1 } }); // arrives mid-submit
    expect(await stub.endSubmit((claim as { draft: Draft }).draft.version, true)).toBe(false);
    expect((await stub.getDraft())!.items).toHaveLength(2);
  });
});

describe("the alarm", () => {
  it("is set 24 hours after the last change, and clears a draft nobody touched for 24 hours", async () => {
    const rep = await userWithSales("rep");
    const stub = stateOf(rep);
    await stub.changeDraft({ add: { product_id: 1, quantity: 1 } });
    const draft = (await stub.getDraft())!;
    expect(await runInDurableObject(stub, (_o: UserState, state) => state.storage.getAlarm())).toBe(draft.updated_at + DRAFT_TTL_MS);

    // Pretend the last change was 25 hours ago, then let the alarm run now.
    await runInDurableObject(stub, (_o: UserState, state) => state.storage.kv.put("draft", { ...draft, updated_at: Date.now() - DRAFT_TTL_MS - 3_600_000 }));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.getDraft()).toBeNull();
    // An idle user's object keeps nothing at all.
    expect(await runInDurableObject(stub, (_o: UserState, state) => [...state.storage.kv.list()].length)).toBe(0);
  });

  it("keeps a draft that was changed recently, and keeps the last minute's call times", async () => {
    const rep = await userWithSales("rep");
    const stub = stateOf(rep);
    await stub.changeDraft({ add: { product_id: 1, quantity: 1 } });
    await stub.hitWriteLimit();
    await runInDurableObject(stub, (_o: UserState, state) => state.storage.setAlarm(Date.now()));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.getDraft()).not.toBeNull();
    expect(await runInDurableObject(stub, (_o: UserState, state) => state.storage.kv.get<number[]>("write-calls")!.length)).toBe(1);
    expect(await runInDurableObject(stub, (_o: UserState, state) => state.storage.getAlarm())).not.toBeNull();
  });
});

describe("the per-user write limit", () => {
  it(`lets exactly ${WRITE_LIMIT} of 25 truly simultaneous calls through`, async () => {
    const rep = await userWithSales("rep");
    const stub = stateOf(rep);
    const results = await Promise.all(Array.from({ length: 25 }, () => stub.hitWriteLimit()));
    expect(results.filter((r) => r.allowed)).toHaveLength(WRITE_LIMIT);
    for (const r of results.filter((r) => !r.allowed)) {
      expect((r as { retryAfterSeconds: number }).retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect((r as { retryAfterSeconds: number }).retryAfterSeconds).toBeLessThanOrEqual(WINDOW_MS / 1000);
    }
  });

  it("through the tools: 25 simultaneous add_to_draft calls add exactly 20 units; the rest get a clear, recoverable error", async () => {
    const rep = await userWithSales("rep");
    const { products } = await ids(rep);
    const results = await Promise.all(Array.from({ length: 25 }, () => callTool("add_to_draft", { product_id: products[0], quantity: 1 }, rep.token)));
    const refused = results.filter((r) => r.isError);
    expect(refused).toHaveLength(25 - WRITE_LIMIT);
    for (const r of refused) expect(r.content[0].text).toMatch(/Rate limit reached: at most 20 write actions per user every 60 seconds\. add_to_draft was NOT run\. Try again in \d+ seconds/);
    // Read-only tools still work, and the refused calls changed nothing.
    const view = await callTool("view_draft", {}, rep.token);
    expect(view.isError).toBeFalsy();
    expect(view.structuredContent.items[0].quantity).toBe(WRITE_LIMIT);
  });

  it("counts a sliding minute: calls older than 60 seconds no longer count", async () => {
    const rep = await userWithSales("rep");
    const stub = stateOf(rep);
    const old = Date.now() - WINDOW_MS - 1_000;
    await runInDurableObject(stub, (_o: UserState, state) => state.storage.kv.put("write-calls", Array.from({ length: WRITE_LIMIT }, () => old)));
    expect(await stub.hitWriteLimit()).toMatchObject({ allowed: true, remaining: WRITE_LIMIT - 1 });
  });

  it("is per user: one rep at the limit doesn't block a colleague", async () => {
    const rep = await userWithSales("rep");
    const colleague = await userWithSales("colleague");
    const stub = stateOf(rep);
    for (let i = 0; i < WRITE_LIMIT; i++) await stub.hitWriteLimit();
    expect((await stub.hitWriteLimit()).allowed).toBe(false);
    expect((await stateOf(colleague).hitWriteLimit()).allowed).toBe(true);
  });
});
