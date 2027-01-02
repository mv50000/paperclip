// RK9-197: Prometheus text-exposition-format metrics for the outreach
// pipeline, plus the daily-digest data the host cron script formats and
// sends via `rk9_telegram_send` (see docs/implementation-notes/outreach-metrics.md
// for why this repo doesn't call Telegram directly).
//
// No `prom-client` dependency (CONSTITUTION.md blocks a `pnpm-lock.yaml`
// change on a feature branch — same reasoning `outreach-sender.md` gives for
// hand-rolling the SMTP client instead of pulling in nodemailer) — the text
// format is a handful of lines, so it's built by hand below.
import { and, eq, gte, inArray, isNotNull, isNull, lt, max, min, notInArray, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { activityLog, issues, rk9EmailMessages, outreachEvents, outreachMessages, outreachProspects, outreachSenderPauses, outreachSequences } from "@paperclipai/db";
import { isValidTimeZone } from "@paperclipai/shared";
import { AUTO_REPLY_TEMPLATE_PREFIX } from "../email/auto-reply.js";
import { visibleIssueCondition } from "../issue-visibility.js";
import { countUsedCapacity } from "./scheduler.js";
import {
  effectiveDailyCap,
  latestSendPeriod,
  remainingDailyCapacity,
  zonedDayRange,
  type OutreachRampStep,
  type OutreachSendWindow,
} from "./scheduler-logic.js";
import { logger } from "../../middleware/logger.js";
import { listPauseBounces, type PauseBounce } from "./bounces.js";
import { OPT_OUT_REVIEW_ORIGIN_KIND } from "./opt-out-review.js";
import { UNCONFIRMED_SEND_ORIGIN_KIND, UNDELIVERED_REPLY_ORIGIN_KIND } from "./send-report.js";
import { countQueuedReplies, oldestQueuedReplyAt } from "./reply-send.js";
import { listActivePauses, type OutreachSenderPause } from "./sender-pauses.js";
import { getOutreachDnsblState, isDnsblListTrustworthy, type OutreachDnsblState } from "./dnsbl.js";

// --- Prometheus /metrics -----------------------------------------------------

interface SentByCompanySender {
  companyId: string;
  senderIdentity: string | null;
  count: number;
}

interface BounceByType {
  type: string;
  count: number;
}

interface SenderPausedGauge {
  senderIdentity: string;
  paused: 0 | 1;
}

interface ApprovedWithoutSequenceByCompany {
  companyId: string;
  count: number;
}

export interface OutreachPrometheusMetrics {
  sent: SentByCompanySender[];
  bounce: BounceByType[];
  replyTotal: number;
  unsubscribeTotal: number;
  queueDepth: number;
  /** RK9-1437: see `oldestQueueAgeSeconds`. */
  queueOldestAgeSeconds: number;
  senderPaused: SenderPausedGauge[];
  /** RK9-1368: the bounces behind each active `hard_bounce_rate` pause, for the pause alert's text. */
  pauseBounces: PauseBounce[];
  // RK9-224: an `approved` message the scheduler can never reach — it only
  // promotes messages via an active sequence's join (server/src/services/outreach/scheduler.ts).
  // Should stay at 0 now that drafting always resolves a sequence; a nonzero
  // value here means something bypassed that (a direct `POST .../messages` call).
  approvedWithoutSequence: ApprovedWithoutSequenceByCompany[];
  // RK9-234: inbound mail we stored but could not route — the body is safe in
  // `rk9_email_messages`, but no issue was opened and nobody owns it. Nonzero means
  // an outreach domain is missing an `email_routes` row. Kept visible here
  // because a prospect's reply going unanswered is the most expensive silence
  // in the pipeline.
  inboundUnrouted: number;
  // RK9-235: replies that could not be threaded back to a message we sent, so
  // they were dropped. Counted from `activity_log`, not a module-level counter
  // — an in-memory tally resets on restart and reports a confident zero.
  // Unknown whether this happens at all; that is what the measurement is for.
  replyUnmatched: number;
}

/**
 * RK9-1368: extra text for the pause alert. It must never take the scrape or
 * the digest down with it: `outreach_sender_paused` is what raises the alert.
 */
async function pauseBouncesOrEmpty(db: Db, pauses: OutreachSenderPause[]): Promise<PauseBounce[]> {
  try {
    return await listPauseBounces(db, pauses);
  } catch (err) {
    logger.warn({ err }, "outreach metrics: could not read the bounces behind a sender pause");
    return [];
  }
}

async function countEventsByType(db: Db, types: string[]) {
  return db
    .select({ type: outreachEvents.type, count: sql<number>`count(*)` })
    .from(outreachEvents)
    .where(inArray(outreachEvents.type, types))
    .groupBy(outreachEvents.type);
}

/**
 * RK9-1437: how long the oldest mail has waited in the queue, 0 when none does.
 * The daemon stops all sending while the server does not take a report, and only
 * this shows it: the daemon has no other way to tell. Paused senders wait on purpose.
 *
 * RK9-1444: so do messages outside the send window and over the daily cap. A cold
 * message counts only the time when it could leave (`sendableWait`).
 */
async function oldestQueueAgeSeconds(db: Db, pausedIdentities: string[], now: Date): Promise<number> {
  const waiting = await db
    .select({ sequence: outreachSequences, queuedAt: min(outreachMessages.queuedAt) })
    .from(outreachMessages)
    .innerJoin(outreachSequences, eq(outreachMessages.sequenceId, outreachSequences.id))
    .where(
      and(
        eq(outreachMessages.status, "queued"),
        pausedIdentities.length > 0 ? notInArray(outreachSequences.senderIdentity, pausedIdentities) : undefined,
      ),
    )
    .groupBy(outreachSequences.id);
  const ages = await Promise.all(waiting.map((row) => sendableWait(db, row, now)));
  const reply = await oldestQueuedReplyAt(db, pausedIdentities);
  if (reply) ages.push(now.getTime() - reply.getTime());
  return Math.max(0, Math.round(Math.max(0, ...ages) / 1000));
}

/** More openings than this cannot matter: the warning comes after three hours. */
const MAX_OPENINGS = 7;

/**
 * The time in the latest openings of the send window since the message was queued and
 * since the last resume. An opening counts only when the identity had some of that day's
 * cap left at its end.
 */
async function sendableWait(
  db: Db,
  { sequence, queuedAt }: { sequence: typeof outreachSequences.$inferSelect; queuedAt: Date | null },
  now: Date,
): Promise<number> {
  if (!queuedAt) return 0;
  const window = sequence.sendWindow as OutreachSendWindow;
  // The queue never gives these out, and somebody must correct the sequence.
  if (!isValidTimeZone(window.tz)) return now.getTime() - queuedAt.getTime();
  const [pause] = await db
    .select({ resumedAt: max(outreachSenderPauses.resumedAt) })
    .from(outreachSenderPauses)
    .where(eq(outreachSenderPauses.senderIdentity, sequence.senderIdentity));
  const since = Math.max(queuedAt.getTime(), pause?.resumedAt?.getTime() ?? 0);
  const capacity = { ...sequence, rampSchedule: sequence.rampSchedule as OutreachRampStep[] };
  let waited = 0;
  let before = now;
  for (let i = 0; i < MAX_OPENINGS; i += 1) {
    const opening = latestSendPeriod(window, before);
    if (!opening || opening.end.getTime() <= since) break;
    // The last moment of this opening when a message could leave.
    const until = new Date(Math.min(before.getTime(), opening.end.getTime() - 1));
    const sent = await countUsedCapacity(db, sequence.senderIdentity, zonedDayRange(window.tz, until));
    if (remainingDailyCapacity(capacity, until, sent) > 0) {
      waited += Math.max(0, until.getTime() - Math.max(since, opening.start.getTime()));
    }
    before = new Date(opening.start.getTime() - 1);
  }
  return waited;
}

export async function collectOutreachPrometheusMetrics(db: Db): Promise<OutreachPrometheusMetrics> {
  const [
    sentRows,
    bounceRows,
    replyRows,
    unsubscribeRows,
    queueDepthRows,
    queuedReplies,
    activePauses,
    identityRows,
    approvedWithoutSequenceRows,
    inboundUnroutedRows,
    replyUnmatchedRows,
  ] = await Promise.all([
      db
        .select({
          companyId: outreachMessages.companyId,
          senderIdentity: outreachSequences.senderIdentity,
          count: sql<number>`count(*)`,
        })
        .from(outreachMessages)
        .leftJoin(outreachSequences, eq(outreachMessages.sequenceId, outreachSequences.id))
        .where(eq(outreachMessages.status, "sent"))
        .groupBy(outreachMessages.companyId, outreachSequences.senderIdentity),
      countEventsByType(db, ["bounce_hard", "bounce_soft"]),
      db.select({ count: sql<number>`count(*)` }).from(outreachEvents).where(eq(outreachEvents.type, "reply")),
      db
        .select({ count: sql<number>`count(*)` })
        .from(outreachEvents)
        .where(eq(outreachEvents.type, "unsubscribe")),
      db.select({ count: sql<number>`count(*)` }).from(outreachMessages).where(eq(outreachMessages.status, "queued")),
      countQueuedReplies(db),
      listActivePauses(db),
      db.selectDistinct({ senderIdentity: outreachSequences.senderIdentity }).from(outreachSequences),
      db
        .select({ companyId: outreachMessages.companyId, count: sql<number>`count(*)` })
        .from(outreachMessages)
        .leftJoin(outreachSequences, eq(outreachMessages.sequenceId, outreachSequences.id))
        .where(and(eq(outreachMessages.status, "approved"), orphanedSequenceCondition()))
        .groupBy(outreachMessages.companyId),
      db
        .select({ count: sql<number>`count(*)` })
        .from(rk9EmailMessages)
        .where(
          and(
            eq(rk9EmailMessages.direction, "inbound"),
            isNull(rk9EmailMessages.routeKey),
            isNull(rk9EmailMessages.issueId),
          ),
        ),
      db
        .select({ count: sql<number>`count(*)` })
        .from(activityLog)
        .where(eq(activityLog.action, "outreach.reply_unmatched")),
    ]);

  const pausedIdentities = new Set(activePauses.map((p) => p.senderIdentity));
  const pauseBounces = await pauseBouncesOrEmpty(db, activePauses);

  const queueOldestAgeSeconds = await oldestQueueAgeSeconds(db, [...pausedIdentities], new Date());

  return {
    sent: sentRows.map((r) => ({ companyId: r.companyId, senderIdentity: r.senderIdentity, count: Number(r.count) })),
    bounce: bounceRows.map((r) => ({ type: r.type, count: Number(r.count) })),
    replyTotal: Number(replyRows[0]?.count ?? 0),
    unsubscribeTotal: Number(unsubscribeRows[0]?.count ?? 0),
    queueDepth: Number(queueDepthRows[0]?.count ?? 0) + queuedReplies,
    queueOldestAgeSeconds,
    senderPaused: identityRows.map((r) => ({
      senderIdentity: r.senderIdentity,
      paused: pausedIdentities.has(r.senderIdentity) ? 1 : 0,
    })),
    pauseBounces,
    approvedWithoutSequence: approvedWithoutSequenceRows.map((r) => ({ companyId: r.companyId, count: Number(r.count) })),
    inboundUnrouted: Number(inboundUnroutedRows[0]?.count ?? 0),
    replyUnmatched: Number(replyUnmatchedRows[0]?.count ?? 0),
  };
}

function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function metricLine(name: string, labels: Record<string, string>, value: number): string {
  const labelStr = Object.entries(labels)
    .map(([k, v]) => `${k}="${escapeLabelValue(v)}"`)
    .join(",");
  return `${name}{${labelStr}} ${value}`;
}

export function renderOutreachPrometheusText(metrics: OutreachPrometheusMetrics): string {
  const dnsbl = getOutreachDnsblState();
  const lines: string[] = [];

  lines.push("# HELP outreach_sent_total Outreach messages sent, by company and sender identity.");
  lines.push("# TYPE outreach_sent_total counter");
  for (const r of metrics.sent) {
    lines.push(metricLine("outreach_sent_total", { company: r.companyId, sender: r.senderIdentity ?? "unknown" }, r.count));
  }

  lines.push("# HELP outreach_bounce_total Outreach bounce events, by type (bounce_hard, bounce_soft).");
  lines.push("# TYPE outreach_bounce_total counter");
  for (const r of metrics.bounce) {
    lines.push(metricLine("outreach_bounce_total", { type: r.type }, r.count));
  }

  lines.push("# HELP outreach_reply_total Outreach reply events.");
  lines.push("# TYPE outreach_reply_total counter");
  lines.push(`outreach_reply_total ${metrics.replyTotal}`);

  lines.push("# HELP outreach_unsubscribe_total Outreach unsubscribe events.");
  lines.push("# TYPE outreach_unsubscribe_total counter");
  lines.push(`outreach_unsubscribe_total ${metrics.unsubscribeTotal}`);

  lines.push("# HELP outreach_queue_depth Outreach messages and answers to prospects currently queued for sending.");
  lines.push("# TYPE outreach_queue_depth gauge");
  lines.push(`outreach_queue_depth ${metrics.queueDepth}`);

  lines.push("# HELP outreach_queue_oldest_age_seconds How long the oldest queued outreach mail of a sender that is not paused has waited (0=no queue).");
  lines.push("# TYPE outreach_queue_oldest_age_seconds gauge");
  lines.push(`outreach_queue_oldest_age_seconds ${metrics.queueOldestAgeSeconds}`);

  lines.push("# HELP outreach_sender_paused Whether outreach sending is auto-paused for a sender identity (1=paused).");
  lines.push("# TYPE outreach_sender_paused gauge");
  for (const r of metrics.senderPaused) {
    lines.push(metricLine("outreach_sender_paused", { sender: r.senderIdentity }, r.paused));
  }

  // RK9-1368: one series per bounce behind an active bounce pause. Two equal
  // bounces share a series (value 2): a duplicate would fail the whole scrape.
  lines.push(
    "# HELP outreach_sender_pause_bounce Hard bounces behind an active hard_bounce_rate pause, by company and reason (answered=yes: the recipient has replied since, so the bounce was probably false).",
  );
  lines.push("# TYPE outreach_sender_pause_bounce gauge");
  const pauseBounceSeries = new Map<string, { labels: Record<string, string>; count: number }>();
  for (const b of metrics.pauseBounces) {
    const labels = { sender: b.senderIdentity, org: b.orgName, reason: b.reason, answered: b.answered ? "yes" : "no" };
    const key = JSON.stringify(labels);
    const series = pauseBounceSeries.get(key) ?? { labels, count: 0 };
    series.count += 1;
    pauseBounceSeries.set(key, series);
  }
  for (const s of pauseBounceSeries.values()) {
    lines.push(metricLine("outreach_sender_pause_bounce", s.labels, s.count));
  }

  // RK9-224: should stay at 0 — see OutreachPrometheusMetrics.approvedWithoutSequence.
  lines.push("# HELP outreach_approved_without_sequence Approved outreach messages with no sequence, or an inactive one — the scheduler can never promote these to queued.");
  lines.push("# TYPE outreach_approved_without_sequence gauge");
  for (const r of metrics.approvedWithoutSequence) {
    lines.push(metricLine("outreach_approved_without_sequence", { company: r.companyId }, r.count));
  }

  // RK9-234: should stay at 0 — see OutreachPrometheusMetrics.inboundUnrouted.
  lines.push(
    "# HELP outreach_inbound_unrouted Inbound emails stored without a matching route — the body is kept, but no issue was opened and nobody owns it.",
  );
  lines.push("# TYPE outreach_inbound_unrouted gauge");
  lines.push(`outreach_inbound_unrouted ${metrics.inboundUnrouted}`);

  // RK9-235: measurement, not an alert threshold — we do not yet know whether
  // an unthreadable reply ever happens in practice.
  lines.push(
    "# HELP outreach_inbound_reply_unmatched Replies that could not be threaded back to a sent message and were dropped. Metadata only — the body is not kept (RK9-235 phase 1).",
  );
  lines.push("# TYPE outreach_inbound_reply_unmatched counter");
  lines.push(`outreach_inbound_reply_unmatched ${metrics.replyUnmatched}`);

  // RK9-225: only a list we can currently trust gets to publish a verdict. A
  // refused or failed lookup publishes nothing here — `outreach_dnsbl_list_ok`
  // below is what makes that blindness visible, so a blind list can never look
  // like a clean one (and can never fire `OutreachIpListed` either).
  lines.push("# HELP outreach_ip_listed Whether the outreach sending IP is listed on a DNSBL (1=listed). Only lists whose canary self-test and reputation lookup both succeeded are reported.");
  lines.push("# TYPE outreach_ip_listed gauge");
  for (const r of dnsbl.results) {
    if (!isDnsblListTrustworthy(dnsbl, r.list)) continue;
    lines.push(metricLine("outreach_ip_listed", { list: r.list }, r.listed ? 1 : 0));
  }

  if (dnsbl.selfTests.length > 0) {
    lines.push(
      "# HELP outreach_dnsbl_list_ok Whether this DNSBL can be trusted right now (1=127.0.0.2 listed, 127.0.0.1 not listed and the reputation lookup succeeded, 0=we are blind to this list).",
    );
    lines.push("# TYPE outreach_dnsbl_list_ok gauge");
    for (const r of dnsbl.selfTests) {
      lines.push(metricLine("outreach_dnsbl_list_ok", { list: r.list }, isDnsblListTrustworthy(dnsbl, r.list) ? 1 : 0));
    }
  }

  if (dnsbl.selfTest.ok !== null) {
    lines.push(
      "# HELP outreach_dnsbl_selftest_ok Whether the daily DNSBL canary self-tests succeeded: 127.0.0.2 listed and 127.0.0.1 not listed on every list (1=ok, 0=the check mechanism itself is broken).",
    );
    lines.push("# TYPE outreach_dnsbl_selftest_ok gauge");
    lines.push(`outreach_dnsbl_selftest_ok ${dnsbl.selfTest.ok ? 1 : 0}`);
  }

  return lines.join("\n") + "\n";
}

// --- Daily digest (consumed by a host cron script — see docs/implementation-notes/outreach-metrics.md) ---

export interface OutreachDigestSenderSummary {
  senderIdentity: string;
  sentToday: number;
  bounceHardToday: number;
  bounceSoftToday: number;
  repliesToday: number;
  unsubscribesToday: number;
  effectiveDailyCap: number | null;
  paused: boolean;
  /** RK9-1368: the bounces behind an active `hard_bounce_rate` pause; empty otherwise. */
  pauseBounces: Array<Omit<PauseBounce, "senderIdentity">>;
}

export interface OutreachOpenReply {
  identifier: string;
  /** Latest message from the prospect on this issue. */
  repliedAt: Date;
}

export interface OutreachDigest {
  /** Europe/Helsinki calendar date the digest covers, `YYYY-MM-DD`. */
  date: string;
  senders: OutreachDigestSenderSummary[];
  /** RK9-224: total `approved` messages with no sequence, across all companies — see `outreach_approved_without_sequence`. */
  approvedWithoutSequenceTotal: number;
  /** RK9-234: inbound mail stored with no route — a reply nobody owns. See `outreach_inbound_unrouted`. */
  inboundUnroutedTotal: number;
  /** RK9-235: replies received today that could not be threaded back to a sent message, so they were dropped. See `outreach_inbound_reply_unmatched`. */
  replyUnmatchedToday: number;
  /** RK9-1023: open reply issues with no answer sent yet, across all companies. */
  openRepliesTotal: number;
  /** The oldest of them, at most `DIGEST_OPEN_REPLIES_SHOWN`: a mail flood must not grow the digest. */
  openReplies: OutreachOpenReply[];
  /** RK9-272: open issues of opt-out requests that a human must apply, across all companies. Known prospects first, then oldest first. See `opt-out-review.ts`. */
  openOptOutReviews: string[];
  /** Ready-to-send Finnish message text — the host cron script's only job is `rk9_telegram_send "$(curl ... | jq -r .text)"`. */
  text: string;
}

async function countTodayByIdentity(
  db: Db,
  senderIdentity: string,
  type: "sent_message" | "bounce_hard" | "bounce_soft" | "reply" | "unsubscribe",
  range: { start: Date; end: Date },
): Promise<number> {
  if (type === "sent_message") {
    const rows = await db
      .select({ count: sql<number>`count(*)` })
      .from(outreachMessages)
      .innerJoin(outreachSequences, eq(outreachMessages.sequenceId, outreachSequences.id))
      .where(
        and(
          eq(outreachSequences.senderIdentity, senderIdentity),
          eq(outreachMessages.status, "sent"),
          gte(outreachMessages.sentAt, range.start),
          // RK9-207: `lt()`, not a raw `sql` template. A raw template binds the
          // `Date` with no column type in scope, so postgres.js gets a `Date`
          // where it expects a string and the whole digest 500s — which is how
          // the daily 08:00 Telegram digest silently never sent a single time.
          lt(outreachMessages.sentAt, range.end),
        ),
      );
    return Number(rows[0]?.count ?? 0);
  }
  const rows = await db
    .select({ count: sql<number>`count(*)` })
    .from(outreachEvents)
    .innerJoin(outreachMessages, eq(outreachEvents.messageId, outreachMessages.id))
    .innerJoin(outreachSequences, eq(outreachMessages.sequenceId, outreachSequences.id))
    .where(
      and(
        eq(outreachSequences.senderIdentity, senderIdentity),
        eq(outreachEvents.type, type),
        gte(outreachEvents.occurredAt, range.start),
        lt(outreachEvents.occurredAt, range.end),
      ),
    );
  return Number(rows[0]?.count ?? 0);
}

/** Why `isDnsblListTrustworthy` said no, in the digest's words. */
function blindReason(dnsbl: OutreachDnsblState, list: string): string {
  const canary = dnsbl.selfTests.find((x) => x.list === list);
  if (canary?.error) return canary.error;
  if (!canary?.listed) return "canary ei listattu";
  const negative = dnsbl.negativeSelfTests.find((x) => x.list === list);
  // RK9-1289: RFC 5782 negative test — the list answers "listed" for everything.
  if (negative?.listed) return "listaa myös 127.0.0.1";
  if (negative?.error) return negative.error;
  if (!negative) return "127.0.0.1-testi puuttuu";
  return dnsbl.results.find((x) => x.list === list)?.error ?? "tuntematon";
}

/**
 * RK9-225: listings and blind lists are reported separately — "emme tiedä" is
 * not "puhdas". Returns `null` when every list is clean and trustworthy, so a
 * quiet day's digest stays as short as it was before.
 */
function formatDnsblDigestLine(dnsbl: OutreachDnsblState): string | null {
  const listed = dnsbl.results.filter((r) => r.listed && isDnsblListTrustworthy(dnsbl, r.list));
  const blind = dnsbl.selfTests.filter((r) => !isDnsblListTrustworthy(dnsbl, r.list));
  const parts: string[] = [];
  if (listed.length > 0) {
    parts.push(`LISTATTU ${listed.map((r) => `${r.list} (${r.codes.join(",")})`).join(", ")}`);
  }
  if (blind.length > 0) {
    const detail = blind.map((r) => `${r.list} (${blindReason(dnsbl, r.list)})`);
    parts.push(`kysely ei onnistunut: ${detail.join(", ")}`);
  }
  if (parts.length === 0) return null;
  const ip = dnsbl.productionIp ? ` ${dnsbl.productionIp}` : "";
  return `DNSBL${ip}: ${parts.join(" | ")}`;
}

/**
 * RK9-230: the scheduler only reaches messages through an *active* sequence, so a
 * message is unreachable when it has no sequence (`sequence_id IS NULL`, e.g. the
 * sequence was deleted) or its sequence was merely deactivated. Needs a left join
 * on `outreachSequences` in the caller.
 *
 * RK9-370: a sequence that was never activated (`activated_at IS NULL`) is the
 * normal setup stage (create, draft, approve, then activate), so it does not
 * count. A sequence that was activated and later deactivated does count.
 */
function orphanedSequenceCondition() {
  return or(
    isNull(outreachMessages.sequenceId),
    and(eq(outreachSequences.active, false), isNotNull(outreachSequences.activatedAt)),
  );
}

/** RK9-224/RK9-230: total `approved` messages with no sequence or an inactive one, across all companies — see `outreach_approved_without_sequence`. */
async function countApprovedWithoutSequence(db: Db): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)` })
    .from(outreachMessages)
    .leftJoin(outreachSequences, eq(outreachMessages.sequenceId, outreachSequences.id))
    .where(and(eq(outreachMessages.status, "approved"), orphanedSequenceCondition()));
  return Number(row?.count ?? 0);
}

/** RK9-234: inbound mail we stored but could not route — see `OutreachPrometheusMetrics.inboundUnrouted`. */
async function countInboundUnrouted(db: Db): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)` })
    .from(rk9EmailMessages)
    .where(
      and(
        eq(rk9EmailMessages.direction, "inbound"),
        isNull(rk9EmailMessages.routeKey),
        isNull(rk9EmailMessages.issueId),
      ),
    );
  return Number(row?.count ?? 0);
}

/**
 * RK9-235: today's dropped replies. The Prometheus counter is cumulative, as a
 * counter should be; the digest is a report on one day, so it asks the same
 * question with a date range. Reading `activity_log` rather than a process
 * counter is deliberate — a restart must not be able to report a clean zero.
 */
async function countReplyUnmatchedToday(db: Db, range: { start: Date; end: Date }): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)` })
    .from(activityLog)
    .where(
      and(
        eq(activityLog.action, "outreach.reply_unmatched"),
        gte(activityLog.createdAt, range.start),
        lt(activityLog.createdAt, range.end),
      ),
    );
  return Number(row?.count ?? 0);
}

/**
 * RK9-1023: outreach replies that still wait for a human. An issue leaves the
 * list when it is closed (a refusal closes it, see `reply-issues.ts`), when an
 * answer in the issue's own thread went out after the prospect's latest message
 * (RK9-1367), or when a new outreach message did. The issue is the source of
 * truth, so this needs no state of its own.
 */
async function listOpenReplies(db: Db): Promise<{ total: number; oldest: OutreachOpenReply[] }> {
  const receivedAt = sql`coalesce(${rk9EmailMessages.receivedAt}, ${rk9EmailMessages.createdAt})`;
  const latest = sql`max(${receivedAt})`;
  const latestSender = sql`(array_agg(${rk9EmailMessages.fromAddress} order by ${receivedAt} desc))[1]`;
  // ISO text, not a Date: a raw aggregate has no column type to decode it.
  const repliedAt = sql<string>`to_char(${latest} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
  // "Name <a@b>" and "a@b" are the same recipient.
  const bareAddress = (address: SQL) => sql`lower(regexp_replace(${address}, '^.*<([^<>]+)>.*$', '\\1'))`;
  const rows = await db
    .select({ identifier: issues.identifier, repliedAt })
    .from(issues)
    .innerJoin(
      outreachProspects,
      and(eq(outreachProspects.companyId, issues.companyId), sql`${outreachProspects.id}::text = ${issues.originId}`),
    )
    .innerJoin(
      rk9EmailMessages,
      and(
        eq(rk9EmailMessages.issueId, issues.id),
        eq(rk9EmailMessages.direction, "inbound"),
        // An out-of-office message on the thread is not a new question.
        isNull(rk9EmailMessages.classification),
      ),
    )
    .where(
      and(
        eq(issues.originKind, "email_inbound"),
        notInArray(issues.status, ["done", "cancelled"]),
        visibleIssueCondition(),
      ),
    )
    .groupBy(issues.id, outreachProspects.id)
    .having(
      // A follow-up drafted before the reply is not an answer.
      sql`not exists (
            select 1 from rk9_email_messages answer, unnest(answer.to_addresses) recipient
            where answer.company_id = ${issues.companyId} and answer.direction = 'outbound'
              -- RK9-1396: a queued or failed answer has not reached anybody, an unknown one perhaps not (RK9-1434).
              and answer.status not in ('bounced', 'queued', 'failed', 'unknown')
              and answer.in_reply_to_id in (
                select parent.id from rk9_email_messages parent where parent.issue_id = ${issues.id}
              )
              -- An auto-reply is in the thread too, but nobody answered.
              and not exists (
                select 1 from email_outbound_audit audit
                where audit.company_id = answer.company_id
                  and audit.provider_message_id = answer.provider_message_id
                  and starts_with(audit.template_key, ${AUTO_REPLY_TEMPLATE_PREFIX})
              )
              and coalesce(answer.sent_at, answer.created_at) > ${latest}
              and ${bareAddress(sql`recipient`)} in (${outreachProspects.email}, ${bareAddress(latestSender)})
          ) and not exists (
            select 1 from outreach_messages answer
            where answer.prospect_id = ${outreachProspects.id} and answer.status = 'sent'
              and answer.created_at > ${latest} and answer.sent_at > ${latest}
          )`,
    )
    .orderBy(latest);
  return {
    total: rows.length,
    oldest: rows
      .slice(0, DIGEST_OPEN_REPLIES_SHOWN)
      .map((r) => ({ identifier: r.identifier ?? "?", repliedAt: new Date(r.repliedAt) })),
  };
}

const DIGEST_OPEN_REPLIES_SHOWN = 5;

/** Identifiers of the open issues that an outreach job opened for a human. */
async function listOpenIssues(db: Db, originKind: string): Promise<string[]> {
  const rows = await db
    .select({ identifier: issues.identifier })
    .from(issues)
    .where(
      and(
        eq(issues.originKind, originKind),
        notInArray(issues.status, ["done", "cancelled"]),
        visibleIssueCondition(),
      ),
    )
    // Opt-out requests: a sender that matches a prospect first. Spam from strangers must not hide it.
    .orderBy(sql`${issues.originId} is null`, issues.createdAt);
  return rows.map((r) => r.identifier ?? "?");
}

function formatOpenIssuesLine(label: string, identifiers: string[]): string | null {
  if (identifiers.length === 0) return null;
  const more = identifiers.length - DIGEST_OPEN_REPLIES_SHOWN;
  return `${label} ${identifiers.length}: ${identifiers.slice(0, DIGEST_OPEN_REPLIES_SHOWN).join(", ")}${more > 0 ? `, +${more}` : ""}`;
}

function formatOpenRepliesLine(total: number, oldest: OutreachOpenReply[], now: Date): string | null {
  if (total === 0) return null;
  const shown = oldest.map((r) => {
    const days = Math.max(0, Math.floor((now.getTime() - r.repliedAt.getTime()) / 86_400_000));
    return `${r.identifier} (${days} pv)`;
  });
  const more = total - shown.length;
  return `📨 Vastausta odottaa ${total}: ${shown.join(", ")}${more > 0 ? `, +${more}` : ""}`;
}

/** Telegram caps a message at 4096 characters. */
const MAX_DIGEST_PAUSE_BOUNCES = 5;

/** A full day's cap leaves within about two hours (`jitterMs`), so a longer wait means that something is stuck. */
const STUCK_QUEUE_HOURS = 3;

function formatStuckQueueLine(oldestAgeSeconds: number): string | null {
  const hours = Math.floor(oldestAgeSeconds / 3600);
  if (hours < STUCK_QUEUE_HOURS) return null;
  return `🚨 Lähetysjono seisoo: vanhin viesti on odottanut ${hours} h. Lue rk9-prodin loki: journalctl -u outreach-sender.`;
}

function formatDigestText(
  date: string,
  senders: OutreachDigestSenderSummary[],
  dnsblLine: string | null,
  approvedWithoutSequenceTotal: number,
  inboundUnroutedTotal: number,
  replyUnmatchedToday: number,
  openRepliesLine: string | null,
  optOutReviewLine: string | null,
  unconfirmedSendLine: string | null,
  undeliveredReplyLine: string | null,
  stuckQueueLine: string | null,
): string {
  const warningLine =
    approvedWithoutSequenceTotal > 0
      ? `⚠️ ${approvedWithoutSequenceTotal} hyväksyttyä viestiä ilman aktiivista sekvenssiä — scheduler ei koskaan lähetä niitä (RK9-224).`
      : null;
  // A stored-but-unrouted reply is a human waiting for an answer, so it says
  // where to read it rather than just counting.
  const unroutedLine =
    inboundUnroutedTotal > 0
      ? `⚠️ ${inboundUnroutedTotal} saapunutta viestiä ilman reittiä — runko on tallessa, mutta tikettiä ei avattu eikä kukaan omista niitä (RK9-234).`
      : null;
  // Phase 1 is measurement: this line exists so the number reaches a human
  // daily instead of sitting in Prometheus where nobody is alerting on it.
  const replyUnmatchedLine =
    replyUnmatchedToday > 0
      ? `⚠️ ${replyUnmatchedToday} vastausta joita ei saatu ketjutettua lähettämäämme viestiin — pudotettu, runkoa ei ole tallessa (RK9-235).`
      : null;
  if (senders.length === 0) {
    const empty = `Outreach-digest ${date}: ei aktiivisia lähettäjiä.`;
    const lines = [empty, stuckQueueLine, optOutReviewLine, unconfirmedSendLine, undeliveredReplyLine, openRepliesLine, dnsblLine, warningLine, unroutedLine, replyUnmatchedLine].filter(
      (l): l is string => l !== null,
    );
    return lines.join("\n");
  }
  const lines = [`Outreach-digest ${date}:`];
  // First, because the morning digest cuts this text at 600 characters.
  if (stuckQueueLine) lines.push(stuckQueueLine);
  if (optOutReviewLine) lines.push(optOutReviewLine);
  if (unconfirmedSendLine) lines.push(unconfirmedSendLine);
  if (undeliveredReplyLine) lines.push(undeliveredReplyLine);
  if (openRepliesLine) lines.push(openRepliesLine);
  for (const s of senders) {
    const status = s.paused ? " [PAUSELLA]" : "";
    const cap = s.effectiveDailyCap !== null ? `, katto ${s.effectiveDailyCap}/pv` : "";
    lines.push(
      `${s.senderIdentity}${status}: lähetetty ${s.sentToday}, bounce ${s.bounceHardToday + s.bounceSoftToday} (${s.bounceHardToday} hard), vastauksia ${s.repliesToday}, unsub ${s.unsubscribesToday}${cap}`,
    );
    for (const b of s.pauseBounces.slice(0, MAX_DIGEST_PAUSE_BOUNCES)) {
      const answered = b.answered ? " — vastasi palautuksen jälkeen, joten palautus on luultavasti väärä" : "";
      lines.push(`  tauon palautus: ${b.orgName}, ${b.reason}${answered}`);
    }
    if (s.pauseBounces.length > MAX_DIGEST_PAUSE_BOUNCES) {
      lines.push(`  tauon palautuksia lisäksi ${s.pauseBounces.length - MAX_DIGEST_PAUSE_BOUNCES}`);
    }
  }
  if (dnsblLine) lines.push(dnsblLine);
  if (warningLine) lines.push(warningLine);
  if (unroutedLine) lines.push(unroutedLine);
  if (replyUnmatchedLine) lines.push(replyUnmatchedLine);
  return lines.join("\n");
}

/** All sequences (active or not) that have sent at least once, so a just-deactivated sender still shows up in today's digest. */
async function digestSenderIdentities(db: Db): Promise<Array<{ senderIdentity: string; dailyCap: number; rampSchedule: unknown; activatedAt: Date | null }>> {
  const rows = await db
    .select({
      senderIdentity: outreachSequences.senderIdentity,
      dailyCap: outreachSequences.dailyCap,
      rampSchedule: outreachSequences.rampSchedule,
      activatedAt: outreachSequences.activatedAt,
      active: outreachSequences.active,
    })
    .from(outreachSequences);
  // One row per identity — prefer an active sequence's ramp/cap when an
  // identity has more than one (paused vs. active sequence sharing it).
  const byIdentity = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    const existing = byIdentity.get(row.senderIdentity);
    if (!existing || (row.active && !existing.active)) byIdentity.set(row.senderIdentity, row);
  }
  return [...byIdentity.values()];
}

const DIGEST_TZ = "Europe/Helsinki";

/**
 * RK9-842: the exact [start, end) of a Helsinki calendar day. `zonedDayRange`
 * uses the UTC offset of the instant it gets, so ask it at 22:30 UTC the evening
 * before: that is 00:30 or 01:30 in Helsinki, always before a DST change (03:00
 * or 04:00). `end` is the next day's start, so a DST day is 23 or 25 hours.
 */
export function digestDayRange(date: string): { start: Date; end: Date } {
  const midnightUtc = Date.parse(`${date}T00:00:00Z`);
  const dayStart = (utc: number) => zonedDayRange(DIGEST_TZ, new Date(utc - 90 * 60_000)).start;
  return { start: dayStart(midnightUtc), end: dayStart(midnightUtc + 86_400_000) };
}

/**
 * The event counts and the ramp cap are for `requestedDate` (a valid
 * YYYY-MM-DD), or for the current Helsinki day without it. Everything else
 * (pauses, DNSBL, open replies, unrouted mail) is the state at `now`.
 */
export async function buildOutreachDigest(
  db: Db,
  now: Date = new Date(),
  requestedDate?: string,
): Promise<OutreachDigest> {
  const range = requestedDate ? digestDayRange(requestedDate) : zonedDayRange(DIGEST_TZ, now);
  const date = requestedDate ?? new Intl.DateTimeFormat("en-CA", { timeZone: DIGEST_TZ }).format(now); // en-CA = YYYY-MM-DD
  // A past day's cap is the cap at the end of that day.
  const capAt = requestedDate ? new Date(Math.min(now.getTime(), range.end.getTime() - 1)) : now;

  const sequenceRows = await digestSenderIdentities(db);
  const activePauses = await listActivePauses(db);
  const pausedIdentities = new Set(activePauses.map((p) => p.senderIdentity));
  const pauseBounces = await pauseBouncesOrEmpty(db, activePauses);
  const approvedWithoutSequenceTotal = await countApprovedWithoutSequence(db);
  const inboundUnroutedTotal = await countInboundUnrouted(db);
  const replyUnmatchedToday = await countReplyUnmatchedToday(db, range);
  const openReplies = await listOpenReplies(db);
  const openOptOutReviews = await listOpenIssues(db, OPT_OUT_REVIEW_ORIGIN_KIND);
  const openUnconfirmedSends = await listOpenIssues(db, UNCONFIRMED_SEND_ORIGIN_KIND);
  const openUndeliveredReplies = await listOpenIssues(db, UNDELIVERED_REPLY_ORIGIN_KIND);
  const oldestAgeSeconds = await oldestQueueAgeSeconds(db, [...pausedIdentities], now);

  const senders: OutreachDigestSenderSummary[] = await Promise.all(
    sequenceRows.map(async (seq) => {
      const [sentToday, bounceHardToday, bounceSoftToday, repliesToday, unsubscribesToday] = await Promise.all([
        countTodayByIdentity(db, seq.senderIdentity, "sent_message", range),
        countTodayByIdentity(db, seq.senderIdentity, "bounce_hard", range),
        countTodayByIdentity(db, seq.senderIdentity, "bounce_soft", range),
        countTodayByIdentity(db, seq.senderIdentity, "reply", range),
        countTodayByIdentity(db, seq.senderIdentity, "unsubscribe", range),
      ]);
      return {
        senderIdentity: seq.senderIdentity,
        sentToday,
        bounceHardToday,
        bounceSoftToday,
        repliesToday,
        unsubscribesToday,
        effectiveDailyCap: effectiveDailyCap(
          { dailyCap: seq.dailyCap, rampSchedule: (seq.rampSchedule as never) ?? [], activatedAt: seq.activatedAt },
          capAt,
        ),
        paused: pausedIdentities.has(seq.senderIdentity),
        pauseBounces: pauseBounces
          .filter((b) => b.senderIdentity === seq.senderIdentity)
          .map(({ orgName, reason, answered }) => ({ orgName, reason, answered })),
      };
    }),
  );
  senders.sort((a, b) => a.senderIdentity.localeCompare(b.senderIdentity));

  return {
    date,
    senders,
    approvedWithoutSequenceTotal,
    inboundUnroutedTotal,
    replyUnmatchedToday,
    openRepliesTotal: openReplies.total,
    openReplies: openReplies.oldest,
    openOptOutReviews,
    text: formatDigestText(
      date,
      senders,
      formatDnsblDigestLine(getOutreachDnsblState()),
      approvedWithoutSequenceTotal,
      inboundUnroutedTotal,
      replyUnmatchedToday,
      formatOpenRepliesLine(openReplies.total, openReplies.oldest, now),
      formatOpenIssuesLine("🛑 Opt-out käsittelemättä", openOptOutReviews),
      formatOpenIssuesLine("❓ Lähtöä ei tiedetä, tarkista", openUnconfirmedSends),
      formatOpenIssuesLine("⚠️ Vastaus ei mennyt perille, tarkista", openUndeliveredReplies),
      formatStuckQueueLine(oldestAgeSeconds),
    ),
  };
}
