import { DurableObject } from "cloudflare:workers";

// ---------------------------------------------------------------------------
// USER STATE (step 11): ONE Durable Object per signed-in user in one company,
// named org:<orgId>:user:<userId> (see user-state-client.ts). Every request for
// that name reaches the SAME object, wherever in the world it was sent from,
// and the object handles one call at a time. So its reads and writes are
// strongly consistent: two parallel calls can't both read an old count.
//
// It holds small, short-lived state that doesn't belong in Neon:
//   - the user's draft order, built over several tool calls
//   - the times of the user's recent write-tool calls, for an exact rate limit
// The business record (the order itself) still goes to Neon, through
// create_order's logic, when the user submits the draft.
//
// Storage: the SQLite-backed object's synchronous key-value API
// (ctx.storage.kv). Every method below reads and writes WITHOUT an await in
// between, so no other call can run in the middle of it: that is what makes
// the rate limit exact.
// ---------------------------------------------------------------------------

/** At most this many write-tool calls per user in any WINDOW_MS. */
export const WRITE_LIMIT = 20;
export const WINDOW_MS = 60_000;
/** A draft nobody has touched for this long is cleared by the alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** Same cap as create_order: at most 20 different products per order. */
export const DRAFT_MAX_ITEMS = 20;
export const MAX_QUANTITY = 10_000;

export type DraftItem = { product_id: number; quantity: number };
export type Draft = {
  customer_id: number | null;
  items: DraftItem[];
  /** Goes up on every change, so submit_draft clears only the draft it submitted. */
  version: number;
  /** Epoch milliseconds of the last change. */
  updated_at: number;
  /** While submit_draft is saving this draft: until when (epoch ms) no second submit may start. */
  submitting_until?: number | null;
};

export type DraftChange = {
  customer_id?: number;
  /** Adds to the product's quantity if it is already in the draft. */
  add?: DraftItem;
  /** Sets the product's quantity; 0 removes it. */
  set?: DraftItem;
};

export type DraftResult = { ok: true; draft: Draft } | { ok: false; error: string };
export type SubmitClaim = { ok: true; draft: Draft } | { ok: false; error: string };
/** How long one submit may hold the draft. If the Worker dies mid-submit, the claim simply runs out. */
export const SUBMIT_CLAIM_MS = 60_000;
export type LimitResult = { allowed: true; remaining: number } | { allowed: false; retryAfterSeconds: number; retryAt: string };

const DRAFT = "draft";
const WRITE_CALLS = "write-calls";

export class UserState extends DurableObject<Env> {
  // Synchronous check and insert inside one per-user object prevents concurrent replay.
  consumeApproval(nonce: string, until: number): boolean {
    const now = Date.now();
    const used = (this.ctx.storage.kv.get<[string, number][]>("used") ?? []).filter(([, expiry]) => expiry > now);
    if (until <= now || used.some(([id]) => id === nonce)) return false;
    this.ctx.storage.kv.put("used", [...used, [nonce, until]]);
    return true;
  }

  allowRequest(): boolean {
    const minute = Math.floor(Date.now() / 60000);
    const last = this.ctx.storage.kv.get<{ minute: number; count: number }>("requests");
    const count = last?.minute === minute ? last.count + 1 : 1;
    if (count > 300) return false;
    this.ctx.storage.kv.put("requests", { minute, count });
    return true;
  }

  /** The draft, or null when there is none. */
  getDraft(): Draft | null {
    return this.ctx.storage.kv.get<Draft>(DRAFT) ?? null;
  }

  /** Applies one change to the draft (creating it if needed) and restarts its 24-hour clock. */
  async changeDraft(change: DraftChange): Promise<DraftResult> {
    const now = Date.now();
    const old = this.getDraft();
    const draft: Draft = old ? { ...old, items: old.items.map((i) => ({ ...i })) } : { customer_id: null, items: [], version: 0, updated_at: now };

    // Changing the draft doesn't touch a submit in progress: endSubmit sees the new version and keeps it.
    if (change.customer_id !== undefined) draft.customer_id = change.customer_id;
    const line = change.add ?? change.set;
    if (line) {
      const existing = draft.items.find((i) => i.product_id === line.product_id);
      const quantity = change.add ? (existing?.quantity ?? 0) + line.quantity : line.quantity;
      if (quantity > MAX_QUANTITY) return { ok: false, error: `That would make ${quantity} units of product ${line.product_id}; the most per product is ${MAX_QUANTITY}. The draft was not changed.` };
      if (existing) {
        if (quantity === 0) draft.items = draft.items.filter((i) => i !== existing);
        else existing.quantity = quantity;
      } else if (quantity > 0) {
        if (draft.items.length >= DRAFT_MAX_ITEMS) return { ok: false, error: `The draft already has ${DRAFT_MAX_ITEMS} different products, the most one order can hold. Submit it first, or remove a product. The draft was not changed.` };
        draft.items.push({ product_id: line.product_id, quantity });
      }
    }

    draft.version += 1;
    draft.updated_at = now;
    this.ctx.storage.kv.put(DRAFT, draft);
    // One alarm per object: setting it again moves it to 24 hours after THIS change.
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return { ok: true, draft };
  }

  /** Deletes the draft. True if there was one. */
  async clearDraft(expected?: string): Promise<boolean> {
    if (expected !== undefined && JSON.stringify(this.getDraft()) !== expected) throw new Error("Draft changed. Review it again.");
    const had = this.ctx.storage.kv.delete(DRAFT);
    await this.ctx.storage.deleteAlarm();
    return had;
  }

  /**
   * submit_draft's first step: hands out the draft AND marks it as being
   * submitted, in one step, so two submits sent at the same moment can't both
   * create an order from it. The second one is refused until the first ends.
   */
  beginSubmit(expected?: string): SubmitClaim {
    if (expected !== undefined && JSON.stringify(this.getDraft()) !== expected) return { ok: false, error: "Draft changed. Review it again." };
    const now = Date.now();
    const draft = this.getDraft();
    if (!draft || draft.items.length === 0) return { ok: false, error: "There is no draft order with products to submit. Use add_to_draft to build one. No order was created." };
    if (draft.customer_id === null) return { ok: false, error: "The draft has no customer yet. Use add_to_draft with customer_id first. No order was created, and the draft was kept." };
    if (draft.submitting_until && draft.submitting_until > now) {
      return { ok: false, error: "This draft is already being submitted by another call. Wait a few seconds, then use view_draft or list_orders to see whether the order was created. No second order was created." };
    }
    const claimed = { ...draft, submitting_until: now + SUBMIT_CLAIM_MS };
    this.ctx.storage.kv.put(DRAFT, claimed);
    return { ok: true, draft: claimed };
  }

  /**
   * submit_draft's last step. Saved: delete the draft, but only if it is still
   * the version that was submitted (an item added meanwhile is not lost; the
   * claim is just released). Not saved: release the claim and keep the draft.
   * Returns true if the draft was deleted.
   */
  async endSubmit(version: number, saved: boolean): Promise<boolean> {
    const draft = this.getDraft();
    if (!draft) return false;
    if (saved && draft.version === version) return this.clearDraft();
    this.ctx.storage.kv.put(DRAFT, { ...draft, submitting_until: null });
    return false;
  }

  /**
   * Counts one write-tool call against the user's limit, or refuses it.
   * A sliding window: the times of the calls in the last minute are kept, so
   * the limit is exact at every moment, not just per calendar minute.
   * No await anywhere in here: the whole check-and-record runs as one step.
   */
  hitWriteLimit(): LimitResult {
    const now = Date.now();
    const recent = (this.ctx.storage.kv.get<number[]>(WRITE_CALLS) ?? []).filter((t) => t > now - WINDOW_MS);
    if (recent.length >= WRITE_LIMIT) {
      // The oldest call in the window is the first to drop out of it.
      const retryAtMs = recent[0]! + WINDOW_MS;
      this.ctx.storage.kv.put(WRITE_CALLS, recent);
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((retryAtMs - now) / 1000)), retryAt: new Date(retryAtMs).toISOString() };
    }
    recent.push(now);
    this.ctx.storage.kv.put(WRITE_CALLS, recent);
    return { allowed: true, remaining: WRITE_LIMIT - recent.length };
  }

  /**
   * Runs when the alarm set by changeDraft fires (Cloudflare retries it if it
   * throws). Clears the draft if it hasn't changed for 24 hours. If it was
   * changed after the alarm was set, the alarm would already have been moved,
   * but checking the time again keeps this safe either way.
   */
  async alarm(): Promise<void> {
    const draft = this.getDraft();
    if (draft && Date.now() - draft.updated_at < DRAFT_TTL_MS) {
      await this.ctx.storage.setAlarm(draft.updated_at + DRAFT_TTL_MS);
      return;
    }
    this.ctx.storage.kv.delete(DRAFT);
    // Keep call times from the last minute (the user may be writing right now,
    // and wiping them would let extra calls through); drop older ones. A user
    // who is idle ends with an object that stores nothing at all.
    const now = Date.now();
    const recent = (this.ctx.storage.kv.get<number[]>(WRITE_CALLS) ?? []).filter((t) => t > now - WINDOW_MS);
    if (recent.length) this.ctx.storage.kv.put(WRITE_CALLS, recent);
    else this.ctx.storage.kv.delete(WRITE_CALLS);
  }
}
