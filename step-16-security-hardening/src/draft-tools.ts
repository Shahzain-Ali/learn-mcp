import { approvalFields, confirmAction } from "./confirmation";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createOrder, CreateOrderOutput } from "./order-tools";
import { FIND_CUSTOMER_SQL, FIND_PRODUCTS_SQL } from "./order-queries";
import { writeLimit } from "./rate-limit";
import type { Db } from "./tenant";
import { currentTenant, tenantEnvelope, type TenantContext } from "./tenant-context";
import { runOrderWrite } from "./event-publisher";
import { errorResult, runTool, ToolError, type ToolOutput } from "./tool-result";
import { DRAFT_MAX_ITEMS, DRAFT_TTL_MS, MAX_QUANTITY, type Draft } from "./user-state";
import { userStateFor } from "./user-state-client";

// ---------------------------------------------------------------------------
// DRAFT ORDERS (step 11): a rep builds an order over several messages.
// The draft lives in the user's own UserState Durable Object (never in the
// Worker's memory, never in Neon); the order itself is written to Neon only by
// submit_draft, through the same createOrder logic as create_order.
// None of these tools takes a company, user or object name: the object is
// always the caller's own (userStateFor, from the verified token).
// ---------------------------------------------------------------------------

const Id = z.number().int().positive().max(2_147_483_647);

const AddToDraftInput = z
  .object({
    customer_id: Id.optional().describe("Sets (or changes) the draft's customer: an existing customer's id (see get_sales_summary with group_by \"customer\")."),
    product_id: Id.optional().describe("A product to put in the draft: an existing product's id (see get_sales_summary with group_by \"product\" or find_products)."),
    quantity: z
      .number()
      .int()
      .min(0)
      .max(MAX_QUANTITY)
      .optional()
      .describe(`Units of product_id, 1 to ${MAX_QUANTITY}. Added to what the draft already has, unless replace_quantity is true.`),
    replace_quantity: z.boolean().optional().describe("true: set the product's quantity to `quantity` instead of adding to it. With quantity 0 it removes the product from the draft."),
  })
  .refine((i) => i.customer_id !== undefined || i.product_id !== undefined, { error: "Give a customer_id, a product_id with a quantity, or both." })
  .refine((i) => (i.product_id === undefined) === (i.quantity === undefined), { error: "product_id and quantity go together." })
  .refine((i) => i.quantity !== 0 || i.replace_quantity === true, { error: "quantity 0 only makes sense with replace_quantity: true (it removes the product)." });

const DraftOutput = z.object({
  has_draft: z.boolean(),
  customer: z.object({ customer_id: z.number(), name: z.string() }).nullable(),
  items: z.array(
    z.object({ product_id: z.number(), product: z.string().nullable(), list_price_pkr: z.number().nullable(), quantity: z.number(), line_total_pkr: z.number().nullable() }),
  ),
  estimated_total_pkr: z.number(),
  ready_to_submit: z.boolean(),
  /** What still stops submit_draft, in words. */
  missing: z.array(z.string()),
  updated_at: z.string().nullable(),
  expires_at: z.string().nullable(),
});
type DraftView = z.infer<typeof DraftOutput>;

const NO_DRAFT: DraftView = {
  has_draft: false,
  customer: null,
  items: [],
  estimated_total_pkr: 0,
  ready_to_submit: false,
  missing: ["a customer", "at least one product"],
  updated_at: null,
  expires_at: null,
};

/**
 * The draft with today's names and list prices from Neon, read inside
 * forTenant, so only this company's customers and products can be named.
 */
async function describeDraft(db: Db, orgId: string, draft: Draft | null): Promise<DraftView> {
  if (!draft) return NO_DRAFT;
  const customer =
    draft.customer_id === null ? undefined : (await db.query<{ customer_id: number; name: string }>(FIND_CUSTOMER_SQL, [orgId, draft.customer_id])).rows[0];
  const ids = draft.items.map((i) => i.product_id);
  const products = ids.length ? (await db.query<{ product_id: number; name: string; list_price: number }>(FIND_PRODUCTS_SQL, [orgId, ids])).rows : [];
  const items = draft.items.map((i) => {
    const p = products.find((row) => row.product_id === i.product_id);
    return {
      product_id: i.product_id,
      product: p?.name ?? null,
      list_price_pkr: p?.list_price ?? null,
      quantity: i.quantity,
      line_total_pkr: p ? p.list_price * i.quantity : null,
    };
  });
  const missing: string[] = [];
  if (draft.customer_id === null) missing.push("a customer");
  else if (!customer) missing.push(`customer ${draft.customer_id} no longer exists: choose another`);
  if (items.length === 0) missing.push("at least one product");
  for (const i of items) if (i.product === null) missing.push(`product ${i.product_id} no longer exists: remove it`);
  return {
    has_draft: true,
    customer: customer ?? null,
    items,
    estimated_total_pkr: items.reduce((sum, i) => sum + (i.line_total_pkr ?? 0), 0),
    ready_to_submit: missing.length === 0,
    missing,
    updated_at: new Date(draft.updated_at).toISOString(),
    expires_at: new Date(draft.updated_at + DRAFT_TTL_MS).toISOString(),
  };
}

function draftText(view: DraftView, heading: string): string {
  if (!view.has_draft) return `${heading}\nThere is no draft order. Use add_to_draft to start one.`;
  const lines = view.items.map((i) => `- ${i.product ?? `product ${i.product_id} (not found)`}: ${i.quantity} x ${i.list_price_pkr ?? "?"} = ${i.line_total_pkr ?? "?"} PKR`);
  return [
    heading,
    `Customer: ${view.customer ? `${view.customer.name} (id ${view.customer.customer_id})` : "not chosen yet"}`,
    ...(lines.length ? lines : ["No products yet."]),
    `Estimated total at today's list prices: ${view.estimated_total_pkr} PKR (the price is fixed only when the order is submitted).`,
    view.ready_to_submit ? "Ready to submit with submit_draft, once the user confirms." : `Still needed before submit_draft: ${view.missing.join("; ")}.`,
    `Kept until ${view.expires_at} if nobody changes it.`,
  ].join("\n");
}

/** Tool output for a draft view. */
const viewOutput = (view: DraftView, heading: string): ToolOutput => ({ text: draftText(view, heading), data: view });

export function registerDraftTools(server: McpServer): void {
  server.registerTool(
    "add_to_draft",
    {
      title: "Add to the draft order",
      description:
        `Builds the signed-in user's draft order step by step, across messages: set the customer, add a product with a quantity, change a quantity (replace_quantity: true) or remove a product (quantity 0 with replace_quantity: true). The draft is kept for this user only, for 24 hours after its last change, and nothing is ordered until submit_draft. At most ${DRAFT_MAX_ITEMS} different products. Use it when the user builds an order over several messages ("add 5 of the tea", "make it for Karachi Store"); use create_order only for a complete order given in one go. Returns the whole draft with today's prices.`,
      inputSchema: AddToDraftInput.strict().safeExtend(approvalFields),
      outputSchema: DraftOutput,
      // Changes only the user's own draft, never business records. Calling it
      // twice adds the quantity twice, so it is not idempotent.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ confirmation, ...input }, ctx) => {
      const tenant = currentTenant();
      const pending = await confirmAction("add_to_draft", input, ctx, confirmation);
      if (pending) return pending;
      const limited = await writeLimit(tenant, "add_to_draft");
      if (limited) return limited;
      const { orgId } = tenant;
      return runTool("add_to_draft", tenant, async (db) => {
        // Check the ids belong to THIS company before they go in the draft.
        // "Not found" reads the same for another company's id (row-level security hides it).
        if (input.customer_id !== undefined && !(await db.query(FIND_CUSTOMER_SQL, [orgId, input.customer_id])).rows[0]) {
          throw new ToolError(`Customer ${input.customer_id} was not found. Use get_sales_summary with group_by "customer" to see customer ids. The draft was not changed.`);
        }
        if (input.product_id !== undefined && !(await db.query(FIND_PRODUCTS_SQL, [orgId, [input.product_id]])).rows[0]) {
          throw new ToolError(`Product ${input.product_id} was not found. Use get_sales_summary with group_by "product" or find_products to see product ids. The draft was not changed.`);
        }
        const line = input.product_id !== undefined ? { product_id: input.product_id, quantity: input.quantity! } : undefined;
        const result = await userStateFor(tenant).changeDraft({
          ...(input.customer_id !== undefined ? { customer_id: input.customer_id } : {}),
          ...(line ? (input.replace_quantity ? { set: line } : { add: line }) : {}),
        });
        if (!result.ok) throw new ToolError(result.error);
        return viewOutput(await describeDraft(db, orgId, result.draft), "Draft order updated.");
      });
    },
  );

  server.registerTool(
    "view_draft",
    {
      title: "View the draft order",
      description:
        "Shows the signed-in user's draft order: the customer, products, quantities, today's prices, the estimated total, what is still missing before it can be submitted, and when it expires. Use it when the user asks what is in their order so far, and before submit_draft to show them what will be ordered.",
      inputSchema: z.object({}).strict(),
      outputSchema: DraftOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const tenant = currentTenant();
      const draft = await userStateFor(tenant).getDraft();
      return runTool("view_draft", tenant, async (db) => viewOutput(await describeDraft(db, tenant.orgId, draft), "Your draft order:"));
    },
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear the draft order",
      description:
        "Throws away the signed-in user's whole draft order. Nothing that was already ordered is touched. Confirm with the user first, because the draft can't be brought back. To remove one product, use add_to_draft with quantity 0 and replace_quantity: true instead.",
      inputSchema: z.object({}).strict().safeExtend(approvalFields),
      outputSchema: z.object({ cleared: z.boolean() }),
      // Deletes the draft (destructive); clearing twice ends the same way (idempotent).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ confirmation, ...input }, ctx) => {
      const tenant = currentTenant();
      const snapshot = JSON.stringify(await userStateFor(tenant).getDraft());
      const pending = await confirmAction("clear_draft", input, ctx, confirmation, snapshot);
      if (pending) return pending;
      const limited = await writeLimit(tenant, "clear_draft");
      if (limited) return limited;
      const cleared = await userStateFor(tenant).clearDraft(snapshot);
      return {
        content: [{ type: "text" as const, text: cleared ? "The draft order was cleared." : "There was no draft order to clear." }],
        structuredContent: { cleared },
      };
    },
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit the draft order",
      description:
        "Turns the signed-in user's draft order into a real order, exactly like create_order: each product at today's list price, the order and all its items saved together or not at all. The draft is cleared only after the order is saved; if anything is wrong (no customer, a product that no longer exists) nothing is ordered and the draft is kept so the user can fix it. Show the draft with view_draft and get the user's confirmation first, because each call creates a new order.",
      inputSchema: z.object({}).strict().safeExtend(approvalFields),
      outputSchema: CreateOrderOutput,
      // Adds an order, never changes or deletes one; a second call makes no
      // second order only because the draft is gone, so not idempotent.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ confirmation, ...input }, ctx) => {
      const tenant = currentTenant();
      const snapshot = JSON.stringify(await userStateFor(tenant).getDraft());
      const pending = await confirmAction("submit_draft", input, ctx, confirmation, snapshot);
      if (pending) return pending;
      const limited = await writeLimit(tenant, "submit_draft");
      if (limited) return limited;
      return submitDraft(tenant, snapshot);
    },
  );
}

async function submitDraft(tenant: TenantContext, snapshot: string) {
  const state = userStateFor(tenant);
  // Takes the draft and marks it as being submitted in one step (see beginSubmit).
  const claim = await state.beginSubmit(snapshot);
  if (!claim.ok) return errorResult(claim.error);
  const { draft } = claim;

  // The same validation and write as create_order (one transaction in Neon).
  // Step 15: like create_order, its events are written in the same transaction and queued after the commit.
  const result = await runOrderWrite("submit_draft", tenant, async (db) => {
    try {
      return await createOrder(db, tenantEnvelope(tenant), { customer_id: draft.customer_id!, items: draft.items });
    } catch (error) {
      if (error instanceof ToolError) throw new ToolError(`${error.message} The draft was kept: fix it with add_to_draft, then submit again.`);
      throw error;
    }
  });
  const saved = !("isError" in result);
  // Only now, with the order saved, clear the draft (and only if nobody changed
  // it meanwhile). If the order wasn't saved, the draft is kept as it was.
  const cleared = await state.endSubmit(draft.version, saved);
  if (!saved) return result;
  const note = cleared ? "The draft was cleared." : "The draft changed while the order was being saved, so it was kept: view_draft shows what is left.";
  return { ...result, content: [{ type: "text" as const, text: `${result.content[0]!.text}\n${note}` }] };
}
