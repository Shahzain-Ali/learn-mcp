import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { currentTenant } from "./tenant-context";

// ---------------------------------------------------------------------------
// Tools only a company admin may use. The role comes from currentTenant(),
// which tenant-context.ts looked up in D1 for THIS request, so a member who was just
// promoted (or an admin just demoted) gets the new answer on the next call.
// ---------------------------------------------------------------------------

const MAX_MEMBERS = 100;

const Member = z.object({
  name: z.string(),
  email: z.string(),
  role: z.string().describe("\"admin\" or \"member\"."),
  joinedAt: z.string().describe("When they joined the company, in ISO 8601 (UTC)."),
});
const ListMembersOutput = z.object({ members: z.array(Member) });

export function registerAdminTools(server: McpServer): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "Lists the people in the signed-in user's company, with each person's name, email, role (admin or member) and join date. Only company admins may use it; for anyone else it returns a 403 error that says so. Use it when an admin asks who is in their company or team.",
      // No input: the company is the caller's own, taken from their sign-in.
      inputSchema: z.object({}).strict(),
      outputSchema: ListMembersOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const me = currentTenant();
      if (me.role !== "admin") {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `403 Forbidden: list_company_members is for company admins only, and your role is "${me.role}". Tell the user to ask an admin of their company.`,
            },
          ],
        };
      }
      // Scoped by the caller's company from the token: never another company's people.
      const { results } = await env.AUTH_DB.prepare(
        `SELECT u.name, u.email, m.role, m.createdAt
           FROM member m JOIN user u ON u.id = m.userId
          WHERE m.organizationId = ?
          ORDER BY m.createdAt
          LIMIT ?`,
      )
        .bind(me.orgId, MAX_MEMBERS)
        .all<{ name: string; email: string; role: string; createdAt: string | number }>();
      const members = results.map((r) => ({
        name: r.name,
        email: r.email,
        role: r.role,
        joinedAt: new Date(r.createdAt).toISOString(),
      }));
      const text =
        `${members.length} member(s) in your company:\n` + members.map((m) => `- ${m.name} <${m.email}>, ${m.role}, joined ${m.joinedAt}`).join("\n");
      return { content: [{ type: "text", text }], structuredContent: { members } };
    },
  );
}
