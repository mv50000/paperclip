// RK9-1332: a batch stops before the caller's 300 s limit, defers the rest
// without recording anything, never records a rate limit as a failed attempt,
// and only one batch runs at a time. Virtual clock: no real waiting.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pages = new Map<string, string>();
let callMs = 0; // how long one Firecrawl call takes (virtual time)
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: (cmd: string, args: string[], _o: unknown, cb: (e: Error | null, out?: unknown) => void) => {
      if (cmd !== "firecrawl") return (actual.execFile as any)(cmd, args, _o, cb);
      const body = pages.get(args[1]!) ?? "<p>ei osoitetta</p>";
      const done = () =>
        body === "429"
          ? cb(Object.assign(new Error("Command failed: firecrawl"), { stderr: "429 Too Many Requests" }))
          : cb(null, { stdout: body, stderr: "" });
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

const { configureFirecrawlPacing, enrichProspects, EnrichmentBatchBusyError } = await import("../services/outreach/enrich.ts");

const ids = (n: number) => Array.from({ length: n }, (_, i) => `p${i}`);

describe("enrichProspects batch time budget (RK9-1332)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    pages.clear();
    callMs = 0;
    merges.length = 0;
    configureFirecrawlPacing({ minIntervalMs: 6_500, backoffMs: [15_000, 30_000], maxExtraPerBatch: 60, batchBudgetMs: 240_000, extraBudgetMsPerProspect: 60_000 });
  });
  afterEach(() => vi.useRealTimers());

  it("a batch of 50 returns well under 300 s and defers the rest without recording them", async () => {
    const t0 = Date.now();
    const run = enrichProspects({} as never, "c", ids(50));
    await vi.runAllTimersAsync();
    const out = await run;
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
    const out = await run;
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
    expect(await run).toEqual([{ prospectId: "p0", ok: false, reason: "deferred" }]);
    expect(merges).toHaveLength(0);
  });

  it("a second batch while one runs is refused", async () => {
    const first = enrichProspects({} as never, "c", ids(2));
    await expect(enrichProspects({} as never, "c", ids(1))).rejects.toBeInstanceOf(EnrichmentBatchBusyError);
    await vi.runAllTimersAsync();
    await first;
    const again = enrichProspects({} as never, "c", ids(1));
    await vi.runAllTimersAsync();
    await expect(again).resolves.toHaveLength(1);
  });
});
