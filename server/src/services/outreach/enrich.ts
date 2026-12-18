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

/** Local-parts treated as a generic/role address rather than a named person's. */
const ROLE_LOCAL_PARTS = [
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
  // RK9-1332: role inboxes of trades firms (9 of 205 hits in the RK9-1329 probe sat outside the list).
  "huolto",
  "posti",
  "korjaamo",
];

const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
// RK9-1332: footers often hide the address from bots as "info (at) acme.fi" or "info[ät]acme.fi".
const OBFUSCATED_AT_RE = /\s*[([](?:at|ät|@)[)\]]\s*/gi;
const ASSET_SUFFIX_RE = /\.(?:png|jpe?g|gif|webp|svg|css|js|ico|woff2?)$/i;
const CONTACT_LINK_RE = /yhteys|contact|kontakt|ota-yhte|otayhte/i;
const CONTACT_LINK_LIMIT = 2;

/**
 * Shells out to the keyless Firecrawl CLI for one page. Returns `null` (never
 * throws) on any failure — a scrape miss is a normal, expected outcome, not
 * an exceptional one.
 */
export async function runFirecrawlScrape(url: string): Promise<{ markdown: string } | null> {
  try {
    const { stdout } = await execFile(
      "firecrawl",
      ["scrape", url, "-f", "markdown", "--only-main-content"],
      { timeout: FIRECRAWL_TIMEOUT_MS, maxBuffer: 5 * 1024 * 1024 },
    );
    const markdown = stdout.trim();
    return markdown.length > 0 ? { markdown } : null;
  } catch (error) {
    logger.warn({ err: error, url }, "outreach enrichment: firecrawl scrape failed");
    return null;
  }
}

/**
 * RK9-1332: the whole page as served, footer included. `--only-main-content`
 * (used for the snippet) drops the footer, which is where small-business
 * sites keep their address; the 18.12.2026 run found 0 addresses that way and
 * 57/205 from the full HTML. Returns `null` (never throws) on any failure.
 */
export async function runFirecrawlRawHtml(url: string, opts: { quiet?: boolean } = {}): Promise<string | null> {
  try {
    const { stdout } = await execFile("firecrawl", ["scrape", url, "-f", "rawHtml"], {
      timeout: FIRECRAWL_TIMEOUT_MS,
      maxBuffer: 5 * 1024 * 1024,
    });
    return stdout.trim() || null;
  } catch (error) {
    // a guessed contact path that does not exist is an expected miss
    (opts.quiet ? logger.debug : logger.warn).call(logger, { err: error, url }, "outreach enrichment: firecrawl rawHtml scrape failed");
    return null;
  }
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
  const host = siteHost(baseUrl);
  if (!host) return [];
  const out: string[] = [];
  for (const m of html.matchAll(/href=["']([^"'#]+)["']/gi)) {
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
  if (out.length === 0) {
    try {
      out.push(new URL("/yhteystiedot", baseUrl).href);
    } catch {
      /* baseUrl was parseable above */
    }
  }
  return out;
}

/** `String.fromCodePoint` throws above 0x10FFFF; a hostile page must not abort enrichment. */
function decodeCodePoint(code: number, original: string): string {
  return code <= 0x10ffff ? String.fromCodePoint(code) : original;
}

/** Decodes the few encodings that hide an address in HTML: entities, `%40`, `(at)`. */
function normalizeForEmailScan(text: string): string {
  return text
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
export function extractGenericEmail(markdown: string, preferHost?: string | null): string | null {
  const seen = new Set<string>();
  let otherDomain: string | null = null;
  for (const match of normalizeForEmailScan(markdown).matchAll(EMAIL_RE)) {
    const email = match[0].toLowerCase().replace(/\.+$/, "");
    if (seen.has(email)) continue;
    seen.add(email);
    if (ASSET_SUFFIX_RE.test(email)) continue;
    if (isPrivateEmailDomain(email)) continue;
    // RK9-1116: a site template's filler address (contact@mysite.com) is not the prospect's.
    if (isPlaceholderEmailDomain(email)) continue;
    const localPart = email.slice(0, email.indexOf("@"));
    if (!ROLE_LOCAL_PARTS.includes(localPart)) continue;
    // RK9-1332: the page's own domain wins over an agency's or partner's role address.
    if (!preferHost || email.slice(email.indexOf("@") + 1).replace(/^www\./, "") === preferHost) return email;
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
  | { ok: true; prospect: typeof outreachProspects.$inferSelect }
  | { ok: false; reason: "not_found" | "no_source_url" | "scrape_failed" | "duplicate_email" };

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

/** Same site: equal hosts, or one is a subdomain of the other (shop.acme.fi vs acme.fi). */
function sameSite(emailDomain: string, host: string | null): boolean {
  if (!host) return false;
  const d = emailDomain.replace(/^www\./, "");
  return d === host || d.endsWith(`.${host}`) || host.endsWith(`.${d}`);
}

function ownDomainEmail(text: string, host: string | null): string | null {
  const found = extractGenericEmail(text, host);
  return found && sameSite(found.slice(found.indexOf("@") + 1), host) ? found : null;
}

/**
 * RK9-1332: the cheap markdown first, then the front page's full HTML (footer
 * included), then up to two contact pages. Only role addresses ever leave here.
 * The raw HTML also carries agency credits and vendor addresses, so from it
 * only an address on the prospect's own site counts; the markdown keeps its
 * earlier behaviour (any role address) as the last resort.
 */
export async function discoverRoleEmail(sourceUrl: string, markdown: string): Promise<string | null> {
  const host = siteHost(sourceUrl);
  const own = ownDomainEmail(markdown, host);
  if (own) return own;
  const home = await runFirecrawlRawHtml(sourceUrl);
  if (home) {
    const fromHome = ownDomainEmail(home, host);
    if (fromHome) return fromHome;
    for (const page of findContactPageUrls(home, sourceUrl)) {
      const html = await runFirecrawlRawHtml(page, { quiet: page.endsWith("/yhteystiedot") });
      const found = html ? ownDomainEmail(html, host) : null;
      if (found) return found;
    }
  }
  return extractGenericEmail(markdown, host);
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
): Promise<EnrichResult> {
  const prospect = await getProspect(db, companyId, prospectId);
  if (!prospect) return { ok: false, reason: "not_found" };
  if (!prospect.sourceUrl) return { ok: false, reason: "no_source_url" };

  const scraped = await runFirecrawlScrape(prospect.sourceUrl);
  if (!scraped) {
    await recordFailedAttempt(db, companyId, prospectId, "scrape_failed");
    return { ok: false, reason: "scrape_failed" };
  }

  const snippet = buildEnrichmentSnippet(scraped.markdown);
  // RK9-1184: only the `website` key is written (jsonb merge), so a
  // concurrent audit save or another enrichment key is never dropped.
  const keys = { website: { snippet, url: prospect.sourceUrl, scrapedAt: new Date().toISOString() } };

  let discoveredEmail: string | null = null;
  if (!prospect.email) {
    const candidate = await discoverRoleEmail(prospect.sourceUrl, scraped.markdown);
    if (candidate && (await findOutreachSuppressed(db, [candidate])).size === 0) {
      discoveredEmail = candidate;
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
  return { ok: true, prospect: result.prospect };
}

export interface EnrichBatchOutcome {
  prospectId: string;
  ok: boolean;
  reason?: "not_found" | "no_source_url" | "scrape_failed" | "duplicate_email";
}

/** Runs enrichment for each id in turn (Firecrawl has no documented concurrency budget — see the `/webscrape` skill). */
export async function enrichProspects(
  db: Db,
  companyId: string,
  prospectIds: string[],
): Promise<EnrichBatchOutcome[]> {
  const outcomes: EnrichBatchOutcome[] = [];
  for (const prospectId of prospectIds) {
    const result = await enrichProspectFromWebsite(db, companyId, prospectId);
    outcomes.push(
      result.ok
        ? { prospectId, ok: true }
        : { prospectId, ok: false, reason: result.reason },
    );
  }
  return outcomes;
}
