// RK9-196: website enrichment. Fetches a prospect's own site via Firecrawl's
// keyless CLI (no Playwright — see docs/implementation-notes/outreach-enrichment.md
// and the `/webscrape` skill) and extracts a short services snippet plus, when
// missing, a generic/role e-mail address. `runFirecrawlScrape` is the only
// network/exec boundary, so tests mock this module rather than child_process.

import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { outreachProspects } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { findOutreachSuppressed } from "./suppressions.js";
import { getProspect, mergeProspectEnrichment } from "./prospects.js";
import { isPrivateEmailDomain } from "./quality-gate.js";
import { isPlaceholderEmailDomain } from "./recipient-domain.js";

const execFile = promisify(execFileCallback);

const FIRECRAWL_TIMEOUT_MS = 25_000;
const SNIPPET_MAX_CHARS = 600;

/**
 * Local-parts treated as a generic/role address rather than a named person's.
 * The first ten are the original list: all that is trusted on a foreign domain.
 */
const BASE_ROLE_LOCAL_PARTS = [
  "info",
  "myynti",
  "sales",
  "toimisto",
  "asiakaspalvelu",
  "yhteystiedot",
  "contact",
  "office",
  "hello",
  "kontakti",
];
const ROLE_LOCAL_PARTS = [
  ...BASE_ROLE_LOCAL_PARTS,
  // RK9-1332: role inboxes of trades firms (9 of 205 hits in the RK9-1329 probe sat outside the list).
  "huolto",
  "posti",
  "korjaamo",
];

// Bounded runs keep the scan linear on hostile input (100k "a" or spaces in a row).
const EMAIL_RE = /[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,255}\.[a-z]{2,24}/gi;
// RK9-1332: footers often hide the address from bots as "info (at) acme.fi" or "info[ät]acme.fi".
const OBFUSCATED_AT_RE = /\s{0,3}[([](?:at|ät|@)[)\]]\s{0,3}/gi;
/** A raw page can be 5 MB: scan its head and tail (the footer sits at the end). */
const MAX_SCAN_HEAD = 100_000;
const MAX_SCAN_TAIL = 500_000;
const ASSET_SUFFIX_RE = /\.(?:png|jpe?g|gif|webp|svg|css|js|ico|woff2?)$/i;
const CONTACT_LINK_RE = /yhteys|contact|kontakt|ota-yhte|otayhte/i;
const CONTACT_LINK_LIMIT = 2;

/**
 * Shells out to the keyless Firecrawl CLI for one page. Returns `null` (never
 * throws) on any failure — a scrape miss is a normal, expected outcome, not
 * an exceptional one.
 */
export async function runFirecrawlScrape(url: string, opts: { deadline?: number } = {}): Promise<{ markdown: string } | null> {
  const r = await scrapeMarkdown(url, opts);
  return r.ok ? { markdown: r.markdown } : null;
}

/** Like `runFirecrawlScrape`, but tells a rate limit from a real miss (a rate limit must not be recorded as a failed attempt). */
export async function scrapeMarkdown(
  url: string,
  opts: { deadline?: number } = {},
): Promise<{ ok: true; markdown: string } | { ok: false; reason: "rate_limited" | "failed" }> {
  const r = await firecrawlCall(["scrape", url, "-f", "markdown", "--only-main-content"], url, opts);
  if (!r.ok) return r;
  const markdown = r.stdout.trim();
  return markdown.length > 0 ? { ok: true, markdown } : { ok: false, reason: "failed" };
}

// RK9-1332: keyless Firecrawl allows about 10 requests a minute (vault
// firecrawl_keyless_web_scrape). One process-wide clock spaces every call.
const pacing = { minIntervalMs: 6_500, backoffMs: [15_000, 30_000], maxExtraPerBatch: 60, batchBudgetMs: 240_000, extraBudgetMsPerProspect: 60_000 };
let nextSlotAt = 0;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Test hook: tune or disable the pacing (intervals in ms, 0 = no wait). */
export function configureFirecrawlPacing(over: Partial<typeof pacing>): void {
  Object.assign(pacing, over);
  nextSlotAt = 0;
}

/** Takes the next request slot. `false` (no slot taken) when it would only start after `deadline`. */
async function waitForFirecrawlSlot(deadline?: number): Promise<boolean> {
  const now = Date.now();
  const at = Math.max(now, nextSlotAt);
  if (deadline !== undefined && at > deadline) return false;
  nextSlotAt = at + pacing.minIntervalMs;
  if (at > now) await sleep(at - now);
  return true;
}

function isRateLimited(error: unknown): boolean {
  // not `message`: for execFile it holds the command line, whose URL may contain "429"
  const e = error as { message?: string; stderr?: string } | null;
  const text = `${String(e?.stderr ?? "").slice(0, 2000)} ${String(e?.message ?? "").replace(/^Command failed:[^\n]*/, "").slice(0, 500)}`;
  return /\b429\b|rate.?limit|too many requests/i.test(text);
}

/** Logs the error without its stdout (up to 5 MB of HTML). */
function logFetchError(level: "warn" | "debug", error: unknown, url: string, msg: string): void {
  const e = error as { message?: string; stderr?: string } | null;
  logger[level]({ url, err: String(e?.message ?? error).slice(0, 300), stderr: String(e?.stderr ?? "").slice(0, 300) }, msg);
}

export type RawHtmlResult =
  | { ok: true; html: string }
  | { ok: false; reason: "empty" | "rate_limited" | "failed" };

/**
 * One paced Firecrawl call. A 429 is retried after the backoff, but never past
 * `deadline` (so a batch cannot sleep through its route's time limit). Never throws.
 */
async function firecrawlCall(
  args: string[],
  url: string,
  opts: { quiet?: boolean; deadline?: number } = {},
): Promise<{ ok: true; stdout: string } | { ok: false; reason: "rate_limited" | "failed" }> {
  const pastDeadline = () => opts.deadline !== undefined && Date.now() > opts.deadline;
  for (let attempt = 0; ; attempt++) {
    // Every call is paced, the page itself too. No slot before the deadline = give up without a request.
    if (!(await waitForFirecrawlSlot(opts.deadline))) return { ok: false, reason: "rate_limited" };
    try {
      const { stdout } = await execFile("firecrawl", args, { timeout: FIRECRAWL_TIMEOUT_MS, maxBuffer: 5 * 1024 * 1024 });
      return { ok: true, stdout };
    } catch (error) {
      const wait = pacing.backoffMs[attempt];
      if (isRateLimited(error)) {
        if (wait === undefined || pastDeadline() || (opts.deadline !== undefined && Date.now() + wait > opts.deadline)) {
          logFetchError("warn", error, url, "outreach enrichment: firecrawl rate limit, giving up");
          return { ok: false, reason: "rate_limited" };
        }
        nextSlotAt = Math.max(nextSlotAt, Date.now() + wait);
        continue;
      }
      // a guessed contact path that does not exist is an expected miss
      logFetchError(opts.quiet ? "debug" : "warn", error, url, "outreach enrichment: firecrawl scrape failed");
      return { ok: false, reason: "failed" };
    }
  }
}

/**
 * RK9-1332: the whole page as served, footer included. `--only-main-content`
 * (used for the snippet) drops the footer, which is where small-business
 * sites keep their address; the 18.12.2026 run found 0 addresses that way and
 * 57/205 from the full HTML. Never throws.
 */
export async function fetchFirecrawlRawHtml(
  url: string,
  opts: { quiet?: boolean; deadline?: number } = {},
): Promise<RawHtmlResult> {
  const r = await firecrawlCall(["scrape", url, "-f", "rawHtml"], url, opts);
  if (!r.ok) return r;
  const html = r.stdout.trim();
  return html ? { ok: true, html } : { ok: false, reason: "empty" };
}

/** Kept for callers that only want the page or nothing. */
export async function runFirecrawlRawHtml(url: string, opts: { quiet?: boolean } = {}): Promise<string | null> {
  const r = await fetchFirecrawlRawHtml(url, opts);
  return r.ok ? r.html : null;
}

function siteHost(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

/** Same-site contact-page links (at most two), http(s) only, else `/yhteystiedot`. */
export function findContactPageUrls(html: string, baseUrl: string): string[] {
  return contactPageCandidates(html, baseUrl).urls;
}

/** `guessed`: no same-site link was found, the single URL is the `/yhteystiedot` guess. */
function contactPageCandidates(html: string, baseUrl: string): { urls: string[]; guessed: boolean } {
  const host = siteHost(baseUrl);
  if (!host) return { urls: [], guessed: false };
  const out: string[] = [];
  for (const m of html.matchAll(/href=["']([^"']+)["']/gi)) {
    const href = m[1]!.trim();
    if (/^(?:mailto|tel|javascript):/i.test(href)) continue;
    try {
      const u = new URL(href, baseUrl);
      if (!/^https?:$/.test(u.protocol) || siteHost(u.href) !== host) continue;
      if (!CONTACT_LINK_RE.test(u.pathname) || /\/(?:wp-json|wp-content|wp-includes|feed)(?:\/|$)/i.test(u.pathname)) continue;
      if (/\.(?:css|js|png|jpe?g|gif|svg|webp|ico|pdf)(?:\?|$)/i.test(u.pathname)) continue;
      u.hash = "";
      const key = u.href.replace(/\/$/, "");
      if (key === new URL(baseUrl).href.replace(/\/$/, "") || out.includes(key)) continue;
      out.push(key);
    } catch {
      /* unparseable href: skip */
    }
    if (out.length >= CONTACT_LINK_LIMIT) break;
  }
  const guessed = out.length === 0;
  if (guessed) {
    try {
      out.push(new URL("/yhteystiedot", baseUrl).href);
    } catch {
      /* baseUrl was parseable above */
    }
  }
  return { urls: out, guessed };
}

/** `String.fromCodePoint` throws above 0x10FFFF; a hostile page must not abort enrichment. */
function decodeCodePoint(code: number, original: string): string {
  return code <= 0x10ffff ? String.fromCodePoint(code) : original;
}

function scanWindow(text: string): string {
  return text.length > MAX_SCAN_HEAD + MAX_SCAN_TAIL ? text.slice(0, MAX_SCAN_HEAD) + "\n" + text.slice(-MAX_SCAN_TAIL) : text;
}

/** Decodes the few encodings that hide an address in HTML: entities, `%40`, `(at)`. */
function normalizeForEmailScan(text: string): string {
  return scanWindow(text)
    .replace(/&#(\d{1,7});/g, (m, n: string) => decodeCodePoint(Number(n), m))
    .replace(/&#x([0-9a-f]{1,6});/gi, (m, n: string) => decodeCodePoint(parseInt(n, 16), m))
    .replace(/&commat;|&#64;/gi, "@")
    .replace(/&amp;/gi, "&")
    .replace(/%40/g, "@")
    .replace(OBFUSCATED_AT_RE, "@");
}

/**
 * Best-effort extraction of a *generic/role* address from scraped markdown —
 * never a named person's inbox found by chance (GDPR: no personal-contact
 * enrichment, see `~/.claude/skills/prh-prospector/references/gdpr-rules.md`).
 * Private/free domains (gmail etc.) are rejected here too, ahead of the
 * quality gate, so they never get written to `prospect.email` in the first
 * place.
 */
export function extractGenericEmail(
  markdown: string,
  preferHost?: string | null,
  opts: { foreign?: boolean } = {},
): string | null {
  const seen = new Set<string>();
  let otherDomain: string | null = null;
  // `foreign`: what master accepted for an address on another domain: the original role list and
  // only addresses written out as text (no decoded (at)/%40/entity forms).
  const roles = opts.foreign ? BASE_ROLE_LOCAL_PARTS : ROLE_LOCAL_PARTS;
  const scanned = opts.foreign ? scanWindow(markdown) : normalizeForEmailScan(markdown);
  for (const match of scanned.matchAll(EMAIL_RE)) {
    const email = match[0].toLowerCase().replace(/\.+$/, "");
    if (seen.has(email)) continue;
    seen.add(email);
    if (ASSET_SUFFIX_RE.test(email)) continue;
    if (isPrivateEmailDomain(email)) continue;
    // RK9-1116: a site template's filler address (contact@mysite.com) is not the prospect's.
    if (isPlaceholderEmailDomain(email)) continue;
    const localPart = email.slice(0, email.indexOf("@"));
    if (!roles.includes(localPart)) continue;
    // RK9-1332: the page's own domain wins over an agency's or partner's role address.
    if (!preferHost || isOwnDomain(email.slice(email.indexOf("@") + 1), preferHost)) return email;
    const domain = email.slice(email.indexOf("@") + 1).replace(/^www\./, "");
    if (preferHost?.endsWith(`.${domain}`)) continue; // the platform's or registry's address, not the site's
    otherDomain ??= email;
  }
  return otherDomain;
}

/** Strip markdown noise (links/images/headings markers) into a short plain-text excerpt. */
export function buildEnrichmentSnippet(markdown: string, maxLen = SNIPPET_MAX_CHARS): string {
  const plain = markdown
    .replace(/!\[[^\]]*]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)]\([^)]*\)/g, "$1")
    .replace(/[#*_>`]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > maxLen ? `${plain.slice(0, maxLen).trimEnd()}…` : plain;
}

export type EnrichResult =
  | { ok: true; prospect: typeof outreachProspects.$inferSelect; emailLookup?: EmailLookup }
  | { ok: false; reason: "not_found" | "no_source_url" | "scrape_failed" | "duplicate_email" | "deferred" };

/**
 * RK9-368: records a failed attempt as `enrichment.website = { attemptedAt,
 * error }` (no snippet) so the `unenriched` filter skips the row instead of
 * re-selecting it on every run. Never clobbers a snippet from an earlier
 * successful scrape: the check is in the UPDATE's WHERE, so it also holds
 * against a concurrent run. Best-effort: a write failure must not mask the outcome.
 */
async function recordFailedAttempt(
  db: Db,
  companyId: string,
  prospectId: string,
  error: "scrape_failed" | "duplicate_email",
): Promise<void> {
  try {
    await mergeProspectEnrichment(
      db,
      companyId,
      prospectId,
      { website: { attemptedAt: new Date().toISOString(), error } },
      { onlyIf: sql`NOT coalesce((${outreachProspects.enrichment}->'website') ? 'snippet', false)` },
    );
  } catch (err) {
    logger.warn({ err, prospectId }, "outreach enrichment: could not record failed attempt");
  }
}

/**
 * Own domain: the address's domain is the page's host (without `www.`) or a
 * subdomain of it. Never a parent domain: `info@wordpress.com` is not
 * `acme.wordpress.com`'s address and `info@co.uk` is not `acme.co.uk`'s.
 */
function isOwnDomain(emailDomain: string, host: string | null): boolean {
  if (!host) return false;
  const d = emailDomain.replace(/^www\./, "");
  return d === host || d.endsWith(`.${host}`);
}

function ownDomainEmail(text: string, host: string | null): string | null {
  const found = extractGenericEmail(text, host);
  return found && isOwnDomain(found.slice(found.indexOf("@") + 1), host) ? found : null;
}

export interface ExtraFetchBudget {
  fetchesLeft: number;
  /** Epoch ms after which no extra page is fetched. */
  deadline: number;
}

export type EmailLookup = "found" | "none" | "skipped_budget" | "rate_limited" | "fetch_failed";

/**
 * RK9-1332: the cheap markdown first, then the front page's full HTML (footer
 * included), then up to two contact pages. Only role addresses ever leave here.
 * The raw HTML also carries agency credits and vendor addresses, so from it
 * only an address on the prospect's own site counts; the markdown keeps its
 * earlier behaviour (any role address) as the last resort.
 */
export async function discoverRoleEmail(
  sourceUrl: string,
  markdown: string,
  budget?: ExtraFetchBudget,
): Promise<{ email: string | null; lookup: EmailLookup }> {
  const host = siteHost(sourceUrl);
  const own = ownDomainEmail(markdown, host);
  if (own) return { email: own, lookup: "found" };
  // Last resort (the earlier behaviour): any role address in the markdown, but never a
  // parent domain of the site (acme.wordpress.com + info@wordpress.com).
  const fallback = extractGenericEmail(markdown, host, { foreign: true });

  // Extra pages cost Firecrawl requests: stop on the batch cap, the batch
  // deadline or this prospect's own time budget (the sync route has a 300 s limit).
  const prospectDeadline = Date.now() + pacing.extraBudgetMsPerProspect;
  let skipped = false;
  let failed = false;
  let limited = false;
  const take = (): boolean => {
    if (budget && (budget.fetchesLeft <= 0 || Date.now() > budget.deadline)) return (skipped = true), false;
    if (Date.now() > prospectDeadline) return (skipped = true), false;
    if (budget) budget.fetchesLeft -= 1;
    return true;
  };
  const done = (email: string | null): { email: string | null; lookup: EmailLookup } => ({
    email,
    lookup: email ? "found" : skipped ? "skipped_budget" : limited ? "rate_limited" : failed ? "fetch_failed" : "none",
  });
  const note = (r: RawHtmlResult) => {
    if (r.ok || r.reason === "empty") return;
    if (r.reason === "rate_limited") limited = true;
    else failed = true;
  };

  if (!take()) return done(fallback);
  const deadline = Math.min(prospectDeadline, budget?.deadline ?? Infinity);
  const home = await fetchFirecrawlRawHtml(sourceUrl, { deadline });
  note(home);
  if (home.ok) {
    const fromHome = ownDomainEmail(scanWindow(home.html), host);
    if (fromHome) return done(fromHome);
    const { urls: contactUrls, guessed: contactGuessed } = contactPageCandidates(home.html, sourceUrl);
    for (const page of contactUrls) {
      if (!take()) break;
      const guessed = contactGuessed;
      const r = await fetchFirecrawlRawHtml(page, { quiet: guessed, deadline });
      if (r.ok) {
        const found = ownDomainEmail(scanWindow(r.html), host);
        if (found) return done(found);
      } else if (!guessed || r.reason === "rate_limited") note(r);
    }
  }
  if (skipped || failed || limited) logger.warn({ url: sourceUrl, skipped, failed, limited }, "outreach enrichment: e-mail lookup incomplete");
  return done(fallback);
}

/**
 * Scrapes `prospect.sourceUrl`, writes a services snippet into
 * `enrichment.website` and, if the prospect has no address yet, fills one in
 * with a discovered generic/role e-mail (never overwriting a human-entered
 * one). Idempotent: re-running just refreshes the snippet.
 */
export async function enrichProspectFromWebsite(
  db: Db,
  companyId: string,
  prospectId: string,
  budget?: ExtraFetchBudget,
): Promise<EnrichResult> {
  const prospect = await getProspect(db, companyId, prospectId);
  if (!prospect) return { ok: false, reason: "not_found" };
  if (!prospect.sourceUrl) return { ok: false, reason: "no_source_url" };

  const scrapedResult = await scrapeMarkdown(prospect.sourceUrl, { deadline: budget?.deadline });
  // A rate limit says nothing about the site: record nothing, so the next run picks the row up again.
  if (!scrapedResult.ok && scrapedResult.reason === "rate_limited") return { ok: false, reason: "deferred" };
  const scraped = scrapedResult.ok ? scrapedResult : null;
  if (!scraped) {
    await recordFailedAttempt(db, companyId, prospectId, "scrape_failed");
    return { ok: false, reason: "scrape_failed" };
  }

  const snippet = buildEnrichmentSnippet(scraped.markdown);
  // RK9-1184: only the `website` key is written (jsonb merge), so a
  // concurrent audit save or another enrichment key is never dropped.
  const keys = { website: { snippet, url: prospect.sourceUrl, scrapedAt: new Date().toISOString() } };

  let discoveredEmail: string | null = null;
  let emailLookup: EmailLookup | undefined;
  if (!prospect.email) {
    const found = await discoverRoleEmail(prospect.sourceUrl, scraped.markdown, budget);
    emailLookup = found.lookup;
    // No address and the lookup was cut short (batch budget, rate limit): keep the row unenriched
    // so the next run tries again. A plain failure or a clean miss is recorded as enriched.
    if (!found.email && (found.lookup === "skipped_budget" || found.lookup === "rate_limited")) {
      return { ok: false, reason: "deferred" };
    }
    if (found.email && (await findOutreachSuppressed(db, [found.email])).size === 0) {
      discoveredEmail = found.email;
    }
  }

  const result = await mergeProspectEnrichment(db, companyId, prospectId, keys, {
    ...(discoveredEmail ? { email: discoveredEmail } : {}),
  });
  if (!result.ok) {
    if (result.reason === "duplicate_email") {
      // Keep the scraped snippet: store enrichment without the clashing
      // address, so the row counts as enriched and retries do not repeat.
      const saved = await mergeProspectEnrichment(db, companyId, prospectId, keys);
      if (!saved.ok) await recordFailedAttempt(db, companyId, prospectId, "duplicate_email");
      return { ok: false, reason: "duplicate_email" };
    }
    return { ok: false, reason: "not_found" };
  }
  return { ok: true, prospect: result.prospect, ...(emailLookup ? { emailLookup } : {}) };
}

export interface EnrichBatchOutcome {
  prospectId: string;
  ok: boolean;
  /** "deferred": not attempted (rate limit or batch time budget); nothing was recorded, run again. */
  reason?: "not_found" | "no_source_url" | "scrape_failed" | "duplicate_email" | "deferred";
  /** RK9-1332: why no address was found: "none" is a clean miss, the others are incomplete lookups. */
  emailLookup?: EmailLookup;
}

export class EnrichmentBatchBusyError extends Error {
  constructor() {
    super("an enrichment batch is already running; wait for it to finish");
    this.name = "EnrichmentBatchBusyError";
  }
}
let batchRunning = false;

/**
 * Runs enrichment for each id in turn (Firecrawl has no documented concurrency
 * budget, see the `/webscrape` skill). RK9-1332: one batch at a time per process
 * (the 10 requests/min limit is shared), and a batch stops starting prospects
 * once its time budget is spent: the rest come back `deferred`, with nothing
 * recorded, so the response leaves well before the caller's 300 s limit and the
 * next run picks them up.
 */
export async function enrichProspects(
  db: Db,
  companyId: string,
  prospectIds: string[],
): Promise<EnrichBatchOutcome[]> {
  if (batchRunning) throw new EnrichmentBatchBusyError();
  batchRunning = true;
  try {
    const outcomes: EnrichBatchOutcome[] = [];
    const budget: ExtraFetchBudget = {
      fetchesLeft: pacing.maxExtraPerBatch,
      deadline: Date.now() + pacing.batchBudgetMs,
    };
    for (const prospectId of prospectIds) {
      if (Date.now() > budget.deadline) {
        outcomes.push({ prospectId, ok: false, reason: "deferred" });
        continue;
      }
      const result = await enrichProspectFromWebsite(db, companyId, prospectId, budget);
      outcomes.push(
        result.ok
          ? { prospectId, ok: true, ...(result.emailLookup ? { emailLookup: result.emailLookup } : {}) }
          : { prospectId, ok: false, reason: result.reason },
      );
    }
    return outcomes;
  } finally {
    batchRunning = false;
  }
}
