import type { Client } from "pg";
import { EVENT_STATEMENTS } from "../src/events";
import { IMPORT_STATEMENTS } from "../src/import-queries";
import { ORDER_STATEMENTS } from "../src/order-queries";
import { QUESTION_STATEMENTS } from "../src/queries";
import { SALES_TOOL_STATEMENTS } from "../src/sales-tools";
import { SETTINGS_STATEMENTS } from "../src/company-tools";
import { POLICY_STATEMENTS } from "../src/policy-queries";
import { PLAYBOOK_STATEMENTS } from "../src/playbook";
import type { Statement } from "../src/statement";
import { forTenant } from "../src/tenant";
import type { DatabaseName } from "../src/tenant-context";
import { asOwner } from "./helpers";

// ---------------------------------------------------------------------------
// The QUERY CHECK: looks at the tools' queries themselves, which the data
// matrix can't. A query that forgot `org_id = $1` still returns only the
// caller's rows under row-level security, so through the tools (and so in the
// matrix) it looks perfect. The forgotten filter only shows when the policies
// are switched off. Two checks per statement:
//   1. its text must filter on the company: "org_id = $1";
//   2. (reads) run as the owner, which BYPASSES row-level security on Neon, it
//      must return exactly what it returns inside forTenant. If it returns
//      more, the query was relying on row-level security alone.
// ---------------------------------------------------------------------------

/** Every statement any tool runs on a business table. A new tool adds its list here. */
export const ALL_STATEMENTS: Statement[] = [...QUESTION_STATEMENTS, ...SALES_TOOL_STATEMENTS, ...ORDER_STATEMENTS, ...SETTINGS_STATEMENTS, ...POLICY_STATEMENTS, ...PLAYBOOK_STATEMENTS, ...IMPORT_STATEMENTS, ...EVENT_STATEMENTS];

export async function checkStatements(statements: Statement[], orgId: string, database: DatabaseName = "shared"): Promise<string[]> {
  const failures: string[] = [];
  for (const s of statements) {
    if (!/\borg_id = \$1\b/.test(s.sql)) failures.push(`${s.name}: no "org_id = $1" filter in its SQL`);
  }
  // Writes are checked by their text only, never run here.
  const reads = statements.filter((s) => !s.writes);
  const run = async (db: Pick<Client, "query">) => {
    const results: string[] = [];
    for (const s of reads) results.push(JSON.stringify((await db.query(s.sql, s.sample(orgId))).rows));
    return results;
  };
  // Each side on ONE connection: the owner (policies bypassed), and forTenant (policies on).
  const withoutPolicies = await asOwner(run, database);
  const withPolicies = await forTenant({ orgId, database }, run);
  reads.forEach((s, i) => {
    if (withoutPolicies[i] !== withPolicies[i]) failures.push(`${s.name}: returns other companies' rows when row-level security is off`);
  });
  return failures;
}
