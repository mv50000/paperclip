/**
 * The standing-risk repeat and the one live pause button (RK9-1122).
 *
 * - An unchanged standing risk on an account that does not deliver (MTD 0, no
 *   ad with effective_status ACTIVE) is repeated weekly, not daily.
 * - A new risk, a growing MTD or an ACTIVE ad repeats it daily, as before.
 * - A failed send is sent again on the next check.
 * - A new alert card retires the brand's older spend-alert cards: the old
 *   button answers "vanhentunut" and pauses nothing; the newest one pauses.
 */

import type { PluginLogger } from "@paperclipai/plugin-sdk";
import { describe, expect, it } from "vitest";
import { createSpendAlertCards, RETIRED_CARD_TEXT, type SpendAlertCardRepo } from "../../src/features/spend-guard/alert-cards.js";
import { hasActiveAd, localDaysBetween, readRiskCard, RISK_REMINDER_DAYS, riskKey, standingRisksDue, type RiskCardRecord } from "../../src/features/spend-guard/alerts.js";
import type { SpendRisk } from "../../src/features/spend-guard/guard.js";
import { parseBrandConfig, type BrandConfig } from "../../src/config.js";
import { ALERT_CHECK_INTERVAL_MS } from "../../src/features/spend-guard/scheduled-pause.js";
import { brandReadClient, memoryOnceStore, SPEND_ALERT_CARD_ORIGIN } from "../../src/features/spend-guard/support.js";
import { createCallbackRouter, GATE_TEXT, type GateBrand } from "../../src/kit/gate/callback-router.js";
import { createGateCard } from "../../src/kit/gate/state-machine.js";
import { createBotApi } from "../../src/kit/telegram/bot-api.js";
import { createMemoryGateStore, type MemoryGateStore } from "../../src/kit/testing/memory-gate-store.js";
import { brandConfig, COMPANY_A } from "../fixtures.js";
import { FakeTelegram } from "../helpers/fake-telegram.js";
import { FakeMeta } from "./fake-meta.js";
import { APPROVER, BOT_TOKEN, CHAT_A, gateRegistry, rig, type Rig } from "./rig.js";

const HEADROOM = "spend_cap_headroom_exceeds_remaining";
const PROJECTION = "projection_exceeds_cap";
/** 09:00 in Helsinki (UTC+3 in October) on day 1, 21.10.2026. */
const DAY_ONE = Date.parse("2026-10-21T06:00:00Z");
const DAY_MS = 86_400_000;

/**
 * MTD and Meta's amount_spent move together. spend_cap 200 EUR on a 100 EUR
 * monthly cap: Meta's headroom is above what is left of the cap (Sunspot's
 * standing conflict).
 */
function setMtd(meta: FakeMeta, mtd: string): void {
  meta.spend = () => mtd;
  meta.account = { ...meta.account, spend_cap: "20000", amount_spent: String(Math.round(Number(mtd) * 100)) };
}

function conflictRig(mtd = "0.00"): Rig {
  const meta = new FakeMeta();
  setMtd(meta, mtd);
  return rig({ meta });
}

/** Runs the job at 09:00 local on day `day` (1 = 21.10.) and at 15:00 the same day. Returns the cards sent that day. */
async function runDay(r: Rig, day: number): Promise<number> {
  const before = r.notifier.cards.length;
  r.clock.now = new Date(DAY_ONE + (day - 1) * DAY_MS);
  await r.harness.runJob("scheduled-pause");
  r.clock.now = new Date(DAY_ONE + (day - 1) * DAY_MS + 6 * 3_600_000);
  await r.harness.runJob("scheduled-pause");
  return r.notifier.cards.length - before;
}

function riskRows(r: Rig) {
  return r.ruleActions().filter((row) => String(row.rule_id).startsWith("spend-risk-"));
}

describe("standing risk repeat (RK9-1122)", () => {
  it("repeats an unchanged risk weekly while the account does not deliver: day 1 and day 8 of 8", async () => {
    const r = conflictRig();
    const sentOn: number[] = [];
    for (let day = 1; day <= 8; day += 1) {
      if ((await runDay(r, day)) > 0) sentOn.push(day);
    }
    expect(sentOn).toEqual([1, 8]);
    expect(r.notifier.cards).toHaveLength(2);
    expect(r.notifier.cards[1]!.text).toMatch(/spend_cap sallii vielä 200,00 €, mutta katosta on jäljellä 100,00 €/);
    expect(riskRows(r).map((row) => [row.rule_id, (row.metrics as Record<string, unknown>).repeat])).toEqual([
      [`spend-risk-${HEADROOM}`, "first"],
      [`spend-risk-${HEADROOM}`, "weekly"],
    ]);
    // The record names the last card.
    expect(await readRiskCard(r.harness.ctx, COMPANY_A)).toEqual({ risks: [HEADROOM], date: "2026-10-28", month: "2026-10", mtdEur: 0 });
  });

  it("sends a new risk on the day it appears, with every standing risk on the card", async () => {
    const r = conflictRig();
    expect(await runDay(r, 1)).toBe(1);
    expect(await runDay(r, 2)).toBe(0);
    // Day 3: an ACTIVE ad set (no ad) projects 20 EUR/day x 9 days = 180 EUR: above the 100 EUR cap.
    r.meta.adsets = [{ id: "200", name: "set", status: "ACTIVE", daily_budget: "2000" }];
    expect(await runDay(r, 3)).toBe(1);
    const card = r.notifier.cards[1]!.text;
    expect(card).toMatch(/spend_cap sallii vielä/);
    expect(card).toMatch(/ylittää katon 100,00 €/);
    expect(r.store.keys()).toContain(`${COMPANY_A}|${riskKey("OLL", "2026-10-23", PROJECTION)}`);
    expect(riskRows(r).slice(-2).map((row) => (row.metrics as Record<string, unknown>).repeat)).toEqual(["new_risk", "new_risk"]);
    // Day 4: the same two risks, still not delivering: no repeat.
    expect(await runDay(r, 4)).toBe(0);
  });

  it("treats a resolved risk that comes back as new", async () => {
    const r = conflictRig();
    r.meta.adsets = [{ id: "200", name: "set", status: "ACTIVE", daily_budget: "2000" }];
    expect(await runDay(r, 1)).toBe(1);
    // Day 2: the budget is cut, the projection fits: one risk left, no card.
    r.meta.adsets = [{ id: "200", name: "set", status: "ACTIVE", daily_budget: "100" }];
    expect(await runDay(r, 2)).toBe(0);
    expect((await readRiskCard(r.harness.ctx, COMPANY_A))?.risks).toEqual([HEADROOM]);
    // Day 3: the budget is back: the projection risk is new again.
    r.meta.adsets = [{ id: "200", name: "set", status: "ACTIVE", daily_budget: "2000" }];
    expect(await runDay(r, 3)).toBe(1);
  });

  it("forgets the record once every risk is resolved, so a returning risk is sent at once", async () => {
    const r = conflictRig();
    expect(await runDay(r, 1)).toBe(1);
    // Day 2: spend_cap lowered to the monthly cap: Meta is the backstop again.
    r.meta.account = { ...r.meta.account, spend_cap: "10000" };
    expect(await runDay(r, 2)).toBe(0);
    expect(await readRiskCard(r.harness.ctx, COMPANY_A)).toBeNull();
    // Day 3: raised again.
    r.meta.account = { ...r.meta.account, spend_cap: "20000" };
    expect(await runDay(r, 3)).toBe(1);
  });

  it("repeats daily while MTD grows", async () => {
    const r = conflictRig();
    const sentOn: number[] = [];
    for (let day = 1; day <= 4; day += 1) {
      setMtd(r.meta, `${day - 1}.00`);
      if ((await runDay(r, day)) > 0) sentOn.push(day);
    }
    expect(sentOn).toEqual([1, 2, 3, 4]);
    expect(riskRows(r).map((row) => (row.metrics as Record<string, unknown>).repeat)).toEqual(["first", "mtd_grew", "mtd_grew", "mtd_grew"]);
    // MTD stops growing: the next day waits.
    expect(await runDay(r, 5)).toBe(0);
  });

  it("repeats daily while an ad's effective_status is ACTIVE, also with MTD 0", async () => {
    const r = conflictRig();
    r.meta.ads = [{ id: "301", name: "ad", status: "ACTIVE", campaign_id: "100" }];
    const sentOn: number[] = [];
    for (let day = 1; day <= 3; day += 1) {
      if ((await runDay(r, day)) > 0) sentOn.push(day);
    }
    expect(sentOn).toEqual([1, 2, 3]);
    expect(riskRows(r).map((row) => (row.metrics as Record<string, unknown>).repeat)).toEqual(["first", "active_ad", "active_ad"]);
    expect(r.meta.calls.some((call) => call.path.endsWith("/ads") && call.params.effective_status?.includes("ACTIVE"))).toBe(true);
  });

  it("does not count an ad whose configured status is ACTIVE but which does not deliver", async () => {
    const r = conflictRig();
    r.meta.ads = [{ id: "301", name: "ad", status: "ACTIVE", effective_status: "CAMPAIGN_PAUSED", campaign_id: "100" }];
    expect(await runDay(r, 1)).toBe(1);
    expect(await runDay(r, 2)).toBe(0);
  });

  it("counts an unreadable ad listing as delivering", async () => {
    const r = conflictRig();
    expect(await runDay(r, 1)).toBe(1);
    r.meta.fail = (call) => (call.path.endsWith("/ads") ? new Error("timeout") : null);
    expect(await runDay(r, 2)).toBe(1);
    expect(riskRows(r).at(-1)?.metrics).toMatchObject({ repeat: "ads_unread" });
  });

  it("sends again on the next check after a failed send, also for a weekly reminder", async () => {
    const r = conflictRig();
    r.notifier.fail = new Error("Telegram 502");
    r.clock.now = new Date(DAY_ONE);
    await expect(r.harness.runJob("scheduled-pause")).rejects.toThrow(/alert spend_cap_headroom_exceeds_remaining: Telegram failed .*retrying next check/);
    expect(r.store.keys()).toEqual([]);
    expect(await readRiskCard(r.harness.ctx, COMPANY_A)).toBeNull();
    r.notifier.fail = null;
    r.clock.now = new Date(DAY_ONE + ALERT_CHECK_INTERVAL_MS);
    await r.harness.runJob("scheduled-pause");
    expect(r.notifier.cards).toHaveLength(1);

    // Day 8, the weekly reminder: its send fails too, and the next check sends it.
    r.notifier.fail = new Error("Telegram 502");
    r.clock.now = new Date(DAY_ONE + 7 * DAY_MS);
    await expect(r.harness.runJob("scheduled-pause")).rejects.toThrow(/Telegram failed/);
    r.notifier.fail = null;
    r.clock.now = new Date(DAY_ONE + 7 * DAY_MS + ALERT_CHECK_INTERVAL_MS);
    await r.harness.runJob("scheduled-pause");
    expect(r.notifier.cards).toHaveLength(2);
    expect((await readRiskCard(r.harness.ctx, COMPANY_A))?.date).toBe("2026-10-28");
  });

  it("leaves the 80 % and 100 % alerts unchanged while a risk waits", async () => {
    const r = conflictRig();
    expect(await runDay(r, 1)).toBe(1);
    // Day 2: MTD at 85 EUR is new spend: the risk repeats with the 80 % alert on one card.
    setMtd(r.meta, "85.00");
    expect(await runDay(r, 2)).toBe(1);
    expect(r.notifier.cards[1]!.text).toMatch(/kulutus 85 % katosta/);
    expect(r.notifier.cards[1]!.text).toMatch(/spend_cap sallii vielä/);
    // Day 3: MTD unchanged, no ACTIVE ad: neither the risk nor the 80 % alert repeats.
    expect(await runDay(r, 3)).toBe(0);
    // Day 4: 100 %: the second threshold goes out once.
    setMtd(r.meta, "100.00");
    expect(await runDay(r, 4)).toBe(1);
    expect(r.notifier.cards[2]!.text).toMatch(/katto täynnä/);
    expect(r.ruleActions().filter((row) => String(row.rule_id).startsWith("spend-alert-")).map((row) => row.rule_id)).toEqual([
      "spend-alert-80",
      "spend-alert-100",
    ]);
  });

  it("asks the newest card to retire the older ones", async () => {
    const r = conflictRig();
    await runDay(r, 1);
    await runDay(r, 8);
    expect(r.retires).toEqual([
      { companyId: COMPANY_A, keepCardId: "card-1" },
      { companyId: COMPANY_A, keepCardId: "card-2" },
    ]);
  });

  it("reports a failed retirement after the card went out, and keeps the markers", async () => {
    const meta = new FakeMeta();
    setMtd(meta, "0.00");
    const r = rig({
      meta,
      overrides: {
        alertCards: {
          async retireOlder() {
            return { ids: [], error: "older alert cards not listed: db down" };
          },
        },
      },
    });
    r.clock.now = new Date(DAY_ONE);
    await expect(r.harness.runJob("scheduled-pause")).rejects.toThrow(/sent, but older alert cards not listed: db down/);
    expect(r.notifier.cards).toHaveLength(1);
    expect(r.store.keys()).toEqual([`${COMPANY_A}|${riskKey("OLL", "2026-10-21", HEADROOM)}`]);
    // The record is still written: the card did go out.
    expect((await readRiskCard(r.harness.ctx, COMPANY_A))?.date).toBe("2026-10-21");
  });
});

describe("standingRisksDue", () => {
  const record: RiskCardRecord = { risks: [HEADROOM], date: "2026-10-21", month: "2026-10", mtdEur: 0 };
  const quiet = async () => false;
  const at = (date: string, extra: Partial<{ mtdEur: number; month: string; risks: SpendRisk[] }> = {}) => ({
    risks: [HEADROOM] as SpendRisk[],
    date,
    month: "2026-10",
    mtdEur: 0,
    ...extra,
  });

  it("decides in order: first, new risk, MTD grew, weekly, ACTIVE ad", async () => {
    expect(await standingRisksDue(null, at("2026-10-21"), quiet)).toBe("first");
    expect(await standingRisksDue(record, at("2026-10-22", { risks: [HEADROOM, PROJECTION] }), quiet)).toBe("new_risk");
    expect(await standingRisksDue(record, at("2026-10-22", { mtdEur: 0.01 }), quiet)).toBe("mtd_grew");
    expect(await standingRisksDue(record, at("2026-10-27"), quiet)).toBeNull();
    expect(await standingRisksDue(record, at("2026-10-28"), quiet)).toBe("weekly");
    expect(await standingRisksDue(record, at("2026-10-22"), async () => true)).toBe("active_ad");
    // A new month resets MTD: any spend in it counts as growth.
    expect(await standingRisksDue({ ...record, mtdEur: 40 }, at("2026-11-01", { month: "2026-11", mtdEur: 0.5 }), quiet)).toBe("mtd_grew");
    expect(await standingRisksDue({ ...record, date: "2026-10-31", mtdEur: 40 }, at("2026-11-01", { month: "2026-11" }), quiet)).toBeNull();
    // Nothing standing: nothing to send.
    expect(await standingRisksDue(null, at("2026-10-21", { risks: [] }), quiet)).toBeNull();
  });

  it("reads the ads only when nothing cheaper decided", async () => {
    let reads = 0;
    const probe = async () => {
      reads += 1;
      return false;
    };
    await standingRisksDue(record, at("2026-10-28"), probe);
    expect(reads).toBe(0);
    await standingRisksDue(record, at("2026-10-22"), probe);
    expect(reads).toBe(1);
  });

  it("counts local days across a DST change", () => {
    expect(localDaysBetween("2026-10-21", "2026-10-28")).toBe(RISK_REMINDER_DAYS);
    expect(localDaysBetween("2026-10-22", "2026-10-29")).toBe(7);
    expect(localDaysBetween("2026-10-31", "2026-11-01")).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// One live button: a real gate store, router and pause_all handler
// ---------------------------------------------------------------------------

const silent: PluginLogger = { info() {}, warn() {}, error() {}, debug() {} };

function parsedConfig(): BrandConfig {
  const parsed = parseBrandConfig(brandConfig());
  if (parsed.state !== "enabled") throw new Error(`fixture config is ${parsed.state}`);
  return parsed.config;
}
const BRAND_CONFIG = parsedConfig();
let updateId = 90_000;

/** SpendAlertCardRepo over the memory gate store, with the SQL repo's order (insertion order stands in for created_at). */
function memoryAlertCardRepo(store: MemoryGateStore): SpendAlertCardRepo {
  return {
    async olderOpen(companyId, brandCode, keepId) {
      const rows = [...store.rows.values()];
      const keepIndex = rows.findIndex((row) => row.id === keepId && row.companyId === companyId);
      if (keepIndex < 0) return [];
      const older = rows
        .slice(0, keepIndex)
        .filter(
          (row) =>
            row.companyId === companyId &&
            row.brandCode === brandCode &&
            row.kind === "pause_all" &&
            row.status === "pending" &&
            row.payload.origin === SPEND_ALERT_CARD_ORIGIN,
        );
      return Promise.all(older.map(async (row) => (await store.findById(companyId, row.id))!));
    },
    async close(companyId, id, outcome) {
      const row = store.rows.get(id);
      if (!row || row.companyId !== companyId || row.kind !== "pause_all" || row.status !== "pending") return false;
      row.status = "expired";
      row.outcome = structuredClone(outcome);
      return true;
    },
  };
}

async function liveButtonSetup() {
  const meta = new FakeMeta();
  meta.campaigns = [{ id: "100", name: "SUN", status: "ACTIVE" }];
  meta.ads = [{ id: "301", name: "ad", status: "ACTIVE", campaign_id: "100" }];
  const r = rig({ meta });
  const fake = new FakeTelegram();
  const api = createBotApi({ token: BOT_TOKEN, fetch: fake.fetch });
  const store = createMemoryGateStore();
  const brand: GateBrand = { companyId: COMPANY_A, chatId: CHAT_A, allowedUserIds: [String(APPROVER)] };
  const router = createCallbackRouter({ api, store, registry: gateRegistry(), brandFor: (id) => (id === COMPANY_A ? brand : null), logger: silent });
  const send = (text: string, payload: Record<string, unknown> = { origin: SPEND_ALERT_CARD_ORIGIN }) =>
    createGateCard({
      store,
      api,
      registry: gateRegistry(),
      companyId: COMPANY_A,
      brandCode: "OLL",
      kind: "pause_all",
      chatId: CHAT_A,
      validUntil: new Date(Date.now() + 7 * DAY_MS),
      card: { media: "text", text },
      payload,
      labels: { approve: "⏸ Pysäytä kaikki", deny: "Ohita" },
    });
  const edits: Array<{ id: string; status: string }> = [];
  const cards = createSpendAlertCards({
    ctx: r.harness.ctx,
    repo: memoryAlertCardRepo(store),
    edit: async (request, status) => void edits.push({ id: request.id, status }),
  });
  const tap = async (messageId: number) => {
    const data = fake.buttons(messageId)[0]!;
    await router.handleUpdate({ ...fake.callbackUpdate({ messageId, data, fromId: APPROVER }), update_id: updateId++ });
    await router.idle();
  };
  return { r, meta, fake, store, send, cards, edits, tap };
}

describe("one live pause button (RK9-1122)", () => {
  it("retires the older spend-alert cards: the old button pauses nothing, the newest one pauses", async () => {
    const { meta, fake, store, send, cards, edits, tap } = await liveButtonSetup();
    const first = await send("⚠️ OLL: kulutusvahdin varoitus 1");
    const second = await send("⚠️ OLL: kulutusvahdin varoitus 2");
    const third = await send("⚠️ OLL: kulutusvahdin varoitus 3");

    const retired = await cards.retireOlder(COMPANY_A, BRAND_CONFIG, third.id);
    expect(retired).toEqual({ ids: [first.id, second.id] });
    expect(edits).toEqual([
      { id: first.id, status: RETIRED_CARD_TEXT },
      { id: second.id, status: RETIRED_CARD_TEXT },
    ]);
    expect(store.rows.get(first.id)).toMatchObject({ status: "expired", outcome: expect.objectContaining({ reason: "superseded", supersededBy: third.id }) });
    expect(store.rows.get(third.id)?.status).toBe("pending");

    // The old button: "vanhentunut", the card shows why, nothing is paused.
    await tap(first.messageId);
    expect(meta.writes).toHaveLength(0);
    expect(fake.calls.filter((call) => call.method === "answerCallbackQuery").at(-1)?.params).toMatchObject({ text: GATE_TEXT.expired });
    expect(fake.messages.get(first.messageId)?.text).toContain(RETIRED_CARD_TEXT);
    expect(store.rows.get(first.id)?.status).toBe("expired");

    // The newest button still pauses everything.
    await tap(third.messageId);
    expect(meta.writes.map((call) => [call.path, call.body.status])).toEqual([
      ["100", "PAUSED"],
      ["301", "PAUSED"],
    ]);
  });

  it("leaves other pause_all cards, newer cards and decided cards alone", async () => {
    const { store, send, cards } = await liveButtonSetup();
    const other = await send("pause card of another origin", { origin: "manual" });
    const decided = await send("an alert someone skipped");
    await store.decide(COMPANY_A, store.rows.get(decided.id)!.tokenHash, "skipped", APPROVER);
    const keep = await send("the new alert");
    const newer = await send("a card sent after it");

    expect(await cards.retireOlder(COMPANY_A, BRAND_CONFIG, keep.id)).toEqual({ ids: [] });
    expect(store.rows.get(other.id)?.status).toBe("pending");
    expect(store.rows.get(decided.id)?.status).toBe("skipped");
    expect(store.rows.get(newer.id)?.status).toBe("pending");
  });

  it("reports a listing failure and a close failure without throwing", async () => {
    const { r } = await liveButtonSetup();
    const broken = createSpendAlertCards({
      ctx: r.harness.ctx,
      repo: {
        async olderOpen() {
          throw new Error("db down");
        },
        async close() {
          return true;
        },
      },
      edit: async () => undefined,
    });
    expect(await broken.retireOlder(COMPANY_A, BRAND_CONFIG, "x")).toEqual({ ids: [], error: expect.stringMatching(/not listed: Error: db down/) });

    // One close throws: the others still close, and the error names the one that did not.
    const { store, send, cards: _cards } = await liveButtonSetup();
    const a = await send("a");
    const b = await send("b");
    const keep = await send("keep");
    const repo = memoryAlertCardRepo(store);
    const flaky = createSpendAlertCards({
      ctx: r.harness.ctx,
      repo: {
        olderOpen: repo.olderOpen,
        async close(companyId, id, outcome) {
          if (id === a.id) throw new Error("row locked");
          return repo.close(companyId, id, outcome);
        },
      },
      edit: async () => undefined,
    });
    const result = await flaky.retireOlder(COMPANY_A, BRAND_CONFIG, keep.id);
    expect(result.ids).toEqual([b.id]);
    expect(result.error).toMatch(new RegExp(`1 older alert card\\(s\\) not retired \\(${a.id}\\): Error: row locked`));
    expect(store.rows.get(a.id)?.status).toBe("pending");
    expect(store.rows.get(b.id)?.status).toBe("expired");
  });
});

describe("spend alert follow-ups never undo a sent card (RK9-1122)", () => {
  it("keeps a sent card when retiring the older ones throws, and reports it", async () => {
    const meta = new FakeMeta();
    setMtd(meta, "0.00");
    const r = rig({
      meta,
      overrides: {
        alertCards: {
          async retireOlder() {
            throw new Error("boom");
          },
        },
      },
    });
    r.clock.now = new Date(DAY_ONE);
    await expect(r.harness.runJob("scheduled-pause")).rejects.toThrow(/sent, but older alert cards not retired \(Error: boom\)/);
    expect(r.notifier.cards).toHaveLength(1);
    expect(r.store.keys()).toEqual([`${COMPANY_A}|${riskKey("OLL", "2026-10-21", HEADROOM)}`]);
    expect(riskRows(r)[0]).toMatchObject({ applied: true });
    // The next check sends no duplicate.
    r.clock.now = new Date(DAY_ONE + ALERT_CHECK_INTERVAL_MS);
    await r.harness.runJob("scheduled-pause");
    expect(r.notifier.cards).toHaveLength(1);
  });

  it("sends the risks as new when the record cannot be read, and reports a record that cannot be saved", async () => {
    const r = conflictRig();
    expect(await runDay(r, 1)).toBe(1);
    const state = r.harness.ctx.state;
    const get = state.get.bind(state);
    const set = state.set.bind(state);
    state.get = async (key) => {
      if (key.stateKey.startsWith("risk-card:")) throw new Error("state down");
      return get(key);
    };
    state.set = async (key, value) => {
      if (key.stateKey.startsWith("risk-card:")) throw new Error("state down");
      return set(key, value);
    };
    r.clock.now = new Date(DAY_ONE + DAY_MS);
    await expect(r.harness.runJob("scheduled-pause")).rejects.toThrow(/sent, but risk card record not saved \(Error: state down\)/);
    expect(r.notifier.cards).toHaveLength(2);
    expect(riskRows(r).at(-1)?.metrics).toMatchObject({ repeat: "first" });
  });

  it("records only the risks a card carried, so a risk whose card failed is still new", async () => {
    const meta = new FakeMeta();
    setMtd(meta, "0.00");
    const base = memoryOnceStore();
    let releaseFails = true;
    const store = {
      ...base,
      async release(companyId: string, key: string) {
        if (releaseFails) throw new Error("db down");
        return base.release(companyId, key);
      },
    };
    const r = rig({ meta, overrides: { store } });
    // Day 1, 09:00: the headroom risk's card fails, and its marker cannot be given back.
    r.notifier.fail = new Error("Telegram 502");
    r.clock.now = new Date(DAY_ONE);
    await expect(r.harness.runJob("scheduled-pause")).rejects.toThrow(/Telegram failed/);
    r.notifier.fail = null;
    releaseFails = false;
    // 15:00: the projection risk appears; the card can carry only it (the headroom marker is held).
    r.meta.adsets = [{ id: "200", name: "set", status: "ACTIVE", daily_budget: "2000" }];
    r.clock.now = new Date(DAY_ONE + 6 * 3_600_000);
    await r.harness.runJob("scheduled-pause");
    expect(r.notifier.cards).toHaveLength(1);
    expect(r.notifier.cards[0]!.text).not.toMatch(/spend_cap sallii/);
    expect((await readRiskCard(r.harness.ctx, COMPANY_A))?.risks).toEqual([PROJECTION]);
    // Day 2: the headroom risk was never on a card, so it is new and goes out.
    expect(await runDay(r, 2)).toBe(1);
    expect(r.notifier.cards[1]!.text).toMatch(/spend_cap sallii/);
  });
});

describe("hasActiveAd", () => {
  it("answers from the first page when it holds an ACTIVE ad", async () => {
    const r = conflictRig();
    r.meta.pageSize = 1;
    r.meta.ads = [
      { id: "301", status: "ACTIVE", campaign_id: "100" },
      { id: "302", status: "PAUSED", campaign_id: "100" },
    ];
    expect(await hasActiveAd(brandReadClient(r.harness.ctx, COMPANY_A, BRAND_CONFIG), BRAND_CONFIG)).toBe(true);
    expect(r.meta.calls.filter((call) => call.path.endsWith("/ads"))).toHaveLength(1);
  });

  it("reads on when the first page has none but more pages follow", async () => {
    const r = conflictRig();
    r.meta.pageSize = 1;
    r.meta.ads = [
      { id: "301", status: "ACTIVE", effective_status: "ADSET_PAUSED", campaign_id: "100" },
      { id: "302", status: "ACTIVE", campaign_id: "100" },
    ];
    expect(await hasActiveAd(brandReadClient(r.harness.ctx, COMPANY_A, BRAND_CONFIG), BRAND_CONFIG)).toBe(true);
    r.meta.ads = [{ id: "301", status: "ACTIVE", effective_status: "ADSET_PAUSED", campaign_id: "100" }];
    expect(await hasActiveAd(brandReadClient(r.harness.ctx, COMPANY_A, BRAND_CONFIG), BRAND_CONFIG)).toBe(false);
  });
});
