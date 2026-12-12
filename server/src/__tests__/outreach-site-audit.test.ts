// RK9-1181: site audit findings decide whether an rk9 type B prospect gets a
// draft (karsinta) and are the only observation the model may make.
import { describe, expect, it } from "vitest";
import {
  buildStoredAudit,
  evidenceForPrompt,
  formatFindingsForPrompt,
  qualifyAuditFindings,
  readStoredAudit,
  RK9_SALES_FINDING_IDS,
  RK9_STRONG_FINDING_IDS,
  salesFindings,
} from "../services/outreach/site-audit.js";

const f = (id: string, evidence = `evidence for ${id}`) => ({ id, evidence });

describe("site audit karsinta (RK9-1181)", () => {
  it("every strong finding is also a sales finding", () => {
    for (const id of RK9_STRONG_FINDING_IDS) expect(RK9_SALES_FINDING_IDS).toContain(id);
  });

  it("qualifies with one strong finding alone", () => {
    for (const id of RK9_STRONG_FINDING_IDS) {
      expect(qualifyAuditFindings([f(id)])).toEqual({ qualified: true, salesFindingIds: [id] });
    }
  });

  it("qualifies with two non-strong sales findings, not with one", () => {
    expect(qualifyAuditFindings([f("contact_no_tel_link"), f("find_title_short")]).qualified).toBe(true);
    expect(qualifyAuditFindings([f("contact_no_tel_link")])).toEqual({
      qualified: false,
      reason: "audit_insufficient_findings",
      salesFindingIds: ["contact_no_tel_link"],
    });
  });

  it("never counts speed, accessibility or the other excluded findings", () => {
    const excluded = [
      "speed_slow_mobile",
      "a11y_low_contrast",
      "a11y_images_no_alt",
      "find_h1_missing",
      "find_title_duplicate",
      "trust_mixed_content",
      "trust_cert_expiring",
      "site_unreachable",
    ];
    expect(qualifyAuditFindings(excluded.map((id) => f(id)))).toEqual({
      qualified: false,
      reason: "audit_insufficient_findings",
      salesFindingIds: [],
    });
  });

  it("counts a repeated finding id once", () => {
    expect(qualifyAuditFindings([f("contact_no_tel_link"), f("contact_no_tel_link")]).qualified).toBe(false);
    expect(salesFindings([f("find_title_short", "a"), f("find_title_short", "b")])).toEqual([f("find_title_short", "a")]);
  });

  it("a trust_https_broken that was only a timeout is neither counted nor shown", () => {
    const timeout = f("trust_https_broken", "Salattu https-yhteys ei toimi (page.goto: Timeout 25000ms exceeded).");
    expect(qualifyAuditFindings([timeout]).qualified).toBe(false);
    expect(formatFindingsForPrompt([timeout])).toEqual([]);
    const cert = f("trust_https_broken", 'Selain varoittaa sivun varmenteesta (ERR_CERT_DATE_INVALID).');
    expect(qualifyAuditFindings([cert]).qualified).toBe(true);
  });

  it("a failed audit never qualifies, even with findings", () => {
    expect(qualifyAuditFindings([f("contact_no_phone")], "audit command failed (timeout)")).toMatchObject({
      qualified: false,
      reason: "audit_failed",
    });
  });

  it("readStoredAudit: no audit, a malformed audit and a stored verdict that lies", () => {
    expect(readStoredAudit({}).qualification).toMatchObject({ qualified: false, reason: "audit_missing" });
    expect(readStoredAudit(null).qualification).toMatchObject({ qualified: false, reason: "audit_missing" });
    expect(readStoredAudit({ audit: "x" }).qualification).toMatchObject({ qualified: false, reason: "audit_missing" });
    expect(readStoredAudit({ audit: { findings: "nope" } }).qualification).toMatchObject({
      qualified: false,
      reason: "audit_insufficient_findings",
    });
    // The stored qualification flag is display only; it is re-derived from findings.
    const lying = { audit: { findings: [f("speed_slow_mobile")], qualification: { qualified: true } } };
    expect(readStoredAudit(lying).qualification.qualified).toBe(false);
    const dropped = { audit: { findings: [{ id: "contact_no_phone" }, { id: 5, evidence: "x" }, null, f("trust_stale_news")] } };
    expect(readStoredAudit(dropped).findings).toEqual([f("trust_stale_news")]);
    expect(readStoredAudit({ audit: { findings: [f("contact_no_phone")], error: "boom" } }).qualification).toMatchObject({
      reason: "audit_failed",
    });
  });

  it("evidenceForPrompt removes URLs and line breaks and bounds the length", () => {
    expect(evidenceForPrompt("Osoite http://acme.fi/ ei ohjaudu (jää osoitteeseen www.acme.fi/etusivu).")).toBe(
      "Osoite sivun osoite ei ohjaudu (jää osoitteeseen sivun osoite).",
    );
    expect(evidenceForPrompt("a\n\nb")).toBe("a b");
    // verifier round 2: a bare-domain page title would trip the rk9 link gate
    expect(evidenceForPrompt('Sivun otsikko on vain "Putkityo.fi" (11 merkkiä).')).toBe(
      'Sivun otsikko on vain "sivun osoite" (11 merkkiä).',
    );
    expect(evidenceForPrompt("PHP 7.4 ja klo 9.00, esim. näin")).toBe("PHP 7.4 ja klo 9.00, esim. näin");
    expect(evidenceForPrompt("x".repeat(1000))).toHaveLength(400);
  });

  it("formatFindingsForPrompt shows only sales findings with an owner-language label", () => {
    const lines = formatFindingsForPrompt([
      f("speed_slow_mobile", "LCP 95 s"),
      f("contact_no_phone", "Puhelinnumeroa ei löytynyt etusivulta."),
    ]);
    expect(lines).toEqual(["- Sivulta ei löydy puhelinnumeroa. Havainto: Puhelinnumeroa ei löytynyt etusivulta."]);
  });

  it("buildStoredAudit keeps the run time, url, findings and the derived verdict", () => {
    const now = new Date("2026-12-12T10:00:00Z");
    const stored = buildStoredAudit(
      { url: "https://acme.fi/", findings: [{ id: "trust_stale_copyright", severity: "medium", category: "trust", evidence: "© 2019" }] },
      now,
    );
    expect(stored).toEqual({
      url: "https://acme.fi/",
      auditedAt: "2026-12-12T10:00:00.000Z",
      findings: [{ id: "trust_stale_copyright", category: "trust", severity: "medium", evidence: "© 2019" }],
      error: null,
      qualification: { qualified: true, salesFindingIds: ["trust_stale_copyright"] },
    });
    const auditedAt = new Date("2026-12-11T08:00:00Z");
    expect(buildStoredAudit({ findings: [], auditedAt, error: "audit command failed (exit 1)" }, now)).toMatchObject({
      auditedAt: "2026-12-11T08:00:00.000Z",
      url: null,
      qualification: { qualified: false, reason: "audit_failed" },
    });
  });
});
