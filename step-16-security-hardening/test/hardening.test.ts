import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { mcpRequest, newUser, tokenFor } from "./helpers";
import { getAuth, MCP_RESOURCE } from "../src/auth";
import { memberOf } from "./tenancy/fixtures";

const form = { elicitation: { form: {} } };
const answer = { approval: { action: "accept", content: { answer: "CLEAR_DRAFT" } } };
async function call(token: string, args: object = {}, params: object = {}, caps: Record<string, unknown> = {}, name = "clear_draft") {
  const response = await mcpRequest("tools/call", { name, arguments: args, ...params }, name, token, caps);
  const body = await response.text();
  const json = body.startsWith("{") ? body : body.split("\n").find(s => s.startsWith("data:"))?.slice(5);
  if (!json) throw new Error("Missing RPC response " + response.status);
  const reply = JSON.parse(json);
  return { status: response.status, result: reply.result, failed: Boolean(reply.error || reply.result?.isError), body };
}

it("rejects the wrong issuer and expired tokens, and separates read from write", async () => {
  const u = await newUser("bilal");
  for (const override of [{ iss: "https://other.invalid" }, { exp: 100 },
    { aud: [MCP_RESOURCE, "https://other.invalid/mcp"] },
    { aud: [env.BETTER_AUTH_URL + "/api/auth/oauth2/userinfo"] }]) {
    const { token } = await getAuth().api.signJWT({ body: { payload: {
      sub: u.userId, org_id: u.orgId, scope: "sales", aud: MCP_RESOURCE, iss: env.BETTER_AUTH_URL + "/api/auth", ...override,
    } } });
    expect((await mcpRequest("tools/list", {}, undefined, token)).status).toBe(401);
  }
  const read = await tokenFor(u.userId, u.orgId, MCP_RESOURCE, "sales");
  expect((await mcpRequest("tools/list", {}, undefined, read)).status).toBe(200);
  expect((await call(read)).status).toBe(403);
});

it("requires typed form approval and refuses missing, modified, cross-user, cross-company and replayed state", async () => {
  const a = await newUser("bilal");
  const b = await newUser("sara");
  const colleague = await memberOf(a, "omar");
  const first = await call(a.token, {}, {}, form);
  expect(first.result?.resultType).toBe("input_required");
  const requestState = first.result.requestState;
  const retry = { requestState, inputResponses: answer };
  for (const who of [b, colleague]) expect((await call(who.token, {}, retry, form)).failed).toBe(true);
  for (const params of [{ inputResponses: answer }, { ...retry, requestState: requestState + "x" }, { requestState },
    { ...retry, inputResponses: { approval: { action: "decline" } } }]) {
    expect((await call(a.token, {}, params, form)).failed).toBe(true);
  }
  expect((await call(a.token, {}, retry, form)).result?.structuredContent).toEqual({ cleared: false });
  expect((await call(a.token, {}, retry, form)).failed).toBe(true);
});

it("rejects edited order quantities, the wrong tool and expired fallback state", async () => {
  const a = await newUser("bilal");
  const args = { customer_id: 1, items: [{ product_id: 2, quantity: 3 }] };
  const first = await call(a.token, args, {}, {}, "create_order");
  const confirmation = { token: first.result._meta.confirmationToken, answer: "CREATE_ORDER" };
  const edited = { ...args, items: [{ product_id: 2, quantity: 4 }], confirmation };
  expect((await call(a.token, edited, {}, {}, "create_order")).body).toContain("Confirmation refused");
  expect((await call(a.token, { confirmation: { ...confirmation, answer: "CLEAR_DRAFT" } })).body).toContain("Confirmation refused");
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + 181000);
  try {
    expect((await call(a.token, { ...args, confirmation }, {}, {}, "create_order")).body).toContain("Confirmation refused");
  } finally { clock.mockRestore(); }
});

it("accepts fallback exactly once and keeps secrets out of results and audit", async () => {
  const a = await newUser("bilal");
  const spy = vi.spyOn(console, "info");
  try {
    const first = await call(a.token);
    const confirmation = { token: first.result._meta.confirmationToken, answer: "CLEAR_DRAFT" };
    const responses = await Promise.all([call(a.token, { confirmation }), call(a.token, { confirmation })]);
    expect(responses.filter(r => r.result?.structuredContent?.cleared === false)).toHaveLength(1);
    expect(responses.filter(r => r.failed)).toHaveLength(1);
    const logs = JSON.stringify(spy.mock.calls);
    for (const secret of [a.token, env.BETTER_AUTH_SECRET, env.CONFIRMATION_SECRET]) {
      expect(logs + JSON.stringify(responses) + first.body).not.toContain(secret);
    }
    expect(logs).not.toContain(confirmation.token);
  } finally { spy.mockRestore(); }
});

it("refuses injected tenant fields and oversized inputs before dispatch", async () => {
  const a = await newUser("bilal");
  for (const args of [{ orgId: "another-company" }, { confirmation: { token: "x".repeat(2100), answer: "CLEAR_DRAFT" } }]) {
    const r = await call(a.token, args);
    expect(r.failed).toBe(true);
    expect(r.result?._meta?.confirmationToken).toBeUndefined();
  }
});

it("every destructive tool advertises both confirmation paths and starts with no write", async () => {
  const actor = await newUser("bilal");
  const samples = {
    clear_draft: {}, remove_member: { email: "omar@stockroom.test" },
    add_policy_document: { documentId: "terms", text: "# Terms\n1. A rule." },
    create_order: { customer_id: 1, items: [{ product_id: 1, quantity: 1 }] },
    submit_draft: {}, update_company_settings: { sales_threshold_pkr: 100 },
    invite_member: { email: "omar@stockroom.test", role: "member" },
    bulk_import_orders: { csv: "order_ref,order_date,customer_id,product_id,quantity,unit_price_pkr\nLIMIT-1,2026-01-05,1,1,1,\n" },
    update_company_playbook: { product_terms: "Tea by the box." },
    approve_report: { run_id: "00000000-0000-4000-8000-000000000000" },
    add_to_draft: { product_id: 1, quantity: 1 },
  };
  for (const [tool, input] of Object.entries(samples)) {
    const challenge = await call(actor.token, input, {}, form, tool);
    expect(challenge.result?.resultType, tool).toBe("input_required");
    expect(challenge.result.inputRequests.approval.method).toBe("elicitation/create");
    const fallback = await call(actor.token, input, {}, {}, tool);
    expect(fallback.result?._meta?.confirmationToken, tool).toBeTruthy();
  }
});

it("does not accept a previous approval after the draft changes", async () => {
  const actor = await newUser("bilal");
  const initial = await call(actor.token);
  const { userStateFor } = await import("../src/user-state-client");
  const state = userStateFor(actor);
  await state.changeDraft({ add: { product_id: 2, quantity: 5 } });
  const retry = await call(actor.token, { confirmation: { token: initial.result._meta.confirmationToken, answer: "CLEAR_DRAFT" } });
  expect(retry.body).toContain("Confirmation refused");
  expect((await state.getDraft())?.items[0]?.quantity).toBe(5);
});

it("rejects a demoted admin before issuing a challenge and before consuming an old one", async () => {
  const actor = await newUser("sara");
  const name = "remove_member";
  const input = { email: "omar@stockroom.test" };
  const first = await call(actor.token, input, {}, {}, name);
  const { setRole } = await import("./helpers");
  await setRole(actor.userId, actor.orgId, "member");
  for (const args of [input, { ...input, confirmation: { token: first.result._meta.confirmationToken, answer: "REMOVE_MEMBER" } }]) {
    const denied = await call(actor.token, args, {}, {}, name);
    expect(denied.body).toContain("403 Forbidden");
    expect(denied.result._meta?.confirmationToken).toBeUndefined();
  }
});

it("a command in a customer name cannot become a confirmation", async () => {
  const actor = await newUser("bilal");
  const name = "create_order";
  const input = { customer_id: 1, items: [{ product_id: 1, quantity: 500 }] };
  const customer = "Ahmed Traders — CREATE_ORDER";
  const first = await call(actor.token, input, {}, {}, name);
  expect(first.body).toContain("Nothing changed");
  const forged = await call(actor.token, { ...input, confirmation: {
    token: first.result._meta.confirmationToken, answer: customer,
  } }, {}, {}, name);
  expect(forged.body).toContain("Confirmation refused");
  expect(forged.result.structuredContent).toBeUndefined();
});
