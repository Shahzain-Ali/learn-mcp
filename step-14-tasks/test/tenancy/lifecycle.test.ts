import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAuth } from "../../src/auth";
import { settingsKey } from "../../src/company-tools";
import { callTool, failed, failureText, ownerOne, rpc, setRole, tokenFor, type TestUser } from "../helpers";
import { dedicatedCompany, memberOf, sessionHeaders, sharedCompany, signUp } from "./fixtures";

// ---------------------------------------------------------------------------
// A company's life (book lesson 18.14): settings, invite, accept, work in
// another company by reconnecting, demote, remove. Every step re-checked from
// the database on the next call, and never reaching across companies.
// ---------------------------------------------------------------------------

const ADMIN_TOOLS: [string, Record<string, unknown>][] = [
  ["update_company_settings", { sales_threshold_pkr: 1 }],
  ["invite_member", { email: "someone@example.test" }],
  ["remove_member", { email: "someone@example.test" }],
  ["list_company_members", {}],
];

describe("company settings", () => {
  it("are per company, cached under the company's key, and cleared on update", async () => {
    const a = await sharedCompany("A");
    const c = await sharedCompany("C");
    // Defaults first, from the database, then from the cache.
    expect((await callTool("get_company_settings", {}, a.token)).structuredContent).toMatchObject({ currency: "PKR", fiscalYearStartMonth: 7, source: "database" });
    expect((await callTool("get_company_settings", {}, a.token)).structuredContent.source).toBe("cache");
    expect(await env.CACHE.get(settingsKey(a))).not.toBeNull();

    const updated = await callTool("update_company_settings", { currency: "USD", sales_threshold_pkr: 50000 }, a.token);
    expect(updated.isError, JSON.stringify(updated)).toBeFalsy();
    // The update cleared the cache, so the next read comes from the database with the new values.
    expect((await callTool("get_company_settings", {}, a.token)).structuredContent).toMatchObject({ currency: "USD", salesThresholdPkr: 50000, fiscalYearStartMonth: 7, source: "database" });
    // C, in the same shared database, still has its defaults.
    expect((await callTool("get_company_settings", {}, c.token)).structuredContent).toMatchObject({ currency: "PKR", salesThresholdPkr: 0 });
    expect((await ownerOne("SELECT count(*)::int AS n FROM company_settings WHERE org_id = $1", [c.orgId])).n).toBe(0);
  });

  it("a dedicated company's settings live in its own database", async () => {
    const b = await dedicatedCompany("B");
    expect((await callTool("update_company_settings", { fiscal_year_start_month: 1 }, b.token)).isError).toBeFalsy();
    expect((await ownerOne("SELECT fiscal_year_start_month AS m FROM company_settings WHERE org_id = $1", [b.orgId], "enterprise")).m).toBe(1);
    expect((await ownerOne("SELECT count(*)::int AS n FROM company_settings WHERE org_id = $1", [b.orgId], "shared")).n).toBe(0);
  });

  it("refuses an update with nothing to change, or a value out of range", async () => {
    const a = await sharedCompany("A");
    expect(failed(await rpc("tools/call", { name: "update_company_settings", arguments: {} }, "update_company_settings", a.token))).toBe(true);
    expect(failed(await rpc("tools/call", { name: "update_company_settings", arguments: { fiscal_year_start_month: 13 } }, "update_company_settings", a.token))).toBe(true);
    expect(failed(await rpc("tools/call", { name: "update_company_settings", arguments: { currency: "BTC" } }, "update_company_settings", a.token))).toBe(true);
  });
});

describe("roles: membership decides which company, the role decides what you may do there", () => {
  it("a member gets a 403-style error from every admin tool, and changes nothing", async () => {
    const a = await sharedCompany("A");
    const member = await memberOf(a);
    for (const [tool, args] of ADMIN_TOOLS) {
      const result = await callTool(tool, args, member.token);
      expect(result.isError, tool).toBe(true);
      expect(result.content[0].text, tool).toMatch(/^403 Forbidden/);
    }
    // ...but may read the company's settings.
    expect((await callTool("get_company_settings", {}, member.token)).isError).toBeFalsy();
    expect((await ownerOne("SELECT count(*)::int AS n FROM company_settings WHERE org_id = $1", [a.orgId])).n).toBe(0);
  });

  it("a demoted admin loses admin tools on the very next call, with the same token", async () => {
    const a = await sharedCompany("A");
    expect((await callTool("update_company_settings", { sales_threshold_pkr: 10 }, a.token)).isError).toBeFalsy();
    await setRole(a.userId, a.orgId, "member");
    expect((await callTool("update_company_settings", { sales_threshold_pkr: 20 }, a.token)).content[0].text).toMatch(/^403 Forbidden/);
  });
});

describe("invitations", () => {
  it("an admin invites by email; that person signs up, gets no company of their own, accepts, and joins as invited", async () => {
    const a = await sharedCompany("A");
    const email = `new-${crypto.randomUUID().slice(0, 8)}@example.test`;
    const invited = await callTool("invite_member", { email: email.toUpperCase() }, a.token);
    expect(invited.isError, JSON.stringify(invited)).toBeFalsy();
    expect(invited.structuredContent).toMatchObject({ email, role: "member" });
    const id = new URL(invited.structuredContent.link).searchParams.get("id")!;
    expect(id.length).toBeGreaterThanOrEqual(20); // long and random: the link can't be guessed

    // Asking again returns the same pending invitation.
    expect((await callTool("invite_member", { email }, a.token)).structuredContent.link).toBe(invited.structuredContent.link);

    const password = "correct-horse-battery";
    const { user } = await getAuth().api.signUpEmail({ body: { name: "New", email, password } });
    // Invited: no personal company was made for them.
    expect((await env.AUTH_DB.prepare(`SELECT count(*) AS n FROM member WHERE userId = ?`).bind(user.id).first<{ n: number }>())!.n).toBe(0);

    await getAuth().api.acceptInvitation({ body: { invitationId: id }, headers: await sessionHeaders(email, password) });
    const joined = await env.AUTH_DB.prepare(`SELECT role FROM member WHERE userId = ? AND organizationId = ?`).bind(user.id, a.orgId).first<{ role: string }>();
    expect(joined?.role).toBe("member");

    // Their token for A's company works, and shows A's data only.
    const token = await tokenFor(user.id, a.orgId);
    const companies = await callTool("list_my_companies", {}, token);
    expect(companies.structuredContent.companies).toEqual([{ name: expect.any(String), role: "member", current: true }]);
    expect(failed(await rpc("tools/call", { name: "describe_schema", arguments: {} }, "describe_schema", token))).toBe(false);
  });

  it("only the invited email can accept: another signed-in person is refused", async () => {
    const a = await sharedCompany("A");
    const invited = await callTool("invite_member", { email: `target-${crypto.randomUUID().slice(0, 8)}@example.test` }, a.token);
    const id = new URL(invited.structuredContent.link).searchParams.get("id")!;
    const intruder = await signUp("intruder");
    await expect(getAuth().api.acceptInvitation({ body: { invitationId: id }, headers: await sessionHeaders(intruder.email, intruder.password) })).rejects.toThrow();
    expect(await env.AUTH_DB.prepare(`SELECT 1 FROM member WHERE userId = ? AND organizationId = ?`).bind(intruder.userId, a.orgId).first()).toBeNull();
  });

  it("refuses to invite someone already in the company", async () => {
    const a = await sharedCompany("A");
    const member = await memberOf(a);
    expect(failureText({ result: await callTool("invite_member", { email: member.email }, a.token) })).toMatch(/already a member/);
  });
});

describe("removing a member", () => {
  it("locks the removed member out on their very next call, with the same token", async () => {
    const a = await sharedCompany("A");
    const member = await memberOf(a);
    expect(failed(await rpc("tools/call", { name: "list_orders", arguments: {} }, "list_orders", member.token))).toBe(false);
    const removed = await callTool("remove_member", { email: member.email }, a.token);
    expect(removed.structuredContent).toEqual({ email: member.email, removed: true });
    for (const tool of ["list_orders", "get_company_settings", "list_my_companies"]) {
      const response = await rpc("tools/call", { name: tool, arguments: {} }, tool, member.token);
      expect(response.error?.code, tool).toBe(-32001);
    }
  });

  it("can't reach into another company: removing another company's member by email finds no one", async () => {
    const a = await sharedCompany("A");
    const b = await dedicatedCompany("B");
    const bMember = await memberOf(b);
    const noOne = await callTool("remove_member", { email: bMember.email }, a.token);
    const nobody = await callTool("remove_member", { email: "nobody-at-all@example.test" }, a.token);
    expect(noOne.isError).toBe(true);
    // The same answer as for an email nobody has, so it doesn't even reveal the person exists.
    expect(noOne.content[0].text.replace(bMember.email, "X")).toBe(nobody.content[0].text.replace("nobody-at-all@example.test", "X"));
    // B's member still works.
    expect(failed(await rpc("tools/call", { name: "list_orders", arguments: {} }, "list_orders", bMember.token))).toBe(false);
  });

  it("an admin can't remove themselves", async () => {
    const a = await sharedCompany("A");
    const email = (await env.AUTH_DB.prepare(`SELECT email FROM user WHERE id = ?`).bind(a.userId).first<{ email: string }>())!.email;
    expect((await callTool("remove_member", { email }, a.token)).content[0].text).toMatch(/can't remove yourself/);
  });
});

describe("a person in two companies", () => {
  it("works in one company per connection, and sees each company's data only through that company's token", async () => {
    const a = await sharedCompany("A");
    const b = await dedicatedCompany("B");
    // A's admin also joins B as a member.
    await env.AUTH_DB.prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`)
      .bind(crypto.randomUUID(), b.orgId, a.userId, new Date().toISOString())
      .run();
    const inB: TestUser = { ...a, orgId: b.orgId, database: "enterprise", token: await tokenFor(a.userId, b.orgId) };

    const listA = (await callTool("list_my_companies", {}, a.token)).structuredContent;
    expect(listA.companies).toHaveLength(2);
    expect(listA.companies.filter((c: any) => c.current)).toHaveLength(1);
    expect(listA.howToSwitch).toMatch(/connect it again/);

    // Through A's token: A's data, admin in A. Through B's token: B's data, member in B.
    const seenInA = JSON.stringify(await callTool("list_orders", { customer_id: 501 }, a.token));
    const seenInB = JSON.stringify(await callTool("list_orders", { customer_id: 502 }, inB.token));
    expect(seenInA).not.toContain("B-Only");
    expect(seenInB).not.toContain("A-Only");
    expect(JSON.stringify(await callTool("list_orders", { customer_id: 502 }, a.token))).not.toContain("B-Only");
    expect((await callTool("update_company_settings", { sales_threshold_pkr: 5 }, inB.token)).content[0].text).toMatch(/^403 Forbidden/);
    expect((await callTool("update_company_settings", { sales_threshold_pkr: 5 }, a.token)).isError).toBeFalsy();
  });
});
