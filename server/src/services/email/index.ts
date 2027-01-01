// Outbound orchestration. Single entrypoint `sendEmail` runs:
//   1. Look up company_email_config and route (must be 'verified' + known route_key)
//   2. Validate outbound headers (no CRLF, valid addresses)
//   3. Check suppression list — any hit blocks the send
//   4. Render markdown → html+text
//   5. Resolve resend.api_key from company secrets, build the provider
//   6. Atomic rate-limit check (per-agent + per-company, or the reserved quota
//      of system mail). Given back when the provider refuses the send.
//   7. Send via the configured provider (createMailProvider; default resend)
//   8. Persist to rk9_email_messages + email_outbound_audit
// Each blocking step also writes a row to email_outbound_audit so we have a
// complete audit trail (rate limits, suppression, header injection attempts).

import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  companyEmailConfig,
  rk9EmailMessages,
  emailOutboundAudit,
  emailRoutes,
} from "@paperclipai/db";
import { secretService } from "../secrets.js";
import { logger } from "../../middleware/logger.js";
import { createMailProvider } from "./provider.js";
import { checkAndConsumeRateLimit, consumeReservedQuota, type ReservedQuota } from "./rate-limiter.js";
import { findSuppressed } from "./suppression.js";
import { buildFromAddress, renderMarkdown, validateOutboundHeaders } from "./render.js";
import {
  findOutreachReplyBlocks,
  findOutreachThread,
  queueOutreachReply,
  resolveOutreachReply,
} from "../outreach/reply-send.js";

const RESEND_API_KEY_SECRET = "resend.api_key";

/** Sender of management mail without a route. The provider has verified the whole domain. */
const NOREPLY_LOCAL_PART = "noreply";

export interface SendEmailInput {
  companyId: string;
  agentId: string | null;
  runId: string | null;
  routeKey: string;
  to: string[];
  cc?: string[];
  subject: string;
  bodyMarkdown: string;
  replyTo?: string | null;
  // Threading: when replying, the orchestrator pulls headers/subject prefix
  // from the parent message.
  inReplyToMessageId?: string | null;
  templateKey?: string | null;
  /**
   * System mail only: count this send against its reserved quota, not against
   * the agent and company quotas. Set it in server code. Never take it from a
   * request or from `templateKey`, which the caller of the API controls.
   */
  quota?: ReservedQuota;
  /**
   * Mail to our own management: when the company has no route for `routeKey`,
   * send from `noreply@` instead of refusing (RK9-1433). Set it in server code
   * only. A route carries the approval gate, so no request may skip it.
   */
  routeOptional?: true;
}

export type SendEmailResult =
  /** `queued`: an answer to an outreach reply, which the outreach sender daemon sends in a moment (RK9-1396). */
  | { ok: true; messageId: string; providerMessageId: string; queued?: true }
  | { ok: false; reason: "domain_not_verified" | "suppressed"; addresses?: string[] }
  | { ok: false; reason: "rate_limit"; scope: "agent" | "company" | "recipient" | ReservedQuota }
  | { ok: false; reason: "header_injection" | "invalid_address"; field: string }
  | { ok: false; reason: "unknown_route_key" }
  | { ok: false; reason: "missing_api_key" }
  | { ok: false; reason: "provider_error"; status: number; errorCode: string | null };

export interface ReplyEmailInput {
  companyId: string;
  agentId: string | null;
  runId: string | null;
  inReplyToMessageId: string;
  bodyMarkdown: string;
}

export type ReplyEmailResult =
  | SendEmailResult
  | { ok: false; reason: "parent_not_found" }
  | { ok: false; reason: "parent_not_inbound" };

export interface EmailService {
  sendEmail(input: SendEmailInput): Promise<SendEmailResult>;
  replyToMessage(input: ReplyEmailInput): Promise<ReplyEmailResult>;
}

export function createEmailService(db: Db): EmailService {
  const secrets = secretService(db);

  async function audit(args: {
    companyId: string;
    agentId: string | null;
    runId: string | null;
    fromAddress: string;
    toAddresses: string[];
    subject: string;
    templateKey: string | null;
    suppressionHit?: boolean;
    rateLimitHit?: boolean;
    providerMessageId?: string | null;
    status: string;
    errorCode?: string | null;
  }) {
    await db.insert(emailOutboundAudit).values({
      companyId: args.companyId,
      agentId: args.agentId,
      runId: args.runId,
      fromAddress: args.fromAddress,
      toAddresses: args.toAddresses,
      subject: args.subject,
      templateKey: args.templateKey,
      suppressionHit: args.suppressionHit ?? false,
      rateLimitHit: args.rateLimitHit ?? false,
      providerMessageId: args.providerMessageId ?? null,
      status: args.status,
      errorCode: args.errorCode ?? null,
    });
  }

  async function sendEmail(input: SendEmailInput): Promise<SendEmailResult> {
    // 1. Config + route
    const [config] = await db
      .select()
      .from(companyEmailConfig)
      .where(eq(companyEmailConfig.companyId, input.companyId));
    if (!config) {
      return { ok: false, reason: "domain_not_verified" };
    }
    if (config.status !== "verified") {
      await audit({
        companyId: input.companyId,
        agentId: input.agentId,
        runId: input.runId,
        fromAddress: `${input.routeKey}@${config.sendingDomain ?? "?"}`,
        toAddresses: input.to,
        subject: input.subject,
        templateKey: input.templateKey ?? null,
        status: "blocked_domain_not_verified",
      });
      return { ok: false, reason: "domain_not_verified" };
    }

    const [route] = await db
      .select()
      .from(emailRoutes)
      .where(
        and(
          eq(emailRoutes.companyId, input.companyId),
          eq(emailRoutes.domain, config.sendingDomain),
          eq(emailRoutes.routeKey, input.routeKey),
        ),
      );
    if (!route && !input.routeOptional) {
      logger.error(
        { companyId: input.companyId, routeKey: input.routeKey, domain: config.sendingDomain },
        "email not sent: the company has no such route on its sending domain",
      );
      await audit({
        companyId: input.companyId,
        agentId: input.agentId,
        runId: input.runId,
        fromAddress: `${input.routeKey}@${config.sendingDomain}`,
        toAddresses: input.to,
        subject: input.subject,
        templateKey: input.templateKey ?? null,
        status: "blocked_unknown_route",
      });
      return { ok: false, reason: "unknown_route_key" };
    }

    const senderKey = route ? input.routeKey : NOREPLY_LOCAL_PART;
    const fromAddress = buildFromAddress(senderKey,config.sendingDomain, config.defaultFromName);

    // 2. Header validation
    const headerCheck = validateOutboundHeaders({
      subject: input.subject,
      to: input.to,
      cc: input.cc,
      replyTo: input.replyTo,
    });
    if (!headerCheck.ok) {
      await audit({
        companyId: input.companyId,
        agentId: input.agentId,
        runId: input.runId,
        fromAddress,
        toAddresses: input.to,
        subject: input.subject,
        templateKey: input.templateKey ?? null,
        status: `blocked_${headerCheck.reason}`,
        errorCode: headerCheck.field,
      });
      return { ok: false, reason: headerCheck.reason, field: headerCheck.field };
    }

    // 3. Suppression. RK9-1396: an answer in an outreach thread also honours
    // the global outreach opt-out list, whatever address it is sent from.
    const [parentRow] = input.inReplyToMessageId
      ? await db
          .select({ headers: rk9EmailMessages.headers, fromAddress: rk9EmailMessages.fromAddress })
          .from(rk9EmailMessages)
          .where(
            and(
              eq(rk9EmailMessages.companyId, input.companyId),
              eq(rk9EmailMessages.id, input.inReplyToMessageId),
            ),
          )
      : [];
    const recipients = [...input.to, ...(input.cc ?? [])];
    const suppressed = await findSuppressed(db, input.companyId, recipients);
    const outreachThread = parentRow ? await findOutreachThread(db, input.companyId, parentRow.headers) : null;
    if (outreachThread) {
      suppressed.push(...(await findOutreachReplyBlocks(db, outreachThread, recipients, parentRow.fromAddress)));
    }
    if (suppressed.length > 0) {
      await audit({
        companyId: input.companyId,
        agentId: input.agentId,
        runId: input.runId,
        fromAddress,
        toAddresses: input.to,
        subject: input.subject,
        templateKey: input.templateKey ?? null,
        suppressionHit: true,
        status: "blocked_suppression",
      });
      return { ok: false, reason: "suppressed", addresses: suppressed };
    }

    // 4. Render
    const { html, text } = renderMarkdown(input.bodyMarkdown);

    // 5. Provider credentials. Resend needs a per-company API key from secrets;
    //    SES uses shared AWS creds from the environment (resolved in the factory).
    let resendApiKey: string | undefined;
    if (config.mailProvider === "resend") {
      const secret = await secrets.getByName(input.companyId, RESEND_API_KEY_SECRET);
      if (!secret) {
        await audit({
          companyId: input.companyId,
          agentId: input.agentId,
          runId: input.runId,
          fromAddress,
          toAddresses: input.to,
          subject: input.subject,
          templateKey: input.templateKey ?? null,
          status: "failed_missing_api_key",
        });
        return { ok: false, reason: "missing_api_key" };
      }
      resendApiKey = await secrets.resolveSecretValue(input.companyId, secret.id, "latest");
    }

    // 5.5. Threading headers: when replying, reference the parent's MIME
    // Message-ID so the customer's mail client threads our reply and their
    // follow-up carries a References chain the inbound router can link back
    // onto the same issue. The id originates from untrusted mail, so it is
    // only forwarded when it matches the strict `<token>` shape (no
    // whitespace ⇒ no header injection).
    const threadingHeaders: Record<string, string> = {};
    if (parentRow) {
      const parentMid = (parentRow.headers as Record<string, string> | null)?.["message-id"];
      if (parentMid && /^<[^\s<>]+>$/.test(parentMid)) {
        threadingHeaders["In-Reply-To"] = parentMid;
        threadingHeaders["References"] = parentMid;
      }
    }

    const provider = createMailProvider(config.mailProvider, { resendApiKey });

    // 6. Rate limit. RK9-1410: last before the send, so a send that stops at an
    // earlier check uses no quota.
    const rl = input.quota
      ? await consumeReservedQuota(db, {
          companyId: input.companyId,
          quota: input.quota,
          to: input.to,
          perCompanyPerDay: config.maxPerCompanyPerDay,
        })
      : await checkAndConsumeRateLimit(db, {
          companyId: input.companyId,
          agentId: input.agentId,
          perAgentPerDay: config.maxPerAgentPerDay,
          perCompanyPerDay: config.maxPerCompanyPerDay,
        });
    if (!rl.ok) {
      await audit({
        companyId: input.companyId,
        agentId: input.agentId,
        runId: input.runId,
        fromAddress,
        toAddresses: input.to,
        subject: input.subject,
        templateKey: input.templateKey ?? null,
        rateLimitHit: true,
        status: "blocked_rate_limit",
        errorCode: rl.scope,
      });
      return { ok: false, reason: "rate_limit", scope: rl.scope };
    }

    // 7. Send via the configured provider (config.mailProvider; default resend)
    const sendResult = await provider.send({
      from: fromAddress,
      to: input.to,
      cc: input.cc,
      replyTo: input.replyTo ?? undefined,
      subject: input.subject,
      html,
      text,
      headers: {
        "List-Unsubscribe": `<mailto:${senderKey}+unsubscribe@${config.sendingDomain}>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
        ...threadingHeaders,
      },
    });
    if (!sendResult.ok) {
      // A 4xx is a refusal: no mail left. After a 5xx or a broken connection the
      // mail may have left, so the token stays used. The provider overrides this
      // when it knows better.
      if (sendResult.notSent ?? (sendResult.status >= 400 && sendResult.status < 500)) await rl.release();
      logger.warn(
        {
          companyId: input.companyId,
          agentId: input.agentId,
          status: sendResult.status,
          errorCode: sendResult.errorCode,
        },
        "resend send failed",
      );
      await audit({
        companyId: input.companyId,
        agentId: input.agentId,
        runId: input.runId,
        fromAddress,
        toAddresses: input.to,
        subject: input.subject,
        templateKey: input.templateKey ?? null,
        status: "failed_provider_error",
        errorCode: sendResult.errorCode,
      });
      return {
        ok: false,
        reason: "provider_error",
        status: sendResult.status,
        errorCode: sendResult.errorCode,
      };
    }

    // 8. Persist
    const [persisted] = await db
      .insert(rk9EmailMessages)
      .values({
        companyId: input.companyId,
        direction: "outbound",
        providerMessageId: sendResult.providerMessageId,
        inReplyToId: input.inReplyToMessageId ?? null,
        fromAddress,
        toAddresses: input.to,
        ccAddresses: input.cc ?? [],
        subject: input.subject,
        bodyText: text,
        bodyHtmlSanitized: html,
        attachments: [],
        headers: {},
        routeKey: senderKey,
        assignedAgentId: input.agentId,
        status: "sent",
        sentAt: new Date(),
      })
      .onConflictDoNothing({
        target: [rk9EmailMessages.companyId, rk9EmailMessages.providerMessageId],
      })
      .returning({ id: rk9EmailMessages.id });

    const messageId = persisted?.id;
    await audit({
      companyId: input.companyId,
      agentId: input.agentId,
      runId: input.runId,
      fromAddress,
      toAddresses: input.to,
      subject: input.subject,
      templateKey: input.templateKey ?? null,
      providerMessageId: sendResult.providerMessageId,
      status: "sent",
    });

    return {
      ok: true,
      messageId: messageId ?? "",
      providerMessageId: sendResult.providerMessageId,
    };
  }

  async function replyToMessage(input: ReplyEmailInput): Promise<ReplyEmailResult> {
    const [parent] = await db
      .select()
      .from(rk9EmailMessages)
      .where(
        and(
          eq(rk9EmailMessages.companyId, input.companyId),
          eq(rk9EmailMessages.id, input.inReplyToMessageId),
        ),
      );
    if (!parent) return { ok: false, reason: "parent_not_found" };
    if (parent.direction !== "inbound") {
      // We only reply to inbound. Replying to a sent outbound makes little
      // sense and is a likely sign of confused agent state.
      return { ok: false, reason: "parent_not_inbound" };
    }

    const subject = parent.subject ?? "(ei aihetta)";
    const replySubject = /^re:/i.test(subject) ? subject : `Re: ${subject}`;
    const routeKey = parent.routeKey ?? "support";

    const outreach = await resolveOutreachReply(db, input.companyId, parent);
    if (outreach) {
      return queueOutreachReply(db, {
        companyId: input.companyId,
        agentId: input.agentId,
        runId: input.runId,
        parent,
        target: outreach,
        subject: replySubject,
        bodyMarkdown: input.bodyMarkdown,
      });
    }

    return sendEmail({
      companyId: input.companyId,
      agentId: input.agentId,
      runId: input.runId,
      routeKey,
      to: [parent.fromAddress],
      subject: replySubject,
      bodyMarkdown: input.bodyMarkdown,
      inReplyToMessageId: parent.id,
    });
  }

  return { sendEmail, replyToMessage };
}
