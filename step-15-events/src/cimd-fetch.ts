// ---------------------------------------------------------------------------
// Fetches a Client ID Metadata Document: the JSON an MCP client publishes at
// the https URL it uses as its client_id (ChatGPT's is
// https://chatgpt.com/oauth/client.json).
//
// Better Auth ships a Node-only fetcher (it uses node:dns and node:https to pin
// connections), so on Workers we pass our own. Workers' fetch can't reach
// private networks, which removes most of the server-side request forgery risk;
// the remaining rules are ours:
// - https only;
// - never follow a redirect (301, 302, 303, 307, 308): the document must live
//   at the client_id URL itself, or anyone could point it elsewhere;
// - but pass 304 Not Modified through, because Better Auth revalidates a
//   cached document with If-None-Match and expects that answer;
// - give up after 5 seconds and refuse documents over 64 KB.
// ---------------------------------------------------------------------------

const TIMEOUT_MS = 5_000;
export const MAX_DOCUMENT_BYTES = 64 * 1024;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export async function fetchClientMetadataResource(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.protocol !== "https:") throw new Error(`Client metadata must be served over https: ${url.href}`);

  const response = await fetch(url, {
    ...init,
    method: "GET",
    // "manual" hands us the 3xx response instead of following it.
    redirect: "manual",
    signal: init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
  });

  if (REDIRECT_STATUSES.has(response.status)) {
    throw new Error(`Client metadata at ${url.href} answered with a redirect (${response.status}); redirects are not followed.`);
  }
  // 304 has no body: Better Auth keeps using its cached copy.
  if (response.status === 304) return response;

  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > MAX_DOCUMENT_BYTES) throw new Error(`Client metadata at ${url.href} is larger than ${MAX_DOCUMENT_BYTES} bytes.`);
  // The header can be missing or wrong, so also check what actually arrived.
  const body = await response.arrayBuffer();
  if (body.byteLength > MAX_DOCUMENT_BYTES) throw new Error(`Client metadata at ${url.href} is larger than ${MAX_DOCUMENT_BYTES} bytes.`);
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}
