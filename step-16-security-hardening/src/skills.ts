import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { skillEntry, SkillsExtension, type Skill, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import { PLAYBOOK_SKILL_NAME, readPlaybook, renderPlaybookSkill } from "./playbook";
import { errorCode, forTenant } from "./tenant";
import { currentTenant, type TenantContext } from "./tenant-context";
// The shared skill's files, versioned in skills/ next to the tools they
// describe, ship inside the Worker through src/skill-files.ts (generated from
// skills/ by npm run build:skills; a test checks the two match).
import { SKILL_FILES } from "./skill-files";

const review = SKILL_FILES["monthly-sales-review"]!;
const reviewSkillMd = review["SKILL.md"]!;
const reviewWidgetsMd = review["references/widgets.md"]!;

// ---------------------------------------------------------------------------
// SKILLS OVER MCP (step 10). The SDK's SkillsExtension answers skills/list,
// skills/get and resources/read for skill:// URIs, checks every entry we hand
// it, and declares the io.modelcontextprotocol/skills capability. WE decide:
//   - which skills THIS caller may see (the source below), and
//   - the cache scope: every answer is per caller, so "private", ttl 0.
//
// Two skills:
//   monthly-sales-review  shared: the same files for every company, no data.
//   company-playbook      built on every request from the CALLER's company's
//                         row in company_playbooks (src/playbook.ts). The
//                         company comes from currentTenant() (the verified
//                         token), never from the URI or any input. Every
//                         company asks for the SAME URI and gets its own
//                         content, so no company's id is ever in a URI.
//
// The extension has no version field. A client knows content changed because
// the file's sha256 digest (computed by skillEntry() from the text) changed;
// an admin's edit changes the text, so the client sees new content and asks
// the user to approve the skill again.
// ---------------------------------------------------------------------------

const PREFIX = "stockroom";
const SHARED_PATH = `${PREFIX}/monthly-sales-review`;
const PLAYBOOK_PATH = `${PREFIX}/${PLAYBOOK_SKILL_NAME}`;
export const SKILL_URIS = {
  review: `skill://${SHARED_PATH}/SKILL.md`,
  reviewWidgets: `skill://${SHARED_PATH}/references/widgets.md`,
  playbook: `skill://${PLAYBOOK_PATH}/SKILL.md`,
} as const;

/** Every answer depends on who is asking (the playbook is per company), so nothing may sit in a shared cache. */
export const SKILLS_CACHE = { cacheScope: "private", ttlMs: 0 } as const;

const MARKDOWN = "text/markdown";
const SHARED_FILES: Record<string, string> = {
  [SKILL_URIS.review]: reviewSkillMd,
  [SKILL_URIS.reviewWidgets]: reviewWidgetsMd,
};

// The shared entry is built from files bundled into the Worker: the same for
// every request and every company, so it is computed once per Worker instance.
// It holds no request data, so keeping it is not state between requests.
let sharedEntry: Promise<Skill> | undefined;
const shared = (): Promise<Skill> =>
  (sharedEntry ??= skillEntry(SHARED_PATH, { "SKILL.md": reviewSkillMd, "references/widgets.md": reviewWidgetsMd }));

/** The caller's company's playbook skill (entry + text), or null when its admins haven't set one. */
async function companyPlaybook(tenant: TenantContext): Promise<{ entry: Skill; text: string } | null> {
  // Through forTenant: the caller's own database, company set, row-level security on.
  const playbook = await forTenant(tenant, (db) => readPlaybook(db, tenant.orgId));
  if (!playbook) return null;
  // The company's display name, from the auth database, for the caller's own company only.
  const org = await env.AUTH_DB.prepare(`SELECT name FROM organization WHERE id = ?`).bind(tenant.orgId).first<{ name: string }>();
  const text = renderPlaybookSkill(org?.name ?? "", playbook);
  return { entry: await skillEntry(PLAYBOOK_PATH, { "SKILL.md": text }), text };
}

/** Logged by code only, with the company and request first, never the rows or the message. */
function logFailure(tenant: TenantContext, what: string, error: unknown): void {
  console.error("Skill source error", { orgId: tenant.orgId, requestId: tenant.requestId, what, code: errorCode(error) });
}

export const skillSource: SkillSource = {
  async list() {
    const tenant = currentTenant();
    const skills = [await shared()];
    try {
      const playbook = await companyPlaybook(tenant);
      if (playbook) skills.push(playbook.entry);
    } catch (error) {
      // The database is down: still offer the shared skill rather than nothing.
      logFailure(tenant, "skills/list", error);
    }
    return { skills };
  },

  async get(uri) {
    if (uri === SKILL_URIS.review) return shared();
    if (uri === SKILL_URIS.playbook) return (await companyPlaybook(currentTenant()))?.entry;
    return undefined;
  },

  async read(uri) {
    const file = SHARED_FILES[uri];
    if (file !== undefined) return { text: file, mimeType: MARKDOWN };
    if (uri === SKILL_URIS.playbook) {
      const playbook = await companyPlaybook(currentTenant());
      return playbook ? { text: playbook.text, mimeType: MARKDOWN } : undefined;
    }
    return undefined;
  },
};

/** One extension instance serves every per-request server (it holds no request data). */
const skills = new SkillsExtension({ source: skillSource, cacheHint: SKILLS_CACHE, strict: true });

export function registerSkills(server: McpServer): void {
  skills.attach(server);
}
