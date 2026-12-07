import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// One Zod schema per input and output: it gives the TypeScript type, the
// runtime check and the JSON Schema the model sees.
const GreetInput = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe("The name of the person to greet, for example \"Ayesha\"."),
});
const GreetOutput = z.object({ greeting: z.string() });

const GetTimeInput = z.object({
  timezone: z
    .string()
    .max(64)
    .optional()
    .describe(
      "Optional IANA timezone name, for example \"Asia/Karachi\" or \"America/New_York\". Defaults to UTC.",
    ),
});
const GetTimeOutput = z.object({
  timezone: z.string(),
  iso: z.string().describe("The current instant in ISO 8601, in UTC."),
  local: z.string().describe("The current date and time in the requested timezone."),
});

export function registerTools(server: McpServer): void {
  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Returns a short, friendly greeting for one person. Use it when the user asks you to greet or say hello to someone by name.",
      inputSchema: GreetInput,
      outputSchema: GreetOutput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const output = { greeting: `Hello, ${name}! Welcome to Stockroom's MCP server.` };
      return { content: [{ type: "text", text: output.greeting }], structuredContent: output };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Returns the current date and time, in UTC or in an IANA timezone you pass. Use it when the user asks what time it is somewhere.",
      inputSchema: GetTimeInput,
      outputSchema: GetTimeOutput,
      // Not idempotent: the answer changes every second.
      annotations: { readOnlyHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ timezone }) => {
      const tz = timezone ?? "UTC";
      const now = new Date();
      let local: string;
      try {
        local = new Intl.DateTimeFormat("en-GB", {
          timeZone: tz,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
      } catch {
        // A recoverable error: tell the model exactly how to fix the call.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${tz}" is not a valid IANA timezone. Use a name like "Asia/Karachi", "Europe/London" or "UTC", or leave timezone out for UTC.`,
            },
          ],
        };
      }
      const output = { timezone: tz, iso: now.toISOString(), local };
      return { content: [{ type: "text", text: `${local} (${tz})` }], structuredContent: output };
    },
  );
}
