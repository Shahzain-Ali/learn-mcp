// ---------------------------------------------------------------------------
// CALLBACK URL GUARD (step 15). A webhook subscriber gives us a URL and we
// POST to it, which is exactly how a server gets tricked into calling its own
// network or a cloud metadata address (SSRF). Cloudflare's network can't reach
// private addresses anyway, but the step asks us not to rely on the platform,
// so we check every URL ourselves, at subscribe time AND before every delivery
// (a hostname can be re-pointed in between, "DNS rebinding"):
//
//   1. https only, no user:password@, the default port only;
//   2. no local or internal names (localhost, *.local, *.internal, ...);
//   3. an IP literal must be a public address;
//   4. the hostname is resolved (DNS over HTTPS) and EVERY address it returns
//      must be public;
//   and the POST itself never follows a redirect (redirect: "manual"), since a
//   redirect could point at an internal address after the check.
//
// What it can't do: a Worker's fetch connects by hostname, so we can't pin the
// connection to the address we checked. A rebinding answer that changes in
// the milliseconds between our lookup and Cloudflare's connect is the
// leftover risk, and there Cloudflare's own block on private addresses is the
// second layer. NOTES.md says so.
// ---------------------------------------------------------------------------

export type GuardResult = { ok: true; url: URL } | { ok: false; reason: string };

/** Looks up a hostname's A and AAAA addresses. Injected so tests can answer without the network. */
export type Resolver = (hostname: string) => Promise<string[]>;

const BLOCKED_NAMES = [/^localhost$/, /\.localhost$/, /\.local$/, /\.internal$/, /\.intranet$/, /\.lan$/, /\.home\.arpa$/, /\.corp$/, /^metadata\.google\.internal$/];

/** The parts of a check that need no network: scheme, credentials, port, names and IP literals. */
export function checkUrlShape(raw: string): GuardResult {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "The callback URL is not a valid URL." };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "The callback URL must use https." };
  if (url.username || url.password) return { ok: false, reason: "The callback URL must not contain a user name or password." };
  if (url.port && url.port !== "443") return { ok: false, reason: "The callback URL must use the default https port." };
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host.includes(".") && !host.startsWith("[")) return { ok: false, reason: "The callback URL must use a public host name." };
  if (BLOCKED_NAMES.some((p) => p.test(host))) return { ok: false, reason: "The callback URL must not point at a local or internal host." };
  // The URL parser has already turned 0x7f.1, 2130706433 and similar into dotted IPv4.
  const literal = host.startsWith("[") ? host.slice(1, -1) : isIPv4(host) ? host : null;
  if (literal !== null && !isPublicAddress(literal)) return { ok: false, reason: "The callback URL must not point at a private, local or reserved address." };
  return { ok: true, url };
}

/** The full check: the shape, then every address the host resolves to. Run before subscribing and before every delivery. */
export async function guardUrl(raw: string, resolve: Resolver = resolveWithDoh): Promise<GuardResult> {
  const shape = checkUrlShape(raw);
  if (!shape.ok) return shape;
  const host = shape.url.hostname.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("[") || isIPv4(host)) return shape; // an IP literal was checked above
  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch {
    return { ok: false, reason: "The callback host name could not be resolved." };
  }
  if (addresses.length === 0) return { ok: false, reason: "The callback host name has no address." };
  if (addresses.some((a) => !isPublicAddress(a))) return { ok: false, reason: "The callback host name resolves to a private, local or reserved address." };
  return shape;
}

/** DNS over HTTPS (Cloudflare's public resolver), A and AAAA. */
export async function resolveWithDoh(hostname: string): Promise<string[]> {
  const ask = async (type: "A" | "AAAA") => {
    const response = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=${type}`, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) throw new Error(`DNS lookup failed (${response.status})`);
    const body = (await response.json()) as { Status: number; Answer?: { type: number; data: string }[] };
    // Keep only address records (1 = A, 28 = AAAA); CNAMEs are followed by the resolver.
    return (body.Answer ?? []).filter((a) => a.type === 1 || a.type === 28).map((a) => a.data);
  };
  const [v4, v6] = await Promise.all([ask("A"), ask("AAAA")]);
  return [...v4, ...v6];
}

function isIPv4(text: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(text) && text.split(".").every((p) => Number(p) <= 255);
}

/** True only for globally routable unicast addresses (IANA special-purpose registries, simplified). */
export function isPublicAddress(address: string): boolean {
  if (isIPv4(address)) return isPublicIPv4(address);
  const v6 = expandIPv6(address);
  if (!v6) return false; // not an address we understand: refuse
  // ::ffff:a.b.c.d (IPv4-mapped) and ::a.b.c.d: judge the IPv4 inside.
  if (v6.slice(0, 5).every((h) => h === 0) && (v6[5] === 0xffff || v6[5] === 0)) {
    if (v6[5] === 0 && v6[6] === 0 && v6[7]! <= 1) return false; // :: and ::1
    return isPublicIPv4(`${v6[6]! >> 8}.${v6[6]! & 255}.${v6[7]! >> 8}.${v6[7]! & 255}`);
  }
  const first = v6[0]!;
  if ((first & 0xe000) !== 0x2000) return false; // only 2000::/3 is global unicast
  if (first === 0x2001 && v6[1]! < 0x0200) return false; // 2001::/23 IETF protocol assignments (Teredo, benchmarking, ORCHID...)
  if (first === 0x2001 && v6[1] === 0x0db8) return false; // documentation
  if (first === 0x2002) return false; // 6to4 can embed a private IPv4
  return true;
}

function isPublicIPv4(address: string): boolean {
  const [a, b, c] = address.split(".").map(Number) as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return false; // "this network", private, loopback
  if (a === 100 && b >= 64 && b <= 127) return false; // carrier-grade NAT
  if (a === 169 && b === 254) return false; // link-local, cloud metadata (169.254.169.254)
  if (a === 172 && b >= 16 && b <= 31) return false; // private
  if (a === 192 && b === 168) return false; // private
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // IETF assignments, documentation
  if (a === 192 && b === 88 && c === 99) return false; // 6to4 relay
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // documentation
  if (a === 203 && b === 0 && c === 113) return false; // documentation
  if (a >= 224) return false; // multicast, reserved, broadcast
  return true;
}

/** "2001:db8::1" -> eight 16-bit numbers, or null if it isn't an IPv6 address. */
function expandIPv6(text: string): number[] | null {
  let address = text.toLowerCase();
  if (address.includes("%")) return null; // zone ids are local by definition
  // A trailing dotted IPv4 (::ffff:10.0.0.1) becomes two hex groups.
  const dotted = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(address);
  if (dotted) {
    if (!isIPv4(dotted[1]!)) return null;
    const [a, b, c, d] = dotted[1]!.split(".").map(Number) as [number, number, number, number];
    address = address.slice(0, -dotted[1]!.length) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string) => (part ? part.split(":") : []);
  const head = parse(halves[0]!);
  const tail = halves.length === 2 ? parse(halves[1]!) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}
