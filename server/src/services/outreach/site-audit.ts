// RK9-1181: site audit findings as the ground truth of an rk9 type B message.
//
// The audit itself runs outside the server process: `paperclipai outreach
// audit --audit-script <site-audit.mjs>` runs the script per prospect on
// paperclip-01 and saves the result through
// `PUT /companies/:companyId/outreach/prospects/:prospectId/audit`, which
// stores it as `enrichment.audit`. This module holds the pure part: which
// findings count as sales findings, the qualification rule, and how a stored
// finding is shown to the model. See docs/implementation-notes/outreach-site-audit.md.
// RK9-1184: only the board writes an audit; it expires after
// RK9_AUDIT_MAX_AGE_DAYS and must match the prospect's current site; a
// low-severity finding does not count; the model sees fixed sentences, not
// the page's own text.

import type { Db } from "@paperclipai/db";
import { outreachProspects } from "@paperclipai/db";
import type { SaveOutreachProspectAudit } from "@paperclipai/shared";
import { and, eq, sql } from "drizzle-orm";

/**
 * Findings an owner recognises and that separated old sites from new ones in
 * the 12.12.2026 test (45 prospects). Speed (`speed_*`), accessibility
 * (`a11y_*`), `find_h1_missing`, `find_title_duplicate`,
 * `trust_mixed_content` and `trust_cert_expiring` are not counted and never
 * reach the model: they were noisy or an owner does not recognise them.
 */
export const RK9_SALES_FINDING_IDS = [
  "trust_no_https_redirect",
  "trust_https_broken",
  "trust_stale_copyright",
  "trust_stale_news",
  "contact_no_phone",
  "contact_no_phone_on_home",
  "contact_no_tel_link",
  "contact_no_form_cta",
  "find_title_short",
  "find_meta_description_missing",
  "trust_broken_links",
  "contact_phone_not_above_fold",
] as const;

/** One of these alone qualifies a prospect. */
export const RK9_STRONG_FINDING_IDS = [
  "trust_no_https_redirect",
  "trust_https_broken",
  "contact_no_phone",
  "trust_stale_copyright",
  "trust_stale_news",
] as const;

const SALES_IDS: ReadonlySet<string> = new Set(RK9_SALES_FINDING_IDS);
const STRONG_IDS: ReadonlySet<string> = new Set(RK9_STRONG_FINDING_IDS);

/**
 * Owner-language sentence per sales finding. RK9-1184: the model sees only
 * this sentence plus a few values parsed from the evidence (a year, a date,
 * a count), never the evidence text itself, which quotes the prospect's own
 * page (title, link paths, redirect targets).
 */
const SALES_FINDING_LABELS: Record<(typeof RK9_SALES_FINDING_IDS)[number], string> = {
  trust_no_https_redirect: "Sivu aukeaa myös suojaamattomana http-osoitteena, eikä se ohjaudu https-osoitteeseen",
  trust_https_broken: "Sivun suojattu yhteys ei toiminut https-osoitteella",
  trust_stale_copyright: "Alareunan vuosiluku on vanha",
  trust_stale_news: "Ajankohtaista-osio on vanha",
  contact_no_phone: "Sivulta ei löydy puhelinnumeroa",
  contact_no_phone_on_home: "Etusivulla ei näy puhelinnumeroa",
  contact_no_tel_link: "Puhelinnumeroa ei voi napauttaa puhelimella",
  contact_no_form_cta: "Sivulla ei ole yhteydenotto- tai tarjouslomaketta",
  find_title_short: "Hakutuloksen otsikko ei kerro, mitä yritys tekee",
  find_meta_description_missing: "Hakutuloksesta puuttuu kuvausteksti",
  trust_broken_links: "Osa sivun linkeistä vie virhesivulle",
  contact_phone_not_above_fold: "Puhelinnumero ei näy puhelimella ilman vierittämistä",
};

/** RK9-1184: an audit older than this no longer qualifies a prospect (re-audit it). */
export const RK9_AUDIT_MAX_AGE_DAYS = 60;

export interface StoredAuditFinding {
  id: string;
  category?: string | null;
  severity?: string | null;
  evidence: string;
}

export interface StoredSiteAudit {
  url: string | null;
  auditedAt: string;
  findings: StoredAuditFinding[];
  error: string | null;
  qualification: AuditQualification;
}

export type AuditDisqualifyReason =
  | "audit_missing"
  | "audit_failed"
  | "audit_stale"
  | "audit_site_mismatch"
  | "audit_insufficient_findings";

export type AuditQualification =
  | { qualified: true; salesFindingIds: string[] }
  | { qualified: false; reason: AuditDisqualifyReason; salesFindingIds: string[] };

export function isSalesFinding(id: string): boolean {
  return SALES_IDS.has(id);
}

// site-audit.mjs reports `trust_https_broken` for any failed HTTPS load,
// a timeout included. A timeout says nothing about the certificate, so it is
// neither counted nor shown.
const HTTPS_TIMEOUT_RE = /timeout|timed[\s_-]?out/i;

// RK9-1184: site-audit.mjs marks a mildly stale year or news item (© last
// year but one, news 13–24 months old) as `low`. The operator rejected a
// draft built on © 2024 alone, so a low finding neither counts nor is shown.
function isUsableSalesFinding(f: StoredAuditFinding): boolean {
  if (!SALES_IDS.has(f.id)) return false;
  if (f.severity === "low") return false;
  return !(f.id === "trust_https_broken" && HTTPS_TIMEOUT_RE.test(f.evidence));
}

/** Usable sales findings only (no low severity), first occurrence of each id, in audit order. */
export function salesFindings(findings: readonly StoredAuditFinding[]): StoredAuditFinding[] {
  const seen = new Set<string>();
  return findings.filter((f) => {
    if (!isUsableSalesFinding(f) || seen.has(f.id)) return false;
    seen.add(f.id);
    return true;
  });
}

/**
 * The karsinta rule: a type B draft needs at least two sales findings or at
 * least one strong one. A failed audit (`error`) never qualifies, even if it
 * carried findings.
 */
export function qualifyAuditFindings(findings: readonly StoredAuditFinding[], error?: string | null): AuditQualification {
  const sales = salesFindings(findings);
  const salesFindingIds = sales.map((f) => f.id);
  if (error) return { qualified: false, reason: "audit_failed", salesFindingIds };
  if (sales.length >= 2 || sales.some((f) => STRONG_IDS.has(f.id))) return { qualified: true, salesFindingIds };
  return { qualified: false, reason: "audit_insufficient_findings", salesFindingIds };
}

/** "www.acme.fi" and "acme.fi" are the same site; null for anything that is not an http(s) URL. */
export function auditSiteHost(url: unknown): string | null {
  if (typeof url !== "string" || !url.trim()) return null;
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.hostname.toLowerCase().replace(/^www\./, "") || null;
  } catch {
    return null;
  }
}

const AUDIT_SEVERITIES: ReadonlySet<string> = new Set(["high", "medium", "low"]);

/**
 * Reads `enrichment.audit` defensively (the column is free-form JSON) and
 * re-derives the qualification from the stored findings. A stored
 * `qualification` flag is display only and never trusted here.
 *
 * RK9-1184: the audit must also be fresh and about the current site. An
 * audit older than `RK9_AUDIT_MAX_AGE_DAYS` (or without a readable
 * `auditedAt`) is `audit_stale`. With `siteUrl` (the URL the draft will name),
 * an audit whose `url` is on another host, or has no url, is
 * `audit_site_mismatch`.
 */
export function readStoredAudit(
  enrichment: unknown,
  opts: { siteUrl?: string | null; now?: Date } = {},
): { findings: StoredAuditFinding[]; qualification: AuditQualification } {
  const audit = (enrichment as { audit?: unknown } | null | undefined)?.audit;
  if (!audit || typeof audit !== "object") {
    return { findings: [], qualification: { qualified: false, reason: "audit_missing", salesFindingIds: [] } };
  }
  const raw = (audit as { findings?: unknown }).findings;
  const findings: StoredAuditFinding[] = Array.isArray(raw)
    ? raw.flatMap((f) => {
        if (!f || typeof f !== "object") return [];
        const { id, evidence, severity } = f as { id?: unknown; evidence?: unknown; severity?: unknown };
        if (typeof id !== "string" || typeof evidence !== "string" || !evidence.trim()) return [];
        return [{ id, evidence, severity: typeof severity === "string" && AUDIT_SEVERITIES.has(severity) ? severity : null }];
      })
    : [];
  const error = (audit as { error?: unknown }).error;
  const qualification = qualifyAuditFindings(findings, typeof error === "string" ? error : null);
  if (!qualification.qualified) return { findings, qualification };

  const { salesFindingIds } = qualification;
  const auditedAtRaw = (audit as { auditedAt?: unknown }).auditedAt;
  const auditedAt = typeof auditedAtRaw === "string" ? Date.parse(auditedAtRaw) : Number.NaN;
  const now = (opts.now ?? new Date()).getTime();
  if (!Number.isFinite(auditedAt) || now - auditedAt > RK9_AUDIT_MAX_AGE_DAYS * 24 * 3600 * 1000) {
    return { findings, qualification: { qualified: false, reason: "audit_stale", salesFindingIds } };
  }
  if (opts.siteUrl !== undefined) {
    const siteHost = auditSiteHost(opts.siteUrl);
    const auditHost = auditSiteHost((audit as { url?: unknown }).url);
    if (!siteHost || !auditHost || siteHost !== auditHost) {
      return { findings, qualification: { qualified: false, reason: "audit_site_mismatch", salesFindingIds } };
    }
  }
  return { findings, qualification };
}

// RK9-1184: a page title may be quoted only when it is short and plain
// words: no dots (so no domain), no quotes or links, and at most 4 digits
// (no phone number or price).
const QUOTABLE_TITLE_RE = /^[\p{L}][\p{L}\p{N} &|–-]{0,29}$/u;
const MAX_TITLE_DIGITS = 4;

/**
 * The detail shown after a finding's fixed sentence: only values parsed from
 * the evidence with narrow patterns (a year, a date, a count, a short plain
 * title). Returns null when nothing safe can be parsed; the sentence alone
 * is then shown.
 */
export function findingDetail(f: StoredAuditFinding): string | null {
  const ev = f.evidence.slice(0, 1000);
  switch (f.id) {
    case "trust_https_broken":
      return /varmente/i.test(ev) ? "selain varoittaa https-osoitteella sivun varmenteesta" : "salattu https-yhteys ei avautunut";
    case "trust_stale_copyright": {
      const year = /©\s*((?:19|20)\d{2})\b/.exec(ev)?.[1];
      return year ? `alareunassa lukee © ${year}` : null;
    }
    case "trust_stale_news": {
      const date = /\b(\d{1,2}\.\d{1,2}\.(?:19|20)\d{2})\b/.exec(ev)?.[1];
      const months = /\bnoin (\d{1,3}) kk\b/.exec(ev)?.[1];
      if (date && months) return `uusin päivämäärä on ${date}, noin ${months} kk sitten`;
      if (date) return `uusin päivämäärä on ${date}`;
      return months ? `uusin päivämäärä on noin ${months} kk sitten` : null;
    }
    case "find_title_short": {
      const title = /otsikko on vain "([^"]{1,60})"/.exec(ev)?.[1]?.trim();
      if (title && QUOTABLE_TITLE_RE.test(title) && (title.match(/\p{N}/gu) ?? []).length <= MAX_TITLE_DIGITS) return `sivun otsikko on vain "${title}"`;
      const length = /\((\d{1,3}) merkkiä\)/.exec(ev)?.[1];
      return length ? `sivun otsikossa on vain ${length} merkkiä` : null;
    }
    case "trust_broken_links": {
      const m = /\b(\d{1,4})\/(\d{1,4}) tarkistetusta\b/.exec(ev);
      return m ? `${m[1]}/${m[2]} tarkistetusta sisäisestä linkistä ei toiminut` : null;
    }
    default:
      return null;
  }
}

/** One line per sales finding for the rk9 user turn: fixed owner-language sentence + parsed detail. */
export function formatFindingsForPrompt(findings: readonly StoredAuditFinding[]): string[] {
  return salesFindings(findings).map((f) => {
    const label = SALES_FINDING_LABELS[f.id as keyof typeof SALES_FINDING_LABELS];
    const detail = findingDetail(f);
    return detail ? `- ${label} (${detail}).` : `- ${label}.`;
  });
}

/** Builds the stored `enrichment.audit` value from a validated save request. */
export function buildStoredAudit(input: SaveOutreachProspectAudit, now: Date = new Date()): StoredSiteAudit {
  const findings: StoredAuditFinding[] = (input.findings ?? []).map((f) => ({
    id: f.id,
    category: f.category ?? null,
    severity: f.severity ?? null,
    evidence: f.evidence,
  }));
  const error = input.error ?? null;
  return {
    url: input.url ?? null,
    auditedAt: (input.auditedAt ?? now).toISOString(),
    findings,
    error,
    qualification: qualifyAuditFindings(findings, error),
  };
}

/**
 * Stores the audit as `enrichment.audit` with a single jsonb merge, so this
 * write does not drop a concurrent enrichment write to another key. RK9-1184:
 * the reverse holds too: enrich.ts merges only its own key, and a PATCH keeps
 * the stored audit. Company scoped; returns null when the prospect does not
 * exist in this company.
 */
export async function saveProspectAudit(
  db: Db,
  companyId: string,
  prospectId: string,
  input: SaveOutreachProspectAudit,
): Promise<{ prospect: typeof outreachProspects.$inferSelect; audit: StoredSiteAudit } | null> {
  const audit = buildStoredAudit(input);
  const [row] = await db
    .update(outreachProspects)
    .set({
      enrichment: sql`coalesce(${outreachProspects.enrichment}, '{}'::jsonb) || jsonb_build_object('audit', ${JSON.stringify(audit)}::jsonb)`,
      updatedAt: new Date(),
    })
    .where(and(eq(outreachProspects.companyId, companyId), eq(outreachProspects.id, prospectId)))
    .returning();
  return row ? { prospect: row, audit } : null;
}
