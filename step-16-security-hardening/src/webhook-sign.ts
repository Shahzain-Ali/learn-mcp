// ---------------------------------------------------------------------------
// WEBHOOK SIGNATURES (step 15), the Standard Webhooks scheme the Events
// extension uses (https://www.standardwebhooks.com/):
//
//   webhook-id         the eventId (or msg_<type>_<random> for control bodies)
//   webhook-timestamp  Unix seconds, fresh on every attempt
//   webhook-signature  "v1,<base64 HMAC-SHA256(key, id + "." + timestamp + "." + body)>"
//
// The key is the subscriber's OWN secret: the client sends "whsec_<base64 of
// 24-64 random bytes>" in events/subscribe, and the server never makes one.
// So there is no signing secret for you to set: each subscription brings its
// own, kept only in that company's CompanyEvents Durable Object.
// ---------------------------------------------------------------------------

/** The raw key bytes of a whsec_ secret, or null if it isn't a valid one. */
export function secretBytes(secret: string): Uint8Array | null {
  const match = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(secret);
  if (!match) return null;
  let raw: string;
  try {
    raw = atob(match[1]!);
  } catch {
    return null;
  }
  if (raw.length < 24 || raw.length > 64) return null;
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

/** One "v1,<base64>" signature over id.timestamp.body. */
export async function sign(secret: string, id: string, timestamp: number, body: string): Promise<string> {
  const bytes = secretBytes(secret);
  if (!bytes) throw new Error("Not a valid whsec_ secret.");
  const key = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${body}`)));
  return `v1,${btoa(String.fromCharCode(...mac))}`;
}

/**
 * The headers of one delivery. During a secret rotation both keys sign, space
 * separated, so a delivery in flight verifies under either.
 */
export async function signedHeaders(secrets: string[], id: string, body: string, subscriptionId: string, now = Date.now()): Promise<Record<string, string>> {
  const timestamp = Math.floor(now / 1000);
  const signatures = await Promise.all(secrets.map((s) => sign(s, id, timestamp, body)));
  return {
    "content-type": "application/json",
    "webhook-id": id,
    "webhook-timestamp": String(timestamp),
    "webhook-signature": signatures.join(" "),
    "X-MCP-Subscription-Id": subscriptionId,
  };
}

/** Compares two strings in time that doesn't depend on where they differ (for the verification challenge). */
export function sameText(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/** A random, URL-safe token (challenges, control-message ids). */
export function randomToken(bytes = 16): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(bytes)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
