import { DurableObject } from "cloudflare:workers";
import type { EventName } from "./events";

// ---------------------------------------------------------------------------
// COMPANY EVENTS (step 15): ONE Durable Object per company, named
// org:<orgId> from the company id alone (company-events-client.ts). It holds
// every member's webhook subscriptions in one place, because a company-wide
// event such as sales.threshold_reached must reach EVERY subscribed member,
// and per-user UserState objects can't be listed. (The trade-off is in NOTES.md.)
//
// It holds:
//   sub:<id>                    one webhook subscription (member, event, URL,
//                               the member's own whsec_ secret, expiry, health)
//   verified:<userId>:<url>     the member proved this URL wants our POSTs
//   delivered:<subId>:<eventId> this event already reached this subscription
//                               (the duplicate guard for queue retries)
//   threshold:<month>:<pkr>     the last thresholds announced
//
// Poll subscribers hold nothing here: a poll carries its own cursor.
// Like UserState, every method reads and writes WITHOUT an await in between,
// so one call can't interleave with another.
// ---------------------------------------------------------------------------

/** At most this many webhook subscriptions per company, and per member. */
export const MAX_SUBSCRIPTIONS = 50;
export const MAX_PER_MEMBER = 10;
/** A verified URL stays verified for this long, per member. */
export const VERIFIED_FOR_MS = 7 * 24 * 60 * 60 * 1000;
/** How long "already delivered" and threshold marks are kept (longer than any queue retry). */
export const MARK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** During a secret rotation, the old secret also signs for this long. */
export const ROTATION_GRACE_MS = 10 * 60 * 1000;

export type DeliveryError = "connection_refused" | "timeout" | "tls_error" | "http_4xx" | "http_5xx" | "challenge_failed";

export type Subscription = {
  id: string;
  userId: string;
  name: EventName;
  url: string;
  secret: string;
  /** The secret before the last rotation, still signing until previousUntil. */
  previousSecret: string | null;
  previousUntil: number | null;
  expiresAt: number;
  createdAt: number;
  lastDeliveryAt: number | null;
  lastError: DeliveryError | null;
  failedSince: number | null;
};

export type UpsertResult = { ok: true; subscription: Subscription; created: boolean } | { ok: false; limit: "subscriptions"; max: number };

const sub = (id: string) => `sub:${id}`;
const verified = (userId: string, url: string) => `verified:${userId}:${url}`;
const delivered = (subId: string, eventId: string) => `delivered:${subId}:${eventId}`;

export class CompanyEvents extends DurableObject<Env> {
  private subscriptions(): Subscription[] {
    return [...this.ctx.storage.kv.list<Subscription>({ prefix: "sub:" })].map(([, s]) => s);
  }

  /**
   * Adds or refreshes one subscription (the key is member + URL + event, so
   * a refresh keeps its id). A new secret replaces the old, which keeps
   * signing for a short grace window.
   */
  upsert(input: { id: string; userId: string; name: EventName; url: string; secret: string; expiresAt: number }, now = Date.now()): UpsertResult {
    const old = this.ctx.storage.kv.get<Subscription>(sub(input.id));
    if (!old) {
      const all = this.subscriptions().filter((s) => s.expiresAt > now);
      if (all.length >= MAX_SUBSCRIPTIONS || all.filter((s) => s.userId === input.userId).length >= MAX_PER_MEMBER) {
        return { ok: false, limit: "subscriptions", max: all.length >= MAX_SUBSCRIPTIONS ? MAX_SUBSCRIPTIONS : MAX_PER_MEMBER };
      }
    }
    const rotated = old && old.secret !== input.secret;
    const subscription: Subscription = {
      ...input,
      previousSecret: rotated ? old.secret : (old?.previousSecret ?? null),
      previousUntil: rotated ? now + ROTATION_GRACE_MS : (old?.previousUntil ?? null),
      createdAt: old?.createdAt ?? now,
      lastDeliveryAt: old?.lastDeliveryAt ?? null,
      // A successful refresh is the client saying "I'm alive": clear the failure streak.
      lastError: null,
      failedSince: null,
    };
    this.ctx.storage.kv.put(sub(input.id), subscription);
    this.scheduleCleanup(now);
    return { ok: true, subscription, created: !old };
  }

  /** Removes the member's own subscription; false if there was none. */
  remove(id: string, userId: string): boolean {
    const old = this.ctx.storage.kv.get<Subscription>(sub(id));
    if (!old || old.userId !== userId) return false;
    this.ctx.storage.kv.delete(sub(id));
    return true;
  }

  /** Removes every subscription of a member (they left the company). Returns what was removed. */
  removeMember(userId: string): Subscription[] {
    const theirs = this.subscriptions().filter((s) => s.userId === userId);
    for (const s of theirs) this.ctx.storage.kv.delete(sub(s.id));
    return theirs;
  }

  /** The live subscriptions to one event; expired ones are dropped on the way. */
  subscribersOf(name: EventName, now = Date.now()): Subscription[] {
    const live: Subscription[] = [];
    for (const s of this.subscriptions()) {
      if (s.expiresAt <= now) this.ctx.storage.kv.delete(sub(s.id));
      else if (s.name === name) live.push(s);
    }
    return live;
  }

  get(id: string): Subscription | null {
    return this.ctx.storage.kv.get<Subscription>(sub(id)) ?? null;
  }

  isVerified(userId: string, url: string, now = Date.now()): boolean {
    return (this.ctx.storage.kv.get<number>(verified(userId, url)) ?? 0) > now;
  }

  markVerified(userId: string, url: string, now = Date.now()): void {
    this.ctx.storage.kv.put(verified(userId, url), now + VERIFIED_FOR_MS);
  }

  /** Whether this event already reached this subscription. */
  wasDelivered(subId: string, eventId: string): boolean {
    return this.ctx.storage.kv.get<number>(delivered(subId, eventId)) !== undefined;
  }

  /** Records one delivery attempt's outcome. */
  recordDelivery(subId: string, eventId: string, error: DeliveryError | null, now = Date.now()): void {
    const s = this.ctx.storage.kv.get<Subscription>(sub(subId));
    if (error === null) this.ctx.storage.kv.put(delivered(subId, eventId), now);
    if (!s) return;
    this.ctx.storage.kv.put(sub(subId), {
      ...s,
      lastDeliveryAt: error === null ? now : s.lastDeliveryAt,
      lastError: error,
      failedSince: error === null ? null : (s.failedSince ?? now),
    });
    this.scheduleCleanup(now);
  }

  /** A delivery the receiver refused for good (410/413): never retried, counted as handled. */
  giveUp(subId: string, eventId: string, now = Date.now()): void {
    this.ctx.storage.kv.put(delivered(subId, eventId), now);
  }

  /**
   * The threshold guard: true the first time this month and threshold is
   * announced, false ever after. (The outbox's unique event id already stops
   * a second ROW; this stops a second FAN-OUT if the same row is published twice.)
   */
  claimThreshold(month: string, thresholdPkr: number, now = Date.now()): boolean {
    const key = `threshold:${month}:${thresholdPkr}`;
    if (this.ctx.storage.kv.get<number>(key) !== undefined) return false;
    this.ctx.storage.kv.put(key, now);
    this.scheduleCleanup(now);
    return true;
  }

  /** Once a day: drop expired subscriptions and old marks. */
  async alarm(): Promise<void> {
    const now = Date.now();
    for (const s of this.subscriptions()) if (s.expiresAt <= now) this.ctx.storage.kv.delete(sub(s.id));
    for (const prefix of ["delivered:", "threshold:"]) {
      for (const [key, at] of this.ctx.storage.kv.list<number>({ prefix })) if (at + MARK_TTL_MS <= now) this.ctx.storage.kv.delete(key);
    }
    for (const [key, until] of this.ctx.storage.kv.list<number>({ prefix: "verified:" })) if (until <= now) this.ctx.storage.kv.delete(key);
    if ([...this.ctx.storage.kv.list({ limit: 1 })].length > 0) this.scheduleCleanup(now);
  }

  private scheduleCleanup(now: number): void {
    // Sync API: set only if none is pending, so busy companies don't keep pushing it back.
    void this.ctx.storage.getAlarm().then((at) => {
      if (at === null) return this.ctx.storage.setAlarm(now + 24 * 60 * 60 * 1000);
    });
  }
}
