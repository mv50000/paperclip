// RK9-194: the send scheduler and machine-API glue. DB/IO only — the actual
// decisions (window, cap, ramp, retry, SMTP classification) live in
// `scheduler-logic.ts` and are unit-tested there without a database.

import { and, asc, eq, gte, isNull, lt, lte, notInArray, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { outreachMessages, outreachProspects, outreachSequences } from "@paperclipai/db";
import type { OutreachProspectStatus } from "@paperclipai/shared";
import { logger } from "../../middleware/logger.js";
import { isProspectContactable } from "./logic.js";
import { getProspect } from "./prospects.js";
import { findOutreachSuppressed } from "./suppressions.js";
import { recordEvent } from "./events.js";
import { listActivePauses } from "./sender-pauses.js";
import { listReplyQueue } from "./reply-send.js";
import { logActivity } from "../activity-log.js";
import { verifyApprovedContent } from "./approved-content.js";
import {
  checkRecipientDomain,
  recipientDomain,
  type RecipientDomainResolver,
  type RecipientDomainVerdict,
} from "./recipient-domain.js";
import {
  MAX_SEND_ATTEMPTS,
  classifySmtpCode,
  effectiveDailyCap,
  handoutLeaseMs,
  isWithinSendWindow,
  remainingDailyCapacity,
  retryDelayMs,
  zonedDayRange,
  type OutreachRampStep,
  type OutreachSendWindow,
} from "./scheduler-logic.js";
import {
  appendComplianceFooter,
  buildRawEmail,
  buildReferences,
  buildUnsubscribeHeaders,
  buildUnsubscribeUrl,
  DEFAULT_OUTREACH_PRIVACY_URL,
  generateMessageId,
  generateUnsubscribeToken,
} from "./message-format.js";

type SequenceRow = typeof outreachSequences.$inferSelect;

function sendWindowOf(seq: SequenceRow): OutreachSendWindow {
  return seq.sendWindow as unknown as OutreachSendWindow;
}
function rampScheduleOf(seq: SequenceRow): OutreachRampStep[] {
  return seq.rampSchedule as unknown as OutreachRampStep[];
}

async function countSentOrQueuedToday(
  db: Db,
  senderIdentity: string,
  range: { start: Date; end: Date },
): Promise<number> {
  const rows = await db
    .select({ count: sql<number>`count(*)` })
    .from(outreachMessages)
    .innerJoin(outreachSequences, eq(outreachMessages.sequenceId, outreachSequences.id))
    .where(
      and(
        eq(outreachSequences.senderIdentity, senderIdentity),
        or(
          and(
            eq(outreachMessages.status, "sent"),
            gte(outreachMessages.sentAt, range.start),
            lt(outreachMessages.sentAt, range.end),
          ),
          and(
            eq(outreachMessages.status, "queued"),
            gte(outreachMessages.queuedAt, range.start),
            lt(outreachMessages.queuedAt, range.end),
          ),
        ),
      ),
    );
  return Number(rows[0]?.count ?? 0);
}

/**
 * A message that can no longer be sent never leaves the queue silently.
 * RK9-434: `reason` distinguishes "prospect no longer contactable" from
 * "recipient domain cannot receive mail"; neither records an outreach event.
 */
async function rejectQueuedMessage(
  db: Db,
  id: string,
  fromStatus: "approved" | "queued",
  reason:
    | "prospect_no_longer_contactable"
    | "recipient_domain_unresolvable"
    | "approved_content_changed" = "prospect_no_longer_contactable",
): Promise<boolean> {
  const now = new Date();
  const updated = await db
    .update(outreachMessages)
    .set({
      status: "rejected",
      rejectedBy: "system:scheduler",
      rejectedAt: now,
      rejectReason: reason,
      updatedAt: now,
    })
    .where(and(eq(outreachMessages.id, id), eq(outreachMessages.status, fromStatus)))
    .returning({ id: outreachMessages.id });
  return updated.length > 0;
}

export interface QueueDueMessagesResult {
  queued: number;
  rejected: number;
}

// Arbitrary but stable — Postgres advisory locks are keyed by a plain int8,
// shared across every advisory-lock user on this DB (see plugin-database.ts
// for the other user), so this key must not collide with another one.
const SCHEDULER_LOCK_KEY = 0x524b39_194;

async function tryAcquireSchedulerLock(tx: Db): Promise<boolean> {
  const result = await tx.execute(sql`SELECT pg_try_advisory_xact_lock(${SCHEDULER_LOCK_KEY}) AS locked`);
  // RK9-197 fix (pre-existing bug, unrelated to auto-pause): this project's
  // `@paperclipai/db` client is drizzle-orm/postgres-js, whose `execute()`
  // returns the row array directly — there is no `.rows` wrapper (that shape
  // is node-postgres's). The old `(result as { rows? }).rows?.[0]` was
  // always `undefined`, so this always returned `false`: every
  // `queueDueMessages` tick logged "already holds the lock" and skipped,
  // meaning the scheduler never promoted a single message in practice.
  // Caught by server/src/__tests__/outreach-scheduler-pause-gate.test.ts (the
  // first real-Postgres test this function has ever had) while verifying
  // the new auto-pause gate — fixed here because an untestable, non-functional
  // gate defeats the point of adding one.
  const rows = result as unknown as Array<{ locked: boolean }>;
  return rows?.[0]?.locked === true;
}

/**
 * Runs once a minute (see `startOutreachSendCron`). For every active sequence
 * whose send window is open right now, promotes the oldest `approved`
 * messages to `queued` up to the sender identity's ramp-adjusted daily cap.
 * A sequence past its cap is simply skipped — its remaining `approved`
 * messages stay put and are picked up on a later tick once the day rolls
 * over (or capacity frees up, which never happens mid-day by design).
 *
 * Wrapped in one DB transaction holding a `pg_try_advisory_xact_lock` for its
 * whole duration: a slow tick that outlives its interval, or a second server
 * process briefly running during a rolling deploy (the DB is shared
 * dev/prod, so more than one process CAN be live), would otherwise both read
 * the same "already sent today" count and jointly overshoot the daily cap.
 * A tick that can't get the lock is a no-op, not an error — the next one
 * will pick up whatever is still due.
 */
export async function queueDueMessages(
  db: Db,
  now: Date = new Date(),
  recipientResolver?: RecipientDomainResolver,
): Promise<QueueDueMessagesResult> {
  return db.transaction(async (tx) => {
    // A drizzle transaction handle is structurally missing `Db`'s `$client`
    // field, which nothing here actually uses (only .select/.update/.execute
    // are called) — cast rather than widen every service function's `db: Db`
    // parameter (getProspect, findOutreachSuppressed, ...) just for this.
    const txDb = tx as unknown as Db;
    if (!(await tryAcquireSchedulerLock(txDb))) {
      logger.info("outreach send-scheduler tick skipped: another tick already holds the lock");
      return { queued: 0, rejected: 0 };
    }
    return runQueueDueMessages(txDb, now, recipientResolver);
  });
}

async function runQueueDueMessages(
  db: Db,
  now: Date,
  recipientResolver?: RecipientDomainResolver,
): Promise<QueueDueMessagesResult> {
  const sequences = await db.select().from(outreachSequences).where(eq(outreachSequences.active, true));
  let queued = 0;
  let rejected = 0;
  // Multiple active sequences can share one sender identity; track what this
  // tick has already reserved for it so they don't jointly overshoot the cap.
  const reservedThisTick = new Map<string, number>();
  // RK9-197: auto-pause gate. Fetched once per tick rather than per sequence
  // — a handful of active sequences, one extra query either way, but this
  // keeps the common (nothing paused) case to a single round trip.
  const pausedIdentities = new Set((await listActivePauses(db)).map((p) => p.senderIdentity));
  // RK9-434: recipient-domain verdicts, cached per domain for this tick only
  // (a transient DNS failure must be retried next tick, not remembered).
  const domainVerdicts = new Map<string, RecipientDomainVerdict>();

  for (const seq of sequences) {
    if (pausedIdentities.has(seq.senderIdentity)) continue;
    const window = sendWindowOf(seq);
    if (!isWithinSendWindow(window, now)) continue;

    const range = zonedDayRange(window.tz, now);
    const alreadyCounted = await countSentOrQueuedToday(db, seq.senderIdentity, range);
    const reserved = reservedThisTick.get(seq.senderIdentity) ?? 0;
    const remaining = remainingDailyCapacity(
      { dailyCap: seq.dailyCap, rampSchedule: rampScheduleOf(seq), activatedAt: seq.activatedAt },
      now,
      alreadyCounted + reserved,
    );
    if (remaining <= 0) continue;

    const candidates = await db
      .select()
      .from(outreachMessages)
      .where(and(eq(outreachMessages.sequenceId, seq.id), eq(outreachMessages.status, "approved")))
      .orderBy(asc(outreachMessages.createdAt))
      .limit(remaining);

    for (const message of candidates) {
      const prospect = await getProspect(db, seq.companyId, message.prospectId);
      const suppressed =
        !!prospect?.email && (await findOutreachSuppressed(db, [prospect.email])).size > 0;
      if (!prospect || !isProspectContactable(prospect.status as OutreachProspectStatus) || suppressed) {
        await rejectQueuedMessage(db, message.id, "approved");
        rejected += 1;
        continue;
      }
      // RK9-434: a domain that cannot receive mail is rejected here, not sent
      // and bounced — a bounce would count against the auto-pause rate. No
      // outreach_events row is written either way. A transient DNS failure
      // leaves the message `approved` for the next tick.
      if (prospect.email) {
        const domain = recipientDomain(prospect.email) ?? prospect.email;
        let verdict = domainVerdicts.get(domain);
        if (!verdict) {
          verdict = await checkRecipientDomain(prospect.email, recipientResolver);
          domainVerdicts.set(domain, verdict);
        }
        if (verdict.status === "unresolvable") {
          logger.info(
            { domain, messageId: message.id, detail: verdict.detail },
            "outreach send-scheduler: recipient domain cannot receive mail, rejecting message",
          );
          await rejectQueuedMessage(db, message.id, "approved", "recipient_domain_unresolvable");
          rejected += 1;
          continue;
        }
        if (verdict.status === "transient") {
          logger.warn(
            { domain, messageId: message.id, detail: verdict.detail },
            "outreach send-scheduler: recipient domain check inconclusive, leaving message approved",
          );
          continue;
        }
      }
      const [updated] = await db
        .update(outreachMessages)
        .set({
          status: "queued",
          queuedAt: now,
          unsubscribeToken: message.unsubscribeToken ?? generateUnsubscribeToken(),
          updatedAt: now,
        })
        .where(and(eq(outreachMessages.id, message.id), eq(outreachMessages.status, "approved")))
        .returning();
      if (updated) {
        queued += 1;
        reservedThisTick.set(seq.senderIdentity, (reservedThisTick.get(seq.senderIdentity) ?? 0) + 1);
      }
    }
  }
  return { queued, rejected };
}

export interface SendQueueItem {
  id: string;
  envelopeFrom: string;
  envelopeTo: string;
  raw: string;
}

/**
 * What the rk9-prod sender daemon fetches to actually dial Postfix. Composes
 * the full raw RFC 5322 message here (the daemon has no DB access), and does
 * the send-time suppression/contactability re-check the spec requires
 * ("tarkistus lähetyshetkellä, ei vain importissa") — this is the last gate
 * before a message leaves the building.
 *
 * RK9-1399: not a plain read. Each returned item is reserved for
 * `handoutLeaseMs`, so a later poll does not get it again before that.
 */
export async function listSendQueue(
  db: Db,
  opts: { limit?: number; unsubscribeBaseUrl: string; privacyUrl?: string },
): Promise<SendQueueItem[]> {
  const now = new Date();
  // RK9-197: a message can already be `queued` (from before a pause tripped)
  // when its sender identity gets auto-paused — `runQueueDueMessages`'s gate
  // only stops *new* approved→queued promotions, so this is the last chance
  // to actually stop it leaving the building. Filtered in the WHERE, not
  // post-query: otherwise a paused identity with many old queued messages
  // would fill up `limit` and starve every other identity's newer messages
  // out of every poll.
  const pausedIdentities = [...new Set((await listActivePauses(db)).map((p) => p.senderIdentity))];
  const limit = Math.max(1, Math.min(50, opts.limit ?? 10));
  const leaseUntil = new Date(now.getTime() + handoutLeaseMs(limit));
  // RK9-1396: answers to prospects first, because a person waits for them.
  const items: SendQueueItem[] = await listReplyQueue(db, {
    limit,
    now,
    leaseUntil,
    pausedIdentities,
    unsubscribeBaseUrl: opts.unsubscribeBaseUrl,
  });
  if (items.length >= limit) return items;
  const isDue = and(
    eq(outreachMessages.status, "queued"),
    or(isNull(outreachMessages.nextRetryAt), lte(outreachMessages.nextRetryAt, now)),
  );
  const rows = await db
    .select({
      message: outreachMessages,
      prospectEmail: outreachProspects.email,
      prospectStatus: outreachProspects.status,
      senderIdentity: outreachSequences.senderIdentity,
    })
    .from(outreachMessages)
    .innerJoin(outreachProspects, eq(outreachMessages.prospectId, outreachProspects.id))
    .innerJoin(outreachSequences, eq(outreachMessages.sequenceId, outreachSequences.id))
    .where(
      and(
        isDue,
        pausedIdentities.length > 0 ? notInArray(outreachSequences.senderIdentity, pausedIdentities) : undefined,
      ),
    )
    .orderBy(asc(outreachMessages.queuedAt))
    .limit(limit - items.length);

  for (const row of rows) {
    // --- RK9 Custom (RK9-475) --- the content must still be what was approved.
    // `rejected` is terminal, so the message can never be sent; `failed` would
    // not do, because `failed → queued` is a retry path.
    const contentVerdict = verifyApprovedContent(row.message.approvedContentHash, {
      subject: row.message.subject,
      bodyText: row.message.bodyText,
      bodyHtml: row.message.bodyHtml,
      inReplyTo: row.message.inReplyTo,
      recipientEmail: row.prospectEmail,
    });
    if (!contentVerdict.ok) {
      logger.warn(
        { messageId: row.message.id, companyId: row.message.companyId },
        "outreach send-queue: approved content changed after approval, refusing to send",
      );
      if (await rejectQueuedMessage(db, row.message.id, "queued", "approved_content_changed")) {
        await logActivity(db, {
          companyId: row.message.companyId,
          actorType: "system",
          actorId: "outreach-scheduler",
          action: "outreach.message.send_blocked",
          entityType: "outreach_message",
          entityId: row.message.id,
          details: {
            reason: "approved_content_changed",
            fromStatus: "queued",
            toStatus: "rejected",
            approvedBy: row.message.approvedBy,
            approvedAt: row.message.approvedAt?.toISOString() ?? null,
            expectedHash: contentVerdict.expected,
            actualHash: contentVerdict.actual,
          },
        });
      }
      continue;
    }
    // --- /RK9 Custom ---
    const suppressed =
      !!row.prospectEmail && (await findOutreachSuppressed(db, [row.prospectEmail])).size > 0;
    if (!row.prospectEmail || !isProspectContactable(row.prospectStatus as OutreachProspectStatus) || suppressed) {
      await rejectQueuedMessage(db, row.message.id, "queued");
      continue;
    }

    const domain = row.senderIdentity.split("@")[1] ?? row.senderIdentity;
    const patch: Partial<typeof outreachMessages.$inferInsert> = {};
    const unsubscribeToken = row.message.unsubscribeToken ?? generateUnsubscribeToken();
    if (!row.message.unsubscribeToken) patch.unsubscribeToken = unsubscribeToken;
    const messageId = row.message.messageId ?? generateMessageId(domain);
    if (!row.message.messageId) patch.messageId = messageId;
    // The lease alone does not touch `updatedAt`: the auto-pause reads it as
    // the time of the last failed attempt (`countDeliveryErrors`).
    if (Object.keys(patch).length > 0) patch.updatedAt = now;
    // RK9-1399: reserve the message before it leaves. `isDue` is checked again
    // here, so that two polls at the same time cannot both take it.
    const [reserved] = await db
      .update(outreachMessages)
      .set({ ...patch, nextRetryAt: leaseUntil })
      .where(and(eq(outreachMessages.id, row.message.id), isDue))
      .returning({ id: outreachMessages.id });
    if (!reserved) continue;

    // RK9-198: opt-out link + privacy pointer in the body itself, per message.
    const body = appendComplianceFooter(row.message.bodyText, row.message.bodyHtml, {
      unsubscribeUrl: buildUnsubscribeUrl(opts.unsubscribeBaseUrl, unsubscribeToken),
      privacyUrl: opts.privacyUrl ?? DEFAULT_OUTREACH_PRIVACY_URL,
    });
    items.push({
      id: row.message.id,
      envelopeFrom: row.senderIdentity,
      envelopeTo: row.prospectEmail,
      raw: buildRawEmail({
        from: row.senderIdentity,
        to: row.prospectEmail,
        subject: row.message.subject,
        bodyText: body.bodyText,
        bodyHtml: body.bodyHtml,
        messageId,
        inReplyTo: row.message.inReplyTo,
        references: buildReferences(row.message.inReplyTo, null),
        unsubscribe: buildUnsubscribeHeaders(opts.unsubscribeBaseUrl, unsubscribeToken),
      }),
    });
  }
  return items;
}

export type ReportSendResult =
  | { ok: true; message: typeof outreachMessages.$inferSelect }
  | { ok: false; reason: "not_found" | "invalid_transition" };

export async function markMessageSent(db: Db, id: string, sentAt: Date = new Date()): Promise<ReportSendResult> {
  const [updated] = await db
    .update(outreachMessages)
    .set({ status: "sent", sentAt, lastError: null, nextRetryAt: null, updatedAt: sentAt })
    .where(and(eq(outreachMessages.id, id), eq(outreachMessages.status, "queued")))
    .returning();
  return updated ? { ok: true, message: updated } : { ok: false, reason: "invalid_transition" };
}

/**
 * SMTP 4xx → bump `attempts`/`nextRetryAt` and stay `queued` (a transient
 * failure is not a status change); after `MAX_SEND_ATTEMPTS` it gives up
 * (`failed`, no auto-suppression). SMTP 5xx → `failed` + a `bounce_hard`
 * event, which suppresses the prospect globally (see `logic.ts`).
 */
export async function markMessageFailed(
  db: Db,
  id: string,
  smtpCode: number,
  response: string,
): Promise<ReportSendResult> {
  const message = await db
    .select()
    .from(outreachMessages)
    .where(eq(outreachMessages.id, id))
    .then((rows) => rows[0] ?? null);
  if (!message) return { ok: false, reason: "not_found" };

  const outcome = classifySmtpCode(smtpCode);
  const now = new Date();

  if (outcome === "bounce_hard") {
    const [updated] = await db
      .update(outreachMessages)
      .set({ status: "failed", lastError: response, updatedAt: now })
      .where(and(eq(outreachMessages.id, id), eq(outreachMessages.status, "queued")))
      .returning();
    if (!updated) return { ok: false, reason: "invalid_transition" };
    await recordEvent(db, message.companyId, {
      prospectId: message.prospectId,
      messageId: message.id,
      type: "bounce_hard",
      payload: { smtpCode, response },
    });
    return { ok: true, message: updated };
  }

  const attempts = message.attempts + 1;
  if (attempts >= MAX_SEND_ATTEMPTS) {
    const [updated] = await db
      .update(outreachMessages)
      .set({ status: "failed", attempts, lastError: response, nextRetryAt: null, updatedAt: now })
      .where(and(eq(outreachMessages.id, id), eq(outreachMessages.status, "queued")))
      .returning();
    return updated ? { ok: true, message: updated } : { ok: false, reason: "invalid_transition" };
  }
  const [updated] = await db
    .update(outreachMessages)
    .set({
      attempts,
      lastError: response,
      nextRetryAt: new Date(now.getTime() + retryDelayMs(attempts)),
      updatedAt: now,
    })
    .where(and(eq(outreachMessages.id, id), eq(outreachMessages.status, "queued")))
    .returning();
  return updated ? { ok: true, message: updated } : { ok: false, reason: "invalid_transition" };
}

export interface OutreachSendCronHandle {
  stop(): void;
  runNow(): Promise<QueueDueMessagesResult>;
}

export function startOutreachSendCron(db: Db, opts: { intervalMs: number }): OutreachSendCronHandle {
  async function tick(): Promise<QueueDueMessagesResult> {
    return queueDueMessages(db);
  }
  const interval = setInterval(() => {
    void tick().catch((err) => {
      // queueDueMessages does not throw for per-message failures; a thrown
      // error here means the query itself failed. Let the next tick retry.
      logger.error({ err }, "outreach send-scheduler tick failed");
    });
  }, opts.intervalMs);
  if (typeof interval.unref === "function") interval.unref();
  logger.info({ intervalMs: opts.intervalMs }, "outreach send scheduler started");
  return { stop: () => clearInterval(interval), runNow: tick };
}
