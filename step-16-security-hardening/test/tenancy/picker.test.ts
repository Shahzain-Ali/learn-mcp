import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { mcpRequest, newUser } from "../helpers";
import { sessionHeaders } from "./fixtures";

// ---------------------------------------------------------------------------
// THE COMPANY PICKER, through the real OAuth flow (the one Claude and ChatGPT
// run): authorize -> /select-company -> set the company -> continue ->
// consent -> code -> token. The token's org_id must be the company picked.
// ---------------------------------------------------------------------------

const ORIGIN = "http://localhost";
const REDIRECT = "http://127.0.0.1:9999/callback";

const fetchApp = (path: string, init: RequestInit = {}) => exports.default.fetch(`${ORIGIN}${path}`, { redirect: "manual", ...init });

async function pkce() {
  const verifier = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/[+/=]/g, "x");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const challenge = btoa(String.fromCharCode(...digest)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return { verifier, challenge };
}

/** A user who is admin of their own company and a member of a second one, signed in, plus an OAuth client. */
async function setup() {
  const email = `two-${crypto.randomUUID().slice(0, 8)}@example.test`;
  const password = "correct-horse-battery";
  const { userId } = await signUpWith(email, password);
  const home = (await env.AUTH_DB.prepare(`SELECT organizationId AS id FROM member WHERE userId = ?`).bind(userId).first<{ id: string }>())!.id;
  const other = await newUser("other-company");
  await env.AUTH_DB.prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`)
    .bind(crypto.randomUUID(), other.orgId, userId, new Date().toISOString())
    .run();
  const client = (await (
    await fetchApp("/api/auth/oauth2/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "picker-test",
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"],
        response_types: ["code"],
        application_type: "native",
      }),
    })
  ).json()) as { client_id: string };
  const cookie = (await sessionHeaders(email, password)).get("cookie")!;
  return { userId, home, other: other.orgId, clientId: client.client_id, cookie };
}

async function signUpWith(email: string, password: string) {
  const { getAuth } = await import("../../src/auth");
  const { user } = await getAuth().api.signUpEmail({ body: { name: "Two Companies", email, password } });
  return { userId: user.id };
}

/** A JSON POST from our own pages (same origin, with the session cookie). */
const post = (path: string, cookie: string, body: unknown) =>
  fetchApp(`/api/auth${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", Origin: ORIGIN, cookie },
    body: JSON.stringify(body),
  });

const queryOf = (location: string) => new URL(location, ORIGIN).search.slice(1);

async function authorize(s: Awaited<ReturnType<typeof setup>>, challenge: string): Promise<Response> {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: s.clientId,
    redirect_uri: REDIRECT,
    scope: "openid sales",
    state: "st",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${ORIGIN}/mcp`,
  });
  return fetchApp(`/api/auth/oauth2/authorize?${params}`, { headers: { cookie: s.cookie } });
}

/** Follows the flow from the picker to a token, picking `orgId`. Returns the token's org_id claim. */
async function pickAndGetToken(s: Awaited<ReturnType<typeof setup>>, orgId: string): Promise<string> {
  const { verifier, challenge } = await pkce();
  const start = await authorize(s, challenge);
  expect(start.status).toBe(302);
  const picker = start.headers.get("location")!;
  expect(new URL(picker, ORIGIN).pathname).toBe("/select-company");

  expect((await post("/organization/set-active", s.cookie, { organizationId: orgId })).ok).toBe(true);
  const cont = await post("/oauth2/continue", s.cookie, { postLogin: true, oauth_query: queryOf(picker) });
  expect(cont.ok, await cont.clone().text()).toBe(true);
  let next = ((await cont.json()) as { url: string }).url;

  // A first connection for this company asks for consent.
  if (new URL(next, ORIGIN).pathname === "/consent") {
    const consent = await post("/oauth2/consent", s.cookie, { accept: true, oauth_query: queryOf(next) });
    expect(consent.ok, await consent.clone().text()).toBe(true);
    next = ((await consent.json()) as { url: string }).url;
  }
  const back = new URL(next);
  expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
  const code = back.searchParams.get("code")!;

  const token = await fetchApp("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: s.clientId, resource: `${ORIGIN}/mcp` }),
  });
  expect(token.ok, await token.clone().text()).toBe(true);
  const { access_token } = (await token.json()) as { access_token: string };
  // Exercise the actual provider-issued openid audience through the Worker.
  expect((await mcpRequest("tools/list", {}, undefined, access_token)).status).toBe(200);
  const payload = JSON.parse(atob(access_token.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/")));
  return payload.org_id;
}

describe("the company picker", () => {
  it("someone in two companies picks one, and the token speaks for exactly that company", async () => {
    const s = await setup();
    expect(await pickAndGetToken(s, s.other)).toBe(s.other);
    // Reconnecting shows the picker again, and the other choice gives the other company.
    expect(await pickAndGetToken(s, s.home)).toBe(s.home);
  });

  it("doesn't let the flow through without a valid pick: it shows the picker again instead of looping on", async () => {
    const s = await setup();
    const { challenge } = await pkce();
    const picker = (await authorize(s, challenge)).headers.get("location")!;
    // Pretend the session's company was set to one the user doesn't belong to (as a stale or forged session would be).
    await env.AUTH_DB.prepare(`UPDATE session SET activeOrganizationId = 'not-my-company' WHERE userId = ?`).bind(s.userId).run();
    const cont = await post("/oauth2/continue", s.cookie, { postLogin: true, oauth_query: queryOf(picker) });
    const url = ((await cont.json()) as { url: string }).url;
    expect(new URL(url, ORIGIN).pathname).toBe("/select-company");
  });

  it("can't pick a company you don't belong to", async () => {
    const s = await setup();
    const stranger = await newUser("stranger");
    expect((await post("/organization/set-active", s.cookie, { organizationId: stranger.orgId })).ok).toBe(false);
  });

  it("someone in one company goes straight on, with no picker", async () => {
    const s = await setup();
    await env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ? AND organizationId = ?`).bind(s.userId, s.other).run();
    const { challenge } = await pkce();
    const start = await authorize(s, challenge);
    expect(new URL(start.headers.get("location")!, ORIGIN).pathname).not.toBe("/select-company");
  });
});
