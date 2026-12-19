// RK9-1333: deferral and the e-mail recheck against a real database (the batch
// test mocks prospects.ts). Only the Firecrawl CLI is mocked.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb, companies, outreachProspects } from "@paperclipai/db";
import { eq } from "drizzle-orm";

const pages = new Map<string, string>();
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: (cmd: string, args: string[], opts: unknown, cb: (e: Error | null, out?: unknown) => void) => {
      if (cmd !== "firecrawl") return (actual.execFile as any)(cmd, args, opts, cb);
      const body = pages.get(args[1]!);
      if (body === "429") cb(Object.assign(new Error("Command failed: firecrawl"), { stderr: "429 Too Many Requests" }));
      else if (body === undefined) cb(new Error("404"));
      else cb(null, { stdout: args[3] === "markdown,rawHtml" ? JSON.stringify({ markdown: body, rawHtml: body }) : body, stderr: "" });
      return undefined;
    },
  };
});

const { configureFirecrawlPacing, enrichProspects, MAX_RATE_LIMIT_DEFERRALS } = await import("../services/outreach/enrich.ts");
const { listProspects } = await import("../services/outreach/prospects.ts");
const { startEmbeddedPostgresTestDatabase } = await import("./helpers/embedded-postgres.ts");

describe("enrichment deferral and e-mail recheck (real DB)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  const row = async (id: string) => (await db.select().from(outreachProspects).where(eq(outreachProspects.id, id)))[0]!;
  const unenrichedIds = async (retryFailed = false) =>
    (await listProspects(db, companyId, { unenriched: true, retryFailed })).map((p) => p.id);
  const add = async (values: Partial<typeof outreachProspects.$inferInsert>) => {
    const id = randomUUID();
    await db.insert(outreachProspects).values({ id, companyId, orgName: `Org ${id.slice(0, 6)}`, source: "test", ...values });
    return id;
  };

  beforeAll(async () => {
    const started = await startEmbeddedPostgresTestDatabase("paperclip-outreach-deferred-");
    db = createDb(started.connectionString);
    tempDb = started;
    await db.insert(companies).values({ id: companyId, name: "RK9", issuePrefix: "RK9" });
  }, 120_000);

  afterAll(async () => {
    await db?.$client?.end?.({ timeout: 0 });
    await tempDb?.cleanup();
  });

  beforeEach(async () => {
    pages.clear();
    configureFirecrawlPacing({ minIntervalMs: 0, backoffMs: [0, 0], maxExtraPerBatch: 60, batchBudgetMs: 240_000, extraBudgetMsPerProspect: 60_000 });
    await db.delete(outreachProspects).where(eq(outreachProspects.companyId, companyId));
  });

  it("a prospect deferred by the time budget is left byte-for-byte untouched and stays selectable", async () => {
    const id = await add({ sourceUrl: "https://budget.example/" });
    const before = await row(id);
    configureFirecrawlPacing({ batchBudgetMs: -1 });
    const { results, firecrawlRequests } = await enrichProspects(db, companyId, [id]);
    expect(results).toEqual([{ prospectId: id, ok: false, reason: "deferred" }]);
    expect(firecrawlRequests).toBe(0);
    expect(await row(id)).toEqual(before);
    expect(await unenrichedIds()).toEqual([id]);
  });

  it("a site answering 429 is deferred a few runs, then parked as a failed attempt", async () => {
    const id = await add({ sourceUrl: "https://busy.example/" });
    pages.set("https://busy.example/", "429");
    for (let n = 1; n < MAX_RATE_LIMIT_DEFERRALS; n++) {
      const { results } = await enrichProspects(db, companyId, [id]);
      expect(results).toEqual([{ prospectId: id, ok: false, reason: "deferred", rateLimitDeferrals: n }]);
      const enrichment = (await row(id)).enrichment as any;
      expect(enrichment.website).toBeUndefined(); // not enriched: still selected by the next run
      expect(enrichment.websiteDeferrals.count).toBe(n);
      expect(await unenrichedIds()).toEqual([id]);
    }
    const { results } = await enrichProspects(db, companyId, [id]);
    expect(results).toEqual([{ prospectId: id, ok: false, reason: "rate_limited" }]);
    expect(((await row(id)).enrichment as any).website.error).toBe("rate_limited");
    expect(await unenrichedIds()).toEqual([]);
    expect(await unenrichedIds(true)).toEqual([id]);
  });

  it("a finished row clears its deferral count, so only 429 runs in a row park it", async () => {
    const id = await add({ sourceUrl: "https://flaky.example/" });
    pages.set("https://flaky.example/", "429");
    await enrichProspects(db, companyId, [id]);
    await enrichProspects(db, companyId, [id]);
    expect(((await row(id)).enrichment as any).websiteDeferrals.count).toBe(2);
    pages.set("https://flaky.example/", "<p>Palvelemme arkisin.</p>");
    expect((await enrichProspects(db, companyId, [id])).results[0]).toMatchObject({ ok: true });
    const enrichment = (await row(id)).enrichment as any;
    expect(enrichment.websiteDeferrals).toBeNull();
    expect(enrichment.website.snippet).toContain("Palvelemme");
  });

  it("parking a row as rate_limited resets its count for --retry-failed", async () => {
    const id = await add({ sourceUrl: "https://busy2.example/" });
    pages.set("https://busy2.example/", "429");
    for (let n = 0; n < MAX_RATE_LIMIT_DEFERRALS; n++) await enrichProspects(db, companyId, [id]);
    const enrichment = (await row(id)).enrichment as any;
    expect(enrichment.website.error).toBe("rate_limited");
    expect(enrichment.websiteDeferrals).toBeNull();
  });

  it("a finished lookup is stored as emailLookup, so the row never needs a recheck", async () => {
    const id = await add({ sourceUrl: "https://clean.example/" });
    pages.set("https://clean.example/", "<p>Palvelemme arkisin.</p>");
    const { results } = await enrichProspects(db, companyId, [id]);
    expect(results).toEqual([{ prospectId: id, ok: true, emailLookup: "none" }]);
    const website = ((await row(id)).enrichment as any).website;
    expect(website.snippet).toContain("Palvelemme");
    expect(website.emailLookup).toBe("none");
    expect(await listProspects(db, companyId, { recheckNoEmail: true })).toEqual([]);
  });

  it("recheckNoEmail selects only rows scraped before the lookup; the recheck keeps the snippet and fills the address", async () => {
    const old = { snippet: "Vanha ote", url: "https://vanha-oy.fi/", scrapedAt: "2026-12-18T12:00:00.000Z" };
    const stale = await add({ sourceUrl: "https://vanha-oy.fi/", enrichment: { website: old, audit: { verdict: "x" } } });
    await add({ sourceUrl: "https://done.example/", enrichment: { website: { ...old, emailLookup: "none" } } });
    await add({ sourceUrl: "https://mail.example/", email: "info@mail.example", enrichment: { website: old } });
    await add({ sourceUrl: "https://failed.example/", enrichment: { website: { attemptedAt: "x", error: "scrape_failed" } } });
    await add({ sourceUrl: "https://new.example/" });
    await add({ enrichment: { website: old } }); // no source URL
    expect((await listProspects(db, companyId, { recheckNoEmail: true })).map((p) => p.id)).toEqual([stale]);

    pages.set("https://vanha-oy.fi/", "<footer>Ota yhteyttä: info (at) vanha-oy.fi</footer>");
    const { results, firecrawlRequests } = await enrichProspects(db, companyId, [stale], { recheckEmail: true });
    expect(results).toEqual([{ prospectId: stale, ok: true, emailLookup: "found" }]);
    expect(firecrawlRequests).toBe(1); // the raw HTML only, no markdown scrape
    const after = await row(stale);
    expect(after.email).toBe("info@vanha-oy.fi");
    const enrichment = after.enrichment as any;
    expect(enrichment.website).toMatchObject({ ...old, emailLookup: "found" });
    expect(typeof enrichment.website.emailCheckedAt).toBe("string");
    expect(enrichment.audit).toEqual({ verdict: "x" });
    expect(await listProspects(db, companyId, { recheckNoEmail: true })).toEqual([]);
  });

  it("a recheck cut short by the batch cap stores nothing", async () => {
    const old = { snippet: "Vanha ote", url: "https://cap.example/", scrapedAt: "2026-12-18T12:00:00.000Z" };
    const id = await add({ sourceUrl: "https://cap.example/", enrichment: { website: old } });
    const before = await row(id);
    configureFirecrawlPacing({ maxExtraPerBatch: 0 });
    const { results } = await enrichProspects(db, companyId, [id], { recheckEmail: true });
    expect(results).toEqual([{ prospectId: id, ok: false, reason: "deferred" }]);
    expect(await row(id)).toEqual(before);
  });
});
