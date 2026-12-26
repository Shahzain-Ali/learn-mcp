// Called by production.ps1 after the direct host and account checks.
// Do not put database credentials on a command line or in a Wrangler debug log.
import { readFileSync, writeFileSync } from "node:fs";
import { onDatabase } from "./lib.ts";

async function configure() {
  const account = readFileSync(".wrangler/account-id.txt", "utf8").trim();
  const token = readFileSync(".wrangler/hyperdrive-token.txt", "utf8").trim();
  if (!/^[a-f0-9]{32}$/.test(account) || !token) throw new Error();
  const endpoint = "https://api.cloudflare.com/client/v4/accounts/" + account + "/hyperdrive/configs";
  const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
  const request = async (body?: object) => {
    const response = await fetch(endpoint, { method: body ? "POST" : "GET", headers,
      redirect: "error", body: body ? JSON.stringify(body) : undefined });
    if (!response.ok) throw new Error();
    return (await response.json() as { result: unknown }).result;
  };
  type Config = { name: string; id: string; origin: { host: string; database: string; user: string }; caching: { disabled: boolean } };
  const existing = await request() as Config[];
  let config = readFileSync("wrangler.jsonc", "utf8");
  for (const database of ["shared", "enterprise"] as const) {
    const name = database === "shared" ? "learn-mcp-step-16-db" : "learn-mcp-step-16-enterprise-db";
    const url = new URL(onDatabase(process.env.DATABASE_URL!, database));
    const db = url.pathname.slice(1);
    const target = existing.find(c => c.name === name) ?? await request({
      name, origin: { scheme: "postgres", host: url.hostname, port: 5432, user: "stockroom_app",
        password: process.env.APP_DB_PASSWORD, database: db }, caching: { disabled: true },
    }) as Config;
    if (!/^[a-f0-9]{32}$/.test(target.id) || target.origin.host !== url.hostname || target.origin.database !== db ||
      target.origin.user !== "stockroom_app" || !target.caching.disabled) throw new Error();
    config = config.replace("REPLACE_" + database.toUpperCase(), target.id);
    if (!config.includes(target.id)) throw new Error();
    console.log("Verified " + name);
  }
  writeFileSync("wrangler.jsonc", config);
}
configure().catch(() => {
  console.error("Check the Step 16 Hyperdrive account, scoped token, branch and caching configuration.");
  process.exitCode = 1;
});
