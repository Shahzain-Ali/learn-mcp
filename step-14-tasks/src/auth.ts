import { env } from "cloudflare:workers";
import { createAuth, mcpResourceFor } from "./auth-config";

export { ROLES, type Role } from "./auth-config";

// Every access token's audience: exactly this server's /mcp URL.
export const MCP_RESOURCE = mcpResourceFor(env.BETTER_AUTH_URL);

// The one Better Auth instance for this copy of the Worker. It holds config,
// not user data, so keeping it between requests is safe. It is created on the
// first request rather than at module load, because Better Auth reads D1 when
// it starts, and Workers forbid I/O outside a request handler.
let instance: ReturnType<typeof createAuth> | undefined;
export function getAuth(): ReturnType<typeof createAuth> {
  instance ??= createAuth({ baseURL: env.BETTER_AUTH_URL, secret: env.BETTER_AUTH_SECRET, database: env.AUTH_DB });
  return instance;
}
