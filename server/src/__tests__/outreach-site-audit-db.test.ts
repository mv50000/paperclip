// RK9-1181: audit storage (`enrichment.audit`) and the rk9 type B karsinta
// in `draftMessageForProspect`, against a real database.
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb, companies, outreachProspects, outreachSequences, outreachMessages } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { draftMessageForProspect } from "../services/outreach/draft.js";
import { saveProspectAudit } from "../services/outreach/site-audit.js";
import { createProspect, mergeProspectEnrichment, updateProspect } from "../services/outreach/prospects.js";
import { okResolver } from "./helpers/recipient-domain-resolver.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres outreach site audit tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const SIGNATURE = 'Jos ei kiinnosta, vastaa "ei kiitos", niin en kirjoita uudestaan.\n\nMikko-Ville Lahti';

describeEmbeddedPostgres("outreach site audit (real DB, RK9-1181)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const originalKey = process.env.OUTREACH_ANTHROPIC_API_KEY;
  let fetchMock: ReturnType<typeof vi.fn>;
  let draftBody = `Sivunne alareunassa lukee yhä © 2019. Teen pienyritysten sivuja ja korjaan tällaisia. Lähetänkö lyhyen listan siitä, mitä muuttaisin sivussanne? Ei maksa mitään.\n\n${SIGNATURE}`;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-outreach-site-audit-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  beforeEach(() => {
    process.env.OUTREACH_ANTHROPIC_API_KEY = "sk-test";
    fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          content: [{ type: "text", text: `SUBJECT: Vuosiluku sivuillanne\nBODY:\n${draftBody}` }],
          usage: { input_tokens: 100, output_tokens: 50 },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    if (originalKey === undefined) delete process.env.OUTREACH_ANTHROPIC_API_KEY;
    else process.env.OUTREACH_ANTHROPIC_API_KEY = originalKey;
    await db.delete(outreachMessages);
    await db.delete(outreachSequences);
    await db.delete(outreachProspects);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed(enrichment: Record<string, unknown>) {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: `test-${companyId}`, issuePrefix: companyId.slice(0, 6).toUpperCase() });
    const [prospect] = await db
      .insert(outreachProspects)
      .values({ companyId, orgName: "Acme Oy", email: "info@acme-oy.fi", source: "manual", status: "new", enrichment })
      .returning();
    const [sequence] = await db
      .insert(outreachSequences)
      .values({ companyId, name: "seq", senderIdentity: "a@rk9.fi", active: true })
      .returning();
    return { companyId, prospect, sequence };
  }

  const website = { url: "https://acme-oy.fi/", snippet: "Acme Oy, rakennuspalvelut Forssassa." };

  function sentUserMessage(): string {
    const [, init] = fetchMock.mock.calls[0] as [string, { body: string }];
    return JSON.parse(init.body).messages[0].content as string;
  }

  it("stores the audit under enrichment.audit without dropping other enrichment keys", async () => {
    const { companyId, prospect } = await seed({ website, region: "Kanta-Häme" });
    const saved = await saveProspectAudit(db, companyId, prospect.id, {
      url: "https://acme-oy.fi/",
      findings: [{ id: "trust_stale_copyright", evidence: "© 2019" }],
    });
    expect(saved?.audit.qualification).toEqual({ qualified: true, salesFindingIds: ["trust_stale_copyright"] });
    const [row] = await db.select().from(outreachProspects).where(eq(outreachProspects.id, prospect.id));
    const enrichment = row.enrichment as Record<string, any>;
    expect(enrichment.website).toEqual(website);
    expect(enrichment.region).toBe("Kanta-Häme");
    expect(enrichment.audit.findings).toEqual([{ id: "trust_stale_copyright", category: null, severity: null, evidence: "© 2019" }]);
    expect(typeof enrichment.audit.auditedAt).toBe("string");
  });

  // SAA-2273: the stored own-demo address must reach the Claude call, for the saatavilla template only.
  it("offers the recipient's own demo to the saatavilla template and not to alli-audit", async () => {
    const own = "https://acme-studio.saatavilla.fi/?utm_source=outreach";
    const { companyId, prospect, sequence } = await seed({ website, providers: "timma", seg: "pt", demoUrl: own });
    await draftMessageForProspect(db, companyId, "saatavilla", prospect.id, sequence.id, okResolver);
    expect(sentUserMessage()).toContain(`Ainoa sallittu linkki viestissä: ${own}\n`);
    expect(sentUserMessage()).toContain("OMA DEMO");
    expect(sentUserMessage()).toContain("VAIHTOVIESTI");

    fetchMock.mockClear();
    await draftMessageForProspect(db, companyId, "alli-audit", prospect.id, sequence.id, okResolver);
    expect(sentUserMessage()).not.toContain(own);
    expect(sentUserMessage()).not.toContain("OMA DEMO");
  });

  it("does not write another company's prospect", async () => {
    const { prospect } = await seed({ website });
    const other = await seed({});
    expect(await saveProspectAudit(db, other.companyId, prospect.id, { findings: [] })).toBeNull();
    const [row] = await db.select().from(outreachProspects).where(eq(outreachProspects.id, prospect.id));
    expect((row.enrichment as Record<string, unknown>).audit).toBeUndefined();
  });

  it("skips a type B prospect with no audit before any Claude call", async () => {
    const { companyId, prospect, sequence } = await seed({ website });
    const outcome = await draftMessageForProspect(db, companyId, "rk9", prospect.id, sequence.id, okResolver);
    expect(outcome).toEqual({ ok: false, reason: "audit_missing", costUsd: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await db.select().from(outreachMessages)).toEqual([]);
  });

  it("skips a type B prospect whose audit has too few sales findings", async () => {
    const { companyId, prospect, sequence } = await seed({ website });
    await saveProspectAudit(db, companyId, prospect.id, {
      findings: [
        { id: "speed_slow_mobile", evidence: "LCP 95 s" },
        { id: "a11y_low_contrast", evidence: "heikko kontrasti" },
        { id: "contact_no_tel_link", evidence: "numero tekstinä" },
      ],
    });
    const outcome = await draftMessageForProspect(db, companyId, "rk9", prospect.id, sequence.id, okResolver);
    expect(outcome).toEqual({ ok: false, reason: "audit_insufficient_findings", costUsd: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("drafts a qualified type B prospect from its sales findings only", async () => {
    const { companyId, prospect, sequence } = await seed({ website });
    await saveProspectAudit(db, companyId, prospect.id, {
      url: "https://acme-oy.fi/",
      findings: [
        { id: "trust_stale_copyright", evidence: "Sivun alareunassa lukee © 2019." },
        { id: "speed_slow_mobile", evidence: "Suorituskykypiste 12/100" },
      ],
    });
    const outcome = await draftMessageForProspect(db, companyId, "rk9", prospect.id, sequence.id, okResolver);
    expect(outcome).toMatchObject({ ok: true, gate: "passed" });
    const user = sentUserMessage();
    expect(user).toContain("© 2019");
    expect(user).not.toContain("Suorituskykypiste");
    expect(user).toContain("VAIN toimialan ymmärtämiseen");
  });

  it("gate-rejects a qualified draft that names a price", async () => {
    draftBody = `Sivunne alareunassa lukee yhä © 2019. Uusi sivu maksaa alkaen 1 490 € (alv 0 %). Kiinnostaako?\n\n${SIGNATURE}`;
    try {
      const { companyId, prospect, sequence } = await seed({ website });
      await saveProspectAudit(db, companyId, prospect.id, {
        url: "https://acme-oy.fi/",
        findings: [{ id: "contact_no_phone", evidence: "Ei numeroa." }],
      });
      const outcome = await draftMessageForProspect(db, companyId, "rk9", prospect.id, sequence.id, okResolver);
      expect(outcome).toMatchObject({ ok: true, gate: "rejected" });
      const [message] = await db.select().from(outreachMessages);
      expect(message.status).toBe("rejected");
      expect(message.rejectReason).toBe("price_mentioned");
    } finally {
      draftBody = `Sivunne alareunassa lukee yhä © 2019. Teen pienyritysten sivuja ja korjaan tällaisia. Lähetänkö lyhyen listan siitä, mitä muuttaisin sivussanne? Ei maksa mitään.\n\n${SIGNATURE}`;
    }
  });

  it("skips a type B prospect whose audit is for another site or too old (RK9-1184)", async () => {
    const moved = await seed({ website });
    await saveProspectAudit(db, moved.companyId, moved.prospect.id, {
      url: "https://vanha-acme.fi/",
      findings: [{ id: "contact_no_phone", evidence: "Ei numeroa." }],
    });
    expect(await draftMessageForProspect(db, moved.companyId, "rk9", moved.prospect.id, moved.sequence.id, okResolver)).toEqual({
      ok: false,
      reason: "audit_site_mismatch",
      costUsd: 0,
    });
    const old = await seed({ website });
    await saveProspectAudit(db, old.companyId, old.prospect.id, {
      url: "https://www.acme-oy.fi/",
      auditedAt: new Date(Date.now() - 61 * 24 * 3600 * 1000),
      findings: [{ id: "contact_no_phone", evidence: "Ei numeroa." }],
    });
    expect(await draftMessageForProspect(db, old.companyId, "rk9", old.prospect.id, old.sequence.id, okResolver)).toEqual({
      ok: false,
      reason: "audit_stale",
      costUsd: 0,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a PATCH keeps the stored audit and cannot write one (RK9-1184)", async () => {
    const { companyId, prospect } = await seed({ website });
    await saveProspectAudit(db, companyId, prospect.id, {
      url: "https://acme-oy.fi/",
      findings: [{ id: "trust_stale_copyright", severity: "medium", evidence: "© 2019" }],
    });
    const forged = { findings: [{ id: "contact_no_phone", evidence: "keksitty" }], auditedAt: new Date().toISOString() };
    const result = await updateProspect(db, companyId, prospect.id, { enrichment: { region: "Pirkanmaa", audit: forged } });
    expect(result.ok).toBe(true);
    const enrichment = (result.ok ? result.prospect.enrichment : {}) as Record<string, any>;
    expect(enrichment.region).toBe("Pirkanmaa");
    expect(enrichment.website).toBeUndefined();
    expect(enrichment.audit.findings).toEqual([{ id: "trust_stale_copyright", category: null, severity: "medium", evidence: "© 2019" }]);

    // No stored audit: a PATCH cannot create one either.
    const bare = await seed({ website });
    const r2 = await updateProspect(db, bare.companyId, bare.prospect.id, { enrichment: { website, audit: forged } });
    expect(r2.ok && (r2.prospect.enrichment as Record<string, unknown>).audit).toBeUndefined();
  });

  it("an import cannot carry an audit (RK9-1184)", async () => {
    const { companyId } = await seed({});
    const created = await createProspect(db, companyId, {
      orgName: "Forged Oy",
      email: "info@forged-oy.fi",
      source: "manual",
      legalBasis: "b2b_legitimate_interest",
      enrichment: { website, audit: { findings: [{ id: "contact_no_phone", evidence: "x" }] } },
    });
    expect(created.ok).toBe(true);
    const enrichment = (created.ok ? created.prospect.enrichment : {}) as Record<string, unknown>;
    expect(enrichment.website).toEqual(website);
    expect(enrichment.audit).toBeUndefined();
  });

  it("an enrichment merge does not drop an audit saved after it was read (RK9-1184)", async () => {
    const { companyId, prospect } = await seed({ region: "Kanta-Häme" });
    // The enrich run read the row before the audit landed; its write merges only `website`.
    await saveProspectAudit(db, companyId, prospect.id, { url: "https://acme-oy.fi/", findings: [] });
    const merged = await mergeProspectEnrichment(db, companyId, prospect.id, { website, audit: "forged" });
    expect(merged.ok).toBe(true);
    const enrichment = (merged.ok ? merged.prospect.enrichment : {}) as Record<string, any>;
    expect(enrichment.website).toEqual(website);
    expect(enrichment.region).toBe("Kanta-Häme");
    expect(enrichment.audit.url).toBe("https://acme-oy.fi/");
    const other = await seed({});
    expect(await mergeProspectEnrichment(db, other.companyId, prospect.id, { website })).toEqual({ ok: false, reason: "not_found" });
  });

  it("types A and C still draft without an audit", async () => {
    const a = await seed({});
    expect(await draftMessageForProspect(db, a.companyId, "rk9", a.prospect.id, a.sequence.id, okResolver)).toMatchObject({ ok: true });
    const c = await seed({ website, php: { version: "7.4.33" } });
    expect(await draftMessageForProspect(db, c.companyId, "rk9", c.prospect.id, c.sequence.id, okResolver)).toMatchObject({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("other templates are not subject to the rk9 karsinta", async () => {
    const { companyId, prospect, sequence } = await seed({ website });
    expect(await draftMessageForProspect(db, companyId, "saatavilla", prospect.id, sequence.id, okResolver)).toMatchObject({ ok: true });
  });
});
