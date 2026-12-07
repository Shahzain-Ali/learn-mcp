import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// ---------------------------------------------------------------------------
// A DELIBERATELY BAD version of create_note, kept only for TOOL-DESIGN.md.
// registerBadTool is never called from index.ts, so the deployed server does
// not offer this tool and it can't confuse the model. Compare with create_note
// in tools.ts.
// ---------------------------------------------------------------------------

export function registerBadTool(server: McpServer): void {
  server.registerTool(
    // Vague name: "save" what? It matches almost any request and none in particular.
    "save",
    {
      // No description: the model has only the name to guess when to call it.
      // Loose schema: one free-form string, no required fields, no limits.
      inputSchema: z.object({ data: z.string().optional() }),
      // No outputSchema and no annotations: hosts can't tell it writes data.
    },
    async ({ data }) => {
      // The model picks the key, so two calls can silently overwrite each other.
      const key = data?.split(":")[0] ?? "default";
      await env.NOTES.put(key, data ?? "");
      // Text only, with no id: the model can't read the note back later.
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
