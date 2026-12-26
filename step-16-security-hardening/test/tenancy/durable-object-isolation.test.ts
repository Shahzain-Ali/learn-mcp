import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { tenantObjectName } from "../../src/tenant-context";
import { WRITE_LIMIT } from "../../src/user-state";
import { callTool, failureText, mcpRequest, ownerOne, rpc, tokenFor, type TestUser } from "../helpers";
import { memberOf, SECRET_IDS, threeCompanies } from "./fixtures";

// ---------------------------------------------------------------------------
// EACH USER'S DURABLE OBJECT IS THEIR OWN (step 11). The UserState object is
// named org:<orgId>:user:<userId> from the verified token, never from tool
// input. Companies A and C share a database, B has its own (fixtures.ts).
// This is the step's isolation test to run on Neon as well:
//   npx vitest run test/tenancy/durable-object-isolation.test.ts
// ---------------------------------------------------------------------------

let a: TestUser, b: TestUser, c: TestUser;
/** One person who belongs to TWO companies: their own and company A. */
let twoHats: { inOwn: TestUser; inA: TestUser };

beforeAll(async () => {
  ({ a, b, c } = await threeCompanies());
  const inA = await memberOf(a, "two-hats");
  const ownOrg = (await env.AUTH_DB.prepare(`SELECT organizationId FROM member WHERE userId = ? AND organizationId != ?`).bind(inA.userId, a.orgId).first<{ organizationId: string }>())!
    .organizationId;
  twoHats = { inA, inOwn: { userId: inA.userId, orgId: ownOrg, database: "shared", token: await tokenFor(inA.userId, ownOrg) } };
});

const stateOf = (user: Pick<TestUser, "orgId" | "userId">) => env.USER_STATE.get(env.USER_STATE.idFromName(tenantObjectName(user)));
const draftOf = async (user: TestUser) => (await callTool("view_draft", {}, user.token)).structuredContent;

describe("one object per company and user", () => {
  it("the same user id in two companies gets two different objects, named org:<orgId>:user:<userId>", () => {
    expect(twoHats.inA.userId).toBe(twoHats.inOwn.userId);
    expect(tenantObjectName(twoHats.inA)).toBe(`org:${a.orgId}:user:${twoHats.inA.userId}`);
    expect(env.USER_STATE.idFromName(tenantObjectName(twoHats.inA)).equals(env.USER_STATE.idFromName(tenantObjectName(twoHats.inOwn)))).toBe(false);
  });

  it("a draft built in company A is not there when the same person works in their other company", async () => {
    await callTool("add_to_draft", { customer_id: SECRET_IDS.A.id, product_id: SECRET_IDS.A.id, quantity: 3 }, twoHats.inA.token);
    expect((await draftOf(twoHats.inA)).items).toEqual([expect.objectContaining({ product_id: SECRET_IDS.A.id, quantity: 3 })]);
    expect((await draftOf(twoHats.inOwn)).has_draft).toBe(false);
  });

  it("the write limit is counted per company too: at the limit in A, the same person can still write in their own company", async () => {
    const stub = stateOf(twoHats.inA);
    for (let i = 0; i < WRITE_LIMIT; i++) await stub.hitWriteLimit();
    expect(failureText({ result: await callTool("add_to_draft", { product_id: 1, quantity: 1 }, twoHats.inA.token) })).toMatch(/Rate limit reached/);
    // Their other company's object has its own, untouched count.
    expect((await stateOf(twoHats.inOwn).hitWriteLimit())).toMatchObject({ allowed: true, remaining: WRITE_LIMIT - 1 });
  });
});

describe("no company sees or changes another's draft", () => {
  it("each company's draft holds only its own items; B (dedicated) and C (shared) never see A's", async () => {
    await callTool("add_to_draft", { customer_id: SECRET_IDS.A.id, product_id: SECRET_IDS.A.id, quantity: 7 }, a.token);
    await callTool("add_to_draft", { product_id: SECRET_IDS.B.id, quantity: 2 }, b.token);
    const seenByA = JSON.stringify(await draftOf(a));
    const seenByB = JSON.stringify(await draftOf(b));
    const seenByC = JSON.stringify(await draftOf(c));
    expect(seenByA).toContain("A-Only Secret");
    expect(seenByB).toContain("B-Only Secret");
    for (const [seen, others] of [[seenByA, ["B", "C"]], [seenByB, ["A", "C"]], [seenByC, ["A", "B"]]] as const) {
      for (const other of others) expect(seen).not.toContain(`${other}-Only Secret`);
    }
    expect(JSON.parse(seenByC).has_draft).toBe(false);
  });

  it("another company's customer or product id can't go into a draft (row-level security hides it)", async () => {
    for (const args of [{ customer_id: SECRET_IDS.A.id }, { product_id: SECRET_IDS.B.id, quantity: 1 }]) {
      const result = await callTool("add_to_draft", args, c.token);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(failureText({ result })).toMatch(/was not found.*The draft was not changed/s);
    }
    expect((await draftOf(c)).has_draft).toBe(false);
  });

  it("tool input can't choose the object: extra company or user fields are rejected without changing the target draft", async () => {
    const { result } = await rpc("tools/list", {}, undefined, c.token);
    for (const name of ["add_to_draft", "view_draft", "clear_draft", "submit_draft"]) {
      const props = Object.keys(result.tools.find((t: any) => t.name === name).inputSchema.properties ?? {});
      expect(props.filter((p) => !["customer_id", "product_id", "quantity", "replace_quantity", "confirmation"].includes(p)), name).toEqual([]);
    }
    const before = JSON.stringify(await draftOf(a));
    await callTool("add_to_draft", { product_id: SECRET_IDS.C.id, quantity: 1, org_id: a.orgId, orgId: a.orgId, user_id: a.userId, name: tenantObjectName(a) }, c.token);
    await callTool("clear_draft", { org_id: a.orgId, user_id: a.userId }, c.token);
    expect(JSON.stringify(await draftOf(a))).toBe(before);
  });

  it("submit_draft writes the order into the submitter's own company only", async () => {
    const countIn = async (who: TestUser) => (await ownerOne("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [who.orgId], who.database)).n as number;
    const [aBefore, bBefore, cBefore] = [await countIn(a), await countIn(b), await countIn(c)];
    await callTool("add_to_draft", { customer_id: SECRET_IDS.B.id }, b.token);
    const submitted = await callTool("submit_draft", {}, b.token);
    expect(submitted.isError, failureText({ result: submitted })).toBeFalsy();
    expect(submitted.structuredContent.customer).toBe("B-Only Secret Traders");
    expect([await countIn(a), await countIn(b), await countIn(c)]).toEqual([aBefore, bBefore + 1, cBefore]);
    expect((await draftOf(a)).has_draft).toBe(true); // A's draft is untouched
  });

  it("no token, no draft: 401", async () => {
    expect((await mcpRequest("tools/call", { name: "view_draft", arguments: {} }, "view_draft", "")).status).toBe(401);
    expect((await mcpRequest("tools/call", { name: "add_to_draft", arguments: { product_id: 1, quantity: 1 } }, "add_to_draft", "not-a-token")).status).toBe(401);
  });

  it("a removed member loses their draft tools at once, even with a valid token", async () => {
    const leaver = await memberOf(a, "leaver");
    await callTool("add_to_draft", { product_id: SECRET_IDS.A.id, quantity: 1 }, leaver.token);
    await env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ? AND organizationId = ?`).bind(leaver.userId, a.orgId).run();
    expect((await mcpRequest("tools/call", { name: "view_draft", arguments: {} }, "view_draft", leaver.token)).status).toBe(403);
  });
});
