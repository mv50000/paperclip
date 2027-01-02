import {
  pgTable,
  uuid,
  text,
  timestamp,
  integer,
  boolean,
  jsonb,
  index,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { companies } from "./companies.js";

// RK9-193: outreach data model. Company-scoped prospects/sequences/messages/
// events; suppression is deliberately GLOBAL (see
// docs/implementation-notes/outreach-data-model.md).

export const outreachProspects = pgTable(
  "outreach_prospects",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    orgName: text("org_name").notNull(),
    businessId: text("business_id"),
    /**
     * Always stored lower-cased; unique per company. Nullable (RK9-196):
     * a PRH import may land before any address is known — the row stays
     * `status: "new"` until enrichment or manual review finds one.
     */
    email: text("email"),
    contactName: text("contact_name"),
    role: text("role"),
    source: text("source").notNull(),
    sourceUrl: text("source_url"),
    legalBasis: text("legal_basis").notNull().default("b2b_legitimate_interest"),
    status: text("status").notNull().default("new"),
    // Reserved for RK9-196 (web/tech-stack enrichment) so it needs no follow-up migration.
    enrichment: jsonb("enrichment").notNull().default({}),
    lastContactedAt: timestamp("last_contacted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyEmailUq: uniqueIndex("outreach_prospects_company_email_unique_idx").on(
      table.companyId,
      table.email,
    ),
    companyStatusIdx: index("outreach_prospects_company_status_idx").on(
      table.companyId,
      table.status,
    ),
    companyBusinessIdIdx: index("outreach_prospects_company_business_id_idx").on(
      table.companyId,
      table.businessId,
    ),
    // Retention job (future cron): status='new' AND last_contacted_at IS NULL AND created_at < now()-180d.
    statusCreatedIdx: index("outreach_prospects_status_created_idx").on(
      table.status,
      table.createdAt,
    ),
  }),
);

export const outreachSequences = pgTable(
  "outreach_sequences",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    senderIdentity: text("sender_identity").notNull(),
    /** [{ dayOffset, templateId }] */
    steps: jsonb("steps").notNull().default([]),
    dailyCap: integer("daily_cap").notNull().default(20),
    /** { tz, days[], startHour, endHour } */
    sendWindow: jsonb("send_window")
      .notNull()
      .default({ tz: "Europe/Helsinki", days: [1, 2, 3, 4, 5], startHour: 8, endHour: 16 }),
    /** [{ fromDay, dailyCap }] warm-up ramp. */
    rampSchedule: jsonb("ramp_schedule").notNull().default([]),
    active: boolean("active").notNull().default(false),
    /**
     * RK9-194: set (and reset) whenever `active` flips false → true. The
     * warm-up ramp's `fromDay` counts days since this timestamp, not since
     * the sequence was created — pausing and reactivating restarts the ramp.
     */
    activatedAt: timestamp("activated_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyNameUq: uniqueIndex("outreach_sequences_company_name_unique_idx").on(
      table.companyId,
      table.name,
    ),
    companyActiveIdx: index("outreach_sequences_company_active_idx").on(
      table.companyId,
      table.active,
    ),
  }),
);

export const outreachMessages = pgTable(
  "outreach_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Denormalised from the prospect so list/approve queries stay company-scoped
    // without a join.
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    prospectId: uuid("prospect_id")
      .notNull()
      .references(() => outreachProspects.id, { onDelete: "cascade" }),
    sequenceId: uuid("sequence_id").references(() => outreachSequences.id, { onDelete: "set null" }),
    step: integer("step").notNull().default(0),
    subject: text("subject").notNull(),
    bodyText: text("body_text").notNull(),
    bodyHtml: text("body_html"),
    status: text("status").notNull().default("draft"),
    /** Actor id (user or agent) that approved/rejected. */
    approvedBy: text("approved_by"),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    // --- RK9 Custom (RK9-475) ---
    /**
     * `sha256-v1:<hex>` of the approved subject, bodies, In-Reply-To and
     * recipient (server/src/services/outreach/approved-content.ts). The send
     * queue refuses a message whose content no longer matches. NULL = approved
     * before RK9-475, sent without the check.
     */
    approvedContentHash: text("approved_content_hash"),
    // --- /RK9 Custom ---
    rejectedBy: text("rejected_by"),
    rejectedAt: timestamp("rejected_at", { withTimezone: true }),
    // Reserved for RK9-196 review flow.
    rejectReason: text("reject_reason"),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    /** RFC 5322 Message-ID assigned at send time. */
    messageId: text("message_id"),
    inReplyTo: text("in_reply_to"),
    // RK9-194: scheduler/sender bookkeeping.
    /** Set when the scheduler promotes `approved` → `queued`. Anchors the daily-cap window. */
    queuedAt: timestamp("queued_at", { withTimezone: true }),
    /** SMTP 4xx retries so far (max 3 — see `MAX_SEND_ATTEMPTS`). */
    attempts: integer("attempts").notNull().default(0),
    /** Last SMTP failure response, for operator triage. */
    lastError: text("last_error"),
    /** A `queued` message is not handed out before this: the backoff after a 4xx, or the lease of a handout (RK9-1399). */
    nextRetryAt: timestamp("next_retry_at", { withTimezone: true }),
    /**
     * RK9-1444: the address of the last handout to the sender daemon (migration
     * 9019). An opt-out link names the message only, and somebody can edit the
     * prospect's address after the mail has left. NULL = not handed out, or
     * handed out before 9019.
     */
    recipientEmail: text("recipient_email"),
    /**
     * One-click unsubscribe token (RFC 8058). Assigned lazily by the
     * scheduler when a message is first queued, not at draft time — so
     * messages drafted before this ticket shipped still get one.
     */
    unsubscribeToken: text("unsubscribe_token"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyStatusIdx: index("outreach_messages_company_status_idx").on(
      table.companyId,
      table.status,
    ),
    prospectIdx: index("outreach_messages_prospect_idx").on(table.prospectId),
    sequenceIdx: index("outreach_messages_sequence_idx").on(table.sequenceId),
    messageIdIdx: index("outreach_messages_message_id_idx").on(table.messageId),
    // RK9-194: the scheduler orders/filters the send queue by this.
    statusNextRetryIdx: index("outreach_messages_status_next_retry_idx").on(
      table.status,
      table.nextRetryAt,
    ),
    unsubscribeTokenUq: uniqueIndex("outreach_messages_unsubscribe_token_unique_idx")
      .on(table.unsubscribeToken)
      .where(sql`${table.unsubscribeToken} IS NOT NULL`),
  }),
);

export const outreachEvents = pgTable(
  "outreach_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    prospectId: uuid("prospect_id")
      .notNull()
      .references(() => outreachProspects.id, { onDelete: "cascade" }),
    messageId: uuid("message_id").references(() => outreachMessages.id, { onDelete: "set null" }),
    type: text("type").notNull(),
    payload: jsonb("payload").notNull().default({}),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyTypeOccurredIdx: index("outreach_events_company_type_occurred_idx").on(
      table.companyId,
      table.type,
      table.occurredAt,
    ),
    prospectIdx: index("outreach_events_prospect_idx").on(table.prospectId),
    messageIdx: index("outreach_events_message_idx").on(table.messageId),
  }),
);

/**
 * GLOBAL suppression list — no company_id on purpose: an opt-out from one RK9
 * company applies to all of them (shared sender domain, one data controller).
 * Rows are never deleted (GDPR objection right, exempt from retention).
 */
export const outreachSuppressions = pgTable(
  "outreach_suppressions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Always lower-cased; unique. */
    email: text("email").notNull(),
    reason: text("reason").notNull(),
    note: text("note"),
    /** Which company recorded it — informational only, not a scope. */
    sourceCompanyId: uuid("source_company_id").references(() => companies.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    emailUq: uniqueIndex("outreach_suppressions_email_unique_idx").on(table.email),
  }),
);

/**
 * RK9-197: auto-pause state, one row per pause episode. GLOBAL — no
 * company_id — same reasoning as `outreachSuppressions`: `senderIdentity` is
 * shared free text and can be used by sequences across companies (see
 * outreach-sender.md's "daily cap is per sender identity, not per
 * sequence"), so a pause has to gate every company using that identity, not
 * just one. At most one row per `senderIdentity` may have `resumedAt IS
 * NULL` at a time (the active pause) — enforced by the partial unique index
 * below, not by application logic alone. Resuming never deletes the row (a
 * pause history), it just sets `resumedAt`/`resumedBy`.
 */
export const outreachSenderPauses = pgTable(
  "outreach_sender_pauses",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    senderIdentity: text("sender_identity").notNull(),
    /** One of `OUTREACH_PAUSE_REASONS` — kept as free text (not an enum) so a manual/board pause can use its own reason. */
    reason: text("reason").notNull(),
    /** Rule snapshot at pause time (rates, counts) — for operator triage, not machine-read again. */
    detail: jsonb("detail").notNull().default({}),
    pausedAt: timestamp("paused_at", { withTimezone: true }).notNull().defaultNow(),
    /** NULL while the pause is active. Resume always requires an explicit human action (see routes/outreach.ts) — never set by a timeout. */
    resumedAt: timestamp("resumed_at", { withTimezone: true }),
    /** Actor id of whoever resumed it. */
    resumedBy: text("resumed_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    activeIdentityUq: uniqueIndex("outreach_sender_pauses_active_identity_unique_idx")
      .on(table.senderIdentity)
      .where(sql`${table.resumedAt} IS NULL`),
    identityIdx: index("outreach_sender_pauses_identity_idx").on(table.senderIdentity),
  }),
);

/**
 * RK9-1288: SMTP `RCPT TO` probe verdicts, one row per address, migration
 * 9018. GLOBAL — no company_id — like `outreachSuppressions`: an address is
 * probed once for the whole instance, and the daily limits protect one shared
 * IP. Holds a hash of the address and codes only, never the address or the
 * remote server's text. See docs/implementation-notes/outreach-mailbox-probe.md.
 */
export const outreachMailboxProbes = pgTable(
  "outreach_mailbox_probes",
  {
    /** SHA-256 hex of the lower-cased address. */
    emailHash: text("email_hash").primaryKey(),
    /** Mail operator: the last two labels of the MX host. */
    mxGroup: text("mx_group").notNull(),
    /** `pending` while the probe runs, then a `MailboxProbeOutcome`. */
    outcome: text("outcome").notNull(),
    stage: text("stage"),
    smtpCode: integer("smtp_code"),
    enhancedCode: text("enhanced_code"),
    probedAt: timestamp("probed_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    probedAtIdx: index("outreach_mailbox_probes_probed_at_idx").on(table.probedAt),
  }),
);

/**
 * RK9-1450: what an opt-out needs after its prospect is deleted, migration 9020. One row per
 * mail that had left. The prospect's own rows are gone, so this is the only way from an old
 * opt-out link, or from a mail to `unsub@` in the thread, to the addresses. Used for
 * opt-outs only, and deleted at `expiresAt`. See docs/implementation-notes/outreach-data-model.md.
 */
export const outreachOptOutKeys = pgTable(
  "outreach_opt_out_keys",
  {
    /** The id of the deleted `outreach_messages` row. */
    id: uuid("id").primaryKey(),
    /** Who sent the mail. Not a scope: the opt-out is global, and it outlives the company. */
    companyId: uuid("company_id").references(() => companies.id, { onDelete: "set null" }),
    unsubscribeToken: text("unsubscribe_token"),
    /** RFC 5322 Message-ID. */
    messageId: text("message_id"),
    /** Lower-cased addresses that an opt-out puts on the suppression list. Without those that were on it already. */
    addresses: text("addresses").array().notNull(),
    /** False: nothing proved where this mail went, so an opt-out needs a human too. */
    recipientProven: boolean("recipient_proven").notNull(),
    /** Helps the human to find the mail in the log of the mail server. */
    sentAt: timestamp("sent_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => ({
    unsubscribeTokenUq: uniqueIndex("outreach_opt_out_keys_unsubscribe_token_unique_idx")
      .on(table.unsubscribeToken)
      .where(sql`${table.unsubscribeToken} IS NOT NULL`),
    messageIdIdx: index("outreach_opt_out_keys_message_id_idx").on(table.messageId),
    expiresAtIdx: index("outreach_opt_out_keys_expires_at_idx").on(table.expiresAt),
  }),
);
