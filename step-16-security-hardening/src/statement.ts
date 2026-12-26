/**
 * One SQL statement a tool runs against a business table, registered so the
 * query check (test/query-check.test.ts) can inspect every one of them.
 * sample() gives realistic parameters for a company, with $1 = the company.
 */
export type Statement = {
  name: string;
  sql: string;
  sample: (orgId: string) => unknown[];
  /** INSERT/UPDATE: checked by its text only, never run by the query check. */
  writes?: boolean;
};
