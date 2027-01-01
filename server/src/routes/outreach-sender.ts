import { timingSafeEqual } from "node:crypto";
import { Router, type Request, type RequestHandler, type Response } from "express";
import type { Db } from "@paperclipai/db";
import {
  isUuidLike,
  outreachSendClearanceSchema,
  reportOutreachSendResultSchema,
  type OutreachSendClearance,
  type ReportOutreachSendResult,
} from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { HttpError, notFound, unauthorized } from "../errors.js";
import { logger } from "../middleware/logger.js";
import {
  clearMessage,
  listSendQueue,
  markMessageFailed,
  markMessageSent,
  markMessageUnconfirmed,
} from "../services/outreach/scheduler.js";
import { getMessageById } from "../services/outreach/messages.js";
import { clearReply, reportReplySend } from "../services/outreach/reply-send.js";

// RK9-194: machine-to-machine API for the small `outreach-sender` daemon that
// runs on rk9-prod (Postfix there is loopback-only — see
// docs/implementation-notes/outreach-sender.md). Not a Paperclip agent/board
// actor: authenticated with one shared bearer secret, `OUTREACH_SENDER_API_KEY`,
// checked here rather than via `req.actor`. Fails closed when unconfigured.

// RK9-205: constant-time comparison. timingSafeEqual throws on mismatched
// buffer lengths, so the length check must happen first (and unequal length
// is itself a routine, expected case here — not a bug to fix, just reject).
function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

/**
 * RK9-1437: the log of this route hides the error text, because it repeats the
 * report (`http-log-policy.ts`). A report that fails every time stops all
 * sending, so the log must still tell why: these fields hold no content.
 */
function logFailedReport(handler: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      if (!(err instanceof HttpError)) {
        const { name: errorName, cause } = err as Error & { cause?: Record<string, unknown> };
        const { code, table_name: table, constraint_name: constraint } = cause ?? {};
        logger.error({ messageId: req.params.messageId, errorName, code, table, constraint }, "outreach report failed");
      }
      throw err;
    }
  };
}

export function outreachSenderRoutes(
  db: Db,
  opts: { apiKey: string | undefined; unsubscribeBaseUrl: string; privacyUrl?: string },
) {
  const router = Router();

  const requireSenderKey: RequestHandler = (req, _res, next) => {
    const provided = req.header("authorization");
    if (!opts.apiKey || !provided || !safeEqual(provided, `Bearer ${opts.apiKey}`)) {
      next(unauthorized());
      return;
    }
    next();
  };

  router.get("/outreach/send-queue", requireSenderKey, async (req, res) => {
    const limit = Number(req.query.limit);
    const items = await listSendQueue(db, {
      limit: Number.isFinite(limit) ? limit : undefined,
      unsubscribeBaseUrl: opts.unsubscribeBaseUrl,
      privacyUrl: opts.privacyUrl,
    });
    // RK9-1437: `clearance` tells a newer daemon that the route below exists. An older one ignores it.
    res.json({ items, clearance: true });
  });

  // RK9-1437: the last check, right before the daemon hands one mail over. The
  // daemon sends only after `send: true`; every other answer keeps the mail here.
  router.post(
    "/outreach/messages/:messageId/clearance",
    requireSenderKey,
    validate(outreachSendClearanceSchema),
    async (req, res) => {
      const messageId = req.params.messageId as string;
      if (!isUuidLike(messageId)) throw notFound();
      const { envelopeTo } = req.body as OutreachSendClearance;
      const clearance = (await clearMessage(db, messageId, envelopeTo)) ?? (await clearReply(db, messageId));
      if (!clearance) throw notFound();
      res.json(clearance);
    },
  );

  router.post(
    "/outreach/messages/:messageId/report",
    requireSenderKey,
    validate(reportOutreachSendResultSchema),
    logFailedReport(async (req, res) => {
      const messageId = req.params.messageId as string;
      const existing = await getMessageById(db, messageId);
      if (!existing) {
        // RK9-1396: the queue also holds our answers to prospects' replies.
        const reply = isUuidLike(messageId) ? await reportReplySend(db, messageId, req.body) : null;
        if (!reply) throw notFound();
        res.json(reply);
        return;
      }

      const report = req.body as ReportOutreachSendResult;
      const result =
        report.outcome === "failed"
          ? await markMessageFailed(db, messageId, report.smtpCode, report.response, report.attempt)
          : report.confirmed === false
            ? await markMessageUnconfirmed(db, messageId, report.sentAt)
            : await markMessageSent(db, messageId, report.sentAt);

      if (!result.ok) {
        res.status(result.reason === "not_found" ? 404 : 409).json({ error: result.reason });
        return;
      }
      res.json(result.message);
    }),
  );

  return router;
}
