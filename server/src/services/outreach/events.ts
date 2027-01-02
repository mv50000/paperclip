import { and, desc, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { outreachEvents } from "@paperclipai/db";
import type { CreateOutreachEvent, OutreachEventType, OutreachProspectStatus } from "@paperclipai/shared";
import { applyEventToProspect, normalizeEmail, PROSPECT_TERMINAL_STATUSES } from "./logic.js";
import { getMessage } from "./messages.js";
import { getProspect, setProspectStatus } from "./prospects.js";
import { addOutreachSuppression } from "./suppressions.js";
import { separateWrites } from "./write-attempts.js";

export async function listEvents(
  db: Db,
  companyId: string,
  opts: { type?: OutreachEventType; prospectId?: string; limit?: number } = {},
) {
  const conditions = [eq(outreachEvents.companyId, companyId)];
  if (opts.type) conditions.push(eq(outreachEvents.type, opts.type));
  if (opts.prospectId) conditions.push(eq(outreachEvents.prospectId, opts.prospectId));
  return db
    .select()
    .from(outreachEvents)
    .where(and(...conditions))
    .orderBy(desc(outreachEvents.occurredAt))
    .limit(Math.max(1, Math.min(1000, opts.limit ?? 200)));
}

export type RecordEventResult =
  | {
      ok: true;
      event: typeof outreachEvents.$inferSelect;
      prospectStatus: OutreachProspectStatus;
      suppressed: boolean;
    }
  | { ok: false; reason: "prospect_not_found" | "message_not_found" };

/**
 * Record an event and apply its side effects: prospect status transition and,
 * for opt-outs / hard bounces, a permanent GLOBAL suppression entry.
 *
 * `address` (RK9-1439): whom the event is about, when that is not certainly the
 * prospect's present address. The prospect keeps its status when somebody has
 * given it another address since. RK9-1440: null when nobody can tell. Then the
 * event is stored and counts in the metrics, but changes no address and no status.
 *
 * RK9-1444: a refusal changes the status in both cases. It is about our mail to this
 * prospect, so a new address does not make the prospect contactable again.
 */
export async function recordEvent(
  db: Db,
  companyId: string,
  input: CreateOutreachEvent,
  { address }: { address?: string | null } = {},
): Promise<RecordEventResult> {
  const prospect = await getProspect(db, companyId, input.prospectId);
  if (!prospect) return { ok: false, reason: "prospect_not_found" };
  if (input.messageId) {
    const message = await getMessage(db, companyId, input.messageId);
    if (!message || message.prospectId !== prospect.id) return { ok: false, reason: "message_not_found" };
  }

  const effect = applyEventToProspect(prospect.status as OutreachProspectStatus, input.type);
  const isRefusal = input.type === "unsubscribe" || input.type === "complaint";
  const email = address === undefined ? prospect.email : address;
  const isPresentAddress =
    address === undefined || (!!address && !!prospect.email && normalizeEmail(address) === normalizeEmail(prospect.email));

  // Order matters (no transaction across these autocommit statements): the
  // legally important write — the global suppression row — goes first, so a
  // failure later leaves the opt-out recorded and a retry is harmless.
  // RK9-196: a prospect with no e-mail yet was never sent anything, so there
  // is nothing to add to the suppression list — the status transition below
  // still applies.
  // RK9-1449: for a refusal, a write that fails does not stop the next one. A bounce can be
  // in the transaction of a report, where the first failure must end everything.
  const writes = separateWrites();
  const attempt: typeof writes.attempt = isRefusal ? writes.attempt : (write) => write();
  const { suppress, prospectStatus: nextStatus } = effect;
  if (suppress && email) {
    await attempt(() =>
      addOutreachSuppression(db, {
        email,
        reason: suppress,
        sourceCompanyId: companyId,
        note: `${input.type} event`,
        // This prospect gets `bounced`/`unsubscribed` below, not the generic `suppressed`.
        excludeProspectId: prospect.id,
      }),
    );
  }
  let prospectStatus = prospect.status as OutreachProspectStatus;
  if (nextStatus && (isPresentAddress || isRefusal)) {
    await attempt(async () => {
      // A refusal must not lose to a concurrent event: with another address on the list,
      // only the status stops the next mail. A terminal status needs no second try.
      for (let triesLeft = isRefusal ? 5 : 1; triesLeft > 0; triesLeft -= 1) {
        // Guarded on the status we read: a concurrent event wins or loses cleanly.
        const updated = await setProspectStatus(db, companyId, prospect.id, nextStatus, prospectStatus);
        const fresh = updated ?? (await getProspect(db, companyId, prospect.id));
        prospectStatus = (fresh?.status ?? prospectStatus) as OutreachProspectStatus;
        if (updated || !fresh || PROSPECT_TERMINAL_STATUSES.has(prospectStatus)) break;
      }
    });
  }

  const inserted = await attempt(() =>
    db
      .insert(outreachEvents)
      .values({
        companyId,
        prospectId: prospect.id,
        messageId: input.messageId ?? null,
        type: input.type,
        payload: input.payload,
        occurredAt: input.occurredAt ?? new Date(),
      })
      .returning(),
  );
  writes.throwIfAnyFailed();
  return { ok: true, event: inserted![0], prospectStatus, suppressed: suppress !== null && address !== null };
}
