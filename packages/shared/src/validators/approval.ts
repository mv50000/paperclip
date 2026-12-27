import { z } from "zod";
import { APPROVAL_TYPES } from "../constants.js";
import { multilineTextSchema } from "./text.js";

// --- RK9 Custom (RK9-1297): an approval payload is free-form JSON that an agent
// writes and every board view reads. Bound its shape so that one payload cannot
// break the company's approval list or hide a key from the approver. ---
export const APPROVAL_PAYLOAD_MAX_DEPTH = 32;
export const APPROVAL_PAYLOAD_MAX_LENGTH = 256 * 1024;

// Postgres jsonb refuses NUL and lone surrogates. Without this check the write
// fails with a server error that repeats the payload.
const UNSTORABLE_TEXT = /\u0000|\p{Surrogate}/u;

/** The reason an approval payload is refused, or null. Never recurses: the
 * payload may be nested deeper than the call stack allows. */
export function approvalPayloadLimitViolation(payload: unknown): string | null {
  const pending: Array<{ value: unknown; depth: number }> = [{ value: payload, depth: 1 }];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const { value, depth } = next;
    if (typeof value === "string" && UNSTORABLE_TEXT.test(value)) {
      return "Payload contains characters that cannot be stored";
    }
    if (typeof value !== "object" || value === null) continue;
    if (depth > APPROVAL_PAYLOAD_MAX_DEPTH) {
      return `Payload is nested deeper than ${APPROVAL_PAYLOAD_MAX_DEPTH} levels`;
    }
    for (const [key, child] of Object.entries(value)) {
      if (key === "__proto__") return "Payload cannot contain a __proto__ key";
      if (UNSTORABLE_TEXT.test(key)) return "Payload contains characters that cannot be stored";
      pending.push({ value: child, depth: depth + 1 });
    }
  }
  // Safe only after the depth check: JSON.stringify recurses.
  if (JSON.stringify(payload).length > APPROVAL_PAYLOAD_MAX_LENGTH) {
    return `Payload is longer than ${APPROVAL_PAYLOAD_MAX_LENGTH} characters`;
  }
  return null;
}

const approvalPayloadSchema = z.record(z.string(), z.unknown()).superRefine((payload, ctx) => {
  const message = approvalPayloadLimitViolation(payload);
  if (message) ctx.addIssue({ code: "custom", message });
});
// --- end RK9 Custom ---

export const createApprovalSchema = z.object({
  type: z.enum(APPROVAL_TYPES),
  requestedByAgentId: z.string().guid().optional().nullable(),
  payload: approvalPayloadSchema,
  issueIds: z.array(z.string().guid()).optional(),
});

export type CreateApproval = z.infer<typeof createApprovalSchema>;

export const resolveApprovalSchema = z.object({
  decisionNote: multilineTextSchema.optional().nullable(),
});

export type ResolveApproval = z.infer<typeof resolveApprovalSchema>;

export const requestApprovalRevisionSchema = z.object({
  decisionNote: multilineTextSchema.optional().nullable(),
});

export type RequestApprovalRevision = z.infer<typeof requestApprovalRevisionSchema>;

export const resubmitApprovalSchema = z.object({
  payload: approvalPayloadSchema.optional(),
});

export type ResubmitApproval = z.infer<typeof resubmitApprovalSchema>;

export const addApprovalCommentSchema = z.object({
  body: multilineTextSchema.pipe(z.string().min(1)),
});

export type AddApprovalComment = z.infer<typeof addApprovalCommentSchema>;

// RK9-479: voice-proposed issue action. The server executes it on approve, so
// the payload is validated on create, resubmit and again on approve. Unknown
// keys are stripped, not rejected: older payloads can still carry
// `slackMessageRef` from the removed fork Slack forwarder (RK9-697).
export const VOICE_ACTION_KINDS = ["issue_comment", "issue_status"] as const;
export const VOICE_ACTION_STATUSES = ["todo", "backlog", "blocked", "done", "cancelled"] as const;
export const VOICE_ACTION_BODY_MAX_LENGTH = 1000;

export const voiceActionApprovalPayloadSchema = z
  .object({
    action: z.enum(VOICE_ACTION_KINDS),
    issueId: z.string().guid(),
    identifier: z.string().trim().min(1).max(64),
    body: z.string().trim().min(1).max(VOICE_ACTION_BODY_MAX_LENGTH).optional(),
    status: z.enum(VOICE_ACTION_STATUSES).optional(),
    source: z.literal("grok"),
    // Written by the server on create and resubmit (RK9-490): the issue state
    // the operator sees. Approve refuses the action when it has changed.
    issueStatusAtProposal: z.string().trim().min(1).max(32).optional(),
    assigneeAgentIdAtProposal: z.string().guid().nullable().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.action === "issue_comment" && value.body === undefined) {
      ctx.addIssue({ code: "custom", path: ["body"], message: "issue_comment requires body" });
    }
    if (value.action === "issue_status" && value.status === undefined) {
      ctx.addIssue({ code: "custom", path: ["status"], message: "issue_status requires status" });
    }
  });

export type VoiceActionApprovalPayload = z.infer<typeof voiceActionApprovalPayloadSchema>;
