/**
 * The spend-alert card retirement SQL (RK9-1122) on real Postgres, through
 * the host's runtime SQL validators: only the brand's older pending
 * spend-alert pause_all cards are listed, by (created_at, id), and the close
 * moves pending -> expired with the status line a tap shows.
 */

import { afterAll, beforeAll, expect, it } from "vitest";
import { sqlSpendAlertCardRepo, RETIRED_CARD_TEXT } from "../../src/features/spend-guard/alert-cards.js";
import { SPEND_ALERT_CARD_ORIGIN } from "../../src/features/spend-guard/support.js";
import { createSqlGateStore, gateTokenHash, newGateToken, type GateStore } from "../../src/kit/gate/state-machine.js";
import manifest from "../../src/manifest.js";
import { PACKAGE_ROOT } from "../fixtures.js";
import { EMBEDDED_PG_TIMEOUT_MS, describeEmbeddedPostgres, startPluginTestDatabase, type PluginTestDatabase } from "../helpers/embedded-pg.js";

const describeDb = await describeEmbeddedPostgres("spend alert cards");

describeDb("spend-alert card retirement SQL on real Postgres", () => {
  let testDb: PluginTestDatabase;
  let companyA: string;
  let companyB: string;
  let store: GateStore;

  beforeAll(async () => {
    testDb = await startPluginTestDatabase({ manifest, packageRoot: PACKAGE_ROOT, prefix: "rk9-ads-1122-" });
    await testDb.applyMigrations();
    companyA = await testDb.createCompany("Sunspot");
    companyB = await testDb.createCompany("Ololla");
    store = createSqlGateStore(testDb.client);
  }, EMBEDDED_PG_TIMEOUT_MS);

  afterAll(async () => {
    await testDb?.cleanup();
  });

  async function card(input: { companyId?: string; brandCode?: string; kind?: "pause_all" | "activate_ad"; origin?: string | null; createdAt: string }) {
    const token = newGateToken();
    const id = crypto.randomUUID();
    const companyId = input.companyId ?? companyA;
    await store.insertPending({
      id,
      companyId,
      brandCode: input.brandCode ?? "AUR",
      kind: input.kind ?? "pause_all",
      tokenHash: gateTokenHash(token),
      chatId: "-100555",
      validUntil: new Date(Date.now() + 7 * 86_400_000),
      payload: { card: { media: "text", text: "⚠️ AUR" }, ...(input.origin === null ? {} : { origin: input.origin ?? SPEND_ALERT_CARD_ORIGIN }) },
    });
    await testDb.adminQuery(`UPDATE ${testDb.namespace}.gate_requests SET created_at = $2::timestamptz WHERE id = $1`, [id, input.createdAt]);
    return { id, tokenHash: gateTokenHash(token) };
  }

  it("lists only the brand's older pending spend-alert cards and retires them", async () => {
    const repo = sqlSpendAlertCardRepo(testDb.client);
    const oldest = await card({ createdAt: "2026-12-01T06:00:00Z" });
    const older = await card({ createdAt: "2026-12-02T06:00:00Z" });
    const decided = await card({ createdAt: "2026-12-03T06:00:00Z" });
    await store.decide(companyA, decided.tokenHash, "skipped", 4242);
    const otherOrigin = await card({ origin: null, createdAt: "2026-12-03T07:00:00Z" });
    const otherBrand = await card({ brandCode: "OLL", createdAt: "2026-12-03T08:00:00Z" });
    const otherCompany = await card({ companyId: companyB, createdAt: "2026-12-03T09:00:00Z" });
    const keep = await card({ createdAt: "2026-12-04T06:00:00Z" });
    const newer = await card({ createdAt: "2026-12-05T06:00:00Z" });

    const open = await repo.olderOpen(companyA, "AUR", keep.id);
    expect(open.map((row) => row.id)).toEqual([oldest.id, older.id]);
    expect(await repo.olderOpen(companyB, "AUR", keep.id)).toEqual([]);
    expect(await repo.olderOpen(companyA, "AUR", crypto.randomUUID())).toEqual([]);

    expect(await repo.close(companyA, oldest.id, { reason: "superseded", statusText: RETIRED_CARD_TEXT })).toBe(true);
    // A second close loses: the row is no longer pending.
    expect(await repo.close(companyA, oldest.id, { reason: "superseded" })).toBe(false);
    // Another company's id does not match.
    expect(await repo.close(companyB, older.id, { reason: "superseded" })).toBe(false);

    // A tap on the retired card reads the status line back, and its decide refuses.
    const tapped = await store.findByTokenHash(oldest.tokenHash);
    expect(tapped).toMatchObject({ status: "expired", closedStatus: RETIRED_CARD_TEXT });
    expect(await store.decide(companyA, oldest.tokenHash, "approved", 4242)).toBe(false);

    const statuses = await testDb.adminQuery<{ id: string; status: string }>(`SELECT id, status FROM ${testDb.namespace}.gate_requests`);
    const status = new Map(statuses.map((row) => [row.id, row.status]));
    expect(status.get(older.id)).toBe("pending");
    expect(status.get(decided.id)).toBe("skipped");
    for (const untouched of [otherOrigin, otherBrand, otherCompany, keep, newer]) expect(status.get(untouched.id)).toBe("pending");
  });

  it("orders cards with the same created_at by id, so the larger one stays", async () => {
    const repo = sqlSpendAlertCardRepo(testDb.client);
    const a = await card({ brandCode: "TIE", createdAt: "2026-12-06T06:00:00Z" });
    const b = await card({ brandCode: "TIE", createdAt: "2026-12-06T06:00:00Z" });
    const [low, high] = [a.id, b.id].sort();
    expect((await repo.olderOpen(companyA, "TIE", high!)).map((row) => row.id)).toEqual([low]);
    expect(await repo.olderOpen(companyA, "TIE", low!)).toEqual([]);
  });

  it("does not close an activation card", async () => {
    const repo = sqlSpendAlertCardRepo(testDb.client);
    const activation = await card({ kind: "activate_ad", createdAt: "2026-12-07T06:00:00Z" });
    expect(await repo.close(companyA, activation.id, { reason: "superseded" })).toBe(false);
  });
});
