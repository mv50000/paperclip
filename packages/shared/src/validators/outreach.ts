import { z } from "zod";
import {
  OUTREACH_EVENT_TYPES,
  OUTREACH_HUMAN_THREAD_REPLY_KEY,
  OUTREACH_LEGAL_BASES,
  OUTREACH_PAUSE_REASONS,
  OUTREACH_PROSPECT_SOURCES,
  OUTREACH_SUPPRESSION_REASONS,
  OUTREACH_TEMPLATE_COMPANIES,
} from "../constants.js";
import { isValidTimeZone } from "./status-card.js";

// RK9-193: outreach module validators. Every write route in
// server/src/routes/outreach.ts runs through one of these via validate().

const EMAIL_MAX = 254;
// Deliberately simple: one "@", no whitespace, a dot in the domain part.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Lower-cased, trimmed e-mail address. Suppression and uniqueness both key on this form. */
export const outreachEmailSchema = z
  .string()
  .trim()
  .min(3)
  .max(EMAIL_MAX)
  .regex(EMAIL_RE, "invalid e-mail address")
  .transform((value) => value.toLowerCase());

const optionalText = (max: number) => z.string().trim().max(max).optional().nullable();

const businessIdSchema = z
  .string()
  .trim()
  .regex(/^\d{7}-\d$/, "business id must be NNNNNNN-N")
  .optional()
  .nullable();

export const createOutreachProspectSchema = z.object({
  orgName: z.string().trim().min(1).max(300),
  businessId: businessIdSchema,
  // RK9-196: a PRH import may land before any address is known — enrichment
  // or manual review fills it in later via PATCH. `null`/omitted both mean
  // "no address yet"; the row stays `status: "new"` until one is set.
  email: outreachEmailSchema.nullable().default(null),
  contactName: optionalText(200),
  role: optionalText(200),
  source: z.enum(OUTREACH_PROSPECT_SOURCES),
  sourceUrl: z.string().trim().url().max(2000).optional().nullable(),
  legalBasis: z.enum(OUTREACH_LEGAL_BASES).default("b2b_legitimate_interest"),
  enrichment: z.record(z.string(), z.unknown()).optional(),
});
export type CreateOutreachProspect = z.infer<typeof createOutreachProspectSchema>;

export const updateOutreachProspectSchema = z
  .object({
    orgName: z.string().trim().min(1).max(300),
    businessId: businessIdSchema,
    // RK9-196: enrichment (Firecrawl) or manual review sets the address once
    // it is found; the service maps a unique-constraint hit to 409 `duplicate_email`.
    email: outreachEmailSchema.nullable(),
    contactName: optionalText(200),
    role: optionalText(200),
    sourceUrl: z.string().trim().url().max(2000).nullable(),
    // Only the manual review transition is exposed here; every other status is
    // driven by events (bounce/reply/unsubscribe) or by the sender (RK9-196).
    status: z.enum(["new", "approved"]),
    enrichment: z.record(z.string(), z.unknown()),
  })
  .partial()
  .refine((value) => Object.keys(value).length > 0, { message: "no fields to update" });
export type UpdateOutreachProspect = z.infer<typeof updateOutreachProspectSchema>;

export const importOutreachProspectsSchema = z.object({
  prospects: z.array(createOutreachProspectSchema).min(1).max(1000),
});
export type ImportOutreachProspects = z.infer<typeof importOutreachProspectsSchema>;

export const outreachSequenceStepSchema = z.object({
  dayOffset: z.number().int().min(0).max(365),
  templateId: z.string().trim().min(1).max(200),
});

export const outreachSendWindowSchema = z
  .object({
    tz: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .refine(isValidTimeZone, { message: "Invalid timezone identifier" })
      .default("Europe/Helsinki"),
    /** ISO weekday numbers, 1 = Monday … 7 = Sunday. */
    days: z
      .array(z.number().int().min(1).max(7))
      .min(1)
      .max(7)
      .default([1, 2, 3, 4, 5])
      .transform((days) => Array.from(new Set(days)).sort((a, b) => a - b)),
    startHour: z.number().int().min(0).max(23).default(8),
    endHour: z.number().int().min(1).max(24).default(16),
  })
  .refine((value) => value.startHour < value.endHour, {
    message: "startHour must be before endHour",
  });

export const outreachRampStepSchema = z.object({
  /** Days since the sequence was activated at which this cap applies. */
  fromDay: z.number().int().min(0).max(365),
  dailyCap: z.number().int().min(0).max(10_000),
});

const sequenceBase = z.object({
  name: z.string().trim().min(1).max(200),
  senderIdentity: outreachEmailSchema,
  steps: z.array(outreachSequenceStepSchema).max(50).default([]),
  dailyCap: z.number().int().min(0).max(10_000).default(20),
  sendWindow: outreachSendWindowSchema.prefault({}),
  rampSchedule: z.array(outreachRampStepSchema).max(50).default([]),
  active: z.boolean().default(false),
});

export const createOutreachSequenceSchema = sequenceBase;
export type CreateOutreachSequence = z.infer<typeof createOutreachSequenceSchema>;

export const updateOutreachSequenceSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    senderIdentity: outreachEmailSchema,
    steps: z.array(outreachSequenceStepSchema).max(50),
    dailyCap: z.number().int().min(0).max(10_000),
    sendWindow: outreachSendWindowSchema,
    rampSchedule: z.array(outreachRampStepSchema).max(50),
    active: z.boolean(),
  })
  .partial()
  .refine((value) => Object.keys(value).length > 0, { message: "no fields to update" });
export type UpdateOutreachSequence = z.infer<typeof updateOutreachSequenceSchema>;

export const createOutreachMessageSchema = z.object({
  prospectId: z.string().guid(),
  sequenceId: z.string().guid().optional().nullable(),
  step: z.number().int().min(0).max(1000).default(0),
  subject: z.string().trim().min(1).max(998),
  bodyText: z.string().min(1).max(100_000),
  bodyHtml: z.string().max(500_000).optional().nullable(),
  inReplyTo: z.string().trim().max(998).optional().nullable(),
});
export type CreateOutreachMessage = z.infer<typeof createOutreachMessageSchema>;

export const approveOutreachMessageSchema = z.object({}).passthrough().optional();
export type ApproveOutreachMessage = z.infer<typeof approveOutreachMessageSchema>;

export const rejectOutreachMessageSchema = z.object({
  reason: z.string().trim().min(1).max(2000),
});
export type RejectOutreachMessage = z.infer<typeof rejectOutreachMessageSchema>;

// RK9-196: edit a still-`draft` message before approving/rejecting it (the
// review tool's `e` action). Service re-checks `status = 'draft'` in the WHERE.
export const updateOutreachMessageSchema = z
  .object({
    subject: z.string().trim().min(1).max(998),
    bodyText: z.string().min(1).max(100_000),
    bodyHtml: z.string().max(500_000).nullable(),
  })
  .partial()
  .refine((value) => Object.keys(value).length > 0, { message: "no fields to update" });
export type UpdateOutreachMessage = z.infer<typeof updateOutreachMessageSchema>;

// RK9-196: batch enrichment / drafting requests from the CLI. Bounded well
// below the 1000-row import cap — these calls do real network/LLM work.
export const enrichOutreachProspectsSchema = z.object({
  prospectIds: z.array(z.string().guid()).min(1).max(200),
  /** RK9-1333: rows with a snippet but no address get only the e-mail lookup again. */
  recheckEmail: z.boolean().optional(),
  /** RK9-1333: Firecrawl request (credit) cap for this batch; one prospect needs up to 3. */
  maxRequests: z.number().int().min(3).max(1000).optional(),
});
export type EnrichOutreachProspects = z.infer<typeof enrichOutreachProspectsSchema>;

export const draftOutreachMessagesSchema = z.object({
  prospectIds: z.array(z.string().guid()).min(1).max(200),
  company: z.enum(OUTREACH_TEMPLATE_COMPANIES),
  // RK9-224: if omitted, the service resolves it to the company's one active
  // sequence whose first step targets this template — 422 `sequence_required`
  // if that isn't unique. A draft is never created without a sequence.
  sequenceId: z.string().guid().optional(),
  maxCostUsd: z.number().positive().max(100).default(1),
});
export type DraftOutreachMessages = z.infer<typeof draftOutreachMessagesSchema>;

// RK9-1181: one site audit result (site-audit.mjs output, mapped by the CLI)
// stored as `enrichment.audit`. The script's output is external input, so
// every field is bounded and unknown keys (fixHint, details, …) are dropped.
export const outreachAuditFindingSchema = z.object({
  id: z
    .string()
    .trim()
    .regex(/^[a-z0-9_]{1,64}$/, "finding id must be snake_case"),
  category: z.string().trim().max(40).optional().nullable(),
  severity: z.enum(["high", "medium", "low"]).optional().nullable(),
  evidence: z.string().trim().min(1).max(1000),
});

export const saveOutreachProspectAuditSchema = z
  .object({
    url: z
      .string()
      .trim()
      .url()
      .max(2000)
      .refine((value) => /^https?:\/\//i.test(value), "url must be http(s)")
      .optional()
      .nullable(),
    auditedAt: z
      .coerce.date()
      .refine(
        (d) => d.getTime() > Date.UTC(2020, 0, 1) && d.getTime() < Date.now() + 24 * 3600 * 1000,
        "auditedAt out of range",
      )
      .optional(),
    findings: z.array(outreachAuditFindingSchema).max(100).default([]),
    /** Set when the audit command failed; such an audit never qualifies a prospect. */
    error: z.string().trim().min(1).max(500).optional().nullable(),
  });
export type SaveOutreachProspectAudit = z.infer<typeof saveOutreachProspectAuditSchema>;

export const createOutreachEventSchema = z.object({
  prospectId: z.string().guid(),
  messageId: z.string().guid().optional().nullable(),
  type: z.enum(OUTREACH_EVENT_TYPES),
  payload: z
    .record(z.string(), z.unknown())
    .refine((p) => !(OUTREACH_HUMAN_THREAD_REPLY_KEY in p), {
      message: `${OUTREACH_HUMAN_THREAD_REPLY_KEY} is set by the inbound mail pipeline only`,
    })
    .default({}),
  occurredAt: z
    .coerce.date()
    .refine(
      (d) => d.getTime() > Date.UTC(2020, 0, 1) && d.getTime() < Date.now() + 24 * 3600 * 1000,
      "occurredAt out of range",
    )
    .optional(),
});
export type CreateOutreachEvent = z.infer<typeof createOutreachEventSchema>;

export const addOutreachSuppressionSchema = z.object({
  email: outreachEmailSchema,
  reason: z.enum(OUTREACH_SUPPRESSION_REASONS).default("manual"),
  note: z.string().trim().max(1000).optional().nullable(),
  /**
   * RK9-1367: true = the prospect said no, so their open reply issues close;
   * false = the issues stay open. Unset or null: the server decides from the
   * reason. It never changes the suppression itself.
   */
  prospectRefused: z.boolean().optional().nullable(),
});
export type AddOutreachSuppression = z.infer<typeof addOutreachSuppressionSchema>;

export const checkOutreachSuppressionSchema = z.object({
  emails: z.array(outreachEmailSchema).min(1).max(1000),
});
export type CheckOutreachSuppression = z.infer<typeof checkOutreachSuppressionSchema>;

// RK9-194: the rk9-prod sender daemon's report-back payload after dialing
// Postfix for one queued message. `smtpCode`/`response` are required on a
// failure so the scheduler can classify 4xx (retry) vs 5xx (bounce+suppress).
// RK9-1434: the daemon is installed separately, so every later field is optional,
// and a server that does not know it must still do the safe thing without it.
export const reportOutreachSendResultSchema = z.discriminatedUnion("outcome", [
  z.object({
    outcome: z.literal("sent"),
    sentAt: z.coerce.date().optional(),
    /**
     * False: the whole mail was handed over, but the final reply never came, so
     * nobody knows whether it left. It is a kind of `sent` and not an outcome of
     * its own, because an older server then also never sends the mail again.
     */
    confirmed: z.boolean().optional(),
  }),
  z.object({
    outcome: z.literal("failed"),
    /** The `attempt` of the queue item. Lets the server skip a report that it has already counted. */
    attempt: z.number().int().min(1).max(1_000_000).optional(),
    smtpCode: z.number().int().min(400).max(599),
    response: z.string().trim().min(1).max(2000),
    /** RK9-1439: the recipient whom a 5xx is about, as in `outreachSendClearanceSchema`. */
    envelopeTo: z.string().trim().min(1).max(320).optional(),
  }),
]);
export type ReportOutreachSendResult = z.infer<typeof reportOutreachSendResultSchema>;

// RK9-1437: the daemon asks with this right before it sends one mail. Not
// `outreachEmailSchema`: an address that the queue has given out must not get a 400 here.
export const outreachSendClearanceSchema = z.object({
  /** The recipient of the copy that the daemon holds. */
  envelopeTo: z.string().trim().min(1).max(320),
});
export type OutreachSendClearance = z.infer<typeof outreachSendClearanceSchema>;

// RK9-197: auto-pause. `pauseOutreachSenderSchema` is for a board-triggered
// manual pause outside the three automatic rules; the automatic rules call
// the service function directly, not this route/schema.
export const pauseOutreachSenderSchema = z.object({
  reason: z.enum(OUTREACH_PAUSE_REASONS).default("manual"),
  note: z.string().trim().max(1000).optional().nullable(),
});
export type PauseOutreachSender = z.infer<typeof pauseOutreachSenderSchema>;

export const resumeOutreachSenderSchema = z.object({}).passthrough().optional();
export type ResumeOutreachSender = z.infer<typeof resumeOutreachSenderSchema>;

// RK9-842: `GET /api/outreach/digest?date=`. A Europe/Helsinki calendar day.
// Only years 2000-2099: Postgres rejects the timestamps of year 0.
export const outreachDigestQuerySchema = z.object({
  date: z
    .string()
    .regex(/^20\d{2}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD")
    .refine((value) => {
      const parsed = new Date(`${value}T00:00:00.000Z`);
      return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
    }, "date must be a valid calendar date")
    .optional(),
});
export type OutreachDigestQuery = z.infer<typeof outreachDigestQuerySchema>;
