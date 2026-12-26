import { Client } from "pg";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import assert from "node:assert/strict";

async function verify() {
  const url = new URL(parseEnv(readFileSync(".db.vars", "utf8")).NEON_ISOLATION_URL!);
  assert.equal(url.hostname, process.env.STEP16_CHECK_HOST);
  assert.equal(url.username, "stockroom_app");
  assert.equal(url.pathname, "/neondb");
  assert.ok(["?sslmode=require", "?sslmode=require&channel_binding=require"].includes(url.search));
  const db = new Client({ connectionString: url.href, enableChannelBinding: true, connectionTimeoutMillis: 10000 });
  await db.connect();
  try {
    await db.query("BEGIN READ ONLY");
    const visible = async () => (await db.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", ["demo"])).rows[0].n;
    assert.equal(await visible(), 0);
    await db.query("SELECT set_config('app.tenant_id', $1, true)", ["demo"]);
    assert.ok(await visible() > 0);
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [crypto.randomUUID()]);
    assert.equal(await visible(), 0);
    await db.query("ROLLBACK");
    assert.equal(await visible(), 0);
    console.log("PASS: guessed demo orders hidden outside the selected tenant.");
  } finally { await db.end(); }
}
verify().catch(() => { console.error("Isolation check failed. Check the connector role, seeded demo and RLS."); process.exitCode = 1; });
