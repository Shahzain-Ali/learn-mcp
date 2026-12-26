import { approvalFields, confirmAction } from "./confirmation";
import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { CSV_HEADER, headerError, IMPORT_LIMITS, parseCsv } from "./import-csv";
import { CREATE_IMPORT_SQL, FAILED_ROWS_SQL, FAILURE_KINDS_SQL, IMPORT_STATUS_SQL, STOP_IMPORT_SQL } from "./import-queries";
import { importMessages } from "./import-queue";
import { writeLimit } from "./rate-limit";
import { errorCode, forTenant } from "./tenant";
import { currentTenant, tenantEnvelope } from "./tenant-context";
import { errorResult, runTool, ToolError } from "./tool-result";

// ---------------------------------------------------------------------------
// BULK IMPORTS (step 12). bulk_import_orders checks the CSV, records the
// import, puts its rows on the order-imports queue and answers at once with
// an import id; the queue consumer (src/import-consumer.ts) writes the orders
// in the background. get_import_status reports how far it got.
//
// Neither tool takes a company or user id: both come from the verified token
// (currentTenant), and every message carries them in the tenant envelope.
// ---------------------------------------------------------------------------

/** How many failed rows get_import_status lists one by one; the rest are only counted by kind. */
const FAILED_ROWS_SHOWN = 10;

const BulkImportInput = z.object({
  csv: z
    .string()
    .min(1)
    .max(IMPORT_LIMITS.maxChars, { error: `The CSV is longer than ${IMPORT_LIMITS.maxChars} characters. Split it into smaller files.` })
    .describe(
      `The orders as CSV text. First line exactly: ${CSV_HEADER.join(",")}. One order per line with one product: ` +
        `order_ref (the order's number in the old system, up to 40 characters), order_date (YYYY-MM-DD, not in the future), ` +
        `customer_id and product_id (existing ids, see get_sales_summary), quantity (1 to 10,000), ` +
        `unit_price_pkr (whole PKR, or empty for today's list price). Up to ${IMPORT_LIMITS.maxRows} rows.`,
    ),
});

const BulkImportOutput = z.object({
  import_id: z.string(),
  total_rows: z.number(),
  batches: z.number(),
  status: z.literal("running"),
});

const ImportStatusInput = z.object({
  import_id: z.uuid({ error: "Use the import_id that bulk_import_orders returned." }).optional().describe("The import to check. Leave out for your latest import."),
});

const ImportStatusOutput = z.object({
  import_id: z.string(),
  status: z.enum(["running", "finished", "refused", "failed"]),
  finished: z.boolean(),
  started_at: z.string(),
  total_rows: z.number(),
  rows_done: z.number(),
  rows_failed: z.number(),
  rows_waiting: z.number().describe("Rows not finished yet. Once the import is refused or failed, these will not be imported."),
  reason: z.string().nullable().describe("Why the import was refused or failed, if it was."),
  failed_rows: z.array(z.object({ line: z.number(), reason: z.string() })).describe(`The first ${FAILED_ROWS_SHOWN} failed rows by CSV line (the header is line 1).`),
  failures_by_kind: z.array(z.object({ kind: z.string(), rows: z.number() })),
});

export function registerImportTools(server: McpServer): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Import orders from CSV",
      description:
        `Imports many past orders at once from CSV text into the signed-in user's company, in the background. Company admins only; for anyone else it returns a 403 error that says so. ` +
        `Use it when the user gives a CSV or spreadsheet of orders to load (up to ${IMPORT_LIMITS.maxRows} rows). It checks the header and size, then answers at once with an import_id while the rows are written in the background; ` +
        `bad rows are skipped and reported with their line numbers. Call get_import_status with the import_id to see progress and failed rows. ` +
        `For a single new order use create_order instead. Running the same CSV twice imports it twice, so confirm with the user before re-running a finished import.`,
      inputSchema: BulkImportInput.strict().safeExtend(approvalFields),
      outputSchema: BulkImportOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ confirmation, ...input }, ctx) => {
      const { csv } = input;
      const tenant = currentTenant();
      const pending = await confirmAction("bulk_import_orders", input, ctx, confirmation);
      if (pending) return pending;
      const limited = await writeLimit(tenant, "bulk_import_orders"); // the per-user write limit (step 11), before anything else
      if (limited) return limited;
      // The role is re-read from D1 on this request; the consumer reads it again before every batch.
      if (tenant.role !== "admin") {
        return errorResult(`403 Forbidden: bulk_import_orders is for company admins only, and your role is "${tenant.role}". Tell the user to ask an admin of their company.`);
      }

      const parsed = parseCsv(csv);
      if ("error" in parsed) return errorResult(parsed.error);
      const [header, ...rows] = parsed.lines;
      const badHeader = headerError(header);
      if (badHeader) return errorResult(badHeader);
      if (rows.length === 0) return errorResult("The CSV has a header but no rows. Nothing was imported.");
      if (rows.length > IMPORT_LIMITS.maxRows) {
        return errorResult(`The CSV has ${rows.length} rows; the limit is ${IMPORT_LIMITS.maxRows} per import. Split it into files of up to ${IMPORT_LIMITS.maxRows} rows. Nothing was imported.`);
      }
      // Rows that couldn't even travel in a message are refused here, with their line, before anything is queued.
      const oversized = rows.find((r) => r.fields.length > 20 || r.fields.some((f) => f.length > 200));
      if (oversized) return errorResult(`Line ${oversized.line} has more than 20 fields or a field longer than 200 characters. Fix it and try again. Nothing was imported.`);

      const importId = crypto.randomUUID();
      try {
        await forTenant(tenant, (db) => db.query(CREATE_IMPORT_SQL, [tenant.orgId, importId, tenant.userId, rows.length]));
      } catch (error) {
        console.error("Import could not be recorded", { orgId: tenant.orgId, requestId: tenant.requestId, code: errorCode(error) });
        return errorResult("The sales database could not be reached, so nothing was imported. Try again in a moment.");
      }

      // Every message carries the tenant envelope; at most 20 messages, so one sendBatch call (limit 100).
      const messages = importMessages(tenantEnvelope(tenant), importId, rows);
      try {
        await env.ORDER_IMPORTS.sendBatch(messages.map((body) => ({ body })));
      } catch (error) {
        console.error("Import could not be queued", { orgId: tenant.orgId, requestId: tenant.requestId, importId, code: errorCode(error) });
        await forTenant(tenant, (db) => db.query(STOP_IMPORT_SQL, [tenant.orgId, importId, "failed", "The rows could not be queued. Nothing was imported; try again."])).catch(() => undefined);
        return errorResult("The import could not be queued, so nothing was imported. Try again in a moment.");
      }

      const text =
        `Import ${importId} started: ${rows.length} row(s) in ${messages.length} batch(es), being written in the background. ` +
        `Call get_import_status with import_id ${importId} to see progress; rows with bad data are skipped and listed there with their CSV line numbers.`;
      return { content: [{ type: "text" as const, text }], structuredContent: { import_id: importId, total_rows: rows.length, batches: messages.length, status: "running" as const } };
    },
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Import status",
      description:
        `Shows how far one of the signed-in user's own bulk imports has got: rows done, rows failed (the first ${FAILED_ROWS_SHOWN} with their CSV line and reason, the rest counted by kind), rows still waiting, and whether it is finished. ` +
        `Use it after bulk_import_orders, or when the user asks how an import is going. Leave out import_id for the user's latest import. If it is still running, wait a few seconds before checking again.`,
      inputSchema: ImportStatusInput.strict(),
      outputSchema: ImportStatusOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ import_id }) => {
      const tenant = currentTenant();
      return runTool("get_import_status", tenant, async (db) => {
        // Only imports this user started, in this company: the query says so, and row-level security backs the company part.
        const row = (
          await db.query<{ import_id: string; status: "running" | "refused" | "failed"; reason: string | null; total_rows: number; started_at: string; rows_done: number; rows_failed: number }>(
            IMPORT_STATUS_SQL,
            [tenant.orgId, tenant.userId, import_id ?? null],
          )
        ).rows[0];
        if (!row) {
          throw new ToolError(
            import_id
              ? `No import ${import_id} was found among the imports you started in this company. Use the import_id that bulk_import_orders returned.`
              : "You haven't started any imports in this company yet. Use bulk_import_orders to start one.",
          );
        }
        const failed_rows = (await db.query<{ line: number; reason: string }>(FAILED_ROWS_SQL, [tenant.orgId, row.import_id, FAILED_ROWS_SHOWN])).rows;
        const failures_by_kind = (await db.query<{ kind: string; rows: number }>(FAILURE_KINDS_SQL, [tenant.orgId, row.import_id])).rows;
        const rows_waiting = row.total_rows - row.rows_done - row.rows_failed;
        const status = row.status !== "running" ? row.status : rows_waiting === 0 ? "finished" : "running";
        const finished = status !== "running";

        const lines = [
          `Import ${row.import_id} (started ${row.started_at}): ${status}. ${row.rows_done} of ${row.total_rows} row(s) imported, ${row.rows_failed} failed` +
            (rows_waiting ? `, ${rows_waiting} ${finished ? "not imported" : "still waiting"}.` : "."),
          row.reason ?? "",
          failed_rows.length ? `Failed rows (CSV line: reason):\n${failed_rows.map((f) => `- ${f.line}: ${f.reason}`).join("\n")}` : "",
          row.rows_failed > failed_rows.length ? `${row.rows_failed - failed_rows.length} more failed row(s): ${failures_by_kind.map((k) => `${k.kind} ${k.rows}`).join(", ")}.` : "",
          finished ? "" : "Still running: check again in a few seconds.",
        ];
        return {
          text: lines.filter(Boolean).join("\n"),
          data: { import_id: row.import_id, status, finished, started_at: row.started_at, total_rows: row.total_rows, rows_done: row.rows_done, rows_failed: row.rows_failed, rows_waiting, reason: row.reason, failed_rows, failures_by_kind },
        };
      });
    },
  );
}
