// RK9-1338: `listProspects({ recheckNoEmail })` against a real Postgres: scrape-date
// narrowing, messages excluded, and the TTL retry of incomplete e-mail lookups.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, companies, outreachMessages, outreachProspects } from "@paperclipai/db";
import { listProspects } from "../services/outreach/prospects.ts";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.ts";

describe("listProspects recheckNoEmail against a real database", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  const ids = {
    old: randomUUID(), older: randomUUID(), done: randomUUID(), withEmail: randomUUID(),
    failedFresh: randomUUID(), failedStale: randomUUID(), limitedStale: randomUUID(), drafted: randomUUID(),
  };
  const now = new Date("2026-12-19T12:00:00Z");

  beforeAll(async () => {
    const started = await startEmbeddedPostgresTestDatabase("paperclip-outreach-recheck-");
    db = createDb(started.connectionString);
    tempDb = started;
    await db.insert(companies).values({ id: companyId, name: "RK9", issuePrefix: "RK9" });
    const site = (scrapedAt: string, extra: Record<string, unknown> = {}) => ({
      website: { snippet: "x", url: "https://x.example", scrapedAt, ...extra },
    });
    const base = { companyId, source: "test", sourceUrl: "https://x.example" };
    await db.insert(outreachProspects).values([
      { ...base, id: ids.old, orgName: "Old", enrichment: site("2026-12-18T10:00:00Z") },
      { ...base, id: ids.older, orgName: "Older", enrichment: site("2026-11-20T10:00:00Z") },
      { ...base, id: ids.done, orgName: "Done", enrichment: site("2026-12-18T10:00:00Z", { emailLookup: "none" }) },
      { ...base, id: ids.withEmail, orgName: "Email", email: "a@x.example", enrichment: site("2026-12-18T10:00:00Z") },
      {
        ...base, id: ids.failedFresh, orgName: "FailedFresh",
        enrichment: site("2026-12-18T10:00:00Z", { emailLookup: "fetch_failed", emailCheckedAt: "2026-12-19T11:30:00Z" }),
      },
      {
        ...base, id: ids.failedStale, orgName: "FailedStale",
        enrichment: site("2026-12-18T10:00:00Z", { emailLookup: "fetch_failed", emailCheckedAt: "2026-12-19T10:00:00Z" }),
      },
      {
        ...base, id: ids.limitedStale, orgName: "LimitedStale",
        enrichment: site("2026-12-18T10:00:00Z", { emailLookup: "rate_limited" }),
      },
      { ...base, id: ids.drafted, orgName: "Drafted", enrichment: site("2026-12-18T10:00:00Z") },
    ]);
    await db.insert(outreachMessages).values({
      companyId, prospectId: ids.drafted, subject: "s", bodyText: "b", status: "rejected",
    } as typeof outreachMessages.$inferInsert);
  }, 120_000);

  afterAll(async () => {
    await db?.$client?.end?.({ timeout: 0 });
    await tempDb?.cleanup();
  });

  const idsOf = async (scrapedSince?: string) =>
    (await listProspects(db, companyId, { recheckNoEmail: true, scrapedSince, now })).map((r) => r.id).sort();

  it("picks unchecked rows and incomplete lookups older than the TTL, not finished, e-mailed, fresh-failed or drafted rows", async () => {
    expect(await idsOf()).toEqual([ids.old, ids.older, ids.failedStale, ids.limitedStale].sort());
  });

  it("scrapedSince narrows to rows scraped on or after the date", async () => {
    expect(await idsOf("2026-12-18T00:00:00.000Z")).toEqual([ids.old, ids.failedStale, ids.limitedStale].sort());
  });
});
