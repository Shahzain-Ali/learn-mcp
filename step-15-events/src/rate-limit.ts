import { errorResult } from "./tool-result";
import type { TenantContext } from "./tenant-context";
import { userStateFor } from "./user-state-client";
import { WINDOW_MS, WRITE_LIMIT } from "./user-state";

/**
 * THE PER-USER WRITE LIMIT (step 11). The first line of EVERY tool that isn't
 * read-only:
 *
 *   const limited = await writeLimit(tenant, "create_order");
 *   if (limited) return limited;
 *
 * Counts this call in the user's own UserState object, which handles one call
 * at a time, so 25 truly simultaneous calls let exactly 20 through. Returns
 * null when the call may go ahead, or a recoverable tool error that tells the
 * model when to try again. test/rate-limit.test.ts fails if a write tool
 * forgets to call this.
 *
 * Cloudflare's built-in rate-limiting binding is simpler, but its counts are
 * approximate and kept per location, so it can't promise an exact per-user limit.
 */
export async function writeLimit(tenant: TenantContext, tool: string) {
  const result = await userStateFor(tenant).hitWriteLimit();
  if (result.allowed) return null;
  // Log fields start with the company, never any data from the call.
  console.warn("Write limit reached", { orgId: tenant.orgId, requestId: tenant.requestId, tool });
  return errorResult(
    `Rate limit reached: at most ${WRITE_LIMIT} write actions per user every ${WINDOW_MS / 1000} seconds. ` +
      `${tool} was NOT run. Try again in ${result.retryAfterSeconds} seconds (after ${result.retryAt}). ` +
      `Read-only tools still work meanwhile. Tell the user, and don't retry in a loop before then.`,
  );
}
