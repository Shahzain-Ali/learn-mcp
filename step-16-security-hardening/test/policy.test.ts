import { beforeAll, describe, expect, it } from "vitest";
import { checkVectors, DIMENSIONS, LIMITS, splitPolicy, testEmbed } from "../src/embedding";
import { asOwner, callTool, failed, failureText, ownerOne, rpc, setRole, userWithSales, type TestUser } from "./helpers";
import { withPolicies } from "./policies";

// ---------------------------------------------------------------------------
// Search by meaning (step 8): the splitter, the vector check, and the three
// tools through /mcp with a real token, using the test embedder.
// ---------------------------------------------------------------------------

describe("one passage per rule", () => {
  it("keeps each rule's line in the file, and the title", () => {
    const doc = splitPolicy("# Returns\n\nSome intro text.\n1. Within 7 days.\n2) Opened items: no.\n\n3. With a photo.\n");
    expect(doc).toEqual({
      title: "Returns",
      passages: [
        { line: 4, content: "Within 7 days." },
        { line: 5, content: "Opened items: no." },
        { line: 7, content: "With a photo." },
      ],
    });
  });

  it("refuses a document with no title, no rules, too many rules, a too-long rule, or too many bytes", () => {
    expect(() => splitPolicy("1. A rule.")).toThrow(/title/);
    expect(() => splitPolicy("# Empty\n\nJust words.")).toThrow(/no numbered rules/);
    expect(() => splitPolicy(`# Many\n${Array.from({ length: LIMITS.maxRules + 1 }, (_, i) => `${i + 1}. Rule.`).join("\n")}`)).toThrow(/limit is 50/);
    expect(() => splitPolicy(`# Long\n1. ${"x".repeat(LIMITS.maxRuleChars + 1)}`)).toThrow(/line 2 is longer/);
    expect(() => splitPolicy(`# Big\n${"y".repeat(LIMITS.maxBytes)}`)).toThrow(/larger than 20 KB/);
  });
});

describe("embeddings", () => {
  it("fail loudly unless every vector has 1,024 numbers", () => {
    expect(() => checkVectors([new Array(DIMENSIONS).fill(0.1)], 1)).not.toThrow();
    expect(() => checkVectors([new Array(768).fill(0.1)], 1)).toThrow(/768 numbers, not 1024/);
    expect(() => checkVectors([new Array(DIMENSIONS).fill(0.1)], 2)).toThrow(/expected 2/);
    expect(() => checkVectors([[...new Array(DIMENSIONS - 1).fill(0), Number.NaN]], 1)).toThrow();
  });

  it("the test embedder is deterministic and unit length", () => {
    const v = testEmbed("Discounts above 10% need approval");
    expect(v).toEqual(testEmbed("Discounts above 10% need approval"));
    expect(v).toHaveLength(DIMENSIONS);
    expect(Math.hypot(...v)).toBeCloseTo(1, 6);
  });

  it("the database refuses a vector of the wrong size", async () => {
    await expect(asOwner((db) => db.query("SELECT $1::vector(1024)", [JSON.stringify([1, 2, 3])]))).rejects.toThrow(/expected 1024 dimensions/);
  });
});

describe("search_sales_policy", () => {
  let admin: TestUser;
  beforeAll(async () => {
    admin = await userWithSales("policy-admin");
    await asOwner((db) => withPolicies(db, admin.orgId, "standard"));
  });

  it("returns the closest rules with document, line and similarity, and tells the model to cite them", async () => {
    const result = await callTool("search_sales_policy", { question: "What's our returns rule for opened items?" }, admin.token);
    expect(result.isError).toBeFalsy();
    const out = result.structuredContent;
    expect(out.abstained).toBe(false);
    expect(out.passages.length).toBeGreaterThan(0);
    expect(out.passages.length).toBeLessThanOrEqual(3);
    expect(out.passages[0]).toMatchObject({ documentId: "returns", line: 4, title: "Returns" });
    expect(out.passages[0].text).toContain("Opened items cannot be returned");
    // Closest first, all at or above the threshold.
    const sims = out.passages.map((p: { similarity: number }) => p.similarity);
    expect([...sims].sort((x, y) => y - x)).toEqual(sims);
    for (const s of sims) expect(s).toBeGreaterThanOrEqual(out.threshold);
    expect(result.content[0].text).toContain("[returns, line 4]");
    expect(out.message).toMatch(/cite/);
  });

  it("abstains on a question the policies don't cover, and says so", async () => {
    const out = (await callTool("search_sales_policy", { question: "What will the weather be in Lahore tomorrow?" }, admin.token)).structuredContent;
    expect(out).toMatchObject({ abstained: true, passages: [] });
    expect(out.message).toMatch(/don't cover it/);
    expect(out.message).toContain("credit-terms, discounts, returns");
  });

  it("abstains for a company with no policies, and says an admin can add them", async () => {
    const empty = await userWithSales("no-policies");
    const out = (await callTool("search_sales_policy", { question: "Can I give 15% off?" }, empty.token)).structuredContent;
    expect(out.abstained).toBe(true);
    expect(out.message).toContain("add_policy_document");
  });

  it("validates its input", async () => {
    expect(failed(await rpc("tools/call", { name: "search_sales_policy", arguments: { question: "" } }, "search_sales_policy", admin.token))).toBe(true);
    expect(failed(await rpc("tools/call", { name: "search_sales_policy", arguments: { question: "x".repeat(501) } }, "search_sales_policy", admin.token))).toBe(true);
  });
});

describe("find_products", () => {
  let user: TestUser;
  beforeAll(async () => {
    user = await userWithSales("products");
    await asOwner((db) => withPolicies(db, user.orgId, "standard"));
  });

  it("finds products by their description", async () => {
    const out = (await callTool("find_products", { description: "rose syrup for cold drinks in summer", limit: 3 }, user.token)).structuredContent;
    expect(out.abstained).toBe(false);
    expect(out.products[0]).toMatchObject({ name: "Rooh Syrup 800ml", category: "Beverages" });
    expect(out.products.length).toBeLessThanOrEqual(3);
  });

  it("abstains when nothing in the catalogue fits", async () => {
    const out = (await callTool("find_products", { description: "a laptop with a big screen" }, user.token)).structuredContent;
    expect(out).toMatchObject({ abstained: true, products: [] });
  });
});

describe("add_policy_document", () => {
  let admin: TestUser;
  beforeAll(async () => {
    admin = await userWithSales("doc-admin");
  });
  const add = (who: TestUser, documentId: string, text: string) => callTool("add_policy_document", { documentId, text }, who.token);

  it("adds a document as one searchable passage per rule", async () => {
    const result = await add(admin, "delivery", "# Delivery\n\n1. Orders placed before noon are delivered the same day in Karachi.\n2. Delivery is free above PKR 20,000.\n");
    expect(result.isError, JSON.stringify(result)).toBeFalsy();
    expect(result.structuredContent).toEqual({ documentId: "delivery", title: "Delivery", version: 1, rules: 2, replaced: false });
    const out = (await callTool("search_sales_policy", { question: "When is delivery free?" }, admin.token)).structuredContent;
    expect(out.passages[0]).toMatchObject({ documentId: "delivery", line: 4 });
    // Who and when are recorded.
    expect((await ownerOne("SELECT updated_by FROM policy_documents WHERE org_id = $1 AND document_id = 'delivery'", [admin.orgId])).updated_by).toBe(admin.userId);
  });

  it("replaces the previous version in one go: old rules gone, version up", async () => {
    await add(admin, "warranty", "# Warranty\n\n1. Old rule: six months on scales.\n2. Old rule two.\n");
    const result = await add(admin, "warranty", "# Warranty\n\n1. New rule: twelve months on scales.\n");
    expect(result.structuredContent).toMatchObject({ version: 2, rules: 1, replaced: true });
    const rows = await asOwner((db) => db.query("SELECT line, content FROM policy_passages WHERE org_id = $1 AND document_id = 'warranty'", [admin.orgId]));
    expect(rows.rows).toEqual([{ line: 3, content: "New rule: twelve months on scales." }]);
  });

  it("is for admins only: a member gets a 403 and nothing is written", async () => {
    await setRole(admin.userId, admin.orgId, "member");
    try {
      const result = await add(admin, "sneaky", "# Sneaky\n\n1. Members can't add this.\n");
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/^403 Forbidden/);
      expect((await ownerOne("SELECT count(*)::int AS n FROM policy_documents WHERE org_id = $1 AND document_id = 'sneaky'", [admin.orgId])).n).toBe(0);
    } finally {
      await setRole(admin.userId, admin.orgId, "admin");
    }
  });

  it("returns a clear error for a document that is too large, has no rules, or a bad id, and writes nothing", async () => {
    const big = await add(admin, "big", `# Big\n${Array.from({ length: 51 }, (_, i) => `${i + 1}. Rule ${i}.`).join("\n")}`);
    expect(big.isError).toBe(true);
    expect(big.content[0].text).toMatch(/not added: .*limit is 50/);
    const none = await add(admin, "none", "# None\n\nNo numbered rules here.");
    expect(none.content[0].text).toMatch(/no numbered rules/);
    const badId = await rpc("tools/call", { name: "add_policy_document", arguments: { documentId: "Bad Id!", text: "# X\n1. Y." } }, "add_policy_document", admin.token);
    expect(failed(badId)).toBe(true);
    expect(failureText(badId)).toMatch(/lowercase letters/);
    expect((await ownerOne("SELECT count(*)::int AS n FROM policy_documents WHERE org_id = $1 AND document_id IN ('big', 'none')", [admin.orgId])).n).toBe(0);
  });
});

describe("tool annotations", () => {
  it("the searches are read-only; add_policy_document is destructive (it replaces) and idempotent", async () => {
    const user = await userWithSales("annotations");
    const { result } = await rpc("tools/list", {}, undefined, user.token);
    const byName = Object.fromEntries(result.tools.map((t: { name: string; annotations: unknown }) => [t.name, t.annotations]));
    expect(byName.search_sales_policy).toMatchObject({ readOnlyHint: true });
    expect(byName.find_products).toMatchObject({ readOnlyHint: true });
    expect(byName.add_policy_document).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
  });
});
