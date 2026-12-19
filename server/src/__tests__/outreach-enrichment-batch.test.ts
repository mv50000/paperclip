// RK9-1332: a batch stops before the caller's 300 s limit, defers the rest
// without recording anything, never records a rate limit as a failed attempt,
// and only one batch runs at a time. Virtual clock: no real waiting.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pages = new Map<string, string>();
let callMs = 0; // how long one Firecrawl call takes (virtual time)
const requests: string[][] = [];
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: (cmd: string, args: string[], _o: unknown, cb: (e: Error | null, out?: unknown) => void) => {
      if (cmd !== "firecrawl") return (actual.execFile as any)(cmd, args, _o, cb);
      const body = pages.get(args[1]!) ?? "<p>ei osoitetta</p>";
      // the main scrape asks for markdown and rawHtml in one request: JSON out
      const stdout = args[3] === "markdown,rawHtml" ? JSON.stringify({ markdown: body, rawHtml: body }) : body;
      requests.push(args);
      const done = () =>
        body === "429"
          ? cb(Object.assign(new Error("Command failed: firecrawl"), { stderr: "429 Too Many Requests" }))
          : body === "FAIL"
            ? cb(Object.assign(new Error("Command failed: firecrawl"), { stderr: "503 Service Unavailable" }))
            : cb(null, { stdout, stderr: "" });
      if (callMs > 0) setTimeout(done, callMs);
      else done();
      return undefined;
    },
  };
});

const merges: unknown[][] = [];
vi.mock("../services/outreach/prospects.ts", () => ({
  getProspect: async (_db: unknown, _c: string, id: string) => ({ id, email: null, sourceUrl: `https://${id}.fi/` }),
  mergeProspectEnrichment: async (...args: unknown[]) => {
    merges.push(args);
    return { ok: true, prospect: { id: args[2] } };
  },
}));
vi.mock("../services/outreach/suppressions.ts", () => ({ findOutreachSuppressed: async () => new Set() }));

const { configureFirecrawlPacing, enrichProspects, DEFAULT_MAX_REQUESTS, EnrichmentBatchBusyError } = await import("../services/outreach/enrich.ts");

const ids = (n: number) => Array.from({ length: n }, (_, i) => `p${i}`);

describe("enrichProspects batch time budget (RK9-1332)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    pages.clear();
    callMs = 0;
    merges.length = 0;
    requests.length = 0;
    configureFirecrawlPacing({ minIntervalMs: 6_500, backoffMs: [15_000, 30_000], maxExtraPerBatch: 60, batchBudgetMs: 240_000, extraBudgetMsPerProspect: 60_000 });
  });
  afterEach(() => vi.useRealTimers());

  it("a batch of 50 returns well under 300 s and defers the rest without recording them", async () => {
    const t0 = Date.now();
    const run = enrichProspects({} as never, "c", ids(50));
    await vi.runAllTimersAsync();
    const { results: out, firecrawlRequests } = await run;
    expect(firecrawlRequests).toBe(requests.length);
    expect(Date.now() - t0).toBeLessThan(290_000);
    expect(out).toHaveLength(50);
    const deferred = out.filter((o) => o.reason === "deferred");
    expect(deferred.length).toBeGreaterThan(0);
    const done = out.filter((o) => o.ok);
    expect(deferred.length).toBeGreaterThan(0);
    expect(done.length + deferred.length).toBe(50); // nothing else: no failed attempt among them
    // deferred prospects are untouched: no write for them at all
    const written = new Set(merges.map((m) => m[2]));
    for (const d of deferred) expect(written.has(d.prospectId)).toBe(false);
    // the done ones say how the e-mail lookup went
    expect(out.find((o) => o.ok)?.emailLookup).toBe("none");
  });

  it("with 25 s per Firecrawl call a batch of 50 still returns under 290 s", async () => {
    callMs = 25_000;
    const t0 = Date.now();
    const run = enrichProspects({} as never, "c", ids(50));
    await vi.runAllTimersAsync();
    const { results: out } = await run;
    expect(Date.now() - t0).toBeLessThan(290_000);
    const deferred = out.filter((o) => o.reason === "deferred");
    expect(deferred.length).toBeGreaterThan(0);
    expect(out.filter((o) => o.ok).length + deferred.length).toBe(50);
  });

  it("the main scrape is paced", async () => {
    const t0 = Date.now();
    const run = enrichProspects({} as never, "c", ids(3));
    await vi.runAllTimersAsync();
    await run;
    expect(Date.now() - t0).toBeGreaterThanOrEqual(2 * 6_500);
  });

  it("a 429 on the main scrape defers the prospect and records no failed attempt", async () => {
    pages.set("https://p0.fi/", "429");
    const run = enrichProspects({} as never, "c", ["p0"]);
    await vi.runAllTimersAsync();
    expect((await run).results).toEqual([{ prospectId: "p0", ok: false, reason: "deferred", rateLimitDeferrals: 1 }]);
    // RK9-1333: only the deferral counter is written, never `website`
    expect(merges).toHaveLength(1);
    expect(Object.keys(merges[0]![3] as object)).toEqual(["websiteDeferrals"]);
  });

  it("a second batch while one runs is refused", async () => {
    const first = enrichProspects({} as never, "c", ids(2));
    await expect(enrichProspects({} as never, "c", ids(1))).rejects.toBeInstanceOf(EnrichmentBatchBusyError);
    await vi.runAllTimersAsync();
    await first;
    const again = enrichProspects({} as never, "c", ids(1));
    await vi.runAllTimersAsync();
    expect((await again).results).toHaveLength(1);
  });

  // RK9-1333
  it("the front page's raw HTML comes with the main scrape: one request when the footer has the address", async () => {
    pages.set("https://p0.fi/", "<footer>info@p0.fi</footer>");
    const run = enrichProspects({} as never, "c", ["p0"]);
    await vi.runAllTimersAsync();
    const { results, firecrawlRequests } = await run;
    expect(results).toEqual([{ prospectId: "p0", ok: true, emailLookup: "found" }]);
    expect(firecrawlRequests).toBe(1);
    expect(requests[0]).toEqual(["scrape", "https://p0.fi/", "-f", "markdown,rawHtml", "--only-main-content"]);
    expect(merges[0]![4]).toEqual({ email: "info@p0.fi" });
    expect((merges[0]![3] as any).website.emailLookup).toBe("found");
  });

  it("maxRequests caps the batch: no prospect starts without 3 requests left, so none is paid for and then deferred", async () => {
    const run = enrichProspects({} as never, "c", ids(10), { maxRequests: 4 });
    await vi.runAllTimersAsync();
    const { results, firecrawlRequests } = await run;
    expect(firecrawlRequests).toBe(2); // p0: main scrape + guessed contact page; then 2 left < 3
    expect(results[0]).toEqual({ prospectId: "p0", ok: true, emailLookup: "none" });
    const deferred = results.slice(1);
    expect(deferred.every((o) => o.reason === "deferred" && o.rateLimitDeferrals === undefined)).toBe(true);
    expect(merges.map((m) => m[2])).toEqual(["p0"]);
  });

  it("two prospects in a row with a 429 stop the batch; the rest are not charged a deferral", async () => {
    for (const id of ids(5)) pages.set(`https://${id}.fi/`, "429");
    const run = enrichProspects({} as never, "c", ids(5));
    await vi.runAllTimersAsync();
    const { results } = await run;
    expect(results.slice(0, 2).map((o) => o.rateLimitDeferrals)).toEqual([1, 1]);
    expect(results.slice(2)).toEqual(ids(5).slice(2).map((prospectId) => ({ prospectId, ok: false, reason: "deferred" })));
    expect(merges).toHaveLength(2);
  });

  it("without maxRequests the batch still has a default request cap (RK9-1338)", async () => {
    configureFirecrawlPacing({ minIntervalMs: 0, batchBudgetMs: 10_000_000, maxExtraPerBatch: 10_000, extraBudgetMsPerProspect: 10_000_000 });
    const run = enrichProspects({} as never, "c", ids(100)); // each clean miss takes 2 requests
    await vi.runAllTimersAsync();
    const { firecrawlRequests, results } = await run;
    expect(firecrawlRequests).toBeLessThanOrEqual(DEFAULT_MAX_REQUESTS);
    expect(firecrawlRequests).toBeGreaterThan(DEFAULT_MAX_REQUESTS - 3);
    expect(results.some((o) => o.reason === "deferred")).toBe(true);
  });

  it("three prospects in a row failing hard (not a 429) stop the batch; the rest stay untouched (RK9-1338)", async () => {
    configureFirecrawlPacing({ minIntervalMs: 0 });
    for (const id of ids(6)) pages.set(`https://${id}.fi/`, "FAIL");
    const run = enrichProspects({} as never, "c", ids(6));
    await vi.runAllTimersAsync();
    const { results } = await run;
    expect(results.slice(0, 3).every((o) => o.reason === "scrape_failed")).toBe(true);
    expect(results.slice(3).every((o) => o.reason === "deferred")).toBe(true);
  });
});
