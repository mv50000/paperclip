// RK9-1288: does the recipient's mailbox exist? The MX check
// (recipient-domain.ts) rejects dead domains, but the bounces of December 2026
// were live domains with a dead mailbox. Only an SMTP `RCPT TO` answer shows
// that. This probe opens one session to the recipient's MX, sends EHLO, MAIL
// FROM and RCPT TO, and quits. It never sends DATA, so no message leaves.
//
// OFF by default. Read docs/implementation-notes/outreach-mailbox-probe.md
// before you turn it on: the probe spends the reputation of the IP it runs from.
//
// The server on the other end is untrusted. Its host is dialled by a checked
// IP literal (SSRF), its replies are bounded, and its text is never stored,
// because it can hold a personal address.

import { createHash, randomBytes } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { Socket } from "node:net";
import { eq, gt, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { outreachMailboxProbes } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { isPrivateOrReservedIp } from "../remote-http-endpoint-guard.js";
import {
  createSystemRecipientDomainResolver,
  recipientDomain,
  type MxRecord,
  type RecipientDomainResolver,
} from "./recipient-domain.js";

const SMTP_PORT = 25;
const CONNECT_TIMEOUT_MS = 10_000;
/** Hard limit for one session. A batch probes in sequence, so tarpits add up to this much per probed prospect. */
const SESSION_TIMEOUT_MS = 30_000;
const DNS_TIMEOUT_MS = 5_000;
const MAX_REPLY_CHARS = 8_192;
/** A longer rejection is not an unambiguous one; it also bounds the regex work. */
const MAX_CLASSIFIED_CHARS = 2_000;
/** A row still `pending` after this belongs to a process that died mid-probe. */
const PENDING_STALE_MS = 5 * 60_000;

export const DEFAULT_MAX_PROBES_PER_DAY = 30;
export const DEFAULT_MAX_PROBES_PER_MX_PER_DAY = 10;

/**
 * - `mailbox_unknown`: the server said the user does not exist. The only outcome that rejects.
 * - `accepted`: the server took the address and refused the random one, or did not settle the random one.
 * - `catch_all`: the server took a random address too, so its yes means nothing.
 * - `policy_rejected`: a block on us (5.7.x, blocklist, relay), not a verdict on the mailbox.
 * - `rejected_other`: a permanent refusal that does not clearly name the user.
 * - `transient`: 4xx, timeout, closed connection, DNS failure.
 * - `unsafe_target`: the MX is not a public IPv4 host. No connection was made.
 */
export type MailboxProbeOutcome =
  | "mailbox_unknown"
  | "accepted"
  | "catch_all"
  | "policy_rejected"
  | "rejected_other"
  | "transient"
  | "unsafe_target";

export interface MailboxProbeResult {
  outcome: MailboxProbeOutcome;
  /** Where the session ended. Closed vocabulary, never server text. */
  stage: "resolve" | "connect" | "greeting" | "ehlo" | "mail_from" | "rcpt" | "rcpt_random";
  smtpCode: number | null;
  enhancedCode: string | null;
}

export interface MailboxProbeConfig {
  heloName: string;
  mailFrom: string;
  maxPerDay: number;
  maxPerMxPerDay: number;
}

const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/;
/** RFC 5321 dot-string only. No spaces, brackets or control characters can reach an SMTP command. */
const LOCAL_PART_RE = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;

/** The address in the form the probe uses, or null when it cannot go into an SMTP command safely. */
export function probeableAddress(email: string): string | null {
  const address = email.trim().toLowerCase();
  const at = address.lastIndexOf("@");
  if (at < 1 || at > 64) return null;
  return LOCAL_PART_RE.test(address.slice(0, at)) && HOSTNAME_RE.test(address.slice(at + 1)) ? address : null;
}

/** Null for a set but invalid value: a typo must not raise a limit to the default. */
function limitFrom(raw: string | undefined, fallback: number): number | null {
  const value = raw?.trim();
  if (!value) return fallback;
  return /^\d{1,6}$/.test(value) ? Number(value) : null;
}

/**
 * Null means the probe is off. It needs the switch AND an identity: there is
 * no default HELO name or sender, because the wrong one costs reputation.
 */
export function mailboxProbeConfig(env: NodeJS.ProcessEnv = process.env): MailboxProbeConfig | null {
  if (env.OUTREACH_MAILBOX_PROBE_ENABLED !== "true") return null;
  const heloName = env.OUTREACH_MAILBOX_PROBE_HELO?.trim().toLowerCase() ?? "";
  const mailFrom = probeableAddress(env.OUTREACH_MAILBOX_PROBE_FROM ?? "");
  const maxPerDay = limitFrom(env.OUTREACH_MAILBOX_PROBE_MAX_PER_DAY, DEFAULT_MAX_PROBES_PER_DAY);
  const maxPerMxPerDay = limitFrom(env.OUTREACH_MAILBOX_PROBE_MAX_PER_MX_PER_DAY, DEFAULT_MAX_PROBES_PER_MX_PER_DAY);
  if (!HOSTNAME_RE.test(heloName) || !mailFrom || maxPerDay === null || maxPerMxPerDay === null) {
    logger.error(
      "outreach mailbox probe is enabled but an OUTREACH_MAILBOX_PROBE_* value (HELO, FROM or a limit) is missing or invalid; the probe stays off",
    );
    return null;
  }
  return {
    heloName,
    mailFrom,
    maxPerDay,
    maxPerMxPerDay,
  };
}

// --- Reply classification ---------------------------------------------------

export interface SmtpReply {
  code: number;
  /** All lines of the reply, without the reply codes. */
  text: string;
}

const UNKNOWN_USER_ENHANCED = new Set(["5.1.1", "5.1.10"]);
/** Enhanced codes that say nothing by themselves. They count only with a plain 550. */
const GENERIC_ENHANCED = new Set(["5.0.0", "5.1.0"]);
const UNKNOWN_USER_TEXT =
  /user unknown|unknown user|recipient unknown|unknown recipient|no such (?:user|recipient|mailbox)|no mailbox here|(?:user|mailbox|recipient) ?not ?found|not a valid (?:user|mailbox|recipient)|(?:user|mailbox|recipient|account)\b[^.;]{0,80}(?:does not|doesn't) exist/i;
/**
 * Any word about us (our IP, PTR, HELO, sender) or about a block. Broad on
 * purpose: a false hit only lets a draft through, while a miss rejects a live
 * mailbox for good, for example "PTR record for your IP address does not exist".
 */
const ABOUT_US_TEXT = new RegExp(
  [
    "spam|block|black ?list|deny ?list|reputation|policy|denied|relay|\\bsender|\\brbl\\b|dnsbl|not allowed|authenticat|authori[sz]|too many|rate limit",
    "\\btls\\b|\\bbann?ed\\b|\\bhosts?\\b|\\bclient\\b|\\byour\\b|\\bip\\b|\\bptr\\b|\\br?dns\\b|reverse|lookup (?:fail|for)|\\b(?:helo|ehlo)\\b|\\bspf\\b|\\bdkim\\b|\\bdmarc\\b",
    "mail ?from|\\bfrom\\b|\\bsending\\b|originat|\\bmx\\b|return[- ]?path|envelope|call ?(?:back|out)|verif|connect|\\d{1,3}(?:\\.\\d{1,3}){3}",
  ].join("|"),
  "i",
);
/** Another reason than a missing mailbox, or a hint that a retry could work. */
const OTHER_REASON_TEXT =
  /try again|retry|later|temporar|gr[ae]y ?list|unavailable|\bfull\b|quota|country|harvest|unsolicited|disabled|suspended/i;
/** A 5.7.x code anywhere in the reply, also in brackets or at the end of a line. */
const POLICY_CODE = /\b5\.7\.\d{1,3}\b/;

function enhancedCodes(text: string): string[] {
  return text.split("\n").flatMap((line) => line.match(/^\s*#?([245]\.\d{1,3}\.\d{1,3})\b/)?.[1] ?? []);
}

/** Maps a refusal (any non-2xx reply) at any stage. Only `atRcpt` can yield `mailbox_unknown`. */
export function classifyRefusal(
  reply: SmtpReply,
  atRcpt: boolean,
  /** Our own HELO name and sender. A reply that names one is about us, not about the recipient. */
  own: readonly string[] = [],
): { outcome: "mailbox_unknown" | "policy_rejected" | "rejected_other" | "transient"; enhancedCode: string | null } {
  const enhanced = enhancedCodes(reply.text.slice(0, MAX_REPLY_CHARS));
  const enhancedCode = enhanced.find((code) => code.startsWith("5.7.")) ?? enhanced[0] ?? null;
  if (reply.code < 500 || reply.code > 599) return { outcome: "transient", enhancedCode };
  const lower = reply.text.toLowerCase();
  if (POLICY_CODE.test(reply.text) || own.some((name) => lower.includes(name.toLowerCase()))) {
    return { outcome: "policy_rejected", enhancedCode };
  }
  if (reply.text.length > MAX_CLASSIFIED_CHARS) return { outcome: "rejected_other", enhancedCode };

  // The server echoes the address; `info@blocked-oy.fi` must not read as a policy text.
  const text = reply.text.replace(/<[^<>]*>/g, " ").replace(/[^\s@]+@[^\s@]+/g, " ").replace(/\s+/g, " ");
  if (ABOUT_US_TEXT.test(text)) return { outcome: "policy_rejected", enhancedCode };
  if (!atRcpt || OTHER_REASON_TEXT.test(text) || enhanced.some((code) => code !== enhancedCode)) {
    return { outcome: "rejected_other", enhancedCode };
  }
  // The text must name a missing user. Servers also send 5.1.1 for other reasons, and the verdict is permanent.
  const codeAllows =
    (enhancedCode !== null && UNKNOWN_USER_ENHANCED.has(enhancedCode)) ||
    (reply.code === 550 && (enhancedCode === null || GENERIC_ENHANCED.has(enhancedCode)));
  return { outcome: codeAllows && UNKNOWN_USER_TEXT.test(text) ? "mailbox_unknown" : "rejected_other", enhancedCode };
}

// --- SMTP session -----------------------------------------------------------

/** Reads one reply at a time from an untrusted server. Rejects on error, close, or an oversized or malformed reply. */
class ReplyReader {
  private buffer = "";
  private lines: string[] = [];
  private size = 0;
  private failure: Error | null = null;
  private waiter: { resolve: (reply: SmtpReply) => void; reject: (err: Error) => void } | null = null;

  constructor(socket: Socket) {
    socket.setEncoding("latin1");
    socket.on("data", (chunk) => {
      if (this.failure) return;
      this.buffer += String(chunk);
      this.size += chunk.length;
      if (this.size > MAX_REPLY_CHARS) return this.fail(new Error("smtp reply too long"));
      this.pump();
    });
    socket.on("error", (err) => this.fail(err));
    socket.on("close", () => this.fail(new Error("smtp connection closed")));
  }

  fail(err: Error): void {
    this.failure ??= err;
    this.waiter?.reject(this.failure);
    this.waiter = null;
  }

  next(): Promise<SmtpReply> {
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject };
      this.pump();
      if (this.waiter && this.failure) this.fail(this.failure);
    });
  }

  private pump(): void {
    while (this.waiter) {
      const end = this.buffer.indexOf("\n");
      if (end === -1) return;
      const line = this.buffer.slice(0, end).replace(/\r$/, "");
      this.buffer = this.buffer.slice(end + 1);
      const match = line.match(/^(\d{3})([ -]?)(.*)$/);
      if (!match) return this.fail(new Error("malformed smtp reply"));
      this.lines.push(match[3]);
      if (match[2] === "-") continue;
      const reply = { code: Number(match[1]), text: this.lines.join("\n") };
      this.lines = [];
      this.size = this.buffer.length;
      const waiter = this.waiter;
      this.waiter = null;
      waiter.resolve(reply);
    }
  }
}

export interface SmtpProbeOptions {
  /** IP literal that the caller has already checked. */
  address: string;
  port: number;
  heloName: string;
  mailFrom: string;
  rcptTo: string;
  /** An address on the same domain that nobody has. */
  randomRcpt: string;
  connectTimeoutMs?: number;
  sessionTimeoutMs?: number;
}

/** One session without DATA. Never throws: every connection failure is `transient`. */
export async function probeSmtp(opts: SmtpProbeOptions): Promise<MailboxProbeResult> {
  const socket = new Socket();
  const reader = new ReplyReader(socket);
  let stage: MailboxProbeResult["stage"] = "connect";
  const timeout = (ms: number) =>
    setTimeout(() => {
      reader.fail(new Error("smtp timeout"));
      socket.destroy();
    }, ms);
  const sessionTimer = timeout(opts.sessionTimeoutMs ?? SESSION_TIMEOUT_MS);
  const connectTimer = timeout(opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS);
  socket.once("connect", () => clearTimeout(connectTimer));

  const command = (line: string) => {
    socket.write(`${line}\r\n`);
    return reader.next();
  };
  const accepted = (reply: SmtpReply) => reply.code === 250 || reply.code === 251;
  const refused = (reply: SmtpReply): MailboxProbeResult => ({
    ...classifyRefusal(reply, stage === "rcpt", [opts.heloName, opts.mailFrom]),
    stage,
    smtpCode: reply.code,
  });

  try {
    socket.connect({ host: opts.address, port: opts.port });
    socket.once("connect", () => {
      if (stage === "connect") stage = "greeting";
    });
    const greeting = await reader.next();
    stage = "greeting";
    if (greeting.code !== 220) return refused(greeting);

    stage = "ehlo";
    const ehlo = await command(`EHLO ${opts.heloName}`);
    if (ehlo.code !== 250) return refused(ehlo);

    stage = "mail_from";
    const mailFrom = await command(`MAIL FROM:<${opts.mailFrom}>`);
    if (mailFrom.code !== 250) return refused(mailFrom);

    stage = "rcpt";
    const rcpt = await command(`RCPT TO:<${opts.rcptTo}>`);
    if (!accepted(rcpt)) return refused(rcpt);

    // Only an accepted address needs the catch-all test; an extra unknown
    // recipient after a refusal would look like address harvesting.
    stage = "rcpt_random";
    const base = { stage, smtpCode: rcpt.code, enhancedCode: null } as const;
    try {
      const random = await command(`RCPT TO:<${opts.randomRcpt}>`);
      return { ...base, outcome: accepted(random) ? "catch_all" : "accepted" };
    } catch {
      return { ...base, outcome: "accepted" };
    }
  } catch {
    return { outcome: "transient", stage, smtpCode: null, enhancedCode: null };
  } finally {
    clearTimeout(sessionTimer);
    clearTimeout(connectTimer);
    if (socket.destroyed || socket.connecting) {
      socket.destroy();
    } else {
      socket.end("QUIT\r\n");
      setTimeout(() => socket.destroy(), 2_000).unref();
    }
  }
}

// --- Target selection -------------------------------------------------------

/**
 * The limit is per mail operator, not per host: Microsoft 365 gives every
 * tenant its own MX name under one domain. The last two labels are enough;
 * a wider group (`co.uk`) only makes the limit stricter.
 */
export function mxGroup(exchange: string): string {
  return exchange.toLowerCase().replace(/\.$/, "").split(".").slice(-2).join(".");
}

export interface MailboxProbeDeps {
  config: MailboxProbeConfig | null;
  resolver: RecipientDomainResolver;
  resolve4: (host: string) => Promise<string[]>;
  /** Test seams: the fake SMTP server listens on loopback and a free port. */
  isBlockedAddress: (address: string) => boolean;
  port: number;
  sessionTimeoutMs?: number;
}

export function defaultMailboxProbeDeps(
  resolver: RecipientDomainResolver = createSystemRecipientDomainResolver(),
): MailboxProbeDeps {
  const dns = new Resolver({ timeout: DNS_TIMEOUT_MS, tries: 1 });
  return {
    config: mailboxProbeConfig(),
    resolver,
    resolve4: (host) => dns.resolve4(host),
    isBlockedAddress: isPrivateOrReservedIp,
    port: SMTP_PORT,
  };
}

async function probeExchange(
  deps: MailboxProbeDeps,
  config: MailboxProbeConfig,
  exchange: string,
  address: string,
): Promise<MailboxProbeResult> {
  const unresolved = { stage: "resolve", smtpCode: null, enhancedCode: null } as const;
  const host = exchange.toLowerCase().replace(/\.$/, "");
  if (!HOSTNAME_RE.test(host)) return { ...unresolved, outcome: "unsafe_target" };
  let addresses: string[];
  try {
    addresses = await deps.resolve4(host);
  } catch {
    return { ...unresolved, outcome: "transient" };
  }
  if (addresses.length === 0) return { ...unresolved, outcome: "transient" };
  // One private answer among public ones is enough to refuse the host.
  if (addresses.some(deps.isBlockedAddress)) return { ...unresolved, outcome: "unsafe_target" };
  return probeSmtp({
    // The checked literal, not the name: a second lookup could answer differently.
    address: addresses[0],
    port: deps.port,
    heloName: config.heloName,
    mailFrom: config.mailFrom,
    rcptTo: address,
    randomRcpt: `${randomBytes(10).toString("hex")}@${recipientDomain(address)}`,
    sessionTimeoutMs: deps.sessionTimeoutMs,
  });
}

// --- Stored verdicts and rate limit -----------------------------------------

/** Pseudonymous, not anonymous: a guessed address can be hashed and compared. */
export function mailboxEmailHash(address: string): string {
  return createHash("sha256").update(address).digest("hex");
}

export type MailboxCheck =
  /** Draft may go on. `outcome` is null when no verdict exists (probe off or address not probeable). */
  | { status: "pass"; outcome: MailboxProbeOutcome | null }
  | { status: "reject" }
  /** No probe now (rate limit, or another request probes this address). Skip the prospect for this run. */
  | { status: "defer"; detail: "daily_limit" | "mx_daily_limit" | "in_progress" };

type StoredProbe = typeof outreachMailboxProbes.$inferSelect;

function checkFromStored(row: StoredProbe): MailboxCheck {
  if (row.outcome === "pending") {
    return Date.now() - row.probedAt.getTime() < PENDING_STALE_MS
      ? { status: "defer", detail: "in_progress" }
      : { status: "pass", outcome: "transient" };
  }
  if (row.outcome === "mailbox_unknown") return { status: "reject" };
  return { status: "pass", outcome: row.outcome as MailboxProbeOutcome };
}

/**
 * Claims the address before the connection: the unique row makes the probe
 * once-only, and the lock makes the counts exact for concurrent requests.
 */
async function reserveProbe(
  db: Db,
  emailHash: string,
  group: string,
  config: MailboxProbeConfig,
): Promise<{ reserved: true } | { reserved: false; check: MailboxCheck }> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('outreach_mailbox_probe'))`);
    const [existing] = await tx.select().from(outreachMailboxProbes).where(eq(outreachMailboxProbes.emailHash, emailHash));
    if (existing) return { reserved: false as const, check: checkFromStored(existing) };
    const [counts] = await tx
      .select({
        total: sql<number>`count(*)::int`,
        group: sql<number>`(count(*) filter (where ${outreachMailboxProbes.mxGroup} = ${group}))::int`,
      })
      .from(outreachMailboxProbes)
      .where(gt(outreachMailboxProbes.probedAt, sql`now() - interval '24 hours'`));
    if (counts.total >= config.maxPerDay) {
      return { reserved: false as const, check: { status: "defer" as const, detail: "daily_limit" as const } };
    }
    if (counts.group >= config.maxPerMxPerDay) {
      return { reserved: false as const, check: { status: "defer" as const, detail: "mx_daily_limit" as const } };
    }
    await tx.insert(outreachMailboxProbes).values({ emailHash, mxGroup: group, outcome: "pending" });
    return { reserved: true as const };
  });
}

/**
 * The karsinta check: probes an address at most once ever and answers from the
 * stored verdict after that. Only an unambiguous "no such user" rejects.
 */
export async function checkRecipientMailbox(db: Db, email: string, deps: MailboxProbeDeps): Promise<MailboxCheck> {
  const { config } = deps;
  if (!config) return { status: "pass", outcome: null };
  const address = probeableAddress(email);
  if (!address) return { status: "pass", outcome: null };

  const emailHash = mailboxEmailHash(address);
  const [stored] = await db.select().from(outreachMailboxProbes).where(eq(outreachMailboxProbes.emailHash, emailHash));
  if (stored) return checkFromStored(stored);

  let mx: MxRecord[];
  try {
    mx = await deps.resolver.resolveMx(recipientDomain(address)!);
  } catch {
    mx = [];
  }
  const primary = mx.reduce<MxRecord | null>((best, r) => (best && best.priority <= r.priority ? best : r), null);
  if (!primary) return { status: "pass", outcome: "transient" };

  const group = mxGroup(primary.exchange);
  const reservation = await reserveProbe(db, emailHash, group, config);
  if (!reservation.reserved) return reservation.check;

  const result = await probeExchange(deps, config, primary.exchange, address);
  await db
    .update(outreachMailboxProbes)
    .set({
      outcome: result.outcome,
      stage: result.stage,
      smtpCode: result.smtpCode,
      enhancedCode: result.enhancedCode,
      updatedAt: new Date(),
    })
    .where(eq(outreachMailboxProbes.emailHash, emailHash));
  logger.info({ mxGroup: group, ...result }, "outreach mailbox probe finished");
  return result.outcome === "mailbox_unknown" ? { status: "reject" } : { status: "pass", outcome: result.outcome };
}
