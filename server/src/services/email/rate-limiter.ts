// Postgres-backed daily token-bucket. The window is the UTC date for the call;
// each (companyId, agentId, windowStart) row holds one bucket's count. A single
// conditional upsert takes a token only while the count is under the limit, so
// sends at the same moment cannot go over it.
//
// A bucket that is not an agent uses a fixed or derived id in the `agent_id`
// column, which has no foreign key. The "company-level" counter uses
// COMPANY_AGENT_SENTINEL.
//
// RK9-1410: mail that nobody in the company asked for (auto-replies,
// escalations, alerts) has its own buckets. An outsider can trigger the first
// two, so they must not use up the company's quota or each other's.

import { createHash } from "node:crypto";
import { lt, sql } from "drizzle-orm";
import { emailRateLimits, type Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";

export const COMPANY_AGENT_SENTINEL = "00000000-0000-0000-0000-000000000000";

/**
 * Buckets for system mail. `share` is the daily limit as a part of the
 * company's `max_per_company_per_day`, on top of that quota: 100, 50 and 50
 * with the default of 500. A company with the limit 0 sends nothing at all.
 */
const RESERVED_QUOTAS = {
  auto_reply: { key: "00000000-0000-0000-0000-000000000001", share: 0.2 },
  escalation: { key: "00000000-0000-0000-0000-000000000002", share: 0.1 },
  alert: { key: "00000000-0000-0000-0000-000000000003", share: 0.1 },
} as const;

export type ReservedQuota = keyof typeof RESERVED_QUOTAS;

/**
 * Counters older than this are deleted (RK9-1433). Only today's row limits
 * anything. The recipient key is a plain hash of an address, so it must not stay.
 */
const RETENTION_DAYS = 7;

/** One address gets at most this many auto-replies from a company per day. */
const AUTO_REPLIES_PER_RECIPIENT_PER_DAY = 1;

interface Bucket<Scope extends string> {
  scope: Scope;
  key: string;
  limit: number;
}

export type RateLimitDecision<Scope extends string = "agent" | "company"> =
  /** `release` gives the tokens back. Call it only when it is certain that no mail left. */
  | {
      ok: true;
      release: () => Promise<void>;
      /** The day that was charged, for a release in a later request (`releaseRateLimit`). */
      windowStart: Date;
    }
  | { ok: false; scope: Scope; limit: number };

function todayWindowStart(now: Date = new Date()): Date {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  return d;
}

async function takeToken(
  db: Db,
  companyId: string,
  bucket: Bucket<string>,
  windowStart: Date,
): Promise<boolean> {
  if (bucket.limit <= 0) return false;
  // No row comes back when the bucket is full.
  const result = await db.execute(sql`
    INSERT INTO email_rate_limits (company_id, agent_id, window_start, count)
    VALUES (${companyId}::uuid, ${bucket.key}::uuid, ${windowStart.toISOString()}::timestamptz, 1)
    ON CONFLICT (company_id, agent_id, window_start)
    DO UPDATE SET count = email_rate_limits.count + 1
    WHERE email_rate_limits.count < ${bucket.limit}
    RETURNING count
  `);
  // RK9-1398: postgres-js returns the row array itself, without the `.rows` of
  // node-postgres. Anything else throws: a silent default would hide a broken limit.
  const rows = result as unknown as Array<{ count: number }>;
  if (!Array.isArray(rows)) throw new Error("email rate limit: the counter returned no rows");
  // The first token of a day is the trigger for the cleanup, so an idle instance runs no scan.
  if (rows[0]?.count === 1 && bucket.scope !== "recipient") await deleteOldCounters(db, windowStart);
  return rows.length > 0;
}

/** Never throws: a failed cleanup must not stop a send. */
async function deleteOldCounters(db: Db, windowStart: Date): Promise<void> {
  const cutoff = new Date(windowStart.getTime() - RETENTION_DAYS * 24 * 60 * 60 * 1000);
  try {
    await db.delete(emailRateLimits).where(lt(emailRateLimits.windowStart, cutoff));
  } catch (err) {
    logger.warn({ err }, "email rate limit: could not delete old counters");
  }
}

async function returnToken(db: Db, companyId: string, key: string, windowStart: Date): Promise<void> {
  await db.execute(sql`
    UPDATE email_rate_limits
    SET count = GREATEST(count - 1, 0)
    WHERE company_id = ${companyId}::uuid
      AND agent_id = ${key}::uuid
      AND window_start = ${windowStart.toISOString()}::timestamptz
  `);
}

/** Takes one token from every bucket, or from none of them. */
async function takeAll<Scope extends string>(
  db: Db,
  companyId: string,
  buckets: Bucket<Scope>[],
): Promise<RateLimitDecision<Scope>> {
  // Kept for the release: a send that runs past midnight gives back yesterday's token.
  const window = todayWindowStart();
  const taken: string[] = [];
  const release = async () => {
    for (const key of taken.splice(0)) await returnToken(db, companyId, key, window);
  };
  for (const bucket of buckets) {
    if (!(await takeToken(db, companyId, bucket, window))) {
      await release();
      return { ok: false, scope: bucket.scope, limit: bucket.limit };
    }
    taken.push(bucket.key);
  }
  return { ok: true, release, windowStart: window };
}

/** The quota of agents and operators: per agent and per company. */
export async function checkAndConsumeRateLimit(
  db: Db,
  args: {
    companyId: string;
    agentId: string | null;
    perAgentPerDay: number;
    perCompanyPerDay: number;
  },
): Promise<RateLimitDecision> {
  return takeAll<"agent" | "company">(db, args.companyId, [
    ...(args.agentId ? [{ scope: "agent" as const, key: args.agentId, limit: args.perAgentPerDay }] : []),
    { scope: "company", key: COMPANY_AGENT_SENTINEL, limit: args.perCompanyPerDay },
  ]);
}

/**
 * Gives back what `checkAndConsumeRateLimit` took, in a later request than the
 * one that took it. Call it at most once, and only when no mail left.
 */
export async function releaseRateLimit(
  db: Db,
  args: { companyId: string; agentId: string | null; windowStart: Date },
): Promise<void> {
  for (const key of [args.agentId, COMPANY_AGENT_SENTINEL]) {
    if (key) await returnToken(db, args.companyId, key, args.windowStart);
  }
}

/**
 * Bucket id for one recipient. Version 8 (custom) never equals an agent's
 * random v4 id. `user+tag@` counts as `user@`, because both reach one mailbox.
 */
function recipientKey(address: string): string {
  const mailbox = address.trim().toLowerCase().replace(/^([^+@]+)\+[^@]*@/, "$1@");
  const hex = createHash("sha256").update(`auto_reply:${mailbox}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The quota of system mail. An auto-reply also has a limit for each recipient. */
export async function consumeReservedQuota(
  db: Db,
  args: { companyId: string; quota: ReservedQuota; to: string[]; perCompanyPerDay: number },
): Promise<RateLimitDecision<ReservedQuota | "recipient">> {
  // The recipient comes first: one address that writes a lot then never holds
  // a token of the shared bucket, not even for a moment.
  const recipients = args.quota === "auto_reply" ? [...new Set(args.to.map(recipientKey))] : [];
  const { key, share } = RESERVED_QUOTAS[args.quota];
  return takeAll<ReservedQuota | "recipient">(db, args.companyId, [
    ...recipients.map((recipient) => ({
      scope: "recipient" as const,
      key: recipient,
      limit: AUTO_REPLIES_PER_RECIPIENT_PER_DAY,
    })),
    { scope: args.quota, key, limit: Math.ceil(args.perCompanyPerDay * share) },
  ]);
}
