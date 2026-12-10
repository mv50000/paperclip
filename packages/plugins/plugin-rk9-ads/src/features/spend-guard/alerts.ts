/**
 * Spend alerts of the scheduled watch (A6, RK9-511; risks RK9-523; repeat and
 * one live button RK9-1122).
 *
 * - Month-to-date: 80 % and 100 % of the monthly cap, at most once per
 *   (company, brand, local month, threshold).
 * - Standing risks (guard.ts SPEND_RISKS): Meta's spend_cap is missing, its
 *   headroom is above the rest of the monthly cap (Meta is no backstop), or
 *   the current budgets project above the cap. At most once per (company,
 *   brand, local day, risk). An unresolved risk is repeated only when one of
 *   these holds (standingRisksDue), compared with the last card that carried
 *   the brand's risks (plugin state `risk-card:<companyId>`):
 *   - a risk is new: it was not in that card;
 *   - the account delivers: MTD has grown since that card (in a new month,
 *     any MTD above 0), or an ad's effective_status is ACTIVE. A failed ad
 *     read counts as delivering. Then the repeat is daily;
 *   - otherwise that card is at least RISK_REMINDER_DAYS local days old
 *     (weekly reminder).
 *   A setting conflict on an account that does not deliver (MTD 0, no ACTIVE
 *   ad) is therefore repeated weekly, not daily. A resolved risk leaves the
 *   record (all resolved: the record is deleted), so its return is new again.
 *
 * There is no automatic pause at 100 %: the A6 spec asks for an alert, and
 * the hard stop is Meta's spend_cap (G2: at most the monthly cap, reset on the
 * 1st). The 100 % and risk alerts say when that stop is missing.
 *
 * Markers are alert_dedupe rows (`spend-alert:<brand>:<YYYY-MM>:<pct>`,
 * `spend-risk:<brand>:<YYYY-MM-DD>:<risk>`), so they survive worker restarts.
 * A marker is claimed before the message is sent, so two runs never both send
 * it. When the send (or a claim) fails, the markers are given back and the
 * record is not updated, so the next check sends again: a failed send never
 * loses an alert. A send that reached Telegram but still reported an error
 * can arrive twice; that is the accepted side of not losing an alert. One
 * card carries every newly claimed alert; it is a pause_all gate card, so one
 * tap on "⏸ Pysäytä kaikki" runs the kill switch. Once it is out, the brand's
 * older spend-alert cards are retired (alert-cards.ts), so only the newest
 * card's button works.
 */

import type { PluginContext } from "@paperclipai/plugin-sdk";
import type { BrandConfig } from "../../config.js";
import type { Ledger } from "../../db.js";
import { localDate } from "../../kit/local-time.js";
import type { MetaGraphClient } from "../../meta/graph.js";
import { adAccountPath, listAds } from "../../meta/methods.js";
import type { SpendAlertCards } from "./alert-cards.js";
import { SPEND_RISKS, type GuardResult, type SpendRisk } from "./guard.js";
import { guardMetrics, recordAction, safeError, type Initiator, type OnceStore, type SpendGuardNotifier } from "./support.js";

export const ALERT_THRESHOLDS = [80, 100] as const;
export type AlertThreshold = (typeof ALERT_THRESHOLDS)[number];
export const SPEND_ALERT_KIND = "spend_alert";
export const SPEND_RISK_KIND = "spend_risk";
/** How long the card's pause button stays usable. */
const CARD_VALID_MS = 7 * 24 * 3_600_000;
/** An unchanged standing risk on an account that does not deliver is repeated after this many local days. */
export const RISK_REMINDER_DAYS = 7;
const ADS_MAX_PAGES = 100;

export function alertKey(brandCode: string, month: string, threshold: AlertThreshold): string {
  return `spend-alert:${brandCode}:${month}:${threshold}`;
}

export function riskKey(brandCode: string, date: string, risk: SpendRisk): string {
  return `spend-risk:${brandCode}:${date}:${risk}`;
}

/** The last card that carried the brand's standing risks (RK9-1122). */
export interface RiskCardRecord {
  /** Every risk standing when it was sent, in SPEND_RISKS order. */
  risks: SpendRisk[];
  /** Local day it was sent, "YYYY-MM-DD". */
  date: string;
  /** Local month of `mtdEur`, "YYYY-MM". */
  month: string;
  mtdEur: number;
}

/** Why standing risks are sent now. */
export type RiskRepeatReason = "first" | "new_risk" | "mtd_grew" | "weekly" | "active_ad" | "ads_unread";

function riskCardKey(companyId: string) {
  return { scopeKind: "instance" as const, namespace: "spend-guard", stateKey: `risk-card:${companyId}` };
}

function sortedRisks(risks: readonly SpendRisk[]): SpendRisk[] {
  return SPEND_RISKS.filter((risk) => risks.includes(risk));
}

/** The stored record, or null when there is none or it does not parse. */
export async function readRiskCard(ctx: Pick<PluginContext, "state">, companyId: string): Promise<RiskCardRecord | null> {
  const value = (await ctx.state.get(riskCardKey(companyId))) as Partial<RiskCardRecord> | null;
  if (!value || typeof value !== "object") return null;
  if (!Array.isArray(value.risks) || typeof value.date !== "string" || typeof value.month !== "string" || typeof value.mtdEur !== "number") return null;
  return { risks: sortedRisks(value.risks as SpendRisk[]), date: value.date, month: value.month, mtdEur: value.mtdEur };
}

/** Whole days from local day `from` to local day `to` ("YYYY-MM-DD"). */
export function localDaysBetween(from: string, to: string): number {
  const ms = Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`);
  return Number.isFinite(ms) ? Math.round(ms / 86_400_000) : Number.POSITIVE_INFINITY;
}

/**
 * Whether the standing risks are sent now, and why; null when they wait.
 * `hasActiveAd` is read last and only when nothing cheaper decided; a read
 * that throws counts as delivering.
 */
export async function standingRisksDue(
  last: RiskCardRecord | null,
  current: { risks: readonly SpendRisk[]; date: string; month: string; mtdEur: number },
  hasActiveAd: () => Promise<boolean>,
): Promise<RiskRepeatReason | null> {
  if (current.risks.length === 0) return null;
  if (!last) return "first";
  if (current.risks.some((risk) => !last.risks.includes(risk))) return "new_risk";
  if (current.month === last.month ? current.mtdEur > last.mtdEur : current.mtdEur > 0) return "mtd_grew";
  if (localDaysBetween(last.date, current.date) >= RISK_REMINDER_DAYS) return "weekly";
  try {
    if (await hasActiveAd()) return "active_ad";
  } catch {
    return "ads_unread";
  }
  return null;
}

/**
 * True when at least one ad of the account has effective_status ACTIVE. Graph
 * filters the listing, so the first page answers; only when that page has no
 * ACTIVE ad and more pages follow is the whole listing read.
 */
export async function hasActiveAd(client: MetaGraphClient, config: BrandConfig): Promise<boolean> {
  const path = `${adAccountPath(config.meta.adAccountId)}/ads`;
  const first = await client.paginate<{ effective_status?: unknown }>(
    path,
    { fields: "id,effective_status", limit: "100", effective_status: ["ACTIVE"] },
    { maxPages: 1 },
  );
  if (first.data.some((ad) => ad.effective_status === "ACTIVE")) return true;
  if (!first.truncated) return false;
  const ads = await listAds(client, config.meta.adAccountId, { effectiveStatus: ["ACTIVE"], maxPages: ADS_MAX_PAGES });
  return ads.some((ad) => ad.effectiveStatus === "ACTIVE");
}

/** The thresholds already alerted for `month`. */
export async function alertedThresholds(store: OnceStore, companyId: string, brandCode: string, month: string): Promise<AlertThreshold[]> {
  const keys = ALERT_THRESHOLDS.map((threshold) => alertKey(brandCode, month, threshold));
  const claimed = new Set(await store.claimed(companyId, keys));
  return ALERT_THRESHOLDS.filter((threshold) => claimed.has(alertKey(brandCode, month, threshold)));
}

function money(value: number | null): string {
  return value === null ? "?" : `${value.toFixed(2).replace(".", ",")} €`;
}

function riskLine(figures: GuardResult, risk: SpendRisk): string {
  switch (risk) {
    case "no_spend_cap":
      return "⚠️ Metan spend_cap puuttuu: Meta ei pysäytä kulutusta katossa.";
    case "spend_cap_headroom_exceeds_remaining": {
      return `⚠️ Metan spend_cap sallii vielä ${money(figures.headroomEur)}, mutta katosta on jäljellä ${money(figures.remainingEur)}: Meta ei pysäytä ajoissa.`;
    }
    case "projection_exceeds_cap":
      return `⚠️ Nykyisillä budjeteilla kuun loppuun arvio ${money(figures.projectedMonthEndEur)} ylittää katon ${money(figures.monthlyCapEur)}.`;
  }
}

export function alertText(config: BrandConfig, figures: GuardResult, threshold: AlertThreshold | null, risks: readonly SpendRisk[] = []): string {
  const name = config.displayName || config.brandCode;
  const head =
    threshold === null
      ? `⚠️ ${name}: kulutusvahdin varoitus (${figures.pctUsed} % katosta käytetty)`
      : threshold >= 100
        ? `🛑 ${name}: kuukauden kulutuskatto täynnä (${figures.pctUsed} %)`
        : `⚠️ ${name}: kuukauden kulutus ${figures.pctUsed} % katosta`;
  return [
    head,
    ...risks.map((risk) => riskLine(figures, risk)),
    `Kulutettu ${figures.month}: ${money(figures.mtdEur)} / ${money(figures.monthlyCapEur)}`,
    `Arvio kuun lopussa: ${money(figures.projectedMonthEndEur)} (päiväbudjetit ${money(figures.dailyBudgetSumEur)}, ${figures.remainingDays} pv jäljellä)`,
    `Metan spend_cap ${money(figures.spendCapEur)}, kulutettu siitä ${money(figures.amountSpentEur)}`,
    "Napauta ⏸ Pysäytä kaikki, jos haluat pysäyttää kaikki mainokset nyt.",
  ].join("\n");
}

export interface AlertOutcome {
  /** Thresholds claimed by this call (at most once per month each). */
  claimed: AlertThreshold[];
  /** Risks claimed by this call (at most once per local day each). */
  risks: SpendRisk[];
  telegram: "sent" | "not_configured" | "failed" | "skipped";
  error?: string;
  /** Why the standing risks were sent (or would have been); absent when they waited. */
  repeat?: RiskRepeatReason;
  /** Older spend-alert cards this card retired (RK9-1122). */
  retiredCardIds?: string[];
  /** The card went out, but older cards or the risk record could not be updated. */
  followUpError?: string;
}

export interface SpendAlertDeps {
  ctx: PluginContext;
  ledger: Ledger;
  store: OnceStore;
  notifier: SpendGuardNotifier;
  /** Retires older spend-alert cards once a new one is out; without it nothing is retired. */
  alertCards?: SpendAlertCards;
  now?: () => Date;
}

export interface SpendAlertProbes {
  /** Whether an ad has effective_status ACTIVE. Without it the account counts as delivering. */
  hasActiveAd?: () => Promise<boolean>;
}

/**
 * Sends one card for the highest newly crossed threshold and every standing
 * risk that is due (standingRisksDue). Needs figures from a successful read
 * (pctUsed not null). A brand without a Telegram block is skipped without a
 * marker, so the alert goes out once Telegram is set up.
 */
export async function evaluateSpendAlerts(
  deps: SpendAlertDeps,
  companyId: string,
  config: BrandConfig,
  figures: GuardResult,
  initiator: Initiator,
  probes: SpendAlertProbes = {},
): Promise<AlertOutcome> {
  const pct = figures.pctUsed;
  const mtdEur = figures.mtdEur;
  if (pct === null || mtdEur === null) return { claimed: [], risks: [], telegram: "skipped" };
  const now = deps.now?.() ?? new Date();
  const day = localDate(now, config.timeZone);
  const current = { risks: sortedRisks(figures.risks), date: day, month: figures.month, mtdEur };

  // The last risk card. A read failure counts as none, so the risks are sent.
  let last: RiskCardRecord | null = null;
  try {
    last = await readRiskCard(deps.ctx, companyId);
  } catch (error) {
    deps.ctx.logger.warn("rk9-ads spend alert: risk card record not read, risks count as new", { companyId, error: safeError(error) });
  }
  if (last && last.risks.some((risk) => !current.risks.includes(risk))) {
    // Some risks were resolved: forget them, so their return is new again.
    // A risk not in the record stays new.
    const kept = last.risks.filter((risk) => current.risks.includes(risk));
    last = kept.length === 0 ? null : { ...last, risks: kept };
    await saveRiskCard(deps, companyId, last);
  }

  const crossed = ALERT_THRESHOLDS.filter((threshold) => pct >= threshold);
  if (crossed.length === 0 && current.risks.length === 0) return { claimed: [], risks: [], telegram: "skipped" };
  if (!config.telegram) {
    deps.ctx.logger.info("rk9-ads spend alert: brand has no Telegram block, alert not sent", { companyId, pct, risks: figures.risks });
    return { claimed: [], risks: [], telegram: "not_configured" };
  }

  const repeat = await standingRisksDue(last, current, probes.hasActiveAd ?? (async () => true));
  const dueRisks = repeat ? current.risks : [];
  if (crossed.length === 0 && dueRisks.length === 0) return { claimed: [], risks: [], telegram: "skipped" };

  const claimed: AlertThreshold[] = [];
  const risks: SpendRisk[] = [];
  const claimedKeys = () => [
    ...claimed.map((threshold) => alertKey(config.brandCode, figures.month, threshold)),
    ...risks.map((risk) => riskKey(config.brandCode, day, risk)),
  ];
  const releaseAll = async (): Promise<string[]> => {
    const failed: string[] = [];
    for (const key of claimedKeys()) {
      try {
        await deps.store.release(companyId, key);
      } catch (error) {
        failed.push(`marker ${key} not released (${safeError(error)})`);
      }
    }
    return failed;
  };
  let claiming: string | null = null;
  try {
    for (const threshold of crossed) {
      claiming = alertKey(config.brandCode, figures.month, threshold);
      if (await deps.store.claim(companyId, claiming, SPEND_ALERT_KIND, { pct, mtdEur, month: figures.month })) {
        claimed.push(threshold);
      }
    }
    for (const risk of dueRisks) {
      claiming = riskKey(config.brandCode, day, risk);
      if (await deps.store.claim(companyId, claiming, SPEND_RISK_KIND, { pct, mtdEur, date: day, repeat })) {
        risks.push(risk);
      }
    }
  } catch (error) {
    // A claim failed part-way: give back what this call claimed, and the key
    // whose claim threw (it may have been written), so nothing is lost.
    await releaseAll();
    if (claiming) await deps.store.release(companyId, claiming).catch(() => undefined);
    throw error;
  }
  if (claimed.length === 0 && risks.length === 0) return { claimed, risks, telegram: "skipped" };

  const highest = claimed.length > 0 ? claimed[claimed.length - 1]! : null;
  const validUntil = new Date(now.getTime() + CARD_VALID_MS);
  let outcome: AlertOutcome;
  let sentCardId: string | null = null;
  try {
    const notice = await deps.notifier.sendPauseCard(companyId, config, alertText(config, figures, highest, risks), validUntil);
    outcome = { claimed, risks, telegram: notice.result };
    if (notice.result === "sent") sentCardId = notice.cardId;
  } catch (error) {
    outcome = { claimed, risks, telegram: "failed", error: safeError(error) };
    // Give the markers back so the next check sends again.
    const failed = await releaseAll();
    if (failed.length > 0) outcome.error = `${outcome.error}; ${failed.join("; ")}`;
  }
  if (outcome.telegram === "sent" && sentCardId !== null) {
    // The card is out: nothing here may count it as failed or give its markers back.
    const followUp: string[] = [];
    if (deps.alertCards) {
      try {
        const retired = await deps.alertCards.retireOlder(companyId, config, sentCardId);
        outcome.retiredCardIds = retired.ids;
        if (retired.error) followUp.push(retired.error);
      } catch (error) {
        followUp.push(`older alert cards not retired (${safeError(error)})`);
      }
    }
    if (risks.length > 0) {
      // The record names what this card carried plus the risks of the last card
      // that still stand, never a risk no card has carried yet.
      const carried = sortedRisks([...risks, ...(last?.risks ?? []).filter((risk) => current.risks.includes(risk))]);
      const saved = await saveRiskCard(deps, companyId, { ...current, risks: carried });
      if (saved) followUp.push(saved);
    }
    if (followUp.length > 0) outcome.followUpError = followUp.join("; ").slice(0, 500);
  }
  if (risks.length > 0 && repeat) outcome.repeat = repeat;

  const audit = [
    ...claimed.map((threshold) => ({
      ruleId: `spend-alert-${threshold}`,
      reason: `mtd_reached_${threshold}_pct`,
      extra: { threshold } as Record<string, unknown>,
      label: `MTD alert ${threshold} %`,
    })),
    ...risks.map((risk) => ({ ruleId: `spend-risk-${risk}`, reason: risk, extra: { risk, repeat } as Record<string, unknown>, label: `spend risk ${risk}` })),
  ];
  for (const entry of audit) {
    await recordAction(deps, {
      companyId,
      config,
      ruleId: entry.ruleId,
      ruleType: "pause_all_cap",
      objectType: "account",
      objectId: config.meta.adAccountId,
      action: "none",
      dryRun: false,
      applied: outcome.telegram === "sent",
      reason: entry.reason,
      metrics: {
        ...guardMetrics(figures),
        ...entry.extra,
        telegram: outcome.telegram,
        ...(outcome.retiredCardIds ? { retiredCardIds: outcome.retiredCardIds } : {}),
        ...(outcome.followUpError ? { followUpError: outcome.followUpError } : {}),
      },
      initiator,
      error: outcome.error ?? null,
      message: `${entry.label} (${pct} % used, telegram ${outcome.telegram})`,
    });
  }
  return outcome;
}

/** Stores (or with null deletes) the risk card record. Returns the error text when it failed; never throws. */
async function saveRiskCard(deps: Pick<SpendAlertDeps, "ctx">, companyId: string, record: RiskCardRecord | null): Promise<string | null> {
  try {
    if (record) await deps.ctx.state.set(riskCardKey(companyId), record);
    else await deps.ctx.state.delete(riskCardKey(companyId));
    return null;
  } catch (error) {
    const text = `risk card record not saved (${safeError(error)})`;
    deps.ctx.logger.warn(`rk9-ads spend alert: ${text}`, { companyId });
    return text;
  }
}
