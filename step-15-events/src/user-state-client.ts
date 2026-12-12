import { env } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant-context";
import type { UserState } from "./user-state";

/**
 * The signed-in user's own UserState object. The ONLY way tools reach one.
 *
 * The name is org:<orgId>:user:<userId>, built by the step 7 helper from the
 * tenant context, which comes from the VERIFIED token (company and user) and
 * D1 (membership). No tool input is part of it, so a model or a client can't
 * point a call at another user's or another company's object. The company is
 * in the name, so the same user id in two companies gets two objects.
 */
export function userStateFor(tenant: Pick<TenantContext, "orgId" | "userId">): DurableObjectStub<UserState> {
  return env.USER_STATE.get(env.USER_STATE.idFromName(tenantObjectName(tenant)));
}
