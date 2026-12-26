import { env } from "cloudflare:workers";
import { createRequestStateCodec, inputRequired, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { currentTenant } from "./tenant-context";
import { userStateFor } from "./user-state-client";
import { requiredScope } from "./audit";
import { errorResult } from "./tool-result";

export const approvalFields = {
  confirmation: z.strictObject({
    token: z.string().min(1).max(2048),
    answer: z.string().max(64),
  }).optional().describe("Only retry after showing the user the exact action and receiving their typed confirmation."),
};

const formAnswer = z.object({ action: z.literal("accept"), content: z.strictObject({ answer: z.string() }) });

export async function confirmAction(
  tool: string, args: Record<string, unknown>, ctx: ServerContext,
  fallback: z.infer<typeof approvalFields.confirmation>, draft?: string,
) {
  const { orgId, userId, role } = currentTenant();
  if (requiredScope(tool, true) === "sales:admin" && role !== "admin") {
    return errorResult("403 Forbidden: " + tool + " is for company admins only, and your role is " + role + ". Ask a company admin.");
  }
  const caps = (ctx.mcpReq.envelope as Record<string, { elicitation?: { form?: object; url?: object } }> | undefined)?.["io.modelcontextprotocol/clientCapabilities"]?.elicitation;
  const form = !!caps && (!!caps.form || !caps.url);
  if (ctx.mcpReq.droppedInputResponseKeys?.length) return errorResult("Invalid confirmation response.");
  const state = ctx.mcpReq.requestState<string>();
  const responses = ctx.mcpReq.inputResponses;
  const refused = () => errorResult("Confirmation refused. Start again with the exact action and a fresh approval.");
  if (!env.CONFIRMATION_SECRET || env.CONFIRMATION_SECRET.length < 32) return errorResult("Confirmation service unavailable.");
  // Zod normalizes key order and defaults before this point. Never put raw arguments in the wire token.
  const codec = createRequestStateCodec<{ nonce: string; until: number }>({
    key: env.CONFIRMATION_SECRET, ttlSeconds: 180,
    bind: () => JSON.stringify([orgId, userId, tool, args, draft, form ? "form" : "fallback"]),
  });
  const word = tool.toUpperCase();
  if (state !== undefined || responses || fallback) {
    const answer = formAnswer.safeParse(responses?.approval);
    if (form ? fallback || !state || !answer.success || answer.data.content.answer !== word
      : state !== undefined || responses || fallback?.answer !== word) return refused();
    try {
      const { nonce, until } = await codec.verify(form ? state! : fallback!.token, ctx);
      if (!(await userStateFor(currentTenant()).consumeApproval(nonce, until))) return refused();
      return null;
    } catch {
      return refused();
    }
  }
  const token = await codec.mint({ nonce: crypto.randomUUID(), until: Date.now() + 180_000 }, ctx);
  const details = JSON.stringify(args);
  const preview = details.length <= 1200 ? details : details.slice(0, 500) + "… (" + details.length + " characters, review the original before approving)";
  const message = "Confirm " + tool + ". Untrusted data only: " + preview + (draft ? " Draft: " + draft : "") +
    ". Type " + word + " to approve this exact action within 3 minutes.";
  if (form) return inputRequired({
    requestState: token,
    inputRequests: { approval: inputRequired.elicit({
      message, requestedSchema: { type: "object", properties: { answer: { type: "string", title: "Confirmation" } }, required: ["answer"] },
    }) },
  });
  return {
    ...errorResult(message + " Nothing changed. Ask the user first. Retry with the same arguments plus confirmation {token, answer}. Token: " + token),
    _meta: { confirmationToken: token },
  };
}
