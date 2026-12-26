import { beforeAll, describe, expect, it } from "vitest";
import { SKILL_URIS } from "../../src/skills";
import { callTool, failed, failureText, mcpRequest, newUser, ownerOne, rpc, type TestUser } from "../helpers";
import { memberOf, threeCompanies } from "./fixtures";

// ---------------------------------------------------------------------------
// EACH COMPANY SEES ONLY ITS OWN PLAYBOOK (step 10). Companies A and C share
// the shared database; B has its own (see fixtures.ts). Each admin sets a
// playbook with a secret only it has. Then every company asks for the skills
// through all three doors a client uses (skills/list, skills/get and
// resources/read) and must get its own playbook and never another's, with
// every answer marked cacheScope "private".
// This is the step's isolation test to run on Neon as well:
//   npx vitest run test/tenancy/skill-isolation.test.ts
// ---------------------------------------------------------------------------

const PLAYBOOK_SECRET = (label: string) => `${label}-Only Playbook Term`;

let a: TestUser, b: TestUser, c: TestUser;
beforeAll(async () => {
  ({ a, b, c } = await threeCompanies());
  const targets = { A: 1_100_000, B: 2_200_000, C: 3_300_000 } as const;
  for (const [who, label] of [[a, "A"], [b, "B"], [c, "C"]] as const) {
    const saved = await callTool(
      "update_company_playbook",
      { monthly_target_pkr: targets[label], product_terms: `${PLAYBOOK_SECRET(label)}: 30 days credit.`, signoff_steps: [`${label} sales lead checks the numbers`] },
      who.token,
    );
    expect(saved.isError, failureText({ result: saved })).toBeFalsy();
  }
});

const LABELS = () =>
  [
    [a, "A", ["B", "C"]],
    [b, "B", ["A", "C"]],
    [c, "C", ["A", "B"]],
  ] as const;

const listSkills = (token: string) => rpc("skills/list", {}, undefined, token);
const getSkill = (uri: string, token: string) => rpc("skills/get", { uri }, undefined, token);
const readFile = (uri: string, token: string) => rpc("resources/read", { uri }, uri, token);

describe("skills/list, skills/get and resources/read serve each company only its own playbook", () => {
  it("skills/list: each company lists the shared skill and its own playbook, private and never cached", async () => {
    for (const [who, label] of LABELS()) {
      const { result, error } = await listSkills(who.token);
      expect(error, label).toBeUndefined();
      expect(result.cacheScope, label).toBe("private");
      expect(result.ttlMs, label).toBe(0);
      expect(result.skills.map((s: { uri: string }) => s.uri).sort(), label).toEqual([SKILL_URIS.playbook, SKILL_URIS.review].sort());
    }
  });

  it("the same playbook URI has a different digest for each company: its own content", async () => {
    const digests = new Set<string>();
    for (const [who, label] of LABELS()) {
      const { result } = await getSkill(SKILL_URIS.playbook, who.token);
      expect(result.cacheScope, label).toBe("private");
      digests.add(result.skill.resources[0].digest);
    }
    expect(digests.size).toBe(3);
  });

  it("skills/get and resources/read: each company's playbook holds its own secret and target, never another's", async () => {
    const targets = { A: "1100000", B: "2200000", C: "3300000" } as const;
    for (const [who, label, others] of LABELS()) {
      const got = await getSkill(SKILL_URIS.playbook, who.token);
      const read = await readFile(SKILL_URIS.playbook, who.token);
      expect(got.error, label).toBeUndefined();
      expect(read.error, label).toBeUndefined();
      const text = read.result.contents[0].text as string;
      expect(text, label).toContain(PLAYBOOK_SECRET(label));
      expect(text, label).toContain(targets[label]);
      for (const other of others) {
        expect(text, `${label} saw ${other}`).not.toContain(PLAYBOOK_SECRET(other));
        expect(text, `${label} saw ${other}'s target`).not.toContain(targets[other]);
        expect(JSON.stringify(got), `${label} saw ${other}`).not.toContain(PLAYBOOK_SECRET(other));
      }
      // No company id appears anywhere a client sees: not in the URI, not in the text.
      expect(JSON.stringify([got, read]), label).not.toContain(who.orgId);
    }
  });

  it("resources/read results carry cacheScope private too", async () => {
    const read = await readFile(SKILL_URIS.playbook, a.token);
    expect(read.result.cacheScope).toBe("private");
  });

  it("a company with no playbook lists only the shared skill, and can't read anyone's playbook", async () => {
    // newUser makes a brand-new company, with no playbook row.
    const fresh = await newUser("no-playbook");
    const { result } = await listSkills(fresh.token);
    expect(result.skills.map((s: { uri: string }) => s.uri)).toEqual([SKILL_URIS.review]);
    const got = await getSkill(SKILL_URIS.playbook, fresh.token);
    expect(got.error, "skills/get should fail").toBeDefined();
    const read = await readFile(SKILL_URIS.playbook, fresh.token);
    expect(read.error, "resources/read should fail").toBeDefined();
    expect(JSON.stringify([got, read])).not.toMatch(/Only Playbook Term/);
    // A plain member of A gets A's playbook, through the same doors.
    const member = await memberOf(a, "reader");
    const asMember = await readFile(SKILL_URIS.playbook, member.token);
    expect(asMember.result.contents[0].text).toContain(PLAYBOOK_SECRET("A"));
  });

  it("a URI with a company id or another path is not a way in", async () => {
    for (const uri of [`skill://stockroom/company-playbook/${b.orgId}/SKILL.md`, `skill://stockroom/${b.orgId}/SKILL.md`, "skill://stockroom/company-playbook/../SKILL.md"]) {
      const read = await readFile(uri, a.token);
      expect(read.error ?? read.result?.isError, uri).toBeTruthy();
      expect(JSON.stringify(read), uri).not.toContain(PLAYBOOK_SECRET("B"));
    }
  });

  it("no token: no skills at all (401)", async () => {
    expect((await mcpRequest("skills/list", {}, undefined, "")).status).toBe(401);
  });
});

describe("only an admin changes the playbook, and only their own company's", () => {
  it("a member can't call update_company_playbook, and nothing changes", async () => {
    const member = await memberOf(a, "plain-member");
    const before = await ownerOne("SELECT product_terms FROM company_playbooks WHERE org_id = $1", [a.orgId]);
    const response = await rpc("tools/call", { name: "update_company_playbook", arguments: { product_terms: "member was here" } }, "update_company_playbook", member.token);
    expect(failed(response)).toBe(true);
    expect(failureText(response)).toContain("403");
    const after = await ownerOne("SELECT product_terms FROM company_playbooks WHERE org_id = $1", [a.orgId]);
    expect(after.product_terms).toBe(before.product_terms);
  });

  it("an admin's update changes only their own company's row, in their own database", async () => {
    await callTool("update_company_playbook", { product_terms: `${PLAYBOOK_SECRET("A")}: now 45 days.` }, a.token);
    const cTerms = await ownerOne("SELECT product_terms FROM company_playbooks WHERE org_id = $1", [c.orgId]);
    expect(cTerms.product_terms).toBe(`${PLAYBOOK_SECRET("C")}: 30 days credit.`);
    const bTerms = await ownerOne("SELECT product_terms FROM company_playbooks WHERE org_id = $1", [b.orgId], "enterprise");
    expect(bTerms.product_terms).toBe(`${PLAYBOOK_SECRET("B")}: 30 days credit.`);
    // B's row lives only in its own database.
    expect((await ownerOne("SELECT count(*)::int AS n FROM company_playbooks WHERE org_id = $1", [b.orgId], "shared")).n).toBe(0);
  });
});
