import { DatabaseSync } from "node:sqlite";
import { createAuth } from "./src/auth-config";

// Read only by Better Auth's CLI to generate the D1 schema:
//   npx auth generate --config auth.cli.ts --adapter kysely --dialect sqlite --output migrations/0001_better_auth.sql
// It builds the same plugin list as the Worker; the values below are never used
// to sign anything, and the in-memory SQLite only tells the CLI which SQL dialect to write.
export const auth = createAuth({
  baseURL: "http://localhost:8787",
  secret: "cli-only-not-a-real-secret-0123456789abcdef",
  database: new DatabaseSync(":memory:"),
});
