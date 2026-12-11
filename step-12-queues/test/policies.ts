import type { Client } from "pg";
import { testEmbedder } from "../src/embedding";
import { embedProducts, loadPolicies, type PolicyFile } from "../scripts/policy-loader";
import standardCredit from "../policies/standard/credit-terms.md?raw";
import standardDiscounts from "../policies/standard/discounts.md?raw";
import standardReturns from "../policies/standard/returns.md?raw";
import premiumCredit from "../policies/premium/credit-terms.md?raw";
import premiumDiscounts from "../policies/premium/discounts.md?raw";
import premiumReturns from "../policies/premium/returns.md?raw";

// ---------------------------------------------------------------------------
// The two policy sets in policies/, bundled into the tests (the Workers
// runtime can't read your disk), and a helper that loads one into a company
// with the TEST embedder, as the owner, exactly as npm run embed does.
// ---------------------------------------------------------------------------

export const POLICY_SETS: Record<"standard" | "premium", PolicyFile[]> = {
  standard: [
    { documentId: "credit-terms", text: standardCredit },
    { documentId: "discounts", text: standardDiscounts },
    { documentId: "returns", text: standardReturns },
  ],
  premium: [
    { documentId: "credit-terms", text: premiumCredit },
    { documentId: "discounts", text: premiumDiscounts },
    { documentId: "returns", text: premiumReturns },
  ],
};

/** A one-rule document only this company has, so a leak is easy to spot: "<label>-Only Secret ...". */
export const secretPolicy = (label: string): PolicyFile => ({
  documentId: "secret-terms",
  text: `# Secret terms\n\n1. ${label}-Only Secret rule: the walrus discount code is ${label.toLowerCase()}-walrus-42.\n`,
});

/** Loads a policy set (plus any extra documents) and embeds the company's product descriptions. */
export async function withPolicies(owner: Pick<Client, "query">, orgId: string, set: keyof typeof POLICY_SETS, extra: PolicyFile[] = []): Promise<void> {
  await loadPolicies(owner, orgId, [...POLICY_SETS[set], ...extra], testEmbedder, "test");
  await embedProducts(owner, orgId, testEmbedder);
}
