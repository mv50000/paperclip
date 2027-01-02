// RK9-1396: sends our answer to an outreach reply from the outreach address
// that the prospect wrote to. The mail leaves through the same queue and the
// same Postfix as other outreach mail (`listSendQueue`), not through the
// company's own mail provider: outreach stays off the transactional mail account,
// and a company can send outreach without a `company_email_config` row.
//
// The queue row is the outbound `rk9_email_messages` row itself, so
// `in_reply_to_id` ties the answer to the issue's thread. See
// docs/implementation-notes/outreach-inbound.md, "Answering a reply".

import { and, asc, eq, inArray, min, ne, notInArray, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  companyEmailConfig,
  emailOutboundAudit,
  emailRoutes,
  issueComments,
  issues,
  outreachEvents,
  outreachMessages,
  outreachProspects,
  outreachSuppressions,
  rk9EmailMessages,
} from "@paperclipai/db";
import type { ReportOutreachSendResult } from "@paperclipai/shared";
import { logger } from "../../middleware/logger.js";
import { logActivity, type ActivityPublication } from "../activity-log.js";
import { buildRawMime } from "../email/mime.js";
import { checkAndConsumeRateLimit, releaseRateLimit } from "../email/rate-limiter.js";
import { renderMarkdown, validateOutboundHeaders } from "../email/render.js";
import { findSuppressed } from "../email/suppression.js";
import { visibleIssueCondition } from "../issue-visibility.js";
import { normalizeEmail } from "./logic.js";
import { buildUnsubscribeHeaders, generateMessageId } from "./message-format.js";
import { getMessagesByRfc822Ids } from "./messages.js";
import { MAX_SEND_ATTEMPTS, classifySmtpCode, isCountedAttempt, mailServerCode, retryDelayMs } from "./scheduler-logic.js";
import {
  correctSharedIssue,
  errorFields,
  inReportTransaction,
  plausibleSentAt,
  reportUnconfirmedSend,
  reportUndeliveredReply,
  type ReportTx,
  type SendClearance,
} from "./send-report.js";
import { isSenderPaused } from "./sender-pauses.js";

type MailRow = typeof rk9EmailMessages.$inferSelect;
type OutreachMessageRow = typeof outreachMessages.$inferSelect;
type RouteRow = typeof emailRoutes.$inferSelect;

/** Set on the inbound route of every sender identity (`ensureSenderReplyRoute`). */
const OUTREACH_ROUTE_KEY = "outreach";

/** Column defaults of `company_email_config`, for a company without a row there. */
const DEFAULT_MAX_PER_AGENT_PER_DAY = 50;
const DEFAULT_MAX_PER_COMPANY_PER_DAY = 500;

/**
 * Retry state of a queued answer, kept in the row's `headers`. The daemon polls
 * again at once after a non-empty queue, so without a delay a 4xx is a hot loop
 * and can deliver the same answer many times.
 */
const ATTEMPTS_KEY = "x-send-attempts";
/** ISO 8601 in UTC, so text order is time order. */
const RETRY_AT_KEY = "x-retry-at";

/**
 * RK9-1433: the day whose quota this answer used, so that a final failure can
 * give it back. Removed once the mail may have left.
 */
const QUOTA_DAY_KEY = "x-quota-day";
/** Set while the daemon has the answer. Still set at the next handout: its report never came. */
const UNREPORTED_KEY = "x-unreported";

/**
 * Codes that do not prove a refusal: a daemon older than RK9-1434 reports them also for a broken
 * connection (421, `sendMail`) and for an odd reply (451, `UNEXPECTED_SMTP_CODE`).
 */
const UNCERTAIN_SMTP_CODES = [421, 451];

const MAX_THREAD_IDS_PER_END = 20;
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
): Promise<OutreachMessageRow | null> {
  const all = threadIds(headers);
  // Our message is at the start of `References`, the latest one at the end.
  const ids = [...new Set([...all.slice(0, MAX_THREAD_IDS_PER_END), ...all.slice(-MAX_THREAD_IDS_PER_END)])];
  if (ids.length === 0) return null;
  const rows = (await getMessagesByRfc822Ids(db, ids)).filter((row) => row.companyId === companyId);
  const latest = rows.sort((a, b) => ids.indexOf(b.messageId!) - ids.indexOf(a.messageId!))[0];
  return latest ?? findOutreachThreadByAnswer(db, ids, companyId);
}

/**
 * The Message-IDs of the outreach messages behind our own answers. A mail client that
 * sends only `In-Reply-To` names our answer, not the outreach message. Our answer's
 * own `References` starts with the outreach message (`threadingHeaders`).
 */
export async function listThreadsOfAnswers(
  db: Db,
  ids: string[],
  companyId?: string,
): Promise<Array<{ companyId: string; messageId: string }>> {
  if (ids.length === 0) return [];
  const answers = await db
    .select({ companyId: rk9EmailMessages.companyId, headers: rk9EmailMessages.headers })
    .from(rk9EmailMessages)
    .where(
      and(
        inArray(rk9EmailMessages.providerMessageId, ids),
        eq(rk9EmailMessages.direction, "outbound"),
        eq(rk9EmailMessages.routeKey, OUTREACH_ROUTE_KEY),
        companyId ? eq(rk9EmailMessages.companyId, companyId) : undefined,
      ),
    )
    .limit(MAX_THREAD_IDS_PER_END);
  return answers.flatMap((answer) => {
    const [first] = messageIds((answer.headers as Record<string, unknown>).references);
    return first ? [{ companyId: answer.companyId, messageId: first }] : [];
  });
}

/** The outreach message behind one of our own answers. */
export async function findOutreachThreadByAnswer(
  db: Db,
  ids: string[],
  companyId?: string,
): Promise<OutreachMessageRow | null> {
  for (const thread of await listThreadsOfAnswers(db, ids, companyId)) {
    const rows = await getMessagesByRfc822Ids(db, [thread.messageId]);
    const message = rows.find((row) => row.companyId === thread.companyId);
    if (message) return message;
  }
  return null;
}

/** Our answers in the thread of this message. They have the same opt-out link. */
export async function listAnswers(db: Db, message: OutreachMessageRow) {
  if (!message.messageId) return [];
  return db
    .select({
      to: rk9EmailMessages.toAddresses,
      status: rk9EmailMessages.status,
      sentAt: rk9EmailMessages.sentAt,
      createdAt: rk9EmailMessages.createdAt,
    })
    .from(rk9EmailMessages)
    .where(
      and(
        eq(rk9EmailMessages.companyId, message.companyId),
        eq(rk9EmailMessages.direction, "outbound"),
        eq(rk9EmailMessages.routeKey, OUTREACH_ROUTE_KEY),
        // `failed` never arrived. The others have left or can have left.
        ne(rk9EmailMessages.status, "failed"),
        // `threadingHeaders` puts the message first.
        sql`split_part(${rk9EmailMessages.headers}->>'references', ' ', 1) = ${message.messageId}`,
      ),
    );
}

/**
 * RK9-1444: the addresses that our answers in the thread of this message went to. They
 * can differ from the address of the message.
 */
export async function listAnsweredAddresses(db: Db, message: OutreachMessageRow): Promise<string[]> {
  return [...new Set((await listAnswers(db, message)).flatMap((answer) => answer.to).map(normalizeEmail))];
}

/**
 * Addresses that forbid this answer. A recipient on the GLOBAL outreach list
 * always does. A refusal by the prospect does too when the answer goes to the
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
    .select({ email: outreachProspects.email, status: outreachProspects.status })
    .from(outreachProspects)
    .where(eq(outreachProspects.id, thread.prospectId));
  const to = recipients.map(normalizeEmail);
  const prospectEmail = prospect?.email ? normalizeEmail(prospect.email) : null;
  const domain = (address: string) => address.slice(address.lastIndexOf("@") + 1);
  const answersProspect = to.some(
    (address) =>
      address === normalizeEmail(parentFrom) || (prospectEmail !== null && domain(address) === domain(prospectEmail)),
  );
  const rows = await db
    .select({ email: outreachSuppressions.email, reason: outreachSuppressions.reason })
    .from(outreachSuppressions)
    .where(inArray(outreachSuppressions.email, answersProspect && prospectEmail ? [...to, prospectEmail] : to));
  const blocks = rows.filter((row) => to.includes(row.email) || row.reason !== "bounce_hard").map((row) => row.email);
  if (blocks.length > 0 || !answersProspect) return blocks;

  // The list knows only the address. A refusal must hold also after the
  // prospect's address is edited.
  const [refusal] = await db
    .select({ id: outreachEvents.id })
    .from(outreachEvents)
    .where(
      and(eq(outreachEvents.prospectId, thread.prospectId), inArray(outreachEvents.type, ["unsubscribe", "complaint"])),
    )
    .limit(1);
  const bounced = rows.some((row) => row.email === prospectEmail);
  const refused = refusal || prospect?.status === "unsubscribed" || (prospect?.status === "suppressed" && !bounced);
  return refused ? to : [];
}

export interface OutreachReplyTarget {
  thread: OutreachMessageRow;
  /** The route of the address that the prospect wrote to (`To` or `Cc`). Null: that route is gone, so nothing may be sent. */
  route: RouteRow | null;
}

export function outreachAddress(route: Pick<RouteRow, "localPart" | "domain">): string {
  return `${route.localPart}@${route.domain}`.toLowerCase();
}

/** Null when `parent` is ordinary company mail and the normal send path applies. */
export async function resolveOutreachReply(
  db: Db,
  companyId: string,
  parent: Pick<MailRow, "routeKey" | "toAddresses" | "ccAddresses" | "headers">,
): Promise<OutreachReplyTarget | null> {
  // A null key is a reply that came in before its sender identity had a route.
  if (parent.routeKey !== null && parent.routeKey !== OUTREACH_ROUTE_KEY) return null;
  const thread = await findOutreachThread(db, companyId, parent.headers);
  if (!thread) return null;
  const routes = await db
    .select()
    .from(emailRoutes)
    .where(and(eq(emailRoutes.companyId, companyId), eq(emailRoutes.routeKey, OUTREACH_ROUTE_KEY)));
  for (const address of [...parent.toAddresses, ...parent.ccAddresses].map(normalizeEmail)) {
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
      headers: {
        "message-id": providerMessageId,
        ...threadingHeaders(target.thread, parent),
        [QUOTA_DAY_KEY]: rate.windowStart.toISOString(),
      },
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

const queuedReply = () =>
  and(
    eq(rk9EmailMessages.direction, "outbound"),
    eq(rk9EmailMessages.routeKey, OUTREACH_ROUTE_KEY),
    eq(rk9EmailMessages.status, "queued"),
  );

/** Answers that wait for the daemon, for the queue depth metric. */
export async function countQueuedReplies(db: Db): Promise<number> {
  const [row] = await db.select({ count: sql<number>`count(*)` }).from(rk9EmailMessages).where(queuedReply());
  return Number(row?.count ?? 0);
}

/** When the answer that has waited longest was queued. Answers of paused senders do not count. */
export async function oldestQueuedReplyAt(db: Db, pausedIdentities: string[]): Promise<Date | null> {
  const paused = pausedIdentities.map(normalizeEmail);
  const [row] = await db
    .select({ at: min(rk9EmailMessages.createdAt) })
    .from(rk9EmailMessages)
    .where(and(queuedReply(), paused.length > 0 ? notInArray(rk9EmailMessages.fromAddress, paused) : undefined));
  return row?.at ?? null;
}

/** Same shape as `SendQueueItem` in scheduler.ts: the sender daemon does not see a difference. */
export interface ReplyQueueItem {
  id: string;
  attempt: number;
  envelopeFrom: string;
  envelopeTo: string;
  raw: string;
}

/** May this queued answer leave? Otherwise `stop` has the arguments of `stopReply`. */
async function checkReply(
  db: Db,
  row: MailRow,
): Promise<{ thread: OutreachMessageRow } | { stop: [why: string, auditStatus: string] }> {
  const [parent] = row.inReplyToId
    ? await db.select().from(rk9EmailMessages).where(eq(rk9EmailMessages.id, row.inReplyToId))
    : [];
  const thread = parent ? await findOutreachThread(db, row.companyId, parent.headers) : null;
  if (!thread) return { stop: ["alkuperäistä viestiä ei enää ole", "failed_thread_missing"] };
  if ((await findBlocks(db, thread, row.toAddresses, parent.fromAddress)).length > 0) {
    return { stop: ["vastaanottaja on estolistalla", "blocked_suppression"] };
  }
  return { thread };
}

/** As `clearMessage` in scheduler.ts, for one of our answers. Null: no answer has this id. */
export async function clearReply(db: Db, id: string): Promise<SendClearance | null> {
  const [row] = await db
    .select()
    .from(rk9EmailMessages)
    .where(
      and(
        eq(rk9EmailMessages.id, id),
        eq(rk9EmailMessages.direction, "outbound"),
        eq(rk9EmailMessages.routeKey, OUTREACH_ROUTE_KEY),
      ),
    );
  if (!row) return null;
  if (row.status !== "queued") return { send: false, reason: "not_queued" };
  if (await isSenderPaused(db, row.fromAddress)) {
    // The daemon gives this copy up, so the next handout must not take it for a mail that may have left: it
    // would keep the quota. Without `QUOTA_DAY_KEY` an earlier copy may have left, and its report can still come.
    await db
      .update(rk9EmailMessages)
      .set({ headers: sql`${rk9EmailMessages.headers} - ${UNREPORTED_KEY}::text` })
      .where(
        and(
          eq(rk9EmailMessages.id, id),
          queuedReply(),
          sql`${rk9EmailMessages.headers}->>${sql.raw(`'${QUOTA_DAY_KEY}'`)} is not null`,
        ),
      );
    return { send: false, reason: "sender_paused" };
  }
  const checked = await checkReply(db, row);
  if ("thread" in checked) return { send: true };
  await stopReply(db, row, ...checked.stop);
  return { send: false, reason: "not_contactable" };
}

/**
 * The queued answers, ready for the daemon. The last check before one of them
 * leaves the building is `clearReply` (RK9-1437).
 */
export async function listReplyQueue(
  db: Db,
  opts: { limit: number; now: Date; leaseUntil: Date; pausedIdentities: string[]; unsubscribeBaseUrl: string },
): Promise<ReplyQueueItem[]> {
  const paused = opts.pausedIdentities.map(normalizeEmail);
  const isDue = and(
    queuedReply(),
    sql`coalesce(${rk9EmailMessages.headers}->>${sql.raw(`'${RETRY_AT_KEY}'`)}, '') <= ${opts.now.toISOString()}`,
  );
  const rows = await db
    .select()
    .from(rk9EmailMessages)
    .where(
      and(
        isDue,
        paused.length > 0 ? notInArray(rk9EmailMessages.fromAddress, paused) : undefined,
      ),
    )
    .orderBy(asc(rk9EmailMessages.createdAt))
    .limit(opts.limit);

  const items: ReplyQueueItem[] = [];
  for (const row of rows) {
    const stored = row.headers as Record<string, string>;
    // RK9-1433: the daemon stopped before its report, so the mail may have left.
    if (stored[UNREPORTED_KEY]) delete stored[QUOTA_DAY_KEY];
    const checked = await checkReply(db, row);
    if ("stop" in checked) {
      const [why, auditStatus] = checked.stop;
      await stopReply(db, row, why, auditStatus, isDue);
      continue;
    }
    const { thread } = checked;
    // RK9-1399: reserved like a cold message, see `listSendQueue`.
    const [reserved] = await db
      .update(rk9EmailMessages)
      .set({ headers: { ...stored, [RETRY_AT_KEY]: opts.leaseUntil.toISOString(), [UNREPORTED_KEY]: "1" } })
      .where(and(eq(rk9EmailMessages.id, row.id), isDue))
      .returning({ id: rk9EmailMessages.id });
    if (!reserved) continue;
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
      attempt: Number(stored[ATTEMPTS_KEY] ?? 0) + 1,
      envelopeFrom: row.fromAddress,
      envelopeTo: row.toAddresses[0],
      raw: Buffer.from(raw).toString("utf8"),
    });
  }
  return items;
}

/**
 * RK9-1434: see `mayHaveLeft` in scheduler.ts. Here the queue marks the answer
 * `failed`, and `UNREPORTED_KEY` tells that the daemon had it at that moment.
 */
function mayHaveLeft(row: MailRow): boolean {
  if (row.status === "queued" || row.status === "unknown") return true;
  return row.status === "failed" && UNREPORTED_KEY in (row.headers as object);
}

/** The daemon's report on one answer. Null: no answer with this id waits for a report. */
export async function reportReplySend(
  db: Db,
  id: string,
  report: ReportOutreachSendResult,
): Promise<{ id: string; status: string } | null> {
  return inReportTransaction(db, async (tx, publications) => {
    const [row] = await tx
      .select()
      .from(rk9EmailMessages)
      .where(
        and(
          eq(rk9EmailMessages.id, id),
          eq(rk9EmailMessages.direction, "outbound"),
          eq(rk9EmailMessages.routeKey, OUTREACH_ROUTE_KEY),
        ),
      )
      .for("no key update");
    if (!row) return null;
    if (report.outcome === "sent") return settleHandedOver(tx, publications, row, report);
    if (row.status !== "queued") return null;

    const error = `${report.smtpCode} ${report.response}`;
    const stored = row.headers as Record<string, unknown>;
    const counted = Number(stored[ATTEMPTS_KEY] ?? 0);
    const isRetry = classifySmtpCode(report.smtpCode) === "retry";
    if (isRetry && isCountedAttempt(report.attempt, counted)) return { id, status: row.status };
    delete stored[UNREPORTED_KEY];
    // RK9-1434: a daemon that names the try reports a broken connection as `confirmed: false`, so its codes are certain.
    if (report.attempt === undefined && UNCERTAIN_SMTP_CODES.includes(report.smtpCode)) delete stored[QUOTA_DAY_KEY];
    const attempts = counted + 1;
    if (isRetry && attempts < MAX_SEND_ATTEMPTS) {
      const retryAt = new Date(Date.now() + retryDelayMs(attempts)).toISOString();
      await tx
        .update(rk9EmailMessages)
        .set({ errorMessage: error, headers: { ...stored, [ATTEMPTS_KEY]: attempts, [RETRY_AT_KEY]: retryAt } })
        .where(eq(rk9EmailMessages.id, id));
      return { id, status: "queued" };
    }
    const why = `postipalvelin ei ottanut viestiä vastaan (SMTP ${mailServerCode(report.smtpCode, report.response)})`;
    return (await failReply(tx, publications, row, why, "failed_smtp", { error })) ? { id, status: "failed" } : null;
  });
}

/** The mail server has the answer, or (`confirmed: false`) may have it. Either way it never goes out again. */
async function settleHandedOver(
  tx: ReportTx,
  publications: ActivityPublication[],
  row: MailRow,
  report: Extract<ReportOutreachSendResult, { outcome: "sent" }>,
): Promise<{ id: string; status: string } | null> {
  const status = report.confirmed === false ? "unknown" : "sent";
  if (!mayHaveLeft(row) || row.status === status) return null;
  const sentAt = plausibleSentAt(report.sentAt, row.createdAt, new Date());
  await tx
    .update(rk9EmailMessages)
    .set({
      status,
      sentAt,
      errorMessage: status === "sent" ? null : "the connection broke before the mail server answered",
    })
    .where(eq(rk9EmailMessages.id, row.id));
  await auditReply(tx, row, status);
  if (status === "sent") {
    // The issue already says that the answer did not arrive, or that nobody knows.
    if (row.status !== "queued") {
      await commentOnIssue(tx, publications, row, "✅ Korjaus: vastaus lähti sittenkin.");
      await correctSharedIssue(tx, publications, { companyId: row.companyId, messageId: row.id });
    }
  } else if (await hasOpenIssue(tx, row)) {
    await commentOnIssue(
      tx,
      publications,
      row,
      `⚠️ Ei tiedetä, lähtikö vastaus. Yhteys postipalvelimeen katkesi kesken, eikä vastausta lähetetä uudelleen. Hae rk9-prodin postilokista Message-ID \`${row.providerMessageId}\`. Jos sitä ei ole lokissa, vastaa uudelleen.`,
    );
  } else {
    await reportUnconfirmedSend(tx, publications, {
      companyId: row.companyId,
      messageId: row.id,
      rfc822Id: row.providerMessageId,
      handedOverAt: sentAt,
    });
  }
  return { id: row.id, status };
}

/** RK9-1437: the answer did not arrive. On its own issue when that is open, otherwise on the shared one. */
async function reportNotDelivered(
  tx: ReportTx,
  publications: ActivityPublication[],
  row: MailRow,
  why: string,
): Promise<void> {
  if (await hasOpenIssue(tx, row)) {
    await commentOnIssue(tx, publications, row, `⚠️ Vastaus ei mennyt perille: ${why}.`);
    return;
  }
  const [replyIssue] = row.issueId
    ? await tx.select({ identifier: issues.identifier }).from(issues).where(eq(issues.id, row.issueId))
    : [];
  await reportUndeliveredReply(tx, publications, {
    companyId: row.companyId,
    messageId: row.id,
    rfc822Id: row.providerMessageId,
    why,
    replyIssue: replyIssue?.identifier ?? null,
  });
}

/** Nobody reads a comment on a closed or hidden issue, and the digest does not name it. */
async function hasOpenIssue(tx: Db, row: MailRow): Promise<boolean> {
  if (!row.issueId) return false;
  const open = await tx
    .select({ id: issues.id })
    .from(issues)
    .where(and(eq(issues.id, row.issueId), notInArray(issues.status, ["done", "cancelled"]), visibleIssueCondition()));
  return open.length > 0;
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
        // RK9-1434: the bounce proves that an `unknown` answer had left.
        inArray(rk9EmailMessages.status, ["sent", "unknown"]),
      ),
    )
    .returning();
  if (!row) return false;
  try {
    await inReportTransaction(db, (tx, publications) =>
      reportNotDelivered(tx, publications, row, "viesti palautui vastaanottajan palvelimelta"),
    );
  } catch (err) {
    // The relay does not try again, so the stored bounce must stay.
    logger.warn({ ...errorFields(err), issueId: row.issueId }, "outreach reply: could not tell about the bounce on an issue");
  }
  return true;
}

/**
 * The state, the audit row, the comment and the quota change together or not at
 * all (RK9-1434): a caller that gets an error can do the whole step again.
 */
async function failReply(
  tx: ReportTx,
  publications: ActivityPublication[],
  row: MailRow,
  why: string,
  auditStatus: string,
  /** `condition` must still hold (RK9-1437), for example that no other poll has taken the answer. */
  { error = why, condition }: { error?: string; condition?: SQL } = {},
): Promise<boolean> {
  const { [QUOTA_DAY_KEY]: quotaDay, ...headers } = row.headers as Record<string, unknown>;
  const [failed] = await tx
    .update(rk9EmailMessages)
    .set({ status: "failed", errorMessage: error, headers })
    .where(and(eq(rk9EmailMessages.id, row.id), queuedReply(), condition))
    .returning({ id: rk9EmailMessages.id });
  if (!failed) return false;
  logger.warn({ companyId: row.companyId, messageId: row.id, auditStatus }, "outreach reply was not sent");
  await auditReply(tx, row, auditStatus);
  await reportNotDelivered(tx, publications, row, why);
  const windowStart = typeof quotaDay === "string" ? new Date(quotaDay) : null;
  if (windowStart && !Number.isNaN(windowStart.getTime())) {
    await releaseRateLimit(tx, { companyId: row.companyId, agentId: row.assignedAgentId, windowStart });
  }
  return true;
}

/** For the queue: an answer that could not be stopped now waits for the next poll and does not block the others. */
async function stopReply(db: Db, row: MailRow, why: string, auditStatus: string, condition?: SQL): Promise<void> {
  try {
    await inReportTransaction(db, (tx, publications) =>
      failReply(tx, publications, row, why, auditStatus, { condition }),
    );
  } catch (err) {
    logger.error({ ...errorFields(err), companyId: row.companyId, messageId: row.id, auditStatus }, "outreach reply: could not stop the answer");
  }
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

/** The approver has only seen "queued", so a later failure must reach a human. */
async function commentOnIssue(
  tx: Db,
  publications: ActivityPublication[],
  row: MailRow,
  body: string,
): Promise<void> {
  if (!row.issueId) return;
  const [comment] = await tx
    .insert(issueComments)
    .values({ companyId: row.companyId, issueId: row.issueId, body })
    .returning({ id: issueComments.id });
  await logActivity(
    tx,
    {
      companyId: row.companyId,
      actorType: "system",
      actorId: "outreach-reply",
      action: "issue.comment_added",
      entityType: "issue",
      entityId: row.issueId,
      details: { commentId: comment.id, bodySnippet: body, source: "outreach.reply_failed" },
    },
    publications,
  );
}
