// RK9-1181: site audit findings as the ground truth of an rk9 type B message.
//
// The audit itself runs outside the server process: `paperclipai outreach
// audit --audit-script <site-audit.mjs>` runs the script per prospect on
// paperclip-01 and saves the result through
// `PUT /companies/:companyId/outreach/prospects/:prospectId/audit`, which
// stores it as `enrichment.audit`. This module holds the pure part: which
// findings count as sales findings, the qualification rule, and how a stored
// finding is shown to the model. See docs/implementation-notes/outreach-site-audit.md.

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

/** Owner-language label per sales finding; the evidence line follows it. */
const SALES_FINDING_LABELS: Record<(typeof RK9_SALES_FINDING_IDS)[number], string> = {
  trust_no_https_redirect: "Sivu aukeaa myös suojaamattomana http-osoitteena",
  trust_https_broken: "Sivun suojattu https-yhteys ei toiminut tarkistuksessa",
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

export type AuditDisqualifyReason = "audit_missing" | "audit_failed" | "audit_insufficient_findings";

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

function isUsableSalesFinding(f: StoredAuditFinding): boolean {
  if (!SALES_IDS.has(f.id)) return false;
  return !(f.id === "trust_https_broken" && HTTPS_TIMEOUT_RE.test(f.evidence));
}

/** Sales findings only, first occurrence of each id, in audit order. */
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

/**
 * Reads `enrichment.audit` defensively (the column is free-form JSON) and
 * re-derives the qualification from the stored findings. A stored
 * `qualification` flag is display only and never trusted here.
 */
export function readStoredAudit(enrichment: unknown): { findings: StoredAuditFinding[]; qualification: AuditQualification } {
  const audit = (enrichment as { audit?: unknown } | null | undefined)?.audit;
  if (!audit || typeof audit !== "object") {
    return { findings: [], qualification: { qualified: false, reason: "audit_missing", salesFindingIds: [] } };
  }
  const raw = (audit as { findings?: unknown }).findings;
  const findings: StoredAuditFinding[] = Array.isArray(raw)
    ? raw.flatMap((f) => {
        if (!f || typeof f !== "object") return [];
        const { id, evidence } = f as { id?: unknown; evidence?: unknown };
        if (typeof id !== "string" || typeof evidence !== "string" || !evidence.trim()) return [];
        return [{ id, evidence }];
      })
    : [];
  const error = (audit as { error?: unknown }).error;
  return { findings, qualification: qualifyAuditFindings(findings, typeof error === "string" ? error : null) };
}

// URLs in evidence ("Osoite http://acme.fi/ ei ohjaudu …") would tempt the
// model to copy a link, which the rk9 gate rejects.
const URL_IN_TEXT_RE = /\bhttps?:\/\/[^\s<>()"',]+|\bwww\.[a-z0-9-]+\.[a-z0-9.-]+[^\s<>()"',]*/gi;
// A bare domain ("Putkityo.fi" as a page title) would be quoted and then
// rejected by the rk9 gate as a link. Same TLD list as the gate's check.
const BARE_DOMAIN_IN_TEXT_RE =
  /\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.(?:fi|com|net|org|eu|io|se|info|biz|app|site|online)\b(?:\/[^\s<>()"',]*)?/gi;

/** Evidence as shown to the model: URLs removed, whitespace collapsed, bounded. */
export function evidenceForPrompt(evidence: string): string {
  return evidence
    .replace(URL_IN_TEXT_RE, "sivun osoite")
    .replace(BARE_DOMAIN_IN_TEXT_RE, "sivun osoite")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 400);
}

/** One line per sales finding for the rk9 user turn: owner-language label + evidence. */
export function formatFindingsForPrompt(findings: readonly StoredAuditFinding[]): string[] {
  return salesFindings(findings).map((f) => {
    const label = SALES_FINDING_LABELS[f.id as keyof typeof SALES_FINDING_LABELS];
    return `- ${label}. Havainto: ${evidenceForPrompt(f.evidence)}`;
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
 * write does not drop a concurrent enrichment write to another key. (The
 * reverse is not guaranteed: enrich.ts writes back the whole object it read,
 * so a racing enrich run can drop `audit`, which reads as `audit_missing`.) Company
 * scoped; returns null when the prospect does not exist in this company.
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
