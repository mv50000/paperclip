// RK9-1396: sends our answer to an outreach reply from the outreach address
// that the prospect wrote to. The mail leaves through the same queue and the
// same Postfix as other outreach mail (`listSendQueue`), not through the
// company's own mail provider: outreach stays off the transactional mail account,
// and a company can send outreach without a `company_email_config` row.
//
// The queue row is the outbound `rk9_email_messages` row itself, so
// `in_reply_to_id` ties the answer to the issue's thread. See
// docs/implementation-notes/outreach-inbound.md, "Answering a reply".

import { and, asc, eq, inArray, notInArray } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";
import {
  companyEmailConfig,
  emailOutboundAudit,
  emailRoutes,
  issueComments,
  outreachMessages,
  outreachProspects,
  outreachSuppressions,
  rk9EmailMessages,
} from "@paperclipai/db";
import type { ReportOutreachSendResult } from "@paperclipai/shared";
import { logger } from "../../middleware/logger.js";
import { logActivity } from "../activity-log.js";
import { buildRawMime } from "../email/mime.js";
import { checkAndConsumeRateLimit } from "../email/rate-limiter.js";
import { renderMarkdown, validateOutboundHeaders } from "../email/render.js";
import { findSuppressed } from "../email/suppression.js";
import { normalizeEmail } from "./logic.js";
import { buildUnsubscribeHeaders, generateMessageId } from "./message-format.js";
import { getMessagesByRfc822Ids } from "./messages.js";
import { classifySmtpCode } from "./scheduler-logic.js";

type MailRow = typeof rk9EmailMessages.$inferSelect;
type OutreachMessageRow = typeof outreachMessages.$inferSelect;
type RouteRow = typeof emailRoutes.$inferSelect;

/** Set on the inbound route of every sender identity (`ensureSenderReplyRoute`). */
const OUTREACH_ROUTE_KEY = "outreach";

/** Column defaults of `company_email_config`, for a company without a row there. */
const DEFAULT_MAX_PER_AGENT_PER_DAY = 50;
const DEFAULT_MAX_PER_COMPANY_PER_DAY = 500;

/** An answer that Postfix keeps refusing with a 4xx is given up after this. */
const REPLY_RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;

const MAX_THREAD_IDS_PER_END = 20;
/** How many of our own answers to walk back through to the outreach message. */
const MAX_THREAD_DEPTH = 10;
/** One header line may hold 998 characters (RFC 5322). */
const MAX_REFERENCES_CHARS = 900;

/** Printable ASCII only: the ids come from untrusted mail and go back into a header. */
function messageIds(value: unknown): string[] {
  if (typeof value !== "string") return [];
  return (value.match(/<[\x21-\x3b\x3d\x3f-\x7e]+>/g) ?? []).filter((id) => id.length <= 250);
}

/** Oldest first. `In-Reply-To` is last: it names the message that this one answers. */
function threadIds(headers: unknown): string[] {
  const h = (headers ?? {}) as Record<string, unknown>;
  const answered = messageIds(h["in-reply-to"]);
  return [...new Set([...messageIds(h.references).filter((id) => !answered.includes(id)), ...answered])];
}

/**
 * The outreach message that a mail of this company answers, directly or later
 * in the thread. Null when the thread did not start from our outreach.
 */
export async function findOutreachThread(
  db: Db,
  companyId: string,
  headers: unknown,
  depth = 0,
): Promise<OutreachMessageRow | null> {
  const all = threadIds(headers);
  // Our message is at the start of `References`, the latest one at the end.
  const ids = [...new Set([...all.slice(0, MAX_THREAD_IDS_PER_END), ...all.slice(-MAX_THREAD_IDS_PER_END)])];
  if (ids.length === 0) return null;
  const rows = (await getMessagesByRfc822Ids(db, ids)).filter((row) => row.companyId === companyId);
  const latest = rows.sort((a, b) => ids.indexOf(b.messageId!) - ids.indexOf(a.messageId!))[0];
  return latest ?? findOutreachThreadByAnswer(db, ids, { companyId, depth });
}

/**
 * The outreach message behind one of our own answers. A mail client that sends
 * only `In-Reply-To` names our answer, not the outreach message.
 */
export async function findOutreachThreadByAnswer(
  db: Db,
  ids: string[],
  opts: { companyId?: string; depth?: number } = {},
): Promise<OutreachMessageRow | null> {
  const depth = opts.depth ?? 0;
  if (ids.length === 0 || depth >= MAX_THREAD_DEPTH) return null;
  const parent = alias(rk9EmailMessages, "parent");
  const answers = await db
    .select({ companyId: parent.companyId, headers: parent.headers })
    .from(rk9EmailMessages)
    .innerJoin(parent, and(eq(parent.id, rk9EmailMessages.inReplyToId), eq(parent.companyId, rk9EmailMessages.companyId)))
    .where(
      and(
        inArray(rk9EmailMessages.providerMessageId, ids),
        eq(rk9EmailMessages.direction, "outbound"),
        eq(rk9EmailMessages.routeKey, OUTREACH_ROUTE_KEY),
        opts.companyId ? eq(rk9EmailMessages.companyId, opts.companyId) : undefined,
      ),
    )
    .limit(MAX_THREAD_IDS_PER_END);
  for (const answer of answers) {
    const message = await findOutreachThread(db, answer.companyId, answer.headers, depth + 1);
    if (message) return message;
  }
  return null;
}

/**
 * Addresses that forbid this answer. A recipient on the GLOBAL outreach list
 * always does. The prospect's own address does too when the answer goes to the
 * same person or company: we wrote to info@, a person answered from their own
 * address, and the refusal is stored on info@. A dead info@ is not a refusal.
 */
export async function findOutreachReplyBlocks(
  db: Db,
  thread: OutreachMessageRow,
  recipients: string[],
  parentFrom: string,
): Promise<string[]> {
  const [prospect] = await db
    .select({ email: outreachProspects.email })
    .from(outreachProspects)
    .where(eq(outreachProspects.id, thread.prospectId));
  const to = recipients.map(normalizeEmail);
  const prospectEmail = prospect?.email ? normalizeEmail(prospect.email) : null;
  const domain = (address: string) => address.slice(address.lastIndexOf("@") + 1);
  const answersProspect =
    prospectEmail !== null &&
    to.some((address) => address === normalizeEmail(parentFrom) || domain(address) === domain(prospectEmail));
  const rows = await db
    .select({ email: outreachSuppressions.email, reason: outreachSuppressions.reason })
    .from(outreachSuppressions)
    .where(inArray(outreachSuppressions.email, answersProspect ? [...to, prospectEmail] : to));
  return rows.filter((row) => to.includes(row.email) || row.reason !== "bounce_hard").map((row) => row.email);
}

export interface OutreachReplyTarget {
  thread: OutreachMessageRow;
  /** The route of the address that the prospect wrote to. Null: that route is gone, so nothing may be sent. */
  route: RouteRow | null;
}

export function outreachAddress(route: Pick<RouteRow, "localPart" | "domain">): string {
  return `${route.localPart}@${route.domain}`.toLowerCase();
}

/** Null when `parent` is ordinary company mail and the normal send path applies. */
export async function resolveOutreachReply(
  db: Db,
  companyId: string,
  parent: Pick<MailRow, "routeKey" | "toAddresses" | "headers">,
): Promise<OutreachReplyTarget | null> {
  // A null key is a reply that came in before its sender identity had a route.
  if (parent.routeKey !== null && parent.routeKey !== OUTREACH_ROUTE_KEY) return null;
  const thread = await findOutreachThread(db, companyId, parent.headers);
  if (!thread) return null;
  const routes = await db
    .select()
    .from(emailRoutes)
    .where(and(eq(emailRoutes.companyId, companyId), eq(emailRoutes.routeKey, OUTREACH_ROUTE_KEY)));
  for (const address of parent.toAddresses.map(normalizeEmail)) {
    const route = routes.find((r) => r.localPart !== "*" && outreachAddress(r) === address);
    if (route) return { thread, route };
  }
  return { thread, route: null };
}

export type QueueOutreachReplyResult =
  | { ok: true; queued: true; messageId: string; providerMessageId: string }
  | { ok: false; reason: "suppressed"; addresses: string[] }
  | { ok: false; reason: "rate_limit"; scope: "agent" | "company" }
  | { ok: false; reason: "header_injection" | "invalid_address"; field: string }
  | { ok: false; reason: "unknown_route_key" };

/** Both opt-out lists. Checked when the answer is queued and again when it leaves. */
async function findBlocks(db: Db, thread: OutreachMessageRow, to: string[], parentFrom: string): Promise<string[]> {
  return [
    ...new Set([
      ...(await findSuppressed(db, thread.companyId, to)),
      ...(await findOutreachReplyBlocks(db, thread, to, parentFrom)),
    ]),
  ];
}

export async function queueOutreachReply(
  db: Db,
  input: {
    companyId: string;
    agentId: string | null;
    runId: string | null;
    parent: MailRow;
    target: OutreachReplyTarget;
    subject: string;
    bodyMarkdown: string;
  },
): Promise<QueueOutreachReplyResult> {
  const { companyId, agentId, runId, parent, target, subject } = input;
  const to = [parent.fromAddress];
  const from = target.route ? outreachAddress(target.route) : null;
  const audit = (status: string, extra: Partial<typeof emailOutboundAudit.$inferInsert> = {}) =>
    db.insert(emailOutboundAudit).values({
      companyId,
      agentId,
      runId,
      fromAddress: from ?? parent.toAddresses[0] ?? "?",
      toAddresses: to,
      subject,
      status,
      ...extra,
    });

  if (!from) {
    await audit("blocked_unknown_route");
    return { ok: false, reason: "unknown_route_key" };
  }
  const headerCheck = validateOutboundHeaders({ subject, to });
  if (!headerCheck.ok) {
    await audit(`blocked_${headerCheck.reason}`, { errorCode: headerCheck.field });
    return { ok: false, reason: headerCheck.reason, field: headerCheck.field };
  }
  const addresses = await findBlocks(db, target.thread, to, parent.fromAddress);
  if (addresses.length > 0) {
    await audit("blocked_suppression", { suppressionHit: true });
    return { ok: false, reason: "suppressed", addresses };
  }
  const [config] = await db.select().from(companyEmailConfig).where(eq(companyEmailConfig.companyId, companyId));
  const rate = await checkAndConsumeRateLimit(db, {
    companyId,
    agentId,
    perAgentPerDay: config?.maxPerAgentPerDay ?? DEFAULT_MAX_PER_AGENT_PER_DAY,
    perCompanyPerDay: config?.maxPerCompanyPerDay ?? DEFAULT_MAX_PER_COMPANY_PER_DAY,
  });
  if (!rate.ok) {
    await audit("blocked_rate_limit", { rateLimitHit: true, errorCode: rate.scope });
    return { ok: false, reason: "rate_limit", scope: rate.scope };
  }

  const providerMessageId = generateMessageId(from.slice(from.lastIndexOf("@") + 1));
  const { html, text } = renderMarkdown(input.bodyMarkdown);
  const [row] = await db
    .insert(rk9EmailMessages)
    .values({
      companyId,
      direction: "outbound",
      providerMessageId,
      inReplyToId: parent.id,
      issueId: parent.issueId,
      fromAddress: from,
      toAddresses: to,
      subject,
      bodyText: text,
      bodyHtmlSanitized: html,
      headers: { "message-id": providerMessageId, ...threadingHeaders(target.thread, parent) },
      routeKey: OUTREACH_ROUTE_KEY,
      assignedAgentId: agentId,
      status: "queued",
    })
    .returning({ id: rk9EmailMessages.id });
  await audit("queued", { providerMessageId });
  return { ok: true, queued: true, messageId: row.id, providerMessageId };
}

/**
 * `References` starts with our outreach message: `inbound.ts` finds the
 * prospect from it when they write again. The middle is cut when it is long.
 */
function threadingHeaders(thread: OutreachMessageRow, parent: MailRow): Record<string, string> {
  const [parentId] = messageIds((parent.headers as Record<string, unknown> | null)?.["message-id"]);
  const chain = [...new Set([thread.messageId!, ...threadIds(parent.headers), ...(parentId ? [parentId] : [])])];
  while (chain.length > 2 && chain.join(" ").length > MAX_REFERENCES_CHARS) chain.splice(1, 1);
  return { ...(parentId ? { "in-reply-to": parentId } : {}), references: chain.join(" ") };
}

const queuedReply = and(
  eq(rk9EmailMessages.direction, "outbound"),
  eq(rk9EmailMessages.routeKey, OUTREACH_ROUTE_KEY),
  eq(rk9EmailMessages.status, "queued"),
);

/** Same shape as `SendQueueItem` in scheduler.ts: the sender daemon does not see a difference. */
export interface ReplyQueueItem {
  id: string;
  envelopeFrom: string;
  envelopeTo: string;
  raw: string;
}

/** The queued answers, ready for the daemon. The last check before a mail leaves the building. */
export async function listReplyQueue(
  db: Db,
  opts: { limit: number; pausedIdentities: string[]; unsubscribeBaseUrl: string },
): Promise<ReplyQueueItem[]> {
  const paused = opts.pausedIdentities.map(normalizeEmail);
  const rows = await db
    .select()
    .from(rk9EmailMessages)
    .where(and(queuedReply, paused.length > 0 ? notInArray(rk9EmailMessages.fromAddress, paused) : undefined))
    .orderBy(asc(rk9EmailMessages.createdAt))
    .limit(opts.limit);

  const items: ReplyQueueItem[] = [];
  for (const row of rows) {
    const [parent] = row.inReplyToId
      ? await db.select().from(rk9EmailMessages).where(eq(rk9EmailMessages.id, row.inReplyToId))
      : [];
    const thread = parent ? await findOutreachThread(db, row.companyId, parent.headers) : null;
    if (!thread) {
      await failReply(db, row, "alkuperäistä viestiä ei enää ole", "failed_thread_missing");
      continue;
    }
    if ((await findBlocks(db, thread, row.toAddresses, parent.fromAddress)).length > 0) {
      await failReply(db, row, "vastaanottaja on estolistalla", "blocked_suppression");
      continue;
    }
    const stored = row.headers as Record<string, string>;
    const headers: Record<string, string> = { "Message-ID": row.providerMessageId, References: stored.references };
    if (stored["in-reply-to"]) headers["In-Reply-To"] = stored["in-reply-to"];
    if (thread.unsubscribeToken) {
      const unsubscribe = buildUnsubscribeHeaders(opts.unsubscribeBaseUrl, thread.unsubscribeToken);
      headers["List-Unsubscribe"] = unsubscribe.listUnsubscribe;
      headers["List-Unsubscribe-Post"] = unsubscribe.listUnsubscribePost;
    }
    const raw = buildRawMime({
      from: row.fromAddress,
      to: row.toAddresses,
      subject: row.subject ?? "",
      text: row.bodyText ?? "",
      html: row.bodyHtmlSanitized ?? "",
      headers,
    });
    items.push({
      id: row.id,
      envelopeFrom: row.fromAddress,
      envelopeTo: row.toAddresses[0],
      raw: Buffer.from(raw).toString("utf8"),
    });
  }
  return items;
}

/** The daemon's report on one answer. Null: no queued answer has this id. */
export async function reportReplySend(
  db: Db,
  id: string,
  report: ReportOutreachSendResult,
): Promise<{ id: string; status: string } | null> {
  const [row] = await db
    .select()
    .from(rk9EmailMessages)
    .where(and(eq(rk9EmailMessages.id, id), queuedReply));
  if (!row) return null;

  if (report.outcome === "sent") {
    const [sent] = await db
      .update(rk9EmailMessages)
      .set({ status: "sent", sentAt: report.sentAt ?? new Date(), errorMessage: null })
      .where(and(eq(rk9EmailMessages.id, id), queuedReply))
      .returning({ id: rk9EmailMessages.id, status: rk9EmailMessages.status });
    if (!sent) return null;
    await auditReply(db, row, "sent");
    return sent;
  }

  const error = `${report.smtpCode} ${report.response}`;
  if (
    classifySmtpCode(report.smtpCode) === "retry" &&
    Date.now() - row.createdAt.getTime() < REPLY_RETRY_WINDOW_MS
  ) {
    await db.update(rk9EmailMessages).set({ errorMessage: error }).where(eq(rk9EmailMessages.id, id));
    return { id, status: "queued" };
  }
  const why = `postipalvelin ei ottanut viestiä vastaan (SMTP ${report.smtpCode})`;
  return (await failReply(db, row, why, "failed_smtp", error)) ? { id, status: "failed" } : null;
}

/** A hard DSN for an answer that Postfix had accepted. False: `rfc822Id` is not an answer of ours. */
export async function markReplyBounced(db: Db, rfc822Id: string): Promise<boolean> {
  const [row] = await db
    .update(rk9EmailMessages)
    .set({ status: "bounced" })
    .where(
      and(
        eq(rk9EmailMessages.providerMessageId, rfc822Id),
        eq(rk9EmailMessages.direction, "outbound"),
        eq(rk9EmailMessages.routeKey, OUTREACH_ROUTE_KEY),
        eq(rk9EmailMessages.status, "sent"),
      ),
    )
    .returning();
  if (!row) return false;
  await tellIssue(db, row, "viesti palautui vastaanottajan palvelimelta");
  return true;
}

async function failReply(db: Db, row: MailRow, why: string, auditStatus: string, error = why): Promise<boolean> {
  const [failed] = await db
    .update(rk9EmailMessages)
    .set({ status: "failed", errorMessage: error })
    .where(and(eq(rk9EmailMessages.id, row.id), queuedReply))
    .returning({ id: rk9EmailMessages.id });
  if (!failed) return false;
  logger.warn({ companyId: row.companyId, messageId: row.id, auditStatus }, "outreach reply was not sent");
  await auditReply(db, row, auditStatus);
  await tellIssue(db, row, why);
  return true;
}

async function auditReply(db: Db, row: MailRow, status: string): Promise<void> {
  await db.insert(emailOutboundAudit).values({
    companyId: row.companyId,
    agentId: row.assignedAgentId,
    fromAddress: row.fromAddress,
    toAddresses: row.toAddresses,
    subject: row.subject,
    providerMessageId: row.providerMessageId,
    suppressionHit: status === "blocked_suppression",
    status,
  });
}

/**
 * The approver has only seen "queued", so a later failure must reach a human.
 * Never throws: the state of the mail is already stored.
 */
async function tellIssue(db: Db, row: MailRow, why: string): Promise<void> {
  if (!row.issueId) return;
  try {
    const body = `⚠️ Vastaus ei mennyt perille: ${why}.`;
    const [comment] = await db
      .insert(issueComments)
      .values({ companyId: row.companyId, issueId: row.issueId, body })
      .returning({ id: issueComments.id });
    await logActivity(db, {
      companyId: row.companyId,
      actorType: "system",
      actorId: "outreach-reply",
      action: "issue.comment_added",
      entityType: "issue",
      entityId: row.issueId,
      details: { commentId: comment.id, bodySnippet: body, source: "outreach.reply_failed" },
    });
  } catch (err) {
    logger.warn({ err, issueId: row.issueId }, "outreach reply: could not comment the failure on the issue");
  }
}
