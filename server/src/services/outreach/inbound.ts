// RK9-195: inbound outreach-domain mail (replies, DSN bounces, `unsub@`) →
// prospect state machine, via the existing `recordEvent` orchestration
// (events.ts) — no new tables, no new state machine. See
// docs/implementation-notes/outreach-inbound.md for the full design.

import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { emailRoutes } from "@paperclipai/db";
import { OUTREACH_HUMAN_THREAD_REPLY_KEY } from "@paperclipai/shared";
import { logger } from "../../middleware/logger.js";
import { logActivity } from "../activity-log.js";
import { createInboundRouter, extractReferencedMessageIds, type InboundEmailEvent } from "../email/inbound-router.js";
import {
  bouncedRecipients,
  classifyInboundOutreachMail,
  classifyDsnSeverity,
  extractOriginalMessageId,
  isAuthenticatedSender,
  isHumanThreadReply,
  parseDeliveryStatusFields,
} from "./inbound-classify.js";
import { parseInboundMime, type ParsedInboundMail } from "./inbound-mime.js";
import { normalizeEmail } from "./logic.js";
import { verifyApprovedContent } from "./approved-content.js";
import { dsnAddress } from "./bounced-address.js";
import { getMessage, getMessageByRfc822Id, getMessagesByRfc822Ids } from "./messages.js";
import { recordOptOut, recordOptOutOfDeleted } from "./opt-out.js";
import { findOptOutKeyByThread } from "./opt-out-keys.js";
import { openOptOutReview, reviewThreadSender } from "./opt-out-review.js";
import { getProspect, isProspectEmail } from "./prospects.js";
import { findOutreachThreadByAnswer, markReplyBounced } from "./reply-send.js";
import { recordEvent } from "./events.js";
import { errorFields } from "./send-report.js";
import { addOutreachSuppression } from "./suppressions.js";
import { separateWrites } from "./write-attempts.js";

// RK9-195 verifier H2: hard cap on how many `References`/`In-Reply-To`
// candidates we'll ever look up per inbound message, independent of the
// (also capped, see inbound-mime.ts) header length — bounds the batched
// query below to a single small `IN (...)`.
const MAX_THREADING_CANDIDATES = 20;

export type OutreachInboundOutcome =
  | "self_loop_dropped"
  | "auto_reply_ignored"
  | "unsubscribed_by_thread"
  | "unsubscribed_by_email"
  | "unsubscribe_skipped_no_sender"
  | "unsubscribe_skipped_unauthenticated"
  | "bounce_recorded"
  | "dsn_ignored_not_a_bounce"
  | "dsn_unmatched"
  | "reply_recorded"
  | "reply_unmatched";

export interface ProcessInboundResult {
  outcome: OutreachInboundOutcome;
  detail?: Record<string, unknown>;
}

interface ThreadMatch {
  companyId: string;
  prospectId: string;
  messageId: string;
  message: Awaited<ReturnType<typeof getMessagesByRfc822Ids>>[number];
}

/** The Message-IDs that the mail refers to, most recent first. */
function threadingCandidates(parsed: ParsedInboundMail): string[] {
  return extractReferencedMessageIds(parsed.headers).slice(0, MAX_THREADING_CANDIDATES);
}

/** Tries each referenced Message-ID against `outreach_messages`, in one batched query. */
async function resolveByThreading(db: Db, candidates: string[]): Promise<ThreadMatch | null> {
  if (candidates.length === 0) return null;
  const rows = await getMessagesByRfc822Ids(db, candidates);
  if (rows.length === 0) {
    // RK9-1396: the prospect answers our answer, and names only that one.
    const message = await findOutreachThreadByAnswer(db, candidates);
    return message && { companyId: message.companyId, prospectId: message.prospectId, messageId: message.id, message };
  }
  const byMessageId = new Map(rows.map((r) => [r.messageId, r]));
  for (const candidate of candidates) {
    const message = byMessageId.get(candidate);
    if (message) {
      return {
        companyId: message.companyId,
        prospectId: message.prospectId,
        messageId: message.id,
        message,
      };
    }
  }
  return null;
}

/**
 * RK9-1368: payload of a threaded reply. The marker takes an earlier hard
 * bounce of the same message out of the auto-pause rate (`bounces.ts`). A
 * failed lookup leaves it out and never costs us the reply itself.
 *
 * The message row does not hold its recipient, and agent keys can edit a
 * prospect's address. The approval fingerprint covers the recipient, so it
 * tells whether the prospect still has the address the message went to; a row
 * without a fingerprint, or with another address, gets no marker.
 */
async function replyPayload(db: Db, thread: ThreadMatch, parsed: ParsedInboundMail): Promise<Record<string, unknown>> {
  try {
    const prospect = await getProspect(db, thread.companyId, thread.prospectId);
    const { subject, bodyText, bodyHtml, inReplyTo, approvedContentHash } = thread.message;
    const recipientEmail = prospect?.email ?? null;
    const approved = verifyApprovedContent(approvedContentHash, { subject, bodyText, bodyHtml, inReplyTo, recipientEmail });
    if (!approved.ok || approved.legacy) return {};
    const { website } = (prospect?.enrichment ?? {}) as { website?: { url?: unknown } | null };
    const websiteUrls = [website?.url, prospect?.sourceUrl];
    const human = isHumanThreadReply(parsed, { subject, recipientEmail, websiteUrls });
    return human ? { [OUTREACH_HUMAN_THREAD_REPLY_KEY]: true } : {};
  } catch (err) {
    logger.warn({ err, messageId: thread.messageId }, "outreach inbound: could not check whether the reply is the prospect's own");
    return {};
  }
}

/**
 * RK9-235: which company a reply was addressed TO, even when we cannot tell
 * which prospect it came FROM.
 *
 * Threading answers "which prospect"; the recipient answers "which company".
 * Losing the first does not cost us the second: every company has its own local
 * part on the shared outreach domain (`saatavilla@outreach.rk9.fi` is SAA's and
 * nobody else's), so this is the same recipient-based lookup all normal inbound
 * mail uses. The cross-company misrouting `outreach-inbound.md` warns about
 * comes from guessing a PROSPECT from the SENDER address — a different question
 * with a different answer, and this does not do it.
 */
async function resolveCompanyByRecipient(db: Db, to: string[]): Promise<string | null> {
  for (const addr of to) {
    const at = addr.lastIndexOf("@");
    if (at <= 0) continue;
    const localPart = addr.slice(0, at).replace(/^.*</, "").toLowerCase();
    const domain = addr.slice(at + 1).replace(/>.*$/, "").toLowerCase();
    const [route] = await db
      .select({ companyId: emailRoutes.companyId })
      .from(emailRoutes)
      .where(
        and(
          eq(emailRoutes.domain, domain),
          eq(emailRoutes.localPart, localPart),
        ),
      );
    if (route) return route.companyId;
  }
  return null;
}

/**
 * RK9-235: record THAT an unthreadable reply arrived, never what it said.
 *
 * Phase 1 is measurement only: we do not yet know whether this happens at all,
 * because `reply_unmatched` was returned in the HTTP response and logged
 * nowhere — Postfix saw a successful delivery, the receiver exited 0 and
 * Paperclip answered 200, so a dropped reply was invisible at every layer.
 *
 * The count lives in `activity_log`, not in a module-level variable: an
 * in-memory counter resets on every restart, which is exactly how the LLM
 * portfolio-manager watchdog spent days reporting a confident zero. Metadata
 * only (sender, recipient, subject, message-id) — deciding whether to keep the
 * BODY is phase 2, and it carries its own spam-ingestion and retention
 * questions that this ticket deliberately does not answer.
 */
async function recordUnmatchedReply(db: Db, parsed: ParsedInboundMail): Promise<void> {
  logger.warn(
    { from: parsed.from, to: parsed.to, subject: parsed.subject, messageId: parsed.messageId },
    "outreach inbound: reply could not be threaded to a sent message — dropped (RK9-235)",
  );
  // Everything below is measurement, and measurement must never decide whether
  // a mail was accepted. The warn line above is already on disk; if the lookup
  // or the insert fails, we log that and return normally rather than letting an
  // observability error propagate into the delivery outcome.
  try {
    const companyId = await resolveCompanyByRecipient(db, parsed.to);
    if (!companyId) {
      // Addressed to something we do not own a route for — nothing to
      // attribute it to, so the warn line above is the whole record.
      return;
    }
    await logActivity(db, {
      companyId,
      actorType: "system",
      actorId: "outreach-inbound",
      action: "outreach.reply_unmatched",
      entityType: "outreach_reply",
      entityId: parsed.messageId ?? "(no message-id)",
      details: {
        from: parsed.from,
        to: parsed.to,
        subject: parsed.subject || "(ei aihetta)",
      },
    });
  } catch (err) {
    logger.warn({ err }, "outreach inbound: could not record unmatched reply");
  }
}

/**
 * Hands the reply to the existing CS-desk inbound pipeline
 * (`inbound-router.ts`), which is what durably stores the body — the
 * `outreach_events` row records only that a reply happened, never what it said.
 *
 * RK9-234: this was documented as "purely additive" and safe to no-op, on the
 * assumption that `recordEvent` had already recorded the reply. It had not. The
 * router rejected every outreach reply on the recipient-domain check and then
 * refused to store anything without a route, so the RK9-198 pilot's first reply
 * (17.9.2026) was counted and discarded. Both halves are fixed: the tenant is
 * proven by threading (`tenantResolvedBy: "thread"`), and the router persists
 * before it routes.
 */
async function attemptCsAgentHandoff(db: Db, thread: ThreadMatch, parsed: ParsedInboundMail): Promise<void> {
  const { companyId, prospectId } = thread;
  const event: InboundEmailEvent = {
    type: "email.received",
    created_at: new Date().toISOString(),
    data: {
      email_id: parsed.messageId ?? undefined,
      from: parsed.from,
      to: parsed.to,
      cc: parsed.cc,
      subject: parsed.subject || "(ei aihetta)",
      text: parsed.text,
      html: parsed.html,
      headers: parsed.headers,
    },
  };
  // `thread`: companyId came from threading this reply back to the outreach
  // message we sent, which carries its own company_id. Without this the router
  // re-checked the recipient domain against the company's OWN domain and
  // rejected every outreach reply, because they all arrive at the shared
  // `outreach.rk9.fi` — that is how the pilot's first reply was lost
  // (17.9.2026, see docs/implementation-notes/outreach-inbound.md).
  const result = await createInboundRouter(db).handleEvent(companyId, event, {
    tenantResolvedBy: "thread",
    outreachProspectId: prospectId,
  });
  if (!result.ok) {
    logger.warn({ companyId, reason: result.reason }, "outreach inbound: CS-desk handoff rejected the reply");
    return;
  }
  if (result.status === "stored_unrouted") {
    // The body is safe (rk9_email_messages), but nobody owns it. Surfaced as
    // `outreach_inbound_unrouted` in /metrics and as a line in the daily
    // digest — this repo does not call Telegram itself (see
    // docs/implementation-notes/outreach-metrics.md).
    logger.warn(
      { companyId, from: parsed.from },
      "outreach inbound: reply stored but no route — add an email_routes row for the outreach domain",
    );
  }
}

/** Logs (never throws) when `recordEvent`'s side effects didn't apply — RK9-195 verifier L1: this used to be discarded silently at every call site. */
function logIfEventNotRecorded(result: { ok: boolean; reason?: string }, context: Record<string, unknown>): void {
  if (!result.ok) {
    logger.warn({ ...context, reason: result.reason }, "outreach inbound: recordEvent did not apply");
  }
}

const NOT_RECORDED_IN_FULL = "outreach inbound: an opt-out was not recorded in full";

/**
 * A mail to `unsub@` that refers to one of our mails. False when we know none of them.
 *
 * A mail can name two threads, one of them of a deleted prospect (RK9-1450). When the writes
 * for the live prospect fail, the key of the other thread does not stand in for them: both
 * are tried, and the failure is thrown at the end.
 */
async function optOutByThread(db: Db, parsed: ParsedInboundMail): Promise<boolean> {
  const candidates = threadingCandidates(parsed);
  const thread = await resolveByThreading(db, candidates);
  let failure: { err: unknown } | null = null;
  if (thread) {
    const { companyId, prospectId, messageId } = thread;
    try {
      const result = await recordOptOut(
        db,
        companyId,
        { prospectId, messageId, type: "unsubscribe", payload: { via: "inbound_unsub_mailto" } },
        { sender: parsed.from },
      );
      logIfEventNotRecorded(result, { companyId, messageId, type: "unsubscribe" });
      if (result.ok) {
        await reviewThreadSender(db, parsed, thread);
        return true;
      }
    } catch (err) {
      failure = { err };
      // With the id, a human can record the opt-out by hand.
      logger.error({ ...errorFields(err), companyId, messageId }, NOT_RECORDED_IN_FULL);
    }
  }

  // Somebody has deleted the prospect, before this mail or during the writes above.
  const own = thread?.message.messageId ? await findOptOutKeyByThread(db, [thread.message.messageId]) : null;
  const named = await findOptOutKeyByThread(db, candidates);
  const keys = [own, named?.id === own?.id ? null : named].filter((key) => key !== null);

  const writes = separateWrites();
  for (const key of keys) {
    const ids = { companyId: key.companyId, messageId: key.id };
    await writes.attempt(async () => {
      try {
        await recordOptOutOfDeleted(db, key, { sender: parsed.from });
      } catch (err) {
        logger.error({ ...errorFields(err), ...ids }, NOT_RECORDED_IN_FULL);
        throw err;
      }
      logger.info(ids, "outreach inbound: recorded the opt-out of a deleted prospect");
    });
  }
  // As below for a mail without a thread: the signature proves the sender.
  const { from } = parsed;
  if (keys.length > 0 && from && isAuthenticatedSender(parsed)) {
    await writes.attempt(() =>
      addOutreachSuppression(db, {
        email: normalizeEmail(from),
        reason: "unsubscribe",
        sourceCompanyId: keys[0].companyId,
        note: "inbound unsub@ mailto (deleted prospect)",
      }),
    );
  }
  for (const key of keys) await reviewThreadSender(db, parsed, { companyId: key.companyId, prospectId: key.id });

  // When the message is gone, the prospect was deleted during the writes, and the delete left a
  // key for what was not on the list. A key alone proves nothing: somebody can have restored
  // the prospect.
  if (thread && failure) {
    const { err } = failure;
    const message = await writes.attempt(() => getMessage(db, thread.companyId, thread.messageId));
    if (message !== null) {
      await reviewThreadSender(db, parsed, thread);
      await writes.attempt(() => Promise.reject(err));
    }
  }
  writes.throwIfAnyFailed();
  return keys.length > 0;
}

export async function processOutreachInboundMail(
  db: Db,
  rawMime: Buffer,
  opts: { ownDomains: string[] },
): Promise<ProcessInboundResult> {
  const parsed = await parseInboundMime(rawMime);
  const kind = classifyInboundOutreachMail({
    from: parsed.from,
    to: parsed.to,
    cc: parsed.cc,
    headers: parsed.headers,
    contentType: parsed.contentType,
    ownDomains: opts.ownDomains,
  });

  switch (kind) {
    case "self_loop": {
      logger.warn({ from: parsed.from, to: parsed.to, cc: parsed.cc }, "outreach inbound: dropped same-domain loop");
      return { outcome: "self_loop_dropped" };
    }

    case "auto_reply": {
      return { outcome: "auto_reply_ignored" };
    }

    case "unsubscribe": {
      if (await optOutByThread(db, parsed)) return { outcome: "unsubscribed_by_thread" };
      // No threading header (typical for a bare `mailto:unsub@` send) — the
      // suppression list is GLOBAL and keyed on the e-mail alone, so a
      // specific prospect/company match isn't required to honour the opt-out.
      // `From` is mail-header content that anyone can forge, and `unsub@` is a
      // public address (published in the `List-Unsubscribe` header until
      // RK9-272), so the sender's domain must have signed the mail
      // (`isAuthenticatedSender`). A request that we do not apply goes to a
      // human: the sender got a 250 and believes that it succeeded.
      const { ownDomains } = opts;
      if (!parsed.from) {
        const reviewIssueIds = await openOptOutReview(db, { parsed, reason: "no_sender", ownDomains });
        return { outcome: "unsubscribe_skipped_no_sender", detail: { reviewIssueIds } };
      }
      if (!isAuthenticatedSender(parsed)) {
        logger.warn(
          { from: parsed.from, to: parsed.to, cc: parsed.cc, dkimDomain: parsed.dkimDomain },
          "outreach inbound: skipped unsub@ suppression-by-email, no DKIM pass aligned with From",
        );
        const reviewIssueIds = await openOptOutReview(db, { parsed, reason: "unauthenticated", ownDomains });
        return { outcome: "unsubscribe_skipped_unauthenticated", detail: { reviewIssueIds } };
      }
      const email = normalizeEmail(parsed.from);
      const { created, reasonChanged } = await addOutreachSuppression(db, {
        email,
        reason: "unsubscribe",
        note: "inbound unsub@ mailto (no message threading)",
      });
      // We wrote to info@, a person answered from their own address: the entry
      // above stops nothing, so a human must find the address that we used.
      // Runs for a repeated request too: the first issue may be closed already.
      if (!(await isProspectEmail(db, email))) {
        const senderJustListed = created || reasonChanged;
        await openOptOutReview(db, { parsed, reason: "sender_not_a_prospect", ownDomains, senderJustListed });
      }
      return { outcome: "unsubscribed_by_email" };
    }

    case "dsn": {
      const fields = parseDeliveryStatusFields(parsed.text ?? "");
      const severity = classifyDsnSeverity(fields);
      if (!severity) return { outcome: "dsn_ignored_not_a_bounce", detail: { action: fields.action } };
      const originalMessageId = extractOriginalMessageId(parsed.rfc822AttachmentText, parsed.references);
      if (!originalMessageId) return { outcome: "dsn_unmatched", detail: { reason: "no_original_message_id" } };
      const message = await getMessageByRfc822Id(db, originalMessageId);
      if (!message) {
        // RK9-1396: a bounced answer puts its issue back on the digest.
        if (severity === "bounce_hard" && (await markReplyBounced(db, originalMessageId))) {
          return { outcome: "bounce_recorded", detail: { severity } };
        }
        return { outcome: "dsn_unmatched", detail: { reason: "message_not_found", originalMessageId } };
      }
      // RK9-1440: somebody can have given the prospect a new address since the mail left.
      const address = await dsnAddress(db, message, bouncedRecipients(parsed.text ?? "", parsed.rfc822AttachmentText));
      if (!address && severity === "bounce_hard") {
        logger.warn({ messageId: message.id }, "outreach inbound: a bounce of a message whose recipient may have changed");
      }
      const result = await recordEvent(
        db,
        message.companyId,
        {
          prospectId: message.prospectId,
          messageId: message.id,
          type: severity,
          payload: { action: fields.action, status: fields.status, diagnosticCode: fields.diagnosticCode },
        },
        { address },
      );
      logIfEventNotRecorded(result, { companyId: message.companyId, messageId: message.id, type: severity });
      return { outcome: "bounce_recorded", detail: { severity } };
    }

    case "reply": {
      const thread = await resolveByThreading(db, threadingCandidates(parsed));
      if (!thread) {
        await recordUnmatchedReply(db, parsed);
        return { outcome: "reply_unmatched" };
      }
      const result = await recordEvent(db, thread.companyId, {
        prospectId: thread.prospectId,
        messageId: thread.messageId,
        type: "reply",
        payload: await replyPayload(db, thread, parsed),
      });
      logIfEventNotRecorded(result, { companyId: thread.companyId, messageId: thread.messageId, type: "reply" });
      try {
        await attemptCsAgentHandoff(db, thread, parsed);
      } catch (err) {
        logger.warn({ err, companyId: thread.companyId }, "outreach inbound: CS-desk handoff failed");
      }
      return { outcome: "reply_recorded" };
    }
  }
}
