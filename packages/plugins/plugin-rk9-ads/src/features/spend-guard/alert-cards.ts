/**
 * One live pause button of the spend alerts (RK9-1122).
 *
 * Every spend alert is a pause_all gate card (payload origin "spend_alert")
 * that stays valid for 7 days. Without this, a group could hold several live
 * "⏸ Pysäytä kaikki" buttons at once. A new alert card retires the brand's
 * older open spend-alert cards: their rows move pending -> expired with a
 * status line, and the cards lose their buttons. A tap on an old card then
 * answers "vanhentunut" and pauses nothing (callback-router: decide refuses a
 * row that is not pending, and the stored status line is shown).
 *
 * - Only cards created before the new one are retired, ordered by
 *   (created_at, id). Two alert runs at the same time therefore never retire
 *   each other's card: the later one of the two stays live.
 * - A tap that approved an old card before its row was retired is not undone:
 *   the user asked for that pause.
 * - Other pause_all cards and the activation cards are not touched.
 *
 * Nothing here writes to Meta.
 */

import type { PluginContext, PluginDatabaseClient } from "@paperclipai/plugin-sdk";
import type { BrandConfig } from "../../config.js";
import { GATE_RECORD_COLUMNS, storedCard, toGateRecord, type GateRequestRecord } from "../../kit/gate/state-machine.js";
import { editCard } from "../../kit/telegram/bot-api.js";
import { getTelegramController } from "../telegram/controller.js";
import { safeError, SPEND_ALERT_CARD_ORIGIN } from "./support.js";

export { SPEND_ALERT_CARD_ORIGIN };
export const RETIRED_CARD_TEXT = "⌛ Vanhentunut: uudempi kulutusvahdin kortti korvaa tämän. Käytä uusimman kortin nappia.";
export const ALERT_CARD_ACTIVITY = "rk9-ads spend guard: alert card retired";

export interface SpendAlertCardRepo {
  /**
   * Pending spend-alert pause_all cards of the brand that were created before
   * `keepId`'s card, by (created_at, id), oldest first. Live or not.
   */
  olderOpen(companyId: string, brandCode: string, keepId: string): Promise<GateRequestRecord[]>;
  /** pending -> expired with an outcome. True when this call won. */
  close(companyId: string, id: string, outcome: Record<string, unknown>): Promise<boolean>;
}

const IDENT_RE = /^[a-z_][a-z0-9_]{0,62}$/;

export function sqlSpendAlertCardRepo(db: PluginDatabaseClient): SpendAlertCardRepo {
  if (!IDENT_RE.test(db.namespace)) throw new Error(`Invalid SQL identifier ${db.namespace}`);
  const gate = `${db.namespace}.gate_requests`;
  return {
    async olderOpen(companyId, brandCode, keepId) {
      const rows = await db.query<Record<string, unknown>>(
        `SELECT ${GATE_RECORD_COLUMNS} FROM ${gate} g
          WHERE g.company_id = $1 AND g.brand_code = $2 AND g.kind = 'pause_all' AND g.status = 'pending'
            AND g.payload->>'origin' = $4
            AND (g.created_at, g.id) < (SELECT k.created_at, k.id FROM ${gate} k WHERE k.company_id = $1 AND k.id::text = $3)
          ORDER BY g.created_at, g.id`,
        [companyId, brandCode, keepId, SPEND_ALERT_CARD_ORIGIN],
      );
      return rows.map(toGateRecord);
    },
    async close(companyId, id, outcome) {
      const result = await db.execute(
        `UPDATE ${gate} SET status = 'expired', outcome = $3::jsonb, updated_at = now()
          WHERE company_id = $1 AND id = $2 AND kind = 'pause_all' AND status = 'pending'`,
        [companyId, id, JSON.stringify(outcome)],
      );
      return result.rowCount === 1;
    },
  };
}

export interface RetiredCards {
  /** The cards this call retired. */
  ids: string[];
  /** Set when the cards could not be listed or some could not be closed. */
  error?: string;
}

/** Retires the brand's older spend-alert cards once a new one is out. */
export interface SpendAlertCards {
  retireOlder(companyId: string, config: BrandConfig, keepCardId: string): Promise<RetiredCards>;
}

/** Edits a retired card: status line, no buttons. Never throws. */
export type RetiredCardEditor = (request: GateRequestRecord, status: string) => Promise<void>;

export function createSpendAlertCards(deps: {
  ctx: Pick<PluginContext, "logger" | "activity">;
  repo: SpendAlertCardRepo;
  edit: RetiredCardEditor;
  now?: () => Date;
}): SpendAlertCards {
  const now = deps.now ?? (() => new Date());
  return {
    async retireOlder(companyId, config, keepCardId) {
      let open: GateRequestRecord[];
      try {
        open = await deps.repo.olderOpen(companyId, config.brandCode, keepCardId);
      } catch (error) {
        return { ids: [], error: `older alert cards not listed: ${safeError(error)}` };
      }
      const ids: string[] = [];
      const failed: string[] = [];
      let first: string | undefined;
      for (const request of open) {
        const outcome = { handler: "not_run", reason: "superseded", supersededBy: keepCardId, statusText: RETIRED_CARD_TEXT, closedAt: now().toISOString() };
        let closed = false;
        try {
          closed = await deps.repo.close(companyId, request.id, outcome);
        } catch (error) {
          failed.push(request.id);
          first ??= safeError(error);
          continue;
        }
        // Lost the race to a tap or the expiry job: that card is no longer live.
        if (!closed) continue;
        ids.push(request.id);
        await deps.edit(request, RETIRED_CARD_TEXT);
        try {
          await deps.ctx.activity.log({
            companyId,
            message: ALERT_CARD_ACTIVITY,
            entityType: "gate_request",
            entityId: request.id,
            metadata: { brandCode: config.brandCode, supersededBy: keepCardId },
          });
        } catch (error) {
          deps.ctx.logger.warn("rk9-ads spend guard: activity log failed", { companyId, error: safeError(error) });
        }
      }
      return failed.length > 0 ? { ids, error: `${failed.length} older alert card(s) not retired (${failed.join(", ")}): ${first}`.slice(0, 500) } : { ids };
    },
  };
}

/** Edits through the running Telegram controller; a missing bot or a failed edit is logged. */
export function controllerCardEditor(ctx: Pick<PluginContext, "logger">): RetiredCardEditor {
  return async (request, status) => {
    const card = storedCard(request);
    const bot = getTelegramController()?.botFor(request.companyId);
    if (!card || !bot || !request.chatId || request.messageId === null) return;
    try {
      await editCard(bot.api, { chatId: request.chatId, messageId: request.messageId, media: card.media, original: card.text, status, buttons: null });
    } catch (error) {
      ctx.logger.warn("rk9-ads spend guard: retired card edit failed", { gateRequestId: request.id, error: safeError(error) });
    }
  };
}
