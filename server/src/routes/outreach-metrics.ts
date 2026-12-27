import { timingSafeEqual } from "node:crypto";
import { Router, type RequestHandler } from "express";
import type { Db } from "@paperclipai/db";
import { outreachDigestQuerySchema } from "@paperclipai/shared";
import { unauthorized } from "../errors.js";
import { collectOutreachPrometheusMetrics, renderOutreachPrometheusText, buildOutreachDigest } from "../services/outreach/metrics.js";

// RK9-197: observability endpoints for the outreach pipeline. Neither route
// is a Paperclip board/agent actor — same bearer-key convention as
// outreach-sender.ts's `requireSenderKey` (fails closed when unconfigured) —
// because these are scraped/polled by external infra (Prometheus, a host
// cron script), not called from the UI.

// RK9-208: constant-time comparison, same as outreach-sender.ts (RK9-205).
// timingSafeEqual throws on mismatched buffer lengths, so check length first.
function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function requireKey(apiKey: string | undefined): RequestHandler {
  return (req, _res, next) => {
    const provided = req.header("authorization");
    if (!apiKey || !provided || !safeEqual(provided, `Bearer ${apiKey}`)) {
      next(unauthorized());
      return;
    }
    next();
  };
}

/**
 * `GET /metrics` — Prometheus scrape target. Mounted directly on `app`
 * (outside `/api`), same convention as `unsubscribeRoutes` — Prometheus
 * expects the metrics path at the root, not nested under a versioned API.
 */
export function outreachPrometheusMetricsRoutes(db: Db, opts: { apiKey: string | undefined }) {
  const router = Router();
  router.get("/metrics", requireKey(opts.apiKey), async (_req, res) => {
    const metrics = await collectOutreachPrometheusMetrics(db);
    res.type("text/plain; version=0.0.4; charset=utf-8").send(renderOutreachPrometheusText(metrics));
  });
  return router;
}

/**
 * `GET /outreach/digest` — mounted under `/api`, same bearer key as
 * `/metrics`. The host-side daily cron (see
 * docs/implementation-notes/outreach-metrics.md) fetches this once at 08:00
 * Europe/Helsinki and passes the `text` field straight to `rk9_telegram_send`.
 * RK9-842: optional `?date=YYYY-MM-DD` (Europe/Helsinki) reports that day
 * instead of the current one; an invalid value is a 400.
 */
export function outreachDigestRoutes(db: Db, opts: { apiKey: string | undefined }) {
  const router = Router();
  router.get("/outreach/digest", requireKey(opts.apiKey), async (req, res) => {
    const { date } = outreachDigestQuerySchema.parse(req.query);
    res.json(await buildOutreachDigest(db, new Date(), date));
  });
  return router;
}
