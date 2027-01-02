// RK9-1450: the delete of a prospect, and what an opt-out needs after it. The messages go
// with the prospect, but the recipient still has the mail with its opt-out link.
// Rules and retention: docs/implementation-notes/outreach-data-model.md.
import { and, eq, gt, inArray, lte, min, or } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { outreachMessages, outreachOptOutKeys, outreachProspects } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import type { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";
import { optOutAddress } from "./bounced-address.js";
import { normalizeEmail } from "./logic.js";
import { listAnswers, listThreadsOfAnswers } from "./reply-send.js";
import { findOutreachRefused } from "./suppressions.js";

type OutreachMessage = typeof outreachMessages.$inferSelect;
export type OptOutKey = typeof outreachOptOutKeys.$inferSelect;

/**
 * Counted from the last mail to the prospect, which can be an answer of ours, and not from
 * the delete. The privacy notice (rk9.fi/tietosuoja#outreach) promises that a contact is
 * deleted within 6 months of the contact, and 180 days is never more than that.
 */
export const OPT_OUT_KEY_RETENTION_DAYS = 180;
const DAY_MS = 24 * 3600 * 1000;
const EXPIRY_RETRY_MS = 10 * 60 * 1000;

/** `messageId` is set at the first handout to the sender daemon, so before that nobody has the link. */
const mayHaveArrived = (message: OutreachMessage) => message.messageId !== null || message.sentAt !== null;

/** When the mail left. One that is still in the queue can be with the daemon and leave now. */
const contactAt = (mail: { sentAt: Date | null; status: string }, otherwise: Date, now: Date) =>
  (mail.sentAt ?? (mail.status === "queued" ? now : otherwise)).getTime();

/** Deletes the prospect with its messages and events, and keeps what an opt-out needs. */
export async function deleteProspect(db: Db, companyId: string, id: string, now: Date = new Date()): Promise<boolean> {
  return db.transaction(async (tx) => {
    // The lock keeps the address as it is, and no message can be added.
    const [prospect] = await tx
      .select({ id: outreachProspects.id, email: outreachProspects.email })
      .from(outreachProspects)
      .where(and(eq(outreachProspects.companyId, companyId), eq(outreachProspects.id, id)))
      .for("update");
    if (!prospect) return false;
    await keepOptOutKeys(tx as unknown as Db, prospect, now);
    await tx.delete(outreachProspects).where(eq(outreachProspects.id, prospect.id));
    return true;
  });
}

/**
 * The addresses are of the same kinds as in `recordOptOut`: where the mails went, the present
 * one, and those that we answered in any of the threads. Each row has all of them, so that
 * any link of the prospect stops all. An address that has refused already is on the
 * permanent list, so it is not stored here again.
 */
async function keepOptOutKeys(tx: Db, prospect: { id: string; email: string | null }, now: Date): Promise<void> {
  // The lock waits for a handout that is going on, and a later one finds no message.
  const messages = (
    await tx.select().from(outreachMessages).where(eq(outreachMessages.prospectId, prospect.id)).for("update")
  ).filter(mayHaveArrived);
  if (messages.length === 0) return;

  // Somebody can have restored a deleted prospect with its messages. Then the rows of the
  // earlier delete are here still, and the new ones take their place and their addresses.
  const tokens = messages.flatMap((message) => message.unsubscribeToken ?? []);
  const earlier = (
    await tx
      .delete(outreachOptOutKeys)
      .where(
        or(
          inArray(outreachOptOutKeys.id, messages.map((message) => message.id)),
          inArray(outreachOptOutKeys.unsubscribeToken, tokens),
        ),
      )
      .returning()
  ).filter((key) => key.expiresAt > now);

  let last = 0;
  const all = new Set<string>(earlier.flatMap((key) => key.addresses));
  const unproven = new Set<string>();
  if (prospect.email) all.add(normalizeEmail(prospect.email));
  for (const message of messages) {
    const { address, proven } = await optOutAddress(tx, message, []);
    if (address) all.add(normalizeEmail(address));
    if (!proven) unproven.add(message.id);
    last = Math.max(last, contactAt(message, message.updatedAt, now));
    for (const answer of await listAnswers(tx, message)) {
      for (const email of answer.to) all.add(normalizeEmail(email));
      last = Math.max(last, contactAt(answer, answer.createdAt, now));
    }
  }
  const expiresAt = new Date(
    Math.max(last + OPT_OUT_KEY_RETENTION_DAYS * DAY_MS, ...earlier.map((key) => key.expiresAt.getTime())),
  );
  if (expiresAt <= now) return;
  const refused = await findOutreachRefused(tx, [...all]);
  const addresses = [...all].filter((email) => !refused.has(email));
  const kept = messages.filter((message) => addresses.length > 0 || unproven.has(message.id));
  if (kept.length === 0) return;

  await notifyDeliveryWork(tx, DELIVERY_QUEUES.outreachOptOutKeys);
  await tx.insert(outreachOptOutKeys).values(
    kept.map((message) => ({
      id: message.id,
      companyId: message.companyId,
      unsubscribeToken: message.unsubscribeToken,
      messageId: message.messageId,
      addresses,
      recipientProven: !unproven.has(message.id),
      sentAt: message.sentAt,
      expiresAt,
    })),
  );
}

export async function findOptOutKeyByToken(db: Db, token: string, now: Date = new Date()): Promise<OptOutKey | null> {
  const [row] = await db
    .select()
    .from(outreachOptOutKeys)
    .where(and(eq(outreachOptOutKeys.unsubscribeToken, token), gt(outreachOptOutKeys.expiresAt, now)))
    .limit(1);
  return row ?? null;
}

/** `ids`: the Message-IDs that a mail refers to, most recent first. It can also name only our answer in the thread. */
export async function findOptOutKeyByThread(db: Db, ids: string[], now: Date = new Date()): Promise<OptOutKey | null> {
  if (ids.length === 0) return null;
  const find = async (messageIds: string[]) => {
    if (messageIds.length === 0) return null;
    const rows = await db
      .select()
      .from(outreachOptOutKeys)
      .where(and(inArray(outreachOptOutKeys.messageId, messageIds), gt(outreachOptOutKeys.expiresAt, now)));
    return rows.sort((a, b) => messageIds.indexOf(a.messageId!) - messageIds.indexOf(b.messageId!))[0] ?? null;
  };
  return (await find(ids)) ?? find((await listThreadsOfAnswers(db, ids)).map((thread) => thread.messageId));
}

export async function deleteExpiredOptOutKeys(db: Db, now: Date = new Date()): Promise<number> {
  const rows = await db
    .delete(outreachOptOutKeys)
    .where(lte(outreachOptOutKeys.expiresAt, now))
    .returning({ id: outreachOptOutKeys.id });
  if (rows.length > 0) logger.info({ deleted: rows.length }, "outreach: deleted expired opt-out keys");
  return rows.length;
}

/** Deletes each key at its deadline. Without keys there is no timer and no query. */
export function registerOptOutKeyExpiry(coordinator: ReturnType<typeof createDeliveryWorkCoordinator>, db: Db) {
  let next: number | null = null;
  // A drain skips `run`. Without this, the first delete during it would get no timer.
  let unread = true;
  return coordinator.register(DELIVERY_QUEUES.outreachOptOutKeys, {
    retryMs: EXPIRY_RETRY_MS,
    onSettled: () => {
      unread = true;
    },
    run: async () => {
      next = null;
      unread = false;
      try {
        await deleteExpiredOptOutKeys(db);
        const [row] = await db.select({ at: min(outreachOptOutKeys.expiresAt) }).from(outreachOptOutKeys);
        next = row?.at?.getTime() ?? null;
      } catch (err) {
        unread = true;
        throw err;
      }
    },
    hasPending: async () => unread,
    nextRunAt: () => next,
    pausePassiveMaintenance: true,
  });
}
