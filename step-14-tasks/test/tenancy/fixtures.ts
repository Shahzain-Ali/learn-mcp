import { env } from "cloudflare:workers";
import { getAuth } from "../../src/auth";
import { copyDemoData } from "../../scripts/seed";
import { asOwner, newUser, tokenFor, type TestUser } from "../helpers";
import { secretPolicy, withPolicies } from "../policies";

// ---------------------------------------------------------------------------
// The cross-tenant suite's cast (step 7):
//   shared A     a shared-tier company, in the shared database
//   shared C     a second shared-tier company, same database as A
//   dedicated B  an enterprise company, in its OWN database (stockroom_enterprise)
// Each has the demo sales plus a few rows only it has, named "<X>-Only Secret",
// so a leak is easy to spot in any tool's output. Step 8: each also has sales
// policies (A and C the "standard" set, B the "premium" set, with a higher
// discount limit) and a secret policy rule of its own, embedded with the test embedder.
// ---------------------------------------------------------------------------

export const SECRET = (label: string) => `${label}-Only Secret`;

/** Each company's secret customer and product id (only it has that id), and its secret order id. */
export const SECRET_IDS = { A: { id: 501, order: 5001 }, B: { id: 502, order: 5002 }, C: { id: 503, order: 5003 } } as const;
type Label = keyof typeof SECRET_IDS;

async function addSecrets(user: TestUser, label: Label): Promise<void> {
  const { id, order } = SECRET_IDS[label];
  await asOwner(async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [user.orgId]);
    await db.query("INSERT INTO customers VALUES ($1, $2, $3, $4, 'Zhob Secret Town')", [user.orgId, id, `${SECRET(label)} Traders`, `secret@${label.toLowerCase()}-only.example`]);
    await db.query("INSERT INTO products VALUES ($1, $2, 1, $3, 9999)", [user.orgId, id, `${SECRET(label)} Product`]);
    await db.query("INSERT INTO orders VALUES ($1, $2, $3, '2026-12-01')", [user.orgId, order, id]);
    await db.query("INSERT INTO order_items VALUES ($1, $2, $3, 9999, 7)", [user.orgId, order, id]);
    await db.query("COMMIT");
  }, user.database);
}

/** A new shared-tier company with demo sales and its own secret rows. */
export async function sharedCompany(label: Label): Promise<TestUser> {
  const user = await newUser(`shared-${label}`);
  await asOwner(async (db) => {
    await copyDemoData(db, user.orgId);
    await withPolicies(db, user.orgId, "standard", [secretPolicy(label)]);
  }, "shared");
  await addSecrets(user, label);
  return user;
}

/** A new company on the DEDICATED tier: registered in D1's tenants table, its data in the enterprise database only. */
export async function dedicatedCompany(label: Label): Promise<TestUser> {
  const user = await newUser(`dedicated-${label}`);
  await env.AUTH_DB.prepare(`INSERT INTO tenants (org_id, tier, database) VALUES (?, 'dedicated', 'enterprise')`).bind(user.orgId).run();
  const dedicated: TestUser = { ...user, database: "enterprise" };
  await asOwner(async (db) => {
    await copyDemoData(db, user.orgId);
    await withPolicies(db, user.orgId, "premium", [secretPolicy(label)]);
  }, "enterprise");
  await addSecrets(dedicated, label);
  return dedicated;
}

/** The three companies. Labels A, B, C appear in their secret rows. */
export async function threeCompanies(): Promise<{ a: TestUser; b: TestUser; c: TestUser }> {
  return { a: await sharedCompany("A"), b: await dedicatedCompany("B"), c: await sharedCompany("C") };
}

/** Signs a user in with email and password, as the browser pages do, and returns their session cookie. */
export async function sessionHeaders(email: string, password: string): Promise<Headers> {
  const { headers } = await getAuth().api.signInEmail({ body: { email, password }, returnHeaders: true });
  const cookie = (headers.get("set-cookie") ?? "").split(";")[0]!;
  return new Headers({ cookie });
}

/** A brand-new account (no company of its own yet if it was invited), with its sign-in details. */
export async function signUp(label: string): Promise<{ userId: string; email: string; password: string }> {
  const email = `${label}-${crypto.randomUUID().slice(0, 8)}@example.test`;
  const password = "correct-horse-battery";
  const { user } = await getAuth().api.signUpEmail({ body: { name: label, email, password } });
  return { userId: user.id, email, password };
}

/** A member of `company` with role "member", added straight in D1, plus a token for that company. */
export async function memberOf(company: TestUser, label = "member"): Promise<TestUser & { email: string }> {
  const person = await newUser(label);
  const email = (await env.AUTH_DB.prepare(`SELECT email FROM user WHERE id = ?`).bind(person.userId).first<{ email: string }>())!.email;
  await env.AUTH_DB.prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`)
    .bind(crypto.randomUUID(), company.orgId, person.userId, new Date().toISOString())
    .run();
  return { userId: person.userId, orgId: company.orgId, database: company.database, token: await tokenFor(person.userId, company.orgId), email };
}
