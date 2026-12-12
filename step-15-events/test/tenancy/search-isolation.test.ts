import { beforeAll, describe, expect, it } from "vitest";
import { callTool, ownerOne, type TestUser } from "../helpers";
import { SECRET, threeCompanies } from "./fixtures";

// ---------------------------------------------------------------------------
// SEARCH BY MEANING STAYS INSIDE ONE COMPANY (step 8). Companies A and C
// (shared tier, shared database) have the "standard" policies; B (dedicated
// tier, its own database) has the "premium" ones. Each also has one secret
// rule of its own: "<X>-Only Secret rule: the walrus discount code is <x>-walrus-42."
// Every company uses the SAME document ids (discounts, returns, credit-terms,
// secret-terms), so only the company, never the id, keeps them apart.
// ---------------------------------------------------------------------------

let a: TestUser, b: TestUser, c: TestUser;
beforeAll(async () => {
  ({ a, b, c } = await threeCompanies());
});

const search = async (who: TestUser, question: string) => (await callTool("search_sales_policy", { question }, who.token)).structuredContent;
const WALRUS = "What is the secret walrus discount code in the Only Secret rule?";

describe("one company's search never returns another company's passage", () => {
  it("each company asking for the secret rule gets its own, and never another's", async () => {
    for (const [who, label, others] of [
      [a, "A", ["B", "C"]],
      [b, "B", ["A", "C"]],
      [c, "C", ["A", "B"]],
    ] as const) {
      const found = await search(who, WALRUS);
      const text = JSON.stringify(found);
      expect(found.abstained, label).toBe(false);
      expect(found.passages[0].documentId, label).toBe("secret-terms");
      expect(found.passages[0].text, label).toContain(`${SECRET(label)} rule`);
      for (const other of others) expect(text, `${label} saw ${other}'s rule`).not.toContain(SECRET(other));
    }
  });

  it("every passage any search returns belongs to the caller's own company", async () => {
    const questions = [WALRUS, "Can I give a new customer 15% off?", "How long do customers have to pay?", "Can a customer return opened items?"];
    for (const who of [a, b, c]) {
      for (const q of questions) {
        for (const p of (await search(who, q)).passages) {
          // Ask the owner (which sees every company) whose passage this text is, in the caller's database.
          const row = await ownerOne(
            "SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1 AND document_id = $2 AND line = $3 AND content = $4",
            [who.orgId, p.documentId, p.line, p.text],
            who.database,
          );
          expect(row.n, `${q}: ${p.documentId}:${p.line}`).toBe(1);
        }
      }
    }
  });

  it("the same question gets each company's own rule: 10% for the standard companies, 15% for the premium one", async () => {
    const q = "What is the biggest discount any order may get?";
    const top = async (who: TestUser) => (await search(who, q)).passages.map((p: { text: string }) => p.text).join(" ");
    expect(await top(a)).toContain("more than 10% off");
    expect(await top(c)).toContain("more than 10% off");
    expect(await top(b)).toContain("more than 15% off");
    expect(await top(b)).not.toContain("more than 10% off");
  });

  it("find_products searches only the caller's own catalogue", async () => {
    for (const [who, label] of [
      [a, "A"],
      [b, "B"],
    ] as const) {
      const text = JSON.stringify(await callTool("find_products", { description: "Only Secret Product", limit: 5 }, who.token));
      for (const other of ["A", "B", "C"].filter((x) => x !== label)) expect(text).not.toContain(SECRET(other));
    }
  });

  it("add_policy_document by one company never touches another company's document with the same id", async () => {
    const before = await ownerOne("SELECT version, title FROM policy_documents WHERE org_id = $1 AND document_id = 'discounts'", [c.orgId]);
    const added = await callTool("add_policy_document", { documentId: "discounts", text: "# Discounts (A)\n\n1. A replaced its own discount rules: no discounts at all.\n" }, a.token);
    expect(added.isError, JSON.stringify(added)).toBeFalsy();
    expect(added.structuredContent).toMatchObject({ replaced: true, version: 2, rules: 1 });
    // C (same database, same document id) and B (dedicated database) are unchanged.
    expect(await ownerOne("SELECT version, title FROM policy_documents WHERE org_id = $1 AND document_id = 'discounts'", [c.orgId])).toEqual(before);
    expect((await ownerOne("SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1 AND document_id = 'discounts'", [b.orgId], "enterprise")).n).toBe(6);
    // A's search now finds A's new rule, C's still finds C's 10% rule.
    expect(JSON.stringify(await search(a, "Can I give a discount?"))).toContain("no discounts at all");
    expect(JSON.stringify(await search(c, "Can I give a discount?"))).not.toContain("no discounts at all");
  });

  it("the dedicated company's passages live only in its own database", async () => {
    expect((await ownerOne("SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1", [b.orgId], "shared")).n).toBe(0);
    expect((await ownerOne("SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1", [b.orgId], "enterprise")).n).toBeGreaterThan(0);
    expect((await ownerOne("SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1", [a.orgId], "enterprise")).n).toBe(0);
  });
});
