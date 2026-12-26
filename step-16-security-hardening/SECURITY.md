# Stockroom security review

Protect orders, customer records, memberships, reports, signing keys and the ability to act as a user. Attackers include another tenant, an ex-member, an untrusted importer and a malicious client. A model can follow the wrong instruction even during an authenticated session.

| Priority | Entry point and risk | Control to verify | Evidence in test/ |
|---|---|---|---|
| Critical | OAuth, stolen or foreign tokens | Check signature, issuer, expiry and exact resource. No bearer forwarding | auth.test.ts, hardening.test.ts |
| Critical | Tools, skills, guessed IDs, forged company names and cached results | Token-derived tenant, fresh D1 membership, tenant keys, private skill responses and forced transaction RLS | tenancy/, security.test.ts, skills.test.ts |
| Critical | Imported customer, product, event or widget text persuades a model to write | Treat text as untrusted, render through React, require scoped access and explicit approval | hardening.test.ts, widgets.test.ts |
| Critical | Forged, expired, reused or redirected approval | Bind company, user, action, normalized inputs, draft and channel. Enforce expiry and single use | hardening.test.ts |
| High | Queue, Workflow, task or event outlives its actor | Recheck current membership and role before side effects. Sweep under Worker service identity | imports.test.ts, reports.test.ts, tasks.test.ts, tenancy/event-isolation.test.ts |
| High | Webhook or OAuth metadata targets a private service | Validate destination and redirects, sign outbound events without user tokens | events.test.ts, cimd-fetch.test.ts |
| High | Malformed input, resource exhaustion or duplicate work | Strict bounded schemas, per-user Durable Object counters, idempotent consumers | orders.test.ts, rate-limit.test.ts, events.test.ts |
| High | Logs or errors expose credentials | Allowlisted audit fields, generic failures, separate migration and runtime credentials | hardening.test.ts |

No prompt registration is present in this server. Treat any future prompt arguments and returned data as untrusted. The test names identify required checks, not a claim that they have passed.

## Rotation

The operator replaces BETTER_AUTH_SECRET and CONFIRMATION_SECRET independently through Wrangler secret prompts and refreshes ignored local values. Invalidate affected sessions and reconnect clients after auth key rotation. Outstanding approvals must be requested again. Rotate OAuth signing keys in the auth provider separately and revoke compromised grants. Replace Workers AI and deployment API tokens with scoped credentials, verify access and revoke old tokens. Rotate the Neon owner credential only in migration configuration. Update both Hyperdrive origins when changing the connector role password, keep caching off and verify both tiers. Re-register affected webhook subscriptions with fresh signing material. Never copy a secret to chat, a screenshot, an audit event or Git.

## References

[MCP security](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices) · [Authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/security-considerations) · [Elicitation](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation) · [Multi-round requests](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr)

## Enforcement and limits

Better Auth verifies signature, issuer and expiry. The Worker checks the exact audience and expiry again and removes the bearer header before SDK dispatch. The HTTP gate checks the verified scope against the actual RPC body, including extension methods. The SDK requireScopes helper expects SDK auth context. This application instead receives verified claims from Better Auth. D1 membership and role checks still run independently. A scope never grants a company role.

- sales permits reads. sales:write permits orders, drafts and report jobs. sales:admin scopes member management, settings, policy, playbook changes, imports, approval and subscription management. Grant only the scopes needed. Existing connections must reconnect to obtain additional scopes.
- SDK createRequestStateCodec binds the verified company and user, tool, validated arguments, draft snapshot where applicable and confirmation channel. The three-minute signed payload contains only a nonce and deadline. The per-user Durable Object atomically rejects reused nonces, including concurrent retries. A changed draft is checked again inside the object before submission or clearing.
- The host must show the form or obtain explicit approval before returning the fallback token. A valid MAC proves integrity, not human presence. An untrusted client could manufacture the typed word. For high-assurance transactions require an independent signed-in approval channel. Review the complete source before approving truncated CSV or policy previews.
- Each user has a 300-request per-minute ceiling per company alongside the existing sliding write limit. Audit records contain IDs, tool, time and outcome. Do not record input, model output, bearer tokens or approval tokens.
- The scheduled outbox sweep identifies itself as outbox-sweep. Delivery workers check the recipient again. The sweep uses the Worker's existing bindings, so it is not a separately provisioned database principal.
- MCP tool confirmations cover business actions. Native tasks/cancel and events/unsubscribe remain protocol controls with authorization and tenant checks. They do not use tool confirmation tokens.

The local injection regression is test/tenancy/injection.test.ts. The separate Neon check in scripts/isolation.ts uses a read-only transaction under stockroom_app. It checks a known demo row set, a different tenant, then a cleared transaction context. Never run the full suite against Neon.
