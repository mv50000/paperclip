// RK9-194: the send scheduler and machine-API glue. DB/IO only — the actual
// decisions (window, cap, ramp, retry, SMTP classification) live in
// `scheduler-logic.ts` and are unit-tested there without a database.

import { and, asc, eq, gt, gte, inArray, isNull, lt, lte, notInArray, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { outreachMessages, outreachProspects, outreachSequences } from "@paperclipai/db";
import { isValidTimeZone, type OutreachProspectStatus } from "@paperclipai/shared";
import { logger } from "../../middleware/logger.js";
import { isProspectContactable, normalizeEmail } from "./logic.js";
import { getProspect } from "./prospects.js";
import { findOutreachSuppressed } from "./suppressions.js";
import { recordEvent } from "./events.js";
import { isSenderPaused, listActivePauses } from "./sender-pauses.js";
import { listReplyQueue } from "./reply-send.js";
import { logActivity } from "../activity-log.js";
import {
  correctSharedIssue,
  errorFields,
  inReportTransaction,
  plausibleSentAt,
  reportUnconfirmedSend,
  type SendClearance,
} from "./send-report.js";
import { verifyApprovedContent } from "./approved-content.js";
import { bouncedAddress } from "./bounced-address.js";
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
  isCountedAttempt,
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
/**
 * RK9-1444: the send window, or null when its stored time zone is invalid. `Intl` throws
 * on such a zone, and one sequence would then stop the queue of every company.
 */
function validSendWindowOf(seq: SequenceRow): OutreachSendWindow | null {
  const window = sendWindowOf(seq);
  if (isValidTimeZone(window.tz)) return window;
  logger.error(
    { sequenceId: seq.id, companyId: seq.companyId },
    "outreach queue: the time zone of the send window is invalid, so this sequence sends nothing",
  );
  return null;
}
function remainingCapacityOf(seq: SequenceRow, now: Date, used: number): number {
  return remainingDailyCapacity(
    { dailyCap: seq.dailyCap, rampSchedule: rampScheduleOf(seq), activatedAt: seq.activatedAt },
    now,
    used,
  );
}

/**
 * How much of the daily cap the sender identity has used: the mails that left in
 * `range`, and the queued ones that `reserved` selects (none without it).
 */
export async function countUsedCapacity(
  db: Db,
  senderIdentity: string,
  range: { start: Date; end: Date },
  reserved?: SQL,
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
            // RK9-1434: an `unknown` mail has probably left, so it uses the cap too.
            inArray(outreachMessages.status, ["sent", "unknown"]),
            gte(outreachMessages.sentAt, range.start),
            lt(outreachMessages.sentAt, range.end),
          ),
          reserved && and(eq(outreachMessages.status, "queued"), reserved),
        ),
      ),
    );
  return Number(rows[0]?.count ?? 0);
}

/**
 * RK9-1444: how much of the cap that is left after `sent` the queue still needs today. A
 * message can wait there since an earlier day (a pause, a retry), so a new one must not
 * take its place.
 *
 * A sequence needs only what can still leave today under its own window and cap. Otherwise
 * a sequence that is stopped (cap 0) or closed today would keep the other sequences of the
 * identity from sending, for good.
 */
async function countReservedCapacity(db: Db, senderIdentity: string, now: Date, sent: number): Promise<number> {
  const isHeld = gt(outreachMessages.nextRetryAt, now);
  const rows = await db
    .select({
      sequence: outreachSequences,
      // With the daemon, or between two tries: a place in any case, as in `findSendableMessages`.
      held: sql<number>`count(*) filter (where ${isHeld})`,
      queued: sql<number>`count(*)`,
    })
    .from(outreachMessages)
    .innerJoin(outreachSequences, eq(outreachMessages.sequenceId, outreachSequences.id))
    .where(and(eq(outreachSequences.senderIdentity, senderIdentity), eq(outreachMessages.status, "queued")))
    .groupBy(outreachSequences.id);
  const held = rows.reduce((sum, row) => sum + Number(row.held), 0);
  let reserved = held;
  for (const row of rows) {
    const window = validSendWindowOf(row.sequence);
    const opensToday = !!window && isWithinSendWindow({ ...window, startHour: 0 }, now);
    if (!opensToday) continue;
    const due = Number(row.queued) - Number(row.held);
    reserved += Math.min(due, remainingCapacityOf(row.sequence, now, sent + held));
  }
  return reserved;
}

/** `rejected_by` of a message that left the queue without a human decision. */
const SCHEDULER_ACTOR = "system:scheduler";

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
  /** RK9-1437: a condition that must still hold, for example that no other poll has taken the message. */
  condition?: SQL,
): Promise<boolean> {
  const now = new Date();
  const updated = await db
    .update(outreachMessages)
    .set({
      status: "rejected",
      rejectedBy: SCHEDULER_ACTOR,
      rejectedAt: now,
      rejectReason: reason,
      updatedAt: now,
    })
    .where(and(eq(outreachMessages.id, id), eq(outreachMessages.status, fromStatus), condition))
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
  // RK9-197: auto-pause gate. Fetched once per tick rather than per sequence
  // — a handful of active sequences, one extra query either way, but this
  // keeps the common (nothing paused) case to a single round trip.
  const pausedIdentities = new Set((await listActivePauses(db)).map((p) => p.senderIdentity));
  // RK9-434: recipient-domain verdicts, cached per domain for this tick only
  // (a transient DNS failure must be retried next tick, not remembered).
  const domainVerdicts = new Map<string, RecipientDomainVerdict>();

  for (const seq of sequences) {
    if (pausedIdentities.has(seq.senderIdentity)) continue;
    const window = validSendWindowOf(seq);
    if (!window || !isWithinSendWindow(window, now)) continue;

    const sent = await countUsedCapacity(db, seq.senderIdentity, zonedDayRange(window.tz, now));
    const reserved = await countReservedCapacity(db, seq.senderIdentity, now, sent);
    const remaining = remainingCapacityOf(seq, now, sent + reserved);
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
      if (updated) queued += 1;
    }
  }
  return { queued, rejected };
}

export interface SendQueueItem {
  id: string;
  /** RK9-1434: which try this is, from 1. The daemon sends it back with a failure. */
  attempt: number;
  envelopeFrom: string;
  envelopeTo: string;
  raw: string;
}

async function selectDueMessages(db: Db, sequenceId: string, isDue: SQL | undefined, limit: number) {
  return db
    .select({
      message: outreachMessages,
      prospectEmail: outreachProspects.email,
      prospectStatus: outreachProspects.status,
    })
    .from(outreachMessages)
    .innerJoin(outreachProspects, eq(outreachMessages.prospectId, outreachProspects.id))
    .where(and(isDue, eq(outreachMessages.sequenceId, sequenceId)))
    // One tick gives all its messages the same time.
    .orderBy(asc(outreachMessages.queuedAt), asc(outreachMessages.id))
    .limit(limit);
}
type DueMessage = Awaited<ReturnType<typeof selectDueMessages>>[number];

/**
 * RK9-1444: the due messages that may leave now, oldest first. A message can wait in the
 * queue past its day or its send window, because of a pause or a retry. So the window and
 * the cap hold here too, with the same rules as in `runQueueDueMessages`.
 *
 * A message that the daemon holds, or that waits for a retry, has a `nextRetryAt` in the
 * future. It keeps its place in the cap. One snapshot for all reads: two polls at the same
 * time then want the same messages, and the reservation gives each to one of them. Without
 * that, the second poll would take the next ones, over the cap.
 */
async function findSendableMessages(
  db: Db,
  opts: { now: Date; isDue: SQL | undefined; pausedIdentities: string[]; limit: number },
) {
  const { now, isDue, pausedIdentities, limit } = opts;
  return db.transaction(
    async (tx) => {
      const sequences = await tx
        .select()
        .from(outreachSequences)
        .where(
          and(
            inArray(
              outreachSequences.id,
              tx.select({ id: outreachMessages.sequenceId }).from(outreachMessages).where(isDue),
            ),
            pausedIdentities.length > 0 ? notInArray(outreachSequences.senderIdentity, pausedIdentities) : undefined,
          ),
        );
      const candidates: Array<DueMessage & { senderIdentity: string; remaining: number }> = [];
      for (const seq of sequences) {
        const window = validSendWindowOf(seq);
        if (!window || !isWithinSendWindow(window, now)) continue;
        const used = await countUsedCapacity(
          tx as unknown as Db,
          seq.senderIdentity,
          zonedDayRange(window.tz, now),
          gt(outreachMessages.nextRetryAt, now),
        );
        const remaining = remainingCapacityOf(seq, now, used);
        if (remaining <= 0) continue;
        const rows = await selectDueMessages(tx as unknown as Db, seq.id, isDue, Math.min(remaining, limit));
        candidates.push(...rows.map((row) => ({ ...row, senderIdentity: seq.senderIdentity, remaining })));
      }
      const queuedAt = ({ message }: DueMessage) => message.queuedAt?.getTime() ?? Number.MAX_SAFE_INTEGER;
      candidates.sort((a, b) => queuedAt(a) - queuedAt(b) || (a.message.id < b.message.id ? -1 : 1));
      // Sequences can share a sender identity, and then they share the cap.
      const taken = new Map<string, number>();
      return candidates
        .filter(({ senderIdentity, remaining }) => {
          const count = taken.get(senderIdentity) ?? 0;
          if (count >= remaining) return false;
          taken.set(senderIdentity, count + 1);
          return true;
        })
        .slice(0, limit);
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

/**
 * What the rk9-prod sender daemon fetches to actually dial Postfix. Composes
 * the full raw RFC 5322 message here (the daemon has no DB access), and does
 * the suppression/contactability re-check of the whole batch. The daemon pauses
 * between the messages of a batch, so the last gate before one message leaves
 * the building is `clearMessage` (RK9-1437). A daemon older than that has only this one.
 *
 * RK9-1399: not a plain read. Each returned item is reserved for
 * `handoutLeaseMs`, so a later poll does not get it again before that.
 */
export async function listSendQueue(
  db: Db,
  opts: { limit?: number; unsubscribeBaseUrl: string; privacyUrl?: string; /** For tests. */ now?: Date },
): Promise<SendQueueItem[]> {
  const now = opts.now ?? new Date();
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
  const rows = await findSendableMessages(db, { now, isDue, pausedIdentities, limit: limit - items.length });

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
      try {
        // RK9-1437: together, so that no message is rejected without a trace.
        await inReportTransaction(db, async (tx, publications) => {
          if (!(await rejectQueuedMessage(tx, row.message.id, "queued", "approved_content_changed", isDue))) return;
          await logActivity(
            tx,
            {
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
            },
            publications,
          );
        });
      } catch (err) {
        // The next poll tries again. One message must not stop the others.
        logger.error({ ...errorFields(err), messageId: row.message.id }, "outreach send-queue: could not reject the changed message");
      }
      continue;
    }
    // --- /RK9 Custom ---
    const suppressed =
      !!row.prospectEmail && (await findOutreachSuppressed(db, [row.prospectEmail])).size > 0;
    if (!row.prospectEmail || !isProspectContactable(row.prospectStatus as OutreachProspectStatus) || suppressed) {
      await rejectQueuedMessage(db, row.message.id, "queued", undefined, isDue);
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
      // RK9-1444: the address is for an opt-out that comes after somebody has edited the prospect.
      .set({ ...patch, recipientEmail: row.prospectEmail, nextRetryAt: leaseUntil })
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
      attempt: row.message.attempts + 1,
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

/**
 * RK9-1437: the daemon asks this right before it hands one message over. A
 * refusal, a bounce, an answer or a pause after the fetch stops the mail here.
 * Null: no cold message has this id.
 *
 * `envelopeTo` is the recipient of the copy that the daemon holds. When somebody
 * has edited the address since, the copy is old, and the next handout decides again.
 *
 * RK9-1444: the end of a batch can come after the end of the send window. Those mails
 * wait for the next opening.
 */
export async function clearMessage(
  db: Db,
  id: string,
  envelopeTo: string,
  now: Date = new Date(),
): Promise<SendClearance | null> {
  const [row] = await db
    .select({
      status: outreachMessages.status,
      prospectEmail: outreachProspects.email,
      prospectStatus: outreachProspects.status,
      sequence: outreachSequences,
    })
    .from(outreachMessages)
    .innerJoin(outreachProspects, eq(outreachMessages.prospectId, outreachProspects.id))
    .leftJoin(outreachSequences, eq(outreachMessages.sequenceId, outreachSequences.id))
    .where(eq(outreachMessages.id, id));
  if (!row) return null;
  if (row.status !== "queued" || !row.sequence) return { send: false, reason: "not_queued" };
  if (await isSenderPaused(db, row.sequence.senderIdentity)) return { send: false, reason: "sender_paused" };
  if (!row.prospectEmail || normalizeEmail(row.prospectEmail) !== normalizeEmail(envelopeTo)) {
    return { send: false, reason: "recipient_changed" };
  }
  const suppressed = (await findOutreachSuppressed(db, [envelopeTo])).size > 0;
  if (suppressed || !isProspectContactable(row.prospectStatus as OutreachProspectStatus)) {
    await rejectQueuedMessage(db, id, "queued");
    return { send: false, reason: "not_contactable" };
  }
  const window = validSendWindowOf(row.sequence);
  if (!window || !isWithinSendWindow(window, now)) return { send: false, reason: "outside_window" };
  return { send: true };
}

export type ReportSendResult =
  | { ok: true; message: typeof outreachMessages.$inferSelect }
  | { ok: false; reason: "not_found" | "invalid_transition" };

/** `no key update`, because other rows (events) reference the message while this runs. */
async function lockMessage(tx: Db, id: string) {
  const [message] = await tx.select().from(outreachMessages).where(eq(outreachMessages.id, id)).for("no key update");
  return message ?? null;
}

/**
 * The queue rejected a message that the daemon had fetched. When the reports do
 * not get through, the lease ends, and a prospect who is no longer contactable
 * makes `listSendQueue` reject the message. `messageId` is set at the first
 * handout, so without it the daemon never had the mail.
 */
function rejectedAfterHandout(message: typeof outreachMessages.$inferSelect): boolean {
  return message.status === "rejected" && message.rejectedBy === SCHEDULER_ACTOR && message.messageId !== null;
}

/** RK9-1434: a report that the mail left is true whatever the queue did in the meantime. */
function mayHaveLeft(message: typeof outreachMessages.$inferSelect): boolean {
  return message.status === "queued" || message.status === "unknown" || rejectedAfterHandout(message);
}

/** `reportedAt`: when the mail server took the mail. The report itself can come much later. */
export async function markMessageSent(db: Db, id: string, reportedAt?: Date): Promise<ReportSendResult> {
  return inReportTransaction(db, async (tx, publications) => {
    const message = await lockMessage(tx, id);
    if (!message) return { ok: false, reason: "not_found" };
    if (!mayHaveLeft(message)) return { ok: false, reason: "invalid_transition" };
    if (message.status === "rejected") {
      logger.warn({ messageId: id, rejectReason: message.rejectReason }, "outreach report: a rejected message had left");
    }
    const now = new Date();
    const sentAt = plausibleSentAt(reportedAt, message.queuedAt ?? message.createdAt, now);
    const [updated] = await tx
      .update(outreachMessages)
      // `updatedAt` is the time of this change: the cutover export selects its rows by it.
      .set({ status: "sent", sentAt, lastError: null, nextRetryAt: null, updatedAt: now })
      .where(eq(outreachMessages.id, id))
      .returning();
    if (message.status === "unknown") {
      await correctSharedIssue(tx, publications, { companyId: message.companyId, messageId: id });
    }
    return { ok: true, message: updated };
  });
}

/**
 * RK9-1434: the connection broke after the whole mail was handed over. The
 * message leaves the queue for good, and a human finds out whether it left.
 */
export async function markMessageUnconfirmed(db: Db, id: string, reportedAt?: Date): Promise<ReportSendResult> {
  return inReportTransaction(db, async (tx, publications) => {
    const message = await lockMessage(tx, id);
    if (!message) return { ok: false, reason: "not_found" };
    if (!mayHaveLeft(message) || message.status === "unknown") return { ok: false, reason: "invalid_transition" };
    const now = new Date();
    const sentAt = plausibleSentAt(reportedAt, message.queuedAt ?? message.createdAt, now);
    const [updated] = await tx
      .update(outreachMessages)
      .set({
        status: "unknown",
        sentAt,
        lastError: "the connection broke before the mail server answered",
        nextRetryAt: null,
        updatedAt: now,
      })
      .where(eq(outreachMessages.id, id))
      .returning();
    await reportUnconfirmedSend(tx, publications, {
      companyId: message.companyId,
      messageId: id,
      rfc822Id: message.messageId,
      handedOverAt: sentAt,
    });
    return { ok: true, message: updated };
  });
}

/**
 * SMTP 4xx → bump `attempts`/`nextRetryAt` and stay `queued` (a transient
 * failure is not a status change); after `MAX_SEND_ATTEMPTS` it gives up
 * (`failed`, no auto-suppression). SMTP 5xx → `failed` + a `bounce_hard`
 * event, which suppresses the prospect globally (see `logic.ts`). RK9-1437: a
 * 5xx counts also when the queue has rejected the message in the meantime, because
 * the address is dead all the same. The state then becomes `failed`, so the same
 * report cannot count twice.
 *
 * `attempt` is the number that the queue gave to this try. The daemon repeats a
 * report until it gets an answer, so the same try can be reported many times.
 * `envelopeTo`: see `bouncedAddress`.
 */
export async function markMessageFailed(
  db: Db,
  id: string,
  smtpCode: number,
  response: string,
  attempt?: number,
  envelopeTo?: string,
): Promise<ReportSendResult> {
  return inReportTransaction(db, async (tx) => {
    const message = await lockMessage(tx, id);
    if (!message) return { ok: false, reason: "not_found" };
    const isHardBounce = classifySmtpCode(smtpCode) === "bounce_hard";
    const isQueued = message.status === "queued";
    if (!isQueued && !(isHardBounce && rejectedAfterHandout(message))) return { ok: false, reason: "invalid_transition" };
    const address = isHardBounce ? await bouncedAddress(tx, message, envelopeTo) : null;
    if (isHardBounce && !address) {
      logger.warn({ messageId: id, smtpCode }, "outreach report: a bounce of a message whose recipient may have changed");
      if (!isQueued) return { ok: false, reason: "invalid_transition" };
    }
    const now = new Date();

    if (isHardBounce) {
      const [updated] = await tx
        .update(outreachMessages)
        .set({ status: "failed", lastError: response, updatedAt: now })
        .where(eq(outreachMessages.id, id))
        .returning();
      if (!address) return { ok: true, message: updated };
      const event = await recordEvent(
        tx,
        message.companyId,
        { prospectId: message.prospectId, messageId: message.id, type: "bounce_hard", payload: { smtpCode, response } },
        { address },
      );
      // Without the event the address is not on the suppression list, so the message must not look finished.
      if (!event.ok) throw new Error(`outreach report: the hard bounce was not recorded (${event.reason})`);
      return { ok: true, message: updated };
    }

    if (isCountedAttempt(attempt, message.attempts)) return { ok: true, message };
    const attempts = message.attempts + 1;
    const givesUp = attempts >= MAX_SEND_ATTEMPTS;
    const [updated] = await tx
      .update(outreachMessages)
      .set({
        status: givesUp ? "failed" : "queued",
        attempts,
        lastError: response,
        nextRetryAt: givesUp ? null : new Date(now.getTime() + retryDelayMs(attempts)),
        updatedAt: now,
      })
      .where(eq(outreachMessages.id, id))
      .returning();
    return { ok: true, message: updated };
  });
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
