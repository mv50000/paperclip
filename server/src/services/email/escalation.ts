// Periodic escalation: any inbound email whose linked issue is still open
// past the route's escalate_after_hours threshold gets a notification
// emailed to the company's CEO (default: mv@rk9.fi).
//
// We use a simple in-process interval (default 1 hour). Each tick queries
// across ALL companies in one pass — small instances, low cost. If we ever
// scale to dozens of companies with high inbound volume we can switch to a
// per-company scheduled routine.
//
// RK9-1433: all overdue messages of a company go into one mail per tick. With
// one mail per message, a flood of inbound mail used the daily escalation quota,
// and a real message that came after it waited for days. It also means one send
// attempt per tick, whatever the provider answers.
//
// Persistence: `rk9_email_messages.escalated_at` is the marker. Set it AFTER the
// send (RK9-1433). A restart in the middle then repeats one mail to management.
// The other order would lose the escalation of every message in the mail.

import { and, asc, eq, inArray, isNull, min, sql } from "drizzle-orm";
import { visibleIssueCondition } from "../issue-visibility.js";
import type { Db } from "@paperclipai/db";
import {
  companyEmailConfig,
  rk9EmailMessages,
  emailRoutes,
  issues,
} from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import type { EmailService } from "./index.js";

const DEFAULT_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
export const DEFAULT_CEO_EMAIL = process.env.PAPERCLIP_CEO_EMAIL ?? "mikko-ville.lahti@rk9.fi";

/** The most lines in one mail. The senders that wrote last wait for the next tick. */
const MAX_SENDERS_PER_MAIL = 500;
/** One statement marks the messages, and it can hold 65 534 parameters. */
const MAX_MESSAGES_PER_MAIL = 20_000;

interface EscalationCandidate {
  companyId: string;
  emailMessageId: string;
  issueId: string | null;
  issueTitle: string | null;
  issueStatus: string | null;
  fromAddress: string;
  subject: string | null;
  receivedAt: Date | null;
  routeKey: string | null;
  escalateAfterHours: number;
  sendingDomain: string;
}

async function findCandidates(db: Db): Promise<EscalationCandidate[]> {
  // RK9-1433: a route key is not unique in a company (info@ on two domains), so
  // a plain join gave one row per route. The shortest time of the key decides.
  const routeTimes = db
    .select({
      companyId: emailRoutes.companyId,
      routeKey: emailRoutes.routeKey,
      escalateAfterHours: min(emailRoutes.escalateAfterHours).as("min_escalate_after_hours"),
    })
    .from(emailRoutes)
    .groupBy(emailRoutes.companyId, emailRoutes.routeKey)
    .as("route_times");

  // Inbound messages with a linked issue still open AND past escalate_after_hours.
  const rows = await db
    .select({
      companyId: rk9EmailMessages.companyId,
      emailMessageId: rk9EmailMessages.id,
      issueId: rk9EmailMessages.issueId,
      issueTitle: issues.title,
      issueStatus: issues.status,
      fromAddress: rk9EmailMessages.fromAddress,
      subject: rk9EmailMessages.subject,
      receivedAt: rk9EmailMessages.receivedAt,
      routeKey: rk9EmailMessages.routeKey,
      escalateAfterHours: routeTimes.escalateAfterHours,
      sendingDomain: companyEmailConfig.sendingDomain,
    })
    .from(rk9EmailMessages)
    // RK9 Custom (RK9-701): a hidden issue is not joined in; the condition sits in ON so the message row survives.
    .leftJoin(issues, and(eq(rk9EmailMessages.issueId, issues.id), visibleIssueCondition()))
    .leftJoin(
      routeTimes,
      and(
        eq(routeTimes.companyId, rk9EmailMessages.companyId),
        eq(routeTimes.routeKey, rk9EmailMessages.routeKey),
      ),
    )
    .leftJoin(companyEmailConfig, eq(companyEmailConfig.companyId, rk9EmailMessages.companyId))
    .where(
      and(
        eq(rk9EmailMessages.direction, "inbound"),
        isNull(rk9EmailMessages.escalatedAt),
        // Automated (noreply/bulk) mail never escalates — the Instagram-spam
        // path that flooded the CEO inbox (RK9-81).
        isNull(rk9EmailMessages.classification),
        // received_at + escalate_after_hours hours <= now()
        sql`${rk9EmailMessages.receivedAt} + (${routeTimes.escalateAfterHours} * interval '1 hour') <= now()`,
      ),
    )
    // The oldest first: one mail may not have room for all.
    .orderBy(asc(rk9EmailMessages.receivedAt));

  // Filter: issue must still be open (not done, not cancelled).
  return rows
    .filter((r): r is typeof r & {
      escalateAfterHours: number;
      sendingDomain: string;
    } => r.escalateAfterHours != null && r.sendingDomain != null)
    .filter((r) => {
      if (!r.issueId) return false; // no linked issue → noise; skip
      // RK9 Custom (RK9-701): the visibility join left the issue columns null, so the issue is hidden; skip it.
      if (r.issueStatus === null) return false;
      const status = r.issueStatus ?? "";
      // Backlog = unrouted/catch-all triage queue; it must page nobody.
      // RK9 Custom (RK9-1347): outreach replies (NULL-agent routes) land here too. rk9-reply-watch wakes the
      // operator for those: docs/implementation-notes/outreach-inbound.md, "Who wakes the operator".
      return (
        status !== "done" &&
        status !== "cancelled" &&
        status !== "archived" &&
        status !== "backlog"
      );
    });
}

function groupBy<T>(items: T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

/**
 * Text from an outsider, kept on one line: it goes into the subject header and
 * into a list. The last step drops half of a cut emoji.
 */
function oneLine(value: string | null): string {
  return (value ?? "").replace(/[\s\p{Cc}]+/gu, " ").trim().slice(0, 200).replace(/[\ud800-\udbff]$/, "");
}

function senderOf(candidate: EscalationCandidate): string {
  return oneLine(candidate.fromAddress).toLowerCase();
}

/** The messages for one mail. The oldest sender comes first, and the messages of a sender stay together. */
function takeBatch(messages: EscalationCandidate[]): EscalationCandidate[] {
  const senders = groupBy(messages.slice(0, MAX_MESSAGES_PER_MAIL), senderOf);
  return [...senders.values()].slice(0, MAX_SENDERS_PER_MAIL).flat();
}

function receivedText(receivedAt: Date | null): string {
  if (!receivedAt) return "?";
  const ageHours = Math.round((Date.now() - receivedAt.getTime()) / (60 * 60 * 1000));
  return `${receivedAt.toISOString()} (${ageHours} h sitten)`;
}

function issueText(candidate: EscalationCandidate): string {
  return `${oneLine(candidate.issueTitle) || candidate.issueId} (status: ${candidate.issueStatus ?? "?"})`;
}

interface MailText {
  subject: string;
  lines: string[];
}

function describeOne(candidate: EscalationCandidate): MailText {
  return {
    subject: `[Eskalaatio] ${oneLine(candidate.subject) || "Saapunut sähköposti"}`,
    lines: [
      `Tässä yritykseltä saapunut sähköpostipyyntö, johon ei ole vastattu yli ${candidate.escalateAfterHours} tunnissa.`,
      "",
      `**Lähettäjä:** ${oneLine(candidate.fromAddress)}`,
      `**Aihe:** ${oneLine(candidate.subject) || "(ei aihetta)"}`,
      `**Saapunut:** ${receivedText(candidate.receivedAt)}`,
      `**Issue:** ${issueText(candidate)}`,
      "",
      "Katso issue Paperclipistä toimenpiteitä varten.",
    ],
  };
}

/** One line per sender, so a sender of hundreds of messages does not hide the others. */
function describeMany(batch: EscalationCandidate[]): MailText {
  const senders = groupBy(batch, senderOf);
  return {
    subject: `[Eskalaatio] ${batch.length} viestiä odottaa vastausta (${batch[0].sendingDomain})`,
    lines: [
      `${batch.length} saapuneeseen viestiin ei ole vastattu määräajassa. Lähettäjiä on ${senders.size}. Kultakin näkyy vanhin viesti ja uusimman aihe:`,
      "",
      ...[...senders].map(([sender, [oldest, ...others]]) => {
        const newest = others.at(-1);
        const more = newest ? `. Lisäksi ${others.length} muuta, uusin: ${oneLine(newest.subject) || "(ei aihetta)"}` : "";
        return `- **${sender}**: ${oneLine(oldest.subject) || "(ei aihetta)"}. Saapunut ${receivedText(oldest.receivedAt)}. Issue: ${issueText(oldest)}${more}`;
      }),
      "",
      "Katso issuet Paperclipistä toimenpiteitä varten.",
    ],
  };
}

/** Sends one mail about the overdue messages of one company. `batch` is not empty. */
async function escalateCompany(
  db: Db,
  service: EmailService,
  batch: EscalationCandidate[],
  ceoEmail: string,
): Promise<void> {
  const { companyId, routeKey } = batch[0];
  const { subject, lines } = batch.length === 1 ? describeOne(batch[0]) : describeMany(batch);
  const result = await service.sendEmail({
    companyId,
    agentId: null,
    runId: null,
    // Prefer the inbound route of the oldest message so the escalation keeps
    // company context. It may be gone or on another domain: `routeOptional`.
    routeKey: routeKey ?? "noreply",
    routeOptional: true,
    to: [ceoEmail],
    subject,
    bodyMarkdown: [...lines, "", "_Tämä on automaattinen eskalaatio Resend-integraatiosta._"].join("\n"),
    templateKey: "system.escalation",
    quota: "escalation",
  });
  if (!result.ok) {
    // No marker, so the next tick tries again. A full quota is the limit at work.
    // Any other reason means that nobody hears about the mail.
    logger[result.reason === "rate_limit" ? "warn" : "error"](
      { companyId, messages: batch.length, reason: result.reason },
      "escalation send failed",
    );
    return;
  }

  await db
    .update(rk9EmailMessages)
    .set({ escalatedAt: new Date() })
    .where(inArray(rk9EmailMessages.id, batch.map((candidate) => candidate.emailMessageId)));
  logger.info({ companyId, messages: batch.length }, "escalation sent");
}

export interface EmailEscalationCronHandle {
  stop(): void;
  /** Run one tick now (used by tests and on startup). */
  runNow(): Promise<void>;
}

export function startEmailEscalationCron(
  db: Db,
  service: EmailService,
  opts: { intervalMs?: number; ceoEmail?: string } = {},
): EmailEscalationCronHandle {
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  const ceoEmail = opts.ceoEmail ?? DEFAULT_CEO_EMAIL;

  async function tick() {
    try {
      const candidates = await findCandidates(db);
      for (const [companyId, messages] of groupBy(candidates, (candidate) => candidate.companyId)) {
        try {
          await escalateCompany(db, service, takeBatch(messages), ceoEmail);
        } catch (err) {
          // One company must not stop the others.
          logger.error({ err, companyId }, "escalation threw");
        }
      }
    } catch (err) {
      logger.error({ err }, "email escalation cron tick failed");
    }
  }

  const interval = setInterval(() => {
    void tick();
  }, intervalMs);
  // Don't keep the process alive just for this timer.
  if (typeof interval.unref === "function") interval.unref();

  logger.info({ intervalMs, ceoEmail }, "email escalation cron started");

  return {
    stop: () => clearInterval(interval),
    runNow: tick,
  };
}
