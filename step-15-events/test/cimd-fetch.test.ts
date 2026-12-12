import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchClientMetadataResource, MAX_DOCUMENT_BYTES } from "../src/cimd-fetch";

// Our fetcher for Client ID Metadata Documents. We fake the network with a
// spy on fetch, so each case is exact and needs no internet.
const DOC_URL = "https://client.example/oauth/client.json";

function fakeFetch(response: Response) {
  return vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
}

afterEach(() => vi.restoreAllMocks());

describe("fetchClientMetadataResource", () => {
  for (const status of [301, 302, 303, 307, 308]) {
    it(`refuses a ${status} redirect instead of following it`, async () => {
      fakeFetch(new Response(null, { status, headers: { Location: "https://evil.example/client.json" } }));
      await expect(fetchClientMetadataResource(DOC_URL)).rejects.toThrow(`redirect (${status})`);
    });
  }

  it("passes 304 Not Modified through, so Better Auth can keep its cached copy", async () => {
    fakeFetch(new Response(null, { status: 304 }));
    const response = await fetchClientMetadataResource(DOC_URL, { headers: { "If-None-Match": '"v1"' } });
    expect(response.status).toBe(304);
  });

  it("asks fetch not to follow redirects, and keeps the caller's headers", async () => {
    const spy = fakeFetch(Response.json({ client_id: DOC_URL }));
    await fetchClientMetadataResource(DOC_URL, { headers: { "If-None-Match": '"v1"' } });
    const init = spy.mock.calls[0]?.[1];
    expect(init?.redirect).toBe("manual");
    expect(new Headers(init?.headers).get("If-None-Match")).toBe('"v1"');
  });

  it("returns a normal document", async () => {
    fakeFetch(Response.json({ client_id: DOC_URL, client_name: "Test client" }));
    const response = await fetchClientMetadataResource(DOC_URL);
    expect(await response.json()).toMatchObject({ client_name: "Test client" });
  });

  it("refuses plain http and oversized documents", async () => {
    await expect(fetchClientMetadataResource("http://client.example/client.json")).rejects.toThrow("https");
    fakeFetch(new Response("x".repeat(MAX_DOCUMENT_BYTES + 1)));
    await expect(fetchClientMetadataResource(DOC_URL)).rejects.toThrow("larger than");
  });
});
