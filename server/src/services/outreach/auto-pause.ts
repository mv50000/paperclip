// RK9-197: DB orchestration for the auto-pause rules. The rules themselves
// (rates, thresholds) are pure and unit-tested in `auto-pause-logic.ts`;
// this file only counts.
//
// Scope note: the issue text's spam-complaint rule also mentions a reply-body
// heuristic ("vastauksessa 'spam'/'älä lähetä'"). That can't be implemented
// here without touching the RK9-195 inbound pipeline (`inbound.ts`/
// `inbound-classify.ts`) — a `reply` event's payload is deliberately empty
// (PII minimization, see outreach-inbound.md), so no reply body text is ever
// persisted for this job to scan. RK9-197 is explicitly blocked from
// touching ENGINE/INBOUND, so this rule fires on the `complaint` event type
// only (already first-class in OUTREACH_EVENT_TYPES and already wired to
// suppress via `applyEventToProspect`) — a future inbound ticket can record
// `complaint` events itself once it adds the body heuristic; this job needs
// no change when it does.
import { and, between, eq, gte, inArray, isNotNull, max, notExists, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { outreachEvents, outreachMessages, outreachSenderPauses, outreachSequences } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { logActivity } from "../activity-log.js";
import {
  evaluateAutoPause,
  OUTREACH_AUTO_PAUSE_ROLLING_DAYS,
  OUTREACH_DELIVERY_ERROR_WINDOW_HOURS,
  type OutreachAutoPauseDecision,
  type OutreachAutoPauseWindowCounts,
} from "./auto-pause-logic.js";
import { MAX_PAUSE_BOUNCES, tallyHardBounces, type HardBounceTally } from "./bounces.js";
import { currentDnsblListing, type OutreachDnsblListing } from "./dnsbl.js";
import { getActivePause, pauseSender, type OutreachSenderPause } from "./sender-pauses.js";

/** RK9-1289: `actorId` of the system jobs that pause a sender identity on their own. */
export const OUTREACH_AUTO_PAUSE_ACTOR_ID = "outreach-auto-pause";
export const OUTREACH_DNSBL_CHECK_ACTOR_ID = "outreach-dnsbl-check";

/**
 * RK9-1289: an automatic pause writes an `outreach.sender.paused` activity
 * row, like the manual pause route does. A pause is GLOBAL (no company), and
 * `activity_log` needs one, so the row goes to every company whose sequences
 * use the identity. A failed write is logged and does not undo the pause.
 */
async function logAutomaticPause(db: Db, pause: OutreachSenderPause, actorId: string): Promise<void> {
  try {
    const rows = await db
      .selectDistinct({ companyId: outreachSequences.companyId })
      .from(outreachSequences)
      .where(eq(outreachSequences.senderIdentity, pause.senderIdentity));
    for (const { companyId } of rows) {
      await logActivity(db, {
        companyId,
        actorType: "system",
        actorId,
        action: "outreach.sender.paused",
        entityType: "outreach_sender_pause",
        entityId: pause.id,
        details: { senderIdentity: pause.senderIdentity, reason: pause.reason, detail: pause.detail, automatic: true },
      });
    }
  } catch (err) {
    logger.error({ err, senderIdentity: pause.senderIdentity }, "outreach auto-pause activity log write failed");
  }
}

async function distinctSenderIdentities(db: Db): Promise<string[]> {
  const rows = await db.selectDistinct({ senderIdentity: outreachSequences.senderIdentity }).from(outreachSequences);
  return rows.map((r) => r.senderIdentity);
}

async function countComplaints(
  db: Db,
  senderIdentity: string,
  since: Date,
  /** RK9-1116: only events RECORDED at or after this (see `lastResumedAutoPauseStartedAt`). */
  recordedSince: Date | null = null,
): Promise<number> {
  const rows = await db
    .select({ count: sql<number>`count(*)` })
    .from(outreachEvents)
    .innerJoin(outreachMessages, eq(outreachEvents.messageId, outreachMessages.id))
    .innerJoin(outreachSequences, eq(outreachMessages.sequenceId, outreachSequences.id))
    .where(
      and(
        eq(outreachSequences.senderIdentity, senderIdentity),
        eq(outreachEvents.type, "complaint"),
        gte(outreachEvents.occurredAt, since),
        recordedSince ? gte(outreachEvents.createdAt, recordedSince) : undefined,
      ),
    );
  return Number(rows[0]?.count ?? 0);
}

async function countSent(db: Db, senderIdentity: string, since: Date): Promise<number> {
  const rows = await db
    .select({ count: sql<number>`count(*)` })
    .from(outreachMessages)
    .innerJoin(outreachSequences, eq(outreachMessages.sequenceId, outreachSequences.id))
    .where(
      and(
        eq(outreachSequences.senderIdentity, senderIdentity),
        eq(outreachMessages.status, "sent"),
        gte(outreachMessages.sentAt, since),
      ),
    );
  return Number(rows[0]?.count ?? 0);
}

/**
 * RK9-1440: where the count of delivery errors in a row starts: the last message that
 * the relay took, or the last resume of a pause of any reason. The daemon goes on with
 * the batch it holds when a pause starts, so messages fail during the pause too.
 * Without the resume they would pause the identity again right after the repair.
 */
async function deliveryErrorRowStart(db: Db, senderIdentity: string, since: Date): Promise<Date> {
  const [sent] = await db
    .select({ at: max(outreachMessages.sentAt) })
    .from(outreachMessages)
    .innerJoin(outreachSequences, eq(outreachMessages.sequenceId, outreachSequences.id))
    .where(and(eq(outreachSequences.senderIdentity, senderIdentity), eq(outreachMessages.status, "sent")));
  const [pause] = await db
    .select({ at: max(outreachSenderPauses.resumedAt) })
    .from(outreachSenderPauses)
    .where(eq(outreachSenderPauses.senderIdentity, senderIdentity));
  return new Date(Math.max(since.getTime(), sent?.at?.getTime() ?? 0, pause?.at?.getTime() ?? 0));
}

/**
 * SMTP 4xx failures aren't recorded as events (see `markMessageFailed` in
 * scheduler.ts — a transient reject just bumps `attempts`/`lastError`, it's
 * not a status change), so this counts `outreach_messages` rows directly:
 * `attempts > 0` only happens via the 4xx retry path (a 5xx hard bounce
 * short-circuits straight to `failed` without touching `attempts`), and
 * `updatedAt` approximates "when the most recent attempt happened" — it's
 * bumped on every retry. This is an approximation, not an exact per-attempt
 * log; see docs/implementation-notes/outreach-metrics.md.
 *
 * RK9-1124: a message that took a 4xx and was then DELIVERED on a retry is a
 * send, not an error. `markMessageSent` leaves `attempts` as it was, so
 * without the status filter such a row was counted on both sides of the
 * rate: 10 messages that took one 4xx and all arrived on the retry read as
 * 10 errors of 20 attempts (50 %) and paused an identity whose every message
 * was delivered. Only rows still waiting for a retry (`queued`) or given up
 * (`failed`) count. A `rejected` row does not: `rejectQueuedMessage` bumps
 * `updatedAt` without a send attempt (the prospect replied or was suppressed
 * while the message waited), which would read as a fresh 4xx after a resume.
 *
 * This makes the number "share of messages not delivered after a 4xx", not a
 * per-transaction 4xx rate. The daemon hands mail to the local Postfix, so
 * the 4xx it sees is the relay's own (or a transport failure mapped to 421);
 * a remote server's greylisting is retried inside Postfix and never reaches
 * this counter.
 *
 * `recordedSince` is the resume acknowledgement (see
 * `lastResumedAutoPauseStartedAt`): a row whose last attempt was before the
 * resumed `delivery_error_rate` pause started is skipped until it is tried
 * again, which bumps `updatedAt` past the bound.
 *
 * RK9-1444: a row whose last attempt was DURING a pause that has ended, whatever its
 * reason, is skipped in the same way. The daemon goes on with the batch it holds when a
 * pause starts, and the person who resumes knows about the fault. A row from before a
 * pause for another reason still counts: that pause was not about it.
 */
async function countDeliveryErrors(
  db: Db,
  senderIdentity: string,
  since: Date,
  recordedSince: Date | null = null,
): Promise<number> {
  const triedDuringEndedPause = db
    .select({ id: outreachSenderPauses.id })
    .from(outreachSenderPauses)
    .where(
      and(
        eq(outreachSenderPauses.senderIdentity, senderIdentity),
        // No row is between a date and NULL, so a pause that still runs hides nothing.
        between(outreachMessages.updatedAt, outreachSenderPauses.pausedAt, outreachSenderPauses.resumedAt),
      ),
    );
  const rows = await db
    .select({ count: sql<number>`count(*)` })
    .from(outreachMessages)
    .innerJoin(outreachSequences, eq(outreachMessages.sequenceId, outreachSequences.id))
    .where(
      and(
        eq(outreachSequences.senderIdentity, senderIdentity),
        sql`${outreachMessages.attempts} > 0`,
        inArray(outreachMessages.status, ["queued", "failed"]),
        gte(outreachMessages.updatedAt, since),
        recordedSince ? gte(outreachMessages.updatedAt, recordedSince) : undefined,
        notExists(triedDuringEndedPause),
      ),
    );
  return Number(rows[0]?.count ?? 0);
}

/**
 * RK9-1116: `pausedAt` of the pause with this `reason` that a human most
 * recently resumed, or `null`. Resuming a pause acknowledges the events that
 * tripped it, so the matching event count skips events recorded before that
 * pause started. Without this the resume route did nothing for a rate pause:
 * the bounce that tripped it was still inside the rolling 7 days, and the
 * next 60 s tick paused the identity again (the 21.9.2026 pause could only
 * be resumed once its bounce had aged out).
 *
 * Deliberately narrow:
 *  - per reason: a resumed `hard_bounce_rate` pause acknowledges bounces, a
 *    resumed `spam_complaint` pause acknowledges complaints, nothing else.
 *    The other count was not in that pause's `detail`, so the operator has
 *    not seen it. A resumed `delivery_error_rate` pause acknowledges the
 *    4xx rows last tried before it started (RK9-1124). `manual` (the deploy
 *    cutover) acknowledges nothing here; the count of errors in a row starts
 *    again at any resume (`deliveryErrorRowStart`);
 *  - the bound is `pausedAt`, not `resumedAt`: an event recorded WHILE the
 *    identity was paused counts again after the resume (a bounce pauses
 *    only with a second one, RK9-1226 `OUTREACH_HARD_BOUNCE_MIN_COUNT`).
 *    A 4xx does not (`countDeliveryErrors`);
 *  - the comparison is on the event's `created_at` (DB clock, like
 *    `pausedAt`), not on `occurredAt`, which a board user can backdate;
 *  - the sent count keeps the full window, so one new bounce is still
 *    measured against a week of sends, and a synchronous 5xx (never a
 *    `sent` row) is not hidden behind a restarted denominator.
 *
 * Known residue: an event committed in the few milliseconds between this
 * tick's counts and its pause INSERT lies before `pausedAt` without being in
 * `detail`.
 */
export async function lastResumedAutoPauseStartedAt(
  db: Db,
  senderIdentity: string,
  reason: "hard_bounce_rate" | "spam_complaint" | "delivery_error_rate",
): Promise<Date | null> {
  const rows = await db
    .select({ pausedAt: sql<Date | string | null>`max(${outreachSenderPauses.pausedAt})` })
    .from(outreachSenderPauses)
    .where(
      and(
        eq(outreachSenderPauses.senderIdentity, senderIdentity),
        eq(outreachSenderPauses.reason, reason),
        isNotNull(outreachSenderPauses.resumedAt),
      ),
    );
  const value = rows[0]?.pausedAt;
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

async function windowCounts(
  db: Db,
  senderIdentity: string,
  now: Date,
): Promise<{ counts: OutreachAutoPauseWindowCounts; hardBounces: HardBounceTally }> {
  const rollingSince = new Date(now.getTime() - OUTREACH_AUTO_PAUSE_ROLLING_DAYS * 24 * 60 * 60 * 1000);
  const deliverySince = new Date(now.getTime() - OUTREACH_DELIVERY_ERROR_WINDOW_HOURS * 60 * 60 * 1000);
  const [bouncesAcknowledgedAt, complaintsAcknowledgedAt, deliveryErrorsAcknowledgedAt] = await Promise.all([
    lastResumedAutoPauseStartedAt(db, senderIdentity, "hard_bounce_rate"),
    lastResumedAutoPauseStartedAt(db, senderIdentity, "spam_complaint"),
    lastResumedAutoPauseStartedAt(db, senderIdentity, "delivery_error_rate"),
  ]);

  const rowStart = await deliveryErrorRowStart(db, senderIdentity, deliverySince);
  const [sentCount, hardBounces, complaintCount, deliverySentCount, deliveryErrorCount, deliveryErrorsInARow] = await Promise.all([
    countSent(db, senderIdentity, rollingSince),
    tallyHardBounces(db, senderIdentity, rollingSince, bouncesAcknowledgedAt),
    countComplaints(db, senderIdentity, rollingSince, complaintsAcknowledgedAt),
    countSent(db, senderIdentity, deliverySince),
    countDeliveryErrors(db, senderIdentity, deliverySince, deliveryErrorsAcknowledgedAt),
    countDeliveryErrors(db, senderIdentity, rowStart),
  ]);

  return {
    counts: {
      sentCount,
      hardBounceCount: hardBounces.countedIds.length,
      complaintCount,
      deliveryErrorCount,
      deliveryAttemptCount: deliverySentCount + deliveryErrorCount,
      deliveryErrorsInARow,
    },
    hardBounces,
  };
}

/**
 * RK9-1368: a bounce pause also records WHICH bounces tripped it, so the
 * alert and the digest can name them (`listPauseBounces`). Ids only: `detail`
 * is copied to the activity log of every company that uses the identity.
 */
async function evaluateIdentity(db: Db, senderIdentity: string, now: Date): Promise<OutreachAutoPauseDecision> {
  const { counts, hardBounces } = await windowCounts(db, senderIdentity, now);
  const decision = evaluateAutoPause(counts);
  if (decision.reason !== "hard_bounce_rate") return decision;
  return {
    ...decision,
    detail: {
      ...decision.detail,
      hardBounceEventIds: hardBounces.countedIds.slice(0, MAX_PAUSE_BOUNCES),
      answeredHardBounceCount: hardBounces.answeredCount,
    },
  };
}

export interface OutreachAutoPauseOutcome {
  senderIdentity: string;
  decision: OutreachAutoPauseDecision;
  /** `true` only when this tick is the one that actually created the pause row (not a re-check of an already-paused identity). */
  newlyPaused: boolean;
}

export interface RunOutreachAutoPauseOpts {
  /** Test seam; defaults to the last daily DNSBL check's trustworthy listing (`currentDnsblListing()`). */
  dnsblListing?: OutreachDnsblListing | null;
}

export async function runOutreachAutoPauseCheck(
  db: Db,
  now: Date = new Date(),
  opts: RunOutreachAutoPauseOpts = {},
): Promise<OutreachAutoPauseOutcome[]> {
  const identities = await distinctSenderIdentities(db);
  // RK9-1289: the daily DNSBL check pauses every identity once. This tick
  // pauses again any identity that is running while the listing stands: one
  // resumed from an earlier pause (bounce or DNSBL), or one added after the
  // check. Without it a listed IP sent for up to a day after a resume.
  const dnsblListing = opts.dnsblListing === undefined ? currentDnsblListing() : opts.dnsblListing;
  const outcomes: OutreachAutoPauseOutcome[] = [];

  for (const senderIdentity of identities) {
    // One identity's query/insert failure must never abort the whole tick —
    // a safety check whose reliability depends on every identity succeeding,
    // and on iteration order, could silently mask a real pause condition on
    // a later identity for as long as the failure persists.
    try {
      const activePause = await getActivePause(db, senderIdentity);
      if (activePause) {
        outcomes.push({
          senderIdentity,
          decision: { shouldPause: true, reason: activePause.reason as OutreachAutoPauseDecision["reason"], detail: {} },
          newlyPaused: false,
        });
        continue;
      }

      const decision: OutreachAutoPauseDecision = dnsblListing
        ? { shouldPause: true, reason: "dnsbl_listed", detail: dnsblPauseDetail(dnsblListing) }
        : await evaluateIdentity(db, senderIdentity, now);
      let newlyPaused = false;
      if (decision.shouldPause && decision.reason) {
        const result = await pauseSender(db, { senderIdentity, reason: decision.reason, detail: decision.detail });
        newlyPaused = result.created;
        if (result.created) {
          logger.warn(
            { senderIdentity, reason: decision.reason, detail: decision.detail },
            "outreach auto-pause triggered",
          );
          await logAutomaticPause(db, result.pause, OUTREACH_AUTO_PAUSE_ACTOR_ID);
        }
      }
      outcomes.push({ senderIdentity, decision, newlyPaused });
    } catch (err) {
      logger.error({ err, senderIdentity }, "outreach auto-pause check failed for one sender identity");
    }
  }
  return outcomes;
}

function dnsblPauseDetail(listing: OutreachDnsblListing): Record<string, unknown> {
  return { productionIp: listing.productionIp, listedOn: listing.listedOn };
}

/**
 * RK9-1226: a DNSBL listing of the sending IP pauses every sender identity at
 * once. All identities leave through the same rk9-prod IP, so a listing is a
 * reputation problem for each of them; the rate rules above cannot see it.
 * Called by the daily DNSBL check (`dnsbl.ts`, `onListed`), only for lists
 * whose canary self-tests passed. Idempotent like `pauseSender`: an identity
 * that is already paused keeps its original pause. Resume stays a human
 * action, and the resume route refuses while the listing stands; an identity
 * resumed anyway is paused again by the next 60 s tick (RK9-1289).
 * One identity's failure does not stop the others.
 */
export async function pauseAllSendersForDnsblListing(
  db: Db,
  listing: OutreachDnsblListing,
): Promise<Array<{ senderIdentity: string; newlyPaused: boolean }>> {
  const identities = await distinctSenderIdentities(db);
  const detail = dnsblPauseDetail(listing);
  const outcomes: Array<{ senderIdentity: string; newlyPaused: boolean }> = [];
  for (const senderIdentity of identities) {
    try {
      const result = await pauseSender(db, { senderIdentity, reason: "dnsbl_listed", detail });
      if (result.created) {
        logger.warn({ senderIdentity, detail }, "outreach sender paused: sending IP is listed on a DNSBL");
        await logAutomaticPause(db, result.pause, OUTREACH_DNSBL_CHECK_ACTOR_ID);
      }
      outcomes.push({ senderIdentity, newlyPaused: result.created });
    } catch (err) {
      logger.error({ err, senderIdentity }, "outreach DNSBL pause failed for one sender identity");
    }
  }
  return outcomes;
}

export interface OutreachAutoPauseCronHandle {
  stop(): void;
  runNow(): Promise<OutreachAutoPauseOutcome[]>;
}

export function startOutreachAutoPauseCron(db: Db, opts: { intervalMs: number }): OutreachAutoPauseCronHandle {
  async function tick(): Promise<OutreachAutoPauseOutcome[]> {
    return runOutreachAutoPauseCheck(db);
  }
  const interval = setInterval(() => {
    void tick().catch((err) => logger.error({ err }, "outreach auto-pause tick failed"));
  }, opts.intervalMs);
  if (typeof interval.unref === "function") interval.unref();
  logger.info({ intervalMs: opts.intervalMs }, "outreach auto-pause checker started");
  return { stop: () => clearInterval(interval), runNow: tick };
}
