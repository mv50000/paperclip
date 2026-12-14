import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Command } from "commander";
import { describe, expect, it } from "vitest";
import {
  auditTargetUrl,
  formatMessageForReview,
  mapSiteAuditOutput,
  runAuditScript,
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
      prospect({ id: "d", sourceUrl: "https://d.fi", enrichment: { audit: { url: "https://d.fi/", auditedAt: new Date().toISOString(), findings: [] } } }),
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

  it("selectAuditCandidates --retry-failed takes failed audits but not successful ones", () => {
    const at = new Date().toISOString();
    const list = [
      prospect({ id: "ok", sourceUrl: "https://a.fi", enrichment: { audit: { url: "https://a.fi/", auditedAt: at, findings: [], error: null } } }),
      prospect({ id: "failed", sourceUrl: "https://b.fi", enrichment: { audit: { url: "https://b.fi/", auditedAt: at, findings: [], error: "audit command failed (timeout)" } } }),
      prospect({ id: "new", sourceUrl: "https://c.fi" }),
    ];
    expect(selectAuditCandidates(list, { limit: 10 }).map((c) => c.prospect.id)).toEqual(["new"]);
    expect(selectAuditCandidates(list, { limit: 10, retryFailed: true }).map((c) => c.prospect.id)).toEqual(["failed", "new"]);
  });

  it("selectAuditCandidates (RK9-1184): stale or other-host audits are re-run, a redirect failure is not retried", () => {
    const now = new Date("2026-12-14T10:00:00Z");
    const daysAgo = (n: number) => new Date(now.getTime() - n * 24 * 3600 * 1000).toISOString();
    const audit = (over: Record<string, unknown>) => ({ audit: { url: "https://www.a.fi/", auditedAt: daysAgo(1), findings: [], error: null, ...over } });
    const list = [
      prospect({ id: "fresh", sourceUrl: "https://a.fi", enrichment: audit({}) }),
      prospect({ id: "old", sourceUrl: "https://a.fi", enrichment: audit({ auditedAt: daysAgo(61) }) }),
      prospect({ id: "nodate", sourceUrl: "https://a.fi", enrichment: audit({ auditedAt: undefined }) }),
      prospect({ id: "moved", sourceUrl: "https://uusi-a.fi", enrichment: audit({}) }),
      prospect({ id: "redirect", sourceUrl: "https://a.fi", enrichment: audit({ url: "https://facebook.com/a", error: "site redirected to another host (facebook.com)" }) }),
      prospect({ id: "redirect-old", sourceUrl: "https://a.fi", enrichment: audit({ auditedAt: daysAgo(70), error: "site redirected to another host (facebook.com)" }) }),
    ];
    expect(selectAuditCandidates(list, { limit: 10, now }).map((c) => c.prospect.id)).toEqual(["old", "nodate", "moved", "redirect-old"]);
    expect(selectAuditCandidates(list, { limit: 10, now, retryFailed: true }).map((c) => c.prospect.id)).toEqual([
      "old",
      "nodate",
      "moved",
      "redirect-old",
    ]);
    expect(selectAuditCandidates(list, { limit: 10, now, force: true })).toHaveLength(6);
  });

  it("mapSiteAuditOutput (RK9-1184): an overlong final URL on another host is still a redirect failure", () => {
    const longOther = `https://parkki.example/${"a".repeat(2100)}`;
    const mapped = mapSiteAuditOutput(
      { url: "https://acme.fi", findings: [{ id: "contact_no_phone", evidence: "Ei numeroa." }], meta: { finalUrl: longOther } },
      "https://acme.fi/",
    );
    expect(mapped).toMatchObject({ url: "https://acme.fi/", findings: [], error: "site redirected to another host (parkki.example)" });
  });

  it("mapSiteAuditOutput turns a redirect to another host into a failed audit", () => {
    const raw = {
      url: "https://acme.fi",
      findings: [{ id: "contact_no_phone", evidence: "Ei numeroa." }],
      meta: { finalUrl: "https://www.facebook.com/acme" },
    };
    expect(mapSiteAuditOutput(raw, "https://acme.fi/")).toMatchObject({
      findings: [],
      error: "site redirected to another host (facebook.com)",
    });
    // www. and the bare host are the same site
    const same = { ...raw, meta: { finalUrl: "https://www.acme.fi/etusivu" } };
    expect(mapSiteAuditOutput(same, "https://acme.fi/").findings).toHaveLength(1);
  });

  it("mapSiteAuditOutput bounds what the server would reject", () => {
    const longUrl = `https://acme.fi/${"a".repeat(2100)}`;
    const emoji = "😀".repeat(1200);
    const mapped = mapSiteAuditOutput({
      url: longUrl,
      findings: [{ id: "contact_no_phone", evidence: emoji }],
      meta: { finalUrl: longUrl, fetchedAt: "2019-01-01T00:00:00Z" },
    });
    expect(mapped.url).toBeNull();
    expect(mapped.auditedAt).toBeUndefined();
    expect(Array.from(mapped.findings[0].evidence)).toHaveLength(1000);
    expect(mapped.findings[0].evidence).not.toMatch(/[\uD800-\uDBFF]$/);
  });
});

describe("runAuditScript", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "outreach-audit-test-"));
  const script = (name: string, body: string) => {
    const file = path.join(dir, name);
    writeFileSync(file, body);
    return file;
  };

  it("returns stdout on success and passes the URL as one argument", async () => {
    const file = script("ok.mjs", "process.stdout.write(JSON.stringify({ args: process.argv.slice(2) }));");
    const run = await runAuditScript(file, "https://acme.fi/?a=1&b=$(id)", { timeoutMs: 10_000 });
    expect(run).toEqual({ ok: true, stdout: JSON.stringify({ args: ["https://acme.fi/?a=1&b=$(id)"] }) });
  });

  it("reports a non-zero exit and a timeout", async () => {
    const fail = script("fail.mjs", "process.exit(3);");
    expect(await runAuditScript(fail, "https://acme.fi/", { timeoutMs: 10_000 })).toEqual({
      ok: false,
      error: "audit command failed (exit 3)",
    });
    const hang = script("hang.mjs", "setInterval(() => {}, 1000);");
    expect(await runAuditScript(hang, "https://acme.fi/", { timeoutMs: 300 })).toEqual({
      ok: false,
      error: "audit command failed (timeout)",
    });
  });
});
