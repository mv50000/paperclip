// RK9-1368: which hard bounces count against a sender identity, and what a
// human sees about them when the identity is paused. See "A bounce that the
// recipient answered" in docs/implementation-notes/outreach-metrics.md.
import { and, eq, gt, gte, inArray, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";
import { outreachEvents, outreachMessages, outreachProspects, outreachSequences } from "@paperclipai/db";
import { OUTREACH_HUMAN_THREAD_REPLY_KEY } from "@paperclipai/shared";
import type { OutreachSenderPause } from "./sender-pauses.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Upper bound for the ids kept in one pause's `detail` (and shown for it). */
export const MAX_PAUSE_BOUNCES = 20;
const MAX_ORG_NAME_CHARS = 60;
const MAX_REASON_SCAN_CHARS = 500;

/**
 * True when the prospect answered the very message that bounced, after the
 * bounce was recorded. Only the marker the inbound pipeline sets
 * (`isHumanThreadReply` in inbound-classify.ts) counts: an event posted
 * through the API cannot carry it. Both times are the DB clock's
 * `created_at`; `occurred_at` can be backdated by a board user.
 *
 * Use only in a query that joins other tables to `outreach_events`: drizzle
 * drops the table qualifier from selected columns in a single-table select.
 */
function answeredAfterBounce(db: Db): SQL<boolean> {
  const reply = alias(outreachEvents, "bounce_reply");
  const subquery = db
    .select({ one: sql`1` })
    .from(reply)
    .where(
      and(
        eq(reply.type, "reply"),
        eq(reply.companyId, outreachEvents.companyId),
        eq(reply.prospectId, outreachEvents.prospectId),
        eq(reply.messageId, outreachEvents.messageId),
        gt(reply.createdAt, outreachEvents.createdAt),
        sql`jsonb_extract_path_text(${reply.payload}, ${OUTREACH_HUMAN_THREAD_REPLY_KEY}) = 'true'`,
      ),
    );
  return sql<boolean>`exists ${subquery}`;
}

export interface HardBounceTally {
  /** Events that count against the identity, newest first. */
  countedIds: string[];
  /** Bounces left out because the prospect answered the bounced message afterwards. */
  answeredCount: number;
}

/** `bounce_hard` events of an identity in the window, split by whether the prospect answered. */
export async function tallyHardBounces(
  db: Db,
  senderIdentity: string,
  since: Date,
  /** RK9-1116: only events RECORDED at or after this (see `lastResumedAutoPauseStartedAt`). */
  recordedSince: Date | null,
): Promise<HardBounceTally> {
  const rows = await db
    .select({ id: outreachEvents.id, answered: answeredAfterBounce(db) })
    .from(outreachEvents)
    .innerJoin(outreachMessages, eq(outreachEvents.messageId, outreachMessages.id))
    .innerJoin(outreachSequences, eq(outreachMessages.sequenceId, outreachSequences.id))
    .where(
      and(
        eq(outreachSequences.senderIdentity, senderIdentity),
        eq(outreachEvents.type, "bounce_hard"),
        gte(outreachEvents.occurredAt, since),
        recordedSince ? gte(outreachEvents.createdAt, recordedSince) : undefined,
      ),
    )
    .orderBy(sql`${outreachEvents.createdAt} desc`);
  return {
    countedIds: rows.filter((r) => !r.answered).map((r) => r.id),
    answeredCount: rows.filter((r) => r.answered).length,
  };
}

const REASON_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/quota|mailbox (?:is )?full/i, "postilaatikko täynnä"],
  [/domain (?:name )?not found|no such domain|unrouteable/i, "verkkotunnusta ei löydy"],
  [
    /user unknown|unknown user|no such (?:user|recipient|mailbox)|recipient ?not ?found|not a valid (?:user|recipient)|does ?n[o']t exist|does not exist|invalid (?:recipient|mailbox)|mailbox not found|not found by smtp/i,
    "postilaatikkoa ei ole",
  ],
  [/spam|blocked|blacklist|blocklist|reputation|policy|denied/i, "viesti torjuttiin"],
];

/**
 * Finnish reason for a bounce, from a CLOSED vocabulary plus numeric codes.
 * The diagnostic text comes from a remote mail server: it can hold a personal
 * e-mail address, and the pause alert is read by an LLM (rk9claude), so the
 * text itself is never passed on. The raw text stays in the event payload.
 */
export function describeBounceReason(payload: unknown): string {
  const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  const rawText =
    typeof p.diagnosticCode === "string" ? p.diagnosticCode : typeof p.response === "string" ? p.response : "";
  const text = rawText.slice(0, MAX_REASON_SCAN_CHARS);

  const codes: string[] = [];
  const smtpCode = typeof p.smtpCode === "number" ? String(p.smtpCode) : text.match(/\b[45]\d\d\b/)?.[0];
  if (smtpCode && /^[45]\d\d$/.test(smtpCode)) codes.push(smtpCode);
  if (typeof p.status === "string" && /^[45]\.\d{1,3}\.\d{1,3}$/.test(p.status)) codes.push(p.status);
  const suffix = codes.length > 0 ? ` (${codes.join(", ")})` : "";

  // The 23.12.2026 case: a failure report with no diagnostic is the typical
  // look of a false bounce, so it gets its own wording.
  if (!text.trim()) return `palvelin ei kertonut syytä${suffix}`;
  const known = REASON_PATTERNS.find(([re]) => re.test(text));
  return `${known ? known[1] : "muu syy"}${suffix}`;
}

/**
 * One bounded line for a metric label, a Telegram line and an LLM prompt.
 * Agent keys can write `org_name`, so tokens that look like an address or a
 * link go, and so does everything but letters, digits and the punctuation
 * company names use.
 */
export function displayOrgName(orgName: string): string {
  const name = orgName
    .slice(0, 300)
    .split(/\s+/)
    .filter((token) => !/@|:\/\/|^www\./i.test(token))
    .join(" ")
    .replace(/[^\p{L}\p{N}\p{M} &.,'()+\/-]+/gu, " ")
    .replace(/ +/g, " ")
    .trim();
  return [...name].slice(0, MAX_ORG_NAME_CHARS).join("").trim() || "nimetön yritys";
}

export interface PauseBounce {
  senderIdentity: string;
  orgName: string;
  reason: string;
  /** The prospect has answered the bounced message: the bounce was probably false. */
  answered: boolean;
}

/**
 * The bounces behind the given `hard_bounce_rate` pauses, read from the event
 * ids in each pause's `detail`. The pause row is global and its `detail` goes
 * to the activity log of every company that uses the identity, so it holds
 * ids only; names are looked up here, for the key-gated metrics and digest.
 */
export async function listPauseBounces(db: Db, pauses: OutreachSenderPause[]): Promise<PauseBounce[]> {
  const senderByEventId = new Map<string, string>();
  for (const pause of pauses) {
    if (pause.reason !== "hard_bounce_rate") continue;
    const ids = (pause.detail as { hardBounceEventIds?: unknown } | null)?.hardBounceEventIds;
    if (!Array.isArray(ids)) continue; // paused by hand, or before RK9-1368
    for (const id of ids.slice(0, MAX_PAUSE_BOUNCES)) {
      if (typeof id === "string" && UUID_RE.test(id)) senderByEventId.set(id, pause.senderIdentity);
    }
  }
  if (senderByEventId.size === 0) return [];
  const rows = await db
    .select({
      id: outreachEvents.id,
      orgName: outreachProspects.orgName,
      payload: outreachEvents.payload,
      answered: answeredAfterBounce(db),
    })
    .from(outreachEvents)
    .innerJoin(outreachProspects, eq(outreachEvents.prospectId, outreachProspects.id))
    .where(inArray(outreachEvents.id, [...senderByEventId.keys()]))
    .orderBy(sql`${outreachEvents.createdAt} desc`, outreachEvents.id);
  return rows.map((r) => ({
    senderIdentity: senderByEventId.get(r.id) ?? "",
    orgName: displayOrgName(r.orgName),
    reason: describeBounceReason(r.payload),
    answered: r.answered,
  }));
}
