import { Command } from "commander";
import { describe, expect, it } from "vitest";
import {
  auditTargetUrl,
  formatMessageForReview,
  mapSiteAuditOutput,
  selectAuditCandidates,
  mapPrhRecordToProspect,
  parsePrhImportFile,
  parseReviewChoice,
  registerOutreachCommands,
} from "../commands/client/outreach.js";

describe("registerOutreachCommands", () => {
  it("registers the outreach command tree", () => {
    const program = new Command();
    expect(() => registerOutreachCommands(program)).not.toThrow();
    const outreach = program.commands.find((c) => c.name() === "outreach");
    expect(outreach).toBeDefined();
    expect(outreach?.commands.map((c) => c.name())).toEqual(["import", "enrich", "audit", "draft", "review"]);
  });

  // RK9-224: --sequence is the only way to hand the server an explicit
  // sequenceId from the CLI (omitting it makes the server resolve the
  // company's one active sequence, or 422 sequence_required).
  it("registers --sequence on the draft command", () => {
    const program = new Command();
    registerOutreachCommands(program);
    const draft = program.commands.find((c) => c.name() === "outreach")?.commands.find((c) => c.name() === "draft");
    expect(draft?.options.map((o) => o.long)).toContain("--sequence");
  });
});

describe("mapPrhRecordToProspect", () => {
  it("maps prh-lookup.ts's NormalizedCompany shape", () => {
    const record = { names: { primary: "Acme Oy" }, businessId: "1234567-8" };
    const mapped = mapPrhRecordToProspect(record);
    expect(mapped).toMatchObject({ orgName: "Acme Oy", businessId: "1234567-8", source: "prh", email: null });
  });

  it("maps enrich-fetch.ts's {prh, website} shape, preferring website.finalUrl", () => {
    const record = {
      prh: { name: "Acme Oy", businessId: "1234567-8" },
      website: { url: "https://acme.fi", finalUrl: "https://www.acme.fi/" },
    };
    const mapped = mapPrhRecordToProspect(record);
    expect(mapped.orgName).toBe("Acme Oy");
    expect(mapped.sourceUrl).toBe("https://www.acme.fi/");
  });

  it("carries known AI-enrichment fields into `enrichment` when no explicit enrichment object is given", () => {
    const record = { orgName: "Acme Oy", eaaRelevance: "high", techStack: ["WordPress"] };
    const mapped = mapPrhRecordToProspect(record);
    expect(mapped.enrichment).toEqual({ eaaRelevance: "high", techStack: ["WordPress"] });
  });

  it("throws when no org name can be found", () => {
    expect(() => mapPrhRecordToProspect({ businessId: "1234567-8" })).toThrow(/org name/);
  });
});

describe("parsePrhImportFile", () => {
  it("accepts a bare array", () => {
    expect(parsePrhImportFile(JSON.stringify([{ orgName: "A" }]))).toEqual([{ orgName: "A" }]);
  });

  it("accepts prh-lookup.ts's {companies:[...]} envelope", () => {
    expect(parsePrhImportFile(JSON.stringify({ companies: [{ orgName: "A" }], totalResults: 1 }))).toEqual([
      { orgName: "A" },
    ]);
  });

  it("rejects anything else", () => {
    expect(() => parsePrhImportFile(JSON.stringify({ foo: "bar" }))).toThrow();
  });
});

describe("parseReviewChoice", () => {
  it("parses approve/edit/skip/quit", () => {
    expect(parseReviewChoice("a")).toEqual({ action: "approve" });
    expect(parseReviewChoice("A")).toEqual({ action: "approve" });
    expect(parseReviewChoice("e")).toEqual({ action: "edit" });
    expect(parseReviewChoice("s")).toEqual({ action: "skip" });
    expect(parseReviewChoice("q")).toEqual({ action: "quit" });
  });

  it("parses a reject reason after 'r'", () => {
    expect(parseReviewChoice("r too salesy")).toEqual({ action: "reject", reason: "too salesy" });
    expect(parseReviewChoice("r")).toEqual({ action: "reject", reason: "ei syytä annettu" });
  });

  it("returns null for unrecognized input so the caller can ask again", () => {
    expect(parseReviewChoice("x")).toBeNull();
    expect(parseReviewChoice("")).toBeNull();
  });
});

describe("formatMessageForReview", () => {
  it("includes the org name, address, subject and body", () => {
    const text = formatMessageForReview(
      { id: "m1", prospectId: "p1", subject: "Nopea kysymys", bodyText: "Hei Acme,\n\nkiitos.", status: "draft" },
      { id: "p1", orgName: "Acme Oy", email: "info@acme.fi", status: "new", sourceUrl: null },
    );
    expect(text).toContain("Acme Oy");
    expect(text).toContain("info@acme.fi");
    expect(text).toContain("Nopea kysymys");
    expect(text).toContain("kiitos.");
  });

  // RK9-224: a draft that never landed on a sequence is exactly the failure
  // mode this issue closes — surface it instead of hiding it.
  it("shows the sequence name, or a visible marker when none is attached", () => {
    const base = { id: "m1", prospectId: "p1", subject: "S", bodyText: "B", status: "draft" };
    const withSequence = formatMessageForReview({ ...base, sequenceName: "saatavilla-pilot" }, undefined);
    expect(withSequence).toContain("saatavilla-pilot");

    const withoutSequence = formatMessageForReview({ ...base, sequenceName: null }, undefined);
    expect(withoutSequence).toContain("(none)");
  });
});

// RK9-1181: the audit batch command
describe("outreach audit helpers", () => {
  const prospect = (over: Record<string, unknown>) => ({
    id: "p1",
    orgName: "Acme Oy",
    email: "info@acme.fi",
    status: "new",
    sourceUrl: null,
    enrichment: {},
    ...over,
  });

  it("auditTargetUrl prefers the enriched website and accepts only http(s)", () => {
    expect(auditTargetUrl(prospect({ enrichment: { website: { url: "https://acme.fi/" } }, sourceUrl: "https://other.fi" }))).toBe(
      "https://acme.fi/",
    );
    expect(auditTargetUrl(prospect({ sourceUrl: "http://acme.fi" }))).toBe("http://acme.fi/");
    expect(auditTargetUrl(prospect({ sourceUrl: "file:///etc/passwd" }))).toBeNull();
    expect(auditTargetUrl(prospect({ sourceUrl: "--inspect" }))).toBeNull();
    expect(auditTargetUrl(prospect({}))).toBeNull();
  });

  it("selectAuditCandidates skips no-address, no-site and already audited prospects unless forced", () => {
    const list = [
      prospect({ id: "a", sourceUrl: "https://a.fi" }),
      prospect({ id: "b", email: null, sourceUrl: "https://b.fi" }),
      prospect({ id: "c" }),
      prospect({ id: "d", sourceUrl: "https://d.fi", enrichment: { audit: { findings: [] } } }),
      prospect({ id: "e", sourceUrl: "https://e.fi" }),
    ];
    expect(selectAuditCandidates(list, { limit: 10 }).map((c) => c.prospect.id)).toEqual(["a", "e"]);
    expect(selectAuditCandidates(list, { limit: 10, force: true }).map((c) => c.prospect.id)).toEqual(["a", "d", "e"]);
    expect(selectAuditCandidates(list, { limit: 1 }).map((c) => c.prospect.id)).toEqual(["a"]);
  });

  it("mapSiteAuditOutput keeps id/category/severity/evidence and drops malformed findings", () => {
    const mapped = mapSiteAuditOutput({
      url: "https://acme.fi",
      findings: [
        { id: "contact_no_phone", category: "contact", severity: "high", evidence: "Ei numeroa.", fixHint: "x", details: {} },
        { id: "Bad Id", evidence: "x" },
        { id: "trust_stale_news", evidence: "   " },
        { id: "find_title_short", severity: "critical", evidence: "Otsikko lyhyt." },
        null,
      ],
      meta: { finalUrl: "https://www.acme.fi/", fetchedAt: "2026-12-12T10:00:00.000Z" },
    });
    expect(mapped).toEqual({
      url: "https://www.acme.fi/",
      auditedAt: new Date("2026-12-12T10:00:00.000Z"),
      findings: [
        { id: "contact_no_phone", category: "contact", severity: "high", evidence: "Ei numeroa." },
        { id: "find_title_short", category: null, severity: null, evidence: "Otsikko lyhyt." },
      ],
    });
    expect(() => mapSiteAuditOutput({ url: "x" })).toThrow(/findings/);
    expect(() => mapSiteAuditOutput(null)).toThrow(/findings/);
    expect(mapSiteAuditOutput({ findings: [], meta: { fetchedAt: "nope" } }).auditedAt).toBeUndefined();
  });
});
