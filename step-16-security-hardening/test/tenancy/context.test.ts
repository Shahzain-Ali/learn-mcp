import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { resolveTenant, tenantEnvelope, tenantKey, tenantObjectName, type TenantContext } from "../../src/tenant-context";
import { hyperdriveFor } from "../../src/tenant";
import { newUser, setRole } from "../helpers";

// ---------------------------------------------------------------------------
// The tenant context and the tenant-scoped helpers every later step reuses.
// ---------------------------------------------------------------------------

const ctx: TenantContext = { orgId: "orgA", userId: "user1", role: "member", tier: "shared", database: "shared", requestId: "req-1" };

describe("tenant-scoped names", () => {
  it("tenantKey starts every KV key with the company", () => {
    expect(tenantKey(ctx, "settings")).toBe("org:orgA:settings");
    expect(tenantKey(ctx, "cache", "report", "2026-11")).toBe("org:orgA:cache:report:2026-11");
    // Two companies can never build the same key.
    expect(tenantKey({ orgId: "orgB" }, "settings")).not.toBe(tenantKey(ctx, "settings"));
  });

  it("tenantKey refuses parts that could run into another company's key", () => {
    // "orgA" + ":x" must not be able to imitate org "orgA:x".
    expect(() => tenantKey({ orgId: "orgA:settings" }, "x")).toThrow();
    expect(() => tenantKey(ctx, "a:b")).toThrow();
    expect(() => tenantKey(ctx, "")).toThrow();
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow();
    expect(() => tenantKey(ctx)).toThrow();
  });

  it("tenantObjectName names a Durable Object per user, or per company", () => {
    expect(tenantObjectName(ctx)).toBe("org:orgA:user:user1");
    expect(tenantObjectName(ctx, "company")).toBe("org:orgA");
    expect(() => tenantObjectName({ orgId: "orgA", userId: "u:2" })).toThrow();
  });

  it("tenantEnvelope carries exactly the company, the user and the request", () => {
    expect(tenantEnvelope(ctx)).toEqual({ orgId: "orgA", userId: "user1", requestId: "req-1" });
  });
});

describe("resolving the tenant context", () => {
  it("reads company and user from the token, and role and tier from the database", async () => {
    const alice = await newUser("alice");
    const tenant = await resolveTenant({ sub: alice.userId, org_id: alice.orgId }, "req-x");
    expect(tenant).toEqual({ orgId: alice.orgId, userId: alice.userId, role: "admin", tier: "shared", database: "shared", requestId: "req-x" });
  });

  it("re-reads the role on every request, so a demotion applies at once", async () => {
    const alice = await newUser("alice");
    await setRole(alice.userId, alice.orgId, "member");
    expect((await resolveTenant({ sub: alice.userId, org_id: alice.orgId }, "r"))?.role).toBe("member");
  });

  it("refuses a removed member, another company, and a token missing either claim", async () => {
    const alice = await newUser("alice");
    const bob = await newUser("bob");
    expect(await resolveTenant({ sub: alice.userId, org_id: bob.orgId }, "r")).toBeNull();
    expect(await resolveTenant({ sub: alice.userId }, "r")).toBeNull();
    expect(await resolveTenant({ org_id: alice.orgId }, "r")).toBeNull();
    await env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ?`).bind(alice.userId).run();
    expect(await resolveTenant({ sub: alice.userId, org_id: alice.orgId }, "r")).toBeNull();
  });

  it("takes the tier and database from the tenants table", async () => {
    const big = await newUser("big-retailer");
    await env.AUTH_DB.prepare(`INSERT INTO tenants (org_id, tier, database) VALUES (?, 'dedicated', 'enterprise')`).bind(big.orgId).run();
    expect(await resolveTenant({ sub: big.userId, org_id: big.orgId }, "r")).toMatchObject({ tier: "dedicated", database: "enterprise" });
  });

  it("fails closed on a role it doesn't know", async () => {
    const alice = await newUser("alice");
    await env.AUTH_DB.prepare(`UPDATE member SET role = 'owner' WHERE userId = ?`).bind(alice.userId).run();
    expect(await resolveTenant({ sub: alice.userId, org_id: alice.orgId }, "r")).toBeNull();
  });

  it("the tenants table refuses a dedicated company on the shared database, and an unknown database", async () => {
    const x = await newUser("x");
    await expect(env.AUTH_DB.prepare(`INSERT INTO tenants (org_id, tier, database) VALUES (?, 'dedicated', 'shared')`).bind(x.orgId).run()).rejects.toThrow();
    await expect(env.AUTH_DB.prepare(`INSERT INTO tenants (org_id, tier, database) VALUES (?, 'dedicated', 'other')`).bind(x.orgId).run()).rejects.toThrow();
  });
});

describe("the tenant router", () => {
  it("maps each database to its own Hyperdrive config, and refuses any other name", () => {
    expect(hyperdriveFor("shared")).toBe(env.HYPERDRIVE);
    expect(hyperdriveFor("enterprise")).toBe(env.HYPERDRIVE_ENTERPRISE);
    expect(env.HYPERDRIVE.connectionString).not.toBe(env.HYPERDRIVE_ENTERPRISE.connectionString);
    // @ts-expect-error: a name that isn't in the router's map (as if from bad data)
    expect(() => hyperdriveFor("toString")).toThrow();
  });
});
