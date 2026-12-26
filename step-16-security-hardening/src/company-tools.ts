import { approvalFields, confirmAction } from "./confirmation";
import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getAuth } from "./auth";
import type { Statement } from "./statement";
import { currentTenant, tenantKey, type TenantContext } from "./tenant-context";
import { writeLimit } from "./rate-limit";
import { errorResult, runTool } from "./tool-result";

// ---------------------------------------------------------------------------
// Company tools (step 7): the company's own settings, and its members.
//
// Like every tool, none takes a company or user id: the company is the one the
// caller's token speaks for (currentTenant()). People are named by EMAIL, and
// only looked up inside the caller's own company.
//
// Settings are business data, so they live in the company's business database
// (shared or dedicated, chosen by the tenant router), under row-level security,
// and are cached in KV under org:<orgId>:settings.
//
// Members live in D1 (Better Auth). Better Auth's organization endpoints expect
// a signed-in BROWSER session, not the connector's OAuth token, so these tools
// write through Better Auth's database adapter, inside the tenant context, and
// check the caller's admin role themselves.
// ---------------------------------------------------------------------------

const ADMIN_ONLY = (tool: string, role: string) =>
  errorResult(`403 Forbidden: ${tool} is for company admins only, and your role is "${role}". Tell the user to ask an admin of their company.`);

// ---- settings: SQL (every statement filters on org_id = $1, like every tool query) ----

const SETTINGS_COLUMNS = `currency, fiscal_year_start_month, sales_threshold_pkr,
  to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at`;

export const GET_SETTINGS_SQL = `SELECT ${SETTINGS_COLUMNS} FROM company_settings WHERE org_id = $1`;

// Insert the company's row the first time, change only the given values after.
// A missing value ($2..$4 NULL) keeps what is there (or the default).
export const UPSERT_SETTINGS_SQL = `
INSERT INTO company_settings AS s (org_id, currency, fiscal_year_start_month, sales_threshold_pkr, updated_by)
VALUES ($1, coalesce($2, 'PKR'), coalesce($3, 7), coalesce($4, 0), $5)
ON CONFLICT (org_id) DO UPDATE SET
  currency = coalesce($2, s.currency),
  fiscal_year_start_month = coalesce($3, s.fiscal_year_start_month),
  sales_threshold_pkr = coalesce($4, s.sales_threshold_pkr),
  updated_at = now(),
  updated_by = $5
WHERE s.org_id = $1
RETURNING ${SETTINGS_COLUMNS}`;

/** For the query check (test/query-check.ts). */
export const SETTINGS_STATEMENTS: Statement[] = [
  { name: "get_company_settings", sql: GET_SETTINGS_SQL, sample: (orgId) => [orgId] },
  { name: "update_company_settings", sql: UPSERT_SETTINGS_SQL, sample: (orgId) => [orgId, "USD", null, null, "user"], writes: true },
];

const CURRENCIES = ["PKR", "USD", "AED", "SAR", "GBP", "EUR"] as const;

const Settings = z.object({
  currency: z.enum(CURRENCIES).describe("The currency the company reports in. Sales amounts are stored in PKR."),
  fiscalYearStartMonth: z.number().int().min(1).max(12).describe("First month of the financial year, 1 = January, 7 = July."),
  salesThresholdPkr: z.number().int().min(0).describe("Orders at or above this total (PKR) count as large. 0 = no threshold."),
  updatedAt: z.string().nullable().describe("When an admin last changed them (ISO 8601, UTC), or null for the defaults."),
});
type Settings = z.infer<typeof Settings>;

const DEFAULTS: Settings = { currency: "PKR", fiscalYearStartMonth: 7, salesThresholdPkr: 0, updatedAt: null };
// KV's own minimum is 60 s. Updates delete the entry, so this only bounds how
// long a copy cached in another region can lag (KV is eventually consistent).
const CACHE_SECONDS = 300;

type SettingsRow = { currency: string; fiscal_year_start_month: number; sales_threshold_pkr: number; updated_at: string };
const fromRow = (r: SettingsRow): Settings =>
  Settings.parse({ currency: r.currency, fiscalYearStartMonth: r.fiscal_year_start_month, salesThresholdPkr: r.sales_threshold_pkr, updatedAt: r.updated_at });

const describeSettings = (s: Settings) =>
  `Currency ${s.currency}, financial year starts in month ${s.fiscalYearStartMonth}, large-order threshold PKR ${s.salesThresholdPkr}` +
  (s.updatedAt ? ` (last changed ${s.updatedAt}).` : " (defaults: no admin has changed them yet).");

/** The cache key, always through tenantKey: org:<orgId>:settings. */
export const settingsKey = (tenant: Pick<TenantContext, "orgId">) => tenantKey(tenant, "settings");

/** Settings from KV, or from the company's database (then cached). */
async function readSettings(tenant: TenantContext) {
  const cached = await env.CACHE.get(settingsKey(tenant), "json");
  const hit = Settings.safeParse(cached);
  if (hit.success) return { content: [{ type: "text" as const, text: describeSettings(hit.data) }], structuredContent: { ...hit.data, source: "cache" } };

  return runTool("get_company_settings", tenant, async (db) => {
    const { rows } = await db.query<SettingsRow>(GET_SETTINGS_SQL, [tenant.orgId]);
    const settings = rows[0] ? fromRow(rows[0]) : DEFAULTS;
    await env.CACHE.put(settingsKey(tenant), JSON.stringify(settings), { expirationTtl: CACHE_SECONDS });
    return { text: describeSettings(settings), data: { ...settings, source: "database" } };
  });
}

// ---- members: Better Auth's adapter (D1), scoped to the caller's company ----

type MemberRow = { id: string; userId: string; organizationId: string; role: string };
type InvitationRow = { id: string; email: string; role: string; status: string; expiresAt: Date | string };

const INVITE_DAYS = 7;
const inviteLink = (id: string) => `${env.BETTER_AUTH_URL}/invite?id=${encodeURIComponent(id)}`;

async function adapter() {
  return (await getAuth().$context).adapter;
}

/** The caller's company's member row for this email, or null. Never looks outside the caller's company. */
async function memberByEmail(orgId: string, email: string): Promise<MemberRow | null> {
  const db = await adapter();
  const user = await db.findOne<{ id: string }>({ model: "user", where: [{ field: "email", value: email }] });
  if (!user) return null;
  return db.findOne<MemberRow>({
    model: "member",
    where: [
      { field: "organizationId", value: orgId },
      { field: "userId", value: user.id },
    ],
  });
}

const Email = z
  .email({ error: "Give an email address, like sana@example.com." })
  .max(254)
  .transform((e) => e.toLowerCase());

export function registerCompanyTools(server: McpServer): void {
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "Lists every company the signed-in user belongs to, with their role in each, and marks the one this connection is working in. A connection works in ONE company, chosen at sign-in. To work in another company, the user disconnects this app and connects again, then picks that company on the sign-in page; no tool can switch companies.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        companies: z.array(z.object({ name: z.string(), role: z.string(), current: z.boolean() })),
        howToSwitch: z.string(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const me = currentTenant();
      // Only the caller's OWN memberships: user id from the token, never from input.
      const { results } = await env.AUTH_DB.prepare(
        `SELECT o.id, o.name, m.role FROM member m JOIN organization o ON o.id = m.organizationId
          WHERE m.userId = ? ORDER BY m.createdAt LIMIT 50`,
      )
        .bind(me.userId)
        .all<{ id: string; name: string; role: string }>();
      const companies = results.map((c) => ({ name: c.name, role: c.role, current: c.id === me.orgId }));
      const howToSwitch =
        companies.length > 1
          ? "To work in another company, disconnect this app and connect it again, then choose the company on the sign-in page."
          : "You belong to one company, so there is nothing to switch.";
      const text =
        companies.map((c) => `- ${c.name} (${c.role})${c.current ? " <- this connection" : ""}`).join("\n") + `\n${howToSwitch}`;
      return { content: [{ type: "text", text }], structuredContent: { companies, howToSwitch } };
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Returns the signed-in user's company settings: reporting currency, the month its financial year starts, and the order total (PKR) above which an order counts as large. Any member may read them. Use it before answering questions that depend on the company's year or thresholds.",
      inputSchema: z.object({}).strict(),
      outputSchema: Settings.extend({ source: z.enum(["cache", "database"]) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => readSettings(currentTenant()),
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Changes the signed-in user's company settings. Company admins only; for anyone else it returns a 403 error that says so. Give only the values to change. Affects every member of the company.",
      inputSchema: z
        .object({
          currency: z.enum(CURRENCIES).optional().describe("Reporting currency."),
          fiscal_year_start_month: z.number().int().min(1).max(12).optional().describe("First month of the financial year, 1-12 (7 = July)."),
          sales_threshold_pkr: z.number().int().min(0).max(1_000_000_000).optional().describe("Large-order threshold in PKR, 0 for none."),
        })
        .refine((v) => v.currency !== undefined || v.fiscal_year_start_month !== undefined || v.sales_threshold_pkr !== undefined, { error: "Give at least one setting to change." }).strict().safeExtend(approvalFields),
      outputSchema: Settings,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ confirmation, ...input }, ctx) => {
      const tenant = currentTenant();
      const challenge = await confirmAction("update_company_settings", input, ctx, confirmation);
      if (challenge) return challenge;
      const limited = await writeLimit(tenant, "update_company_settings"); // step 11: the per-user write limit, before anything else
      if (limited) return limited;
      if (tenant.role !== "admin") return ADMIN_ONLY("update_company_settings", tenant.role);
      const result = await runTool("update_company_settings", tenant, async (db) => {
        const { rows } = await db.query<SettingsRow>(UPSERT_SETTINGS_SQL, [
          tenant.orgId,
          input.currency ?? null,
          input.fiscal_year_start_month ?? null,
          input.sales_threshold_pkr ?? null,
          tenant.userId,
        ]);
        const settings = fromRow(rows[0]!);
        return { text: `Saved. ${describeSettings(settings)}`, data: settings };
      });
      // Clear the cache only after the write committed, so the next read sees it.
      if (!("isError" in result)) await env.CACHE.delete(settingsKey(tenant));
      return result;
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite a member",
      description:
        "Invites a person, by email, to join the signed-in user's company, and returns an invitation link. Company admins only. The server sends NO email: give the link to the admin to pass on. The invitee opens the link, signs in (or creates an account) with exactly that email, and accepts. The link expires in 7 days. Calling it again for the same email returns the same pending invitation.",
      inputSchema: z.object({
        email: Email.describe("The invitee's email address. They must sign in with this exact address to accept."),
        role: z.enum(["member", "admin"]).default("member").describe("Their role once they join. Default member."),
      }).strict().safeExtend(approvalFields),
      outputSchema: z.object({ email: z.string(), role: z.string(), link: z.string(), expiresAt: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ confirmation, ...input }, ctx) => {
      const { email, role } = input;
      const me = currentTenant();
      const challenge = await confirmAction("invite_member", input, ctx, confirmation);
      if (challenge) return challenge;
      const limited = await writeLimit(me, "invite_member"); // step 11: the per-user write limit, before anything else
      if (limited) return limited;
      if (me.role !== "admin") return ADMIN_ONLY("invite_member", me.role);
      if (await memberByEmail(me.orgId, email)) return errorResult(`${email} is already a member of your company.`);

      const db = await adapter();
      const pending = (
        await db.findMany<InvitationRow>({
          model: "invitation",
          where: [
            { field: "organizationId", value: me.orgId },
            { field: "email", value: email },
            { field: "status", value: "pending" },
          ],
        })
      ).find((i) => new Date(i.expiresAt) > new Date() && i.role === role);
      const invitation =
        pending ??
        (await db.create<Omit<InvitationRow, "id"> & Record<string, unknown>, InvitationRow>({
          model: "invitation",
          // The id is made by Better Auth: long and random, so the link can't be guessed.
          data: {
            organizationId: me.orgId,
            email,
            role,
            status: "pending",
            inviterId: me.userId,
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + INVITE_DAYS * 24 * 60 * 60 * 1000),
          },
        }));
      const out = { email, role, link: inviteLink(invitation.id), expiresAt: new Date(invitation.expiresAt).toISOString() };
      const text = `${pending ? "Already invited" : "Invited"} ${email} as ${role}. No email was sent: give them this link, which expires ${out.expiresAt}:\n${out.link}`;
      return { content: [{ type: "text", text }], structuredContent: out };
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Removes a person, by email, from the signed-in user's company. Company admins only. They lose access on their very next call, even from an app that is still connected. You can't remove yourself. Confirm with the user before calling it.",
      inputSchema: z.object({ email: Email.describe("The email of the member to remove.") }).strict().safeExtend(approvalFields),
      outputSchema: z.object({ email: z.string(), removed: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ confirmation, ...input }, ctx) => {
      const { email } = input;
      const me = currentTenant();
      const challenge = await confirmAction("remove_member", input, ctx, confirmation);
      if (challenge) return challenge;
      const limited = await writeLimit(me, "remove_member"); // step 11: the per-user write limit, before anything else
      if (limited) return limited;
      if (me.role !== "admin") return ADMIN_ONLY("remove_member", me.role);
      const member = await memberByEmail(me.orgId, email);
      // The same answer whether the email is in another company or nowhere: no hint about other companies.
      if (!member) return errorResult(`No member with the email ${email} in your company. Use list_company_members to see who is in it.`);
      if (member.userId === me.userId) return errorResult("You can't remove yourself. Ask another admin of your company to do it.");

      const db = await adapter();
      // Delete by the member row's own id AND the caller's company, so nothing outside it can match.
      await db.delete({
        model: "member",
        where: [
          { field: "id", value: member.id },
          { field: "organizationId", value: me.orgId },
        ],
      });
      const text = `Removed ${email} from your company. Their next call is refused, even from an app that is still connected.`;
      return { content: [{ type: "text", text }], structuredContent: { email, removed: true } };
    },
  );
}
