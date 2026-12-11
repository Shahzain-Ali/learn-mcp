import { errorCode, forTenant, type Db } from "./tenant";

// ---------------------------------------------------------------------------
// How every sales tool turns its work into an MCP result.
// ---------------------------------------------------------------------------

/**
 * An error the model can act on (bad cursor, unknown customer, ...). Its
 * message is shown to the model, so it never contains another company's data.
 */
export class ToolError extends Error {}

export type ToolOutput = { text: string; data: Record<string, unknown> };

export function errorResult(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

/**
 * Runs a tool's queries inside forTenant (one transaction, company set from
 * the token) and shapes the result. A ToolError becomes a recoverable message.
 * Anything else is logged by its Postgres error CODE only (never the message,
 * rows or connection string) and the model gets a generic retry message.
 */
export async function runTool(tool: string, orgId: string, run: (db: Db) => Promise<ToolOutput>) {
  try {
    const { text, data } = await forTenant({ orgId }, run);
    return { content: [{ type: "text" as const, text }], structuredContent: data };
  } catch (error) {
    if (error instanceof ToolError) return errorResult(error.message);
    console.error("Sales database error", { tool, code: errorCode(error) });
    return errorResult("The sales database could not be reached or the query failed. Try again in a moment.");
  }
}

export const asLines = (rows: Record<string, unknown>[]) =>
  rows.map((r) => `- ${Object.entries(r).map(([k, v]) => `${k}: ${v}`).join(", ")}`).join("\n");
