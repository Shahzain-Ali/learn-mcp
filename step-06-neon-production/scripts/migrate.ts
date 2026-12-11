// npm run db:migrate
// Runs as the OWNER role. Uses DATABASE_URL (the owner's connection string) and
// APP_DB_PASSWORD (the connector role's password) from the terminal's
// environment, or else from .db.vars.
import { Client } from "pg";
import { databaseOf, migrate, setAppPassword, setting } from "./lib.ts";

const url = setting("DATABASE_URL");
if (!url) throw new Error("Set DATABASE_URL (in .db.vars, or in this terminal) first.");

console.log(`Migrating ${databaseOf(url)}`); // so you can see which branch
const client = new Client({ connectionString: url });
client.on("error", (error) => console.error("Database connection error:", error.message));
await client.connect();
try {
  const applied = await migrate(client);
  console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Nothing to apply: already up to date.");
  // The connector role exists from 0005 on; give it this branch's password.
  const password = setting("APP_DB_PASSWORD");
  if (password) {
    await setAppPassword(client, password);
    console.log("Set the stockroom_app password.");
  } else {
    console.log("APP_DB_PASSWORD not set: stockroom_app's password left unchanged.");
  }
} finally {
  await client.end();
}
