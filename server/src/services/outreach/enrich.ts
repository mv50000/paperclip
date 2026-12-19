// RK9-196: website enrichment. Fetches a prospect's own site via Firecrawl's
// keyless CLI (no Playwright — see docs/implementation-notes/outreach-enrichment.md
// and the `/webscrape` skill) and extracts a short services snippet plus, when
// missing, a generic/role e-mail address. `firecrawlCall` is the only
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

/**
 * RK9-1333: the snippet's main-content markdown and the whole page's raw HTML
 * in one Firecrawl request (one credit instead of two). `--only-main-content`
 * trims the markdown only; `rawHtml` is the page as served, footer included.
 * A rate limit is told apart from a real miss. Never throws.
 */
export async function scrapePage(
  url: string,
  opts: { deadline?: number } = {},
): Promise<{ ok: true; markdown: string; rawHtml: string | null } | { ok: false; reason: "rate_limited" | "deadline" | "failed" }> {
  const r = await firecrawlCall(["scrape", url, "-f", "markdown,rawHtml", "--only-main-content"], url, opts);
  if (!r.ok) return r;
  let parsed: { markdown?: unknown; rawHtml?: unknown };
  try {
    const out = r.stdout;
    parsed = JSON.parse(out.slice(Math.max(0, out.indexOf("{")))) as typeof parsed;
  } catch {
    logger.warn({ url }, "outreach enrichment: firecrawl output was not JSON");
    return { ok: false, reason: "failed" };
  }
  const markdown = typeof parsed?.markdown === "string" ? parsed.markdown.trim() : "";
  if (!markdown) return { ok: false, reason: "failed" };
  const rawHtml = typeof parsed.rawHtml === "string" && parsed.rawHtml.trim() ? parsed.rawHtml.trim() : null;
  return { ok: true, markdown, rawHtml };
}

/** Like `runFirecrawlScrape`, but tells a rate limit from a real miss (a rate limit must not be recorded as a failed attempt). */
export async function scrapeMarkdown(
  url: string,
  opts: { deadline?: number } = {},
): Promise<{ ok: true; markdown: string } | { ok: false; reason: "rate_limited" | "failed" }> {
  const r = await firecrawlCall(["scrape", url, "-f", "markdown", "--only-main-content"], url, opts);
  if (!r.ok) return { ok: false, reason: r.reason === "deadline" ? "rate_limited" : r.reason };
  const markdown = r.stdout.trim();
  return markdown.length > 0 ? { ok: true, markdown } : { ok: false, reason: "failed" };
}

// RK9-1332: keyless Firecrawl allows about 10 requests a minute (vault
// firecrawl_keyless_web_scrape). One process-wide clock spaces every call.
const pacing = { minIntervalMs: 6_500, backoffMs: [15_000, 30_000], maxExtraPerBatch: 60, batchBudgetMs: 240_000, extraBudgetMsPerProspect: 60_000 };
let nextSlotAt = 0;
/** RK9-1333: every Firecrawl request this process has made (retries included); one request = one credit. */
let firecrawlRequests = 0;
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
  /** "deadline" (RK9-1333): no request was made, the next pacing slot was past the deadline. */
  | { ok: false; reason: "empty" | "rate_limited" | "deadline" | "failed" };

/**
 * One paced Firecrawl call. A 429 is retried after the backoff, but never past
 * `deadline` (so a batch cannot sleep through its route's time limit). Never throws.
 */
async function firecrawlCall(
  args: string[],
  url: string,
  opts: { quiet?: boolean; deadline?: number } = {},
): Promise<{ ok: true; stdout: string } | { ok: false; reason: "rate_limited" | "deadline" | "failed" }> {
  const pastDeadline = () => opts.deadline !== undefined && Date.now() > opts.deadline;
  for (let attempt = 0; ; attempt++) {
    // Every call is paced, the page itself too. No slot before the deadline = give up without a request
    // ("deadline"; after a 429 it is still that 429's "rate_limited").
    if (!(await waitForFirecrawlSlot(opts.deadline))) return { ok: false, reason: attempt === 0 ? "deadline" : "rate_limited" };
    firecrawlRequests += 1;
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
  | { ok: false; reason: "not_found" | "no_source_url" | "scrape_failed" | "duplicate_email" | "rate_limited" }
  /** `rateLimitDeferrals`: set when a 429 caused the deferral; how many runs in a row have hit one for this row. */
  | { ok: false; reason: "deferred"; rateLimitDeferrals?: number };

/**
 * RK9-1333: after this many runs that each end in a 429 for the same row, the
 * row stops coming back as `deferred`. A site that answers every request with
 * 429 would otherwise be selected (and cost a credit) on every run forever.
 */
export const MAX_RATE_LIMIT_DEFERRALS = 3;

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
  error: "scrape_failed" | "duplicate_email" | "rate_limited",
): Promise<void> {
  try {
    await mergeProspectEnrichment(
      db,
      companyId,
      prospectId,
      // RK9-1333: a parked row starts `--retry-failed` with a fresh deferral count.
      { website: { attemptedAt: new Date().toISOString(), error }, ...(error === "rate_limited" ? { websiteDeferrals: null } : {}) },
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
  /** RK9-1333: no new request once the process-wide request counter reaches this value (the batch's credit cap). */
  requestLimit?: number;
}

function requestCapReached(budget?: ExtraFetchBudget): boolean {
  return budget?.requestLimit !== undefined && firecrawlRequests >= budget.requestLimit;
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
  opts: { homeHtml?: string | null } = {},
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
    if (budget && (budget.fetchesLeft <= 0 || Date.now() > budget.deadline || requestCapReached(budget))) return (skipped = true), false;
    if (Date.now() > prospectDeadline) return (skipped = true), false;
    if (budget) budget.fetchesLeft -= 1;
    return true;
  };
  const done = (email: string | null): { email: string | null; lookup: EmailLookup } => ({
    email,
    // RK9-1333: a 429 wins over a budget skip. Retries after a 429 can use up the time budget,
    // and a row reported as "skipped_budget" would be deferred uncounted on every run.
    lookup: email ? "found" : limited ? "rate_limited" : skipped ? "skipped_budget" : failed ? "fetch_failed" : "none",
  });
  const note = (r: RawHtmlResult) => {
    if (r.ok || r.reason === "empty") return;
    if (r.reason === "deadline") return void (skipped = true);
    if (r.reason === "rate_limited") limited = true;
    else failed = true;
  };

  const deadline = Math.min(prospectDeadline, budget?.deadline ?? Infinity);
  // RK9-1333: the main scrape already brought the front page's raw HTML; no second request for it.
  let home: RawHtmlResult;
  if (opts.homeHtml) home = { ok: true, html: opts.homeHtml };
  else {
    if (!take()) return done(fallback);
    home = await fetchFirecrawlRawHtml(sourceUrl, { deadline });
  }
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
      } else if (!guessed || r.reason === "rate_limited" || r.reason === "deadline") note(r);
    }
  }
  if (skipped || failed || limited) logger.warn({ url: sourceUrl, skipped, failed, limited }, "outreach enrichment: e-mail lookup incomplete");
  return done(fallback);
}

type Prospect = typeof outreachProspects.$inferSelect;

function enrichmentKey(prospect: Prospect, key: string): Record<string, unknown> | null {
  const value = (prospect.enrichment as Record<string, unknown> | null)?.[key];
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * RK9-1333: counts the runs that ended in a 429 for this row, in its own
 * top-level key `websiteDeferrals` (jsonb merge). The row stays out of
 * `enrichment.website`, so the `unenriched` filter still selects it.
 * Best-effort: a failed write returns the count as if it had been stored.
 */
async function noteRateLimitDeferral(db: Db, companyId: string, prospect: Prospect): Promise<number> {
  const count = (Number(enrichmentKey(prospect, "websiteDeferrals")?.count) || 0) + 1;
  try {
    await mergeProspectEnrichment(db, companyId, prospect.id, {
      websiteDeferrals: { count, lastAt: new Date().toISOString() },
    });
  } catch (err) {
    logger.warn({ err, prospectId: prospect.id }, "outreach enrichment: could not record rate-limit deferral");
  }
  return count;
}

export interface EnrichOptions {
  /**
   * RK9-1333: for a row that already has a snippet but no address, run only the
   * e-mail lookup (front page raw HTML + contact pages) and keep the snippet.
   * Any other row is enriched normally.
   */
  recheckEmail?: boolean;
}

/** Saves the website key (+ discovered address); a clashing address keeps the snippet without it. */
async function saveWebsite(
  db: Db,
  companyId: string,
  prospect: Prospect,
  website: Record<string, unknown>,
  email: string | null,
  emailLookup: EmailLookup | undefined,
): Promise<EnrichResult> {
  const prospectId = prospect.id;
  // RK9-1333: a finished row clears its deferral count, so the count is of runs in a row.
  const keys = { website: { ...website, ...(emailLookup ? { emailCheckedAt: new Date().toISOString() } : {}) }, ...(enrichmentKey(prospect, "websiteDeferrals") ? { websiteDeferrals: null } : {}) };
  const result = await mergeProspectEnrichment(db, companyId, prospectId, keys, email ? { email } : {});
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

/**
 * Runs the e-mail lookup and decides what an incomplete one means. `deferred`:
 * nothing about the address is stored, the next run tries again. A lookup cut
 * by a 429 counts towards `MAX_RATE_LIMIT_DEFERRALS`; at the cap it is stored
 * as `emailLookup: "rate_limited"` like any finished lookup.
 */
async function lookupEmail(
  db: Db,
  companyId: string,
  prospect: Prospect,
  sourceUrl: string,
  markdown: string,
  homeHtml: string | null,
  budget: ExtraFetchBudget | undefined,
): Promise<{ deferred: EnrichResult } | { email: string | null; lookup: EmailLookup }> {
  const found = await discoverRoleEmail(sourceUrl, markdown, budget, { homeHtml });
  if (!found.email && found.lookup === "skipped_budget") return { deferred: { ok: false, reason: "deferred" } };
  if (!found.email && found.lookup === "rate_limited") {
    const n = await noteRateLimitDeferral(db, companyId, prospect);
    if (n < MAX_RATE_LIMIT_DEFERRALS) return { deferred: { ok: false, reason: "deferred", rateLimitDeferrals: n } };
  }
  const email = found.email && (await findOutreachSuppressed(db, [found.email])).size === 0 ? found.email : null;
  return { email, lookup: found.lookup };
}

/**
 * Scrapes `prospect.sourceUrl`, writes a services snippet into
 * `enrichment.website` and, if the prospect has no address yet, fills one in
 * with a discovered generic/role e-mail (never overwriting a human-entered
 * one). Idempotent: re-running just refreshes the snippet. RK9-1333: the
 * finished lookup is stored as `enrichment.website.emailLookup`, so a row
 * scraped before the lookup existed can be told apart (`recheckNoEmail`).
 */
export async function enrichProspectFromWebsite(
  db: Db,
  companyId: string,
  prospectId: string,
  budget?: ExtraFetchBudget,
  opts: EnrichOptions = {},
): Promise<EnrichResult> {
  const prospect = await getProspect(db, companyId, prospectId);
  if (!prospect) return { ok: false, reason: "not_found" };
  if (!prospect.sourceUrl) return { ok: false, reason: "no_source_url" };

  const stored = enrichmentKey(prospect, "website");
  if (opts.recheckEmail && !prospect.email && typeof stored?.snippet === "string") {
    const r = await lookupEmail(db, companyId, prospect, prospect.sourceUrl, "", null, budget);
    if ("deferred" in r) return r.deferred;
    return saveWebsite(db, companyId, prospect, { ...stored, emailLookup: r.lookup, emailCheckedAt: new Date().toISOString() }, r.email, r.lookup);
  }

  const scraped = await scrapePage(prospect.sourceUrl, { deadline: budget?.deadline });
  // No request was made (the batch's time ran out before the next slot): an uncounted deferral.
  if (!scraped.ok && scraped.reason === "deadline") return { ok: false, reason: "deferred" };
  if (!scraped.ok && scraped.reason === "rate_limited") {
    // A rate limit says nothing about the site: no failed attempt, the next run picks the row up
    // again. RK9-1333: but only a few times, then it is parked as a failed attempt (`--retry-failed`).
    const n = await noteRateLimitDeferral(db, companyId, prospect);
    if (n < MAX_RATE_LIMIT_DEFERRALS) return { ok: false, reason: "deferred", rateLimitDeferrals: n };
    await recordFailedAttempt(db, companyId, prospectId, "rate_limited");
    return { ok: false, reason: "rate_limited" };
  }
  if (!scraped.ok) {
    await recordFailedAttempt(db, companyId, prospectId, "scrape_failed");
    return { ok: false, reason: "scrape_failed" };
  }

  // RK9-1184: only the `website` key is written (jsonb merge), so a
  // concurrent audit save or another enrichment key is never dropped.
  const website: Record<string, unknown> = {
    snippet: buildEnrichmentSnippet(scraped.markdown),
    url: prospect.sourceUrl,
    scrapedAt: new Date().toISOString(),
  };
  if (prospect.email) return saveWebsite(db, companyId, prospect, website, null, undefined);

  // No address and the lookup was cut short (batch budget, rate limit): keep the row unenriched
  // so the next run tries again. A plain failure or a clean miss is recorded as enriched.
  const r = await lookupEmail(db, companyId, prospect, prospect.sourceUrl, scraped.markdown, scraped.rawHtml, budget);
  if ("deferred" in r) return r.deferred;
  return saveWebsite(db, companyId, prospect, { ...website, emailLookup: r.lookup }, r.email, r.lookup);
}

export interface EnrichBatchOutcome {
  prospectId: string;
  ok: boolean;
  /**
   * "deferred": not finished (rate limit, batch time or request cap); no failed attempt was recorded, run again.
   * "rate_limited" (RK9-1333): deferred `MAX_RATE_LIMIT_DEFERRALS` times for a 429, now a failed attempt.
   */
  reason?: "not_found" | "no_source_url" | "scrape_failed" | "duplicate_email" | "deferred" | "rate_limited";
  /** RK9-1333: on a deferral caused by a 429, the row's running count of such runs. */
  rateLimitDeferrals?: number;
  /** RK9-1332: why no address was found: "none" is a clean miss, the others are incomplete lookups. */
  emailLookup?: EmailLookup;
}

export interface EnrichBatchResult {
  results: EnrichBatchOutcome[];
  /** RK9-1333: Firecrawl requests this batch made (retries included); each one costs a credit. */
  firecrawlRequests: number;
}

export class EnrichmentBatchBusyError extends Error {
  constructor() {
    super("an enrichment batch is already running; wait for it to finish");
    this.name = "EnrichmentBatchBusyError";
  }
}
// Process-wide on purpose, not per company (RK9-1333 decision): the Firecrawl
// limits (10 requests/min, the credit pool) belong to the server's key and IP,
// which every company shares. A per-company lock would let two batches split
// one limit and both hit 429.
let batchRunning = false;

/**
 * RK9-1333: the most requests one prospect can take (main scrape + two contact pages). Under
 * `maxRequests` no prospect starts with fewer left, so the cap never pays for a main scrape whose
 * lookup it then cuts short (the row would be deferred and paid for again on the next run).
 */
export const MAX_REQUESTS_PER_PROSPECT = 3;

/**
 * RK9-1338: Firecrawl request cap of one batch when the caller gives none. The 18.12.2026
 * recheck selected 381 rows, and an uncapped `--repeat` could spend most of the ~500 keyless credits.
 */
export const DEFAULT_MAX_REQUESTS = 100;

/** RK9-1338: three prospects in a row ending in a hard (non-429) failure: Firecrawl is down or out of credits. */
const CONSECUTIVE_FAILURES_STOP = 3;

/** Two prospects in a row ending in a 429: the limit is Firecrawl's own, not one site's. */
const CONSECUTIVE_RATE_LIMITS_STOP = 2;

/**
 * Runs enrichment for each id in turn (Firecrawl has no documented concurrency
 * budget, see the `/webscrape` skill). RK9-1332: one batch at a time per process
 * (the 10 requests/min limit is shared), and a batch stops starting prospects
 * once its time budget is spent: the rest come back `deferred`, with nothing
 * recorded, so the response leaves well before the caller's 300 s limit and the
 * next run picks them up. RK9-1333: the same happens when `maxRequests` is
 * reached or two prospects in a row hit a 429 (Firecrawl's own limit: the
 * rest are not charged a rate-limit deferral).
 */
export async function enrichProspects(
  db: Db,
  companyId: string,
  prospectIds: string[],
  opts: EnrichOptions & { maxRequests?: number } = {},
): Promise<EnrichBatchResult> {
  if (batchRunning) throw new EnrichmentBatchBusyError();
  batchRunning = true;
  const requestsAtStart = firecrawlRequests;
  try {
    const outcomes: EnrichBatchOutcome[] = [];
    const budget: ExtraFetchBudget = {
      fetchesLeft: pacing.maxExtraPerBatch,
      deadline: Date.now() + pacing.batchBudgetMs,
      requestLimit: requestsAtStart + (opts.maxRequests ?? DEFAULT_MAX_REQUESTS),
    };
    let rateLimitedInRow = 0;
    let failedInRow = 0;
    for (const prospectId of prospectIds) {
      const requestsLeft = budget.requestLimit === undefined ? Infinity : budget.requestLimit - firecrawlRequests;
      if (Date.now() > budget.deadline || requestsLeft < MAX_REQUESTS_PER_PROSPECT || rateLimitedInRow >= CONSECUTIVE_RATE_LIMITS_STOP || failedInRow >= CONSECUTIVE_FAILURES_STOP) {
        outcomes.push({ prospectId, ok: false, reason: "deferred" });
        continue;
      }
      const result = await enrichProspectFromWebsite(db, companyId, prospectId, budget, { recheckEmail: opts.recheckEmail });
      const hitRateLimit = result.ok
        ? result.emailLookup === "rate_limited"
        : result.reason === "rate_limited" || (result.reason === "deferred" && result.rateLimitDeferrals !== undefined);
      rateLimitedInRow = hitRateLimit ? rateLimitedInRow + 1 : 0;
      // RK9-1338: an incomplete lookup (`fetch_failed`) or a failed scrape. A clean miss resets the streak.
      const hardFailure = result.ok ? result.emailLookup === "fetch_failed" : result.reason === "scrape_failed";
      failedInRow = hardFailure ? failedInRow + 1 : result.ok || result.reason === "deferred" ? 0 : failedInRow;
      outcomes.push(
        result.ok
          ? { prospectId, ok: true, ...(result.emailLookup ? { emailLookup: result.emailLookup } : {}) }
          : {
              prospectId,
              ok: false,
              reason: result.reason,
              ...(result.reason === "deferred" && result.rateLimitDeferrals !== undefined
                ? { rateLimitDeferrals: result.rateLimitDeferrals }
                : {}),
            },
      );
    }
    return { results: outcomes, firecrawlRequests: firecrawlRequests - requestsAtStart };
  } finally {
    batchRunning = false;
  }
}
