// RK9-1444: a refusal that names one of our messages: the link in the mail, a mail to
// `unsub@` in the thread, or an event that the board records by hand.
import type { Db } from "@paperclipai/db";
import type { CreateOutreachEvent } from "@paperclipai/shared";
import { listMailedAddresses, optOutAddress, presentAddress } from "./bounced-address.js";
import { recordEvent, type RecordEventResult } from "./events.js";
import { getMessage } from "./messages.js";
import type { OptOutKey } from "./opt-out-keys.js";
import { openOptOutAddressReview } from "./opt-out-review.js";
import { listAnsweredAddresses } from "./reply-send.js";
import { addOutreachSuppression } from "./suppressions.js";
import { separateWrites } from "./write-attempts.js";

/**
 * Puts on the suppression list each address that the refusal can be about:
 *
 * 1. The address that the mail went to, also when somebody has edited the prospect since.
 *    When nothing proves it, a human gets an issue: the opt-out must not be lost.
 * 2. The prospect's present address. Otherwise somebody could delete the prospect, import it
 *    again and mail it. A refusal too many does less harm than one that we go round.
 * 3. The addresses of the other mails to the prospect (RK9-1449). Somebody can have edited the
 *    prospect more than once.
 * 4. The addresses of our answers in the thread. We wrote to info@, a colleague answered, and
 *    we answered the colleague. All these mails have the same link, so nobody can tell who
 *    refused.
 *
 * `keepOptOutKeys` stores the same kinds of addresses when somebody deletes the prospect.
 *
 * `sender`: the `From` of an opt-out mail. Anybody can write it, so it only helps to find
 * the address (`optOutAddress`).
 */
export async function recordOptOut(
  db: Db,
  companyId: string,
  input: CreateOutreachEvent & { type: "unsubscribe" | "complaint" },
  { sender }: { sender?: string } = {},
): Promise<RecordEventResult> {
  const message = input.messageId ? await getMessage(db, companyId, input.messageId) : null;
  // Without a message of this prospect, the event is about the prospect as it is now, or it
  // is refused. A draft has gone to nobody, so it says nothing about an address either.
  const isSentToProspect =
    message?.prospectId === input.prospectId && message.status !== "draft" && message.status !== "approved";
  if (!isSentToProspect) return recordEvent(db, companyId, input);

  // RK9-1449: one failed write must not keep the prospect in its sequence, so each step runs.
  const writes = separateWrites();
  const listed = new Set<string>();
  const tried = new Set<string>();
  const suppressAll = async (find: () => Promise<Array<string | null>>) => {
    for (const email of (await writes.attempt(find)) ?? []) {
      if (!email || listed.has(email)) continue;
      tried.add(email);
      await writes.attempt(async () => {
        await addOutreachSuppression(db, {
          email,
          reason: input.type,
          sourceCompanyId: companyId,
          note: `${input.type} event`,
          // This prospect gets `unsubscribed` from the event.
          excludeProspectId: message.prospectId,
        });
        listed.add(email);
      });
    }
  };
  const { address, proven } = (await writes.attempt(() => optOutAddress(db, message, sender ? [sender] : []))) ?? {
    address: null,
    proven: false,
  };
  // The most certain address first.
  await suppressAll(async () => [address]);
  await suppressAll(async () => [await presentAddress(db, message)]);
  await suppressAll(() => listMailedAddresses(db, message.prospectId));
  await suppressAll(() => listAnsweredAddresses(db, message));
  const result = await writes.attempt(() => recordEvent(db, companyId, input, { address }));
  // Also after a failure: the address can be on the permanent list already. Not when the
  // prospect is gone: then the caller goes on with the key that the delete has left.
  if (!proven && result?.ok !== false) {
    await openOptOutAddressReview(db, {
      message,
      listed: address && listed.has(address) ? [address] : [],
      failed: writes.anyFailed() ? [...tried].filter((email) => !listed.has(email)) : null,
      sender,
    });
  }
  writes.throwIfAnyFailed();
  return result!;
}

/** RK9-1450: the same after somebody has deleted the prospect. There is no status and no event any more. */
export async function recordOptOutOfDeleted(db: Db, key: OptOutKey, { sender }: { sender?: string } = {}): Promise<void> {
  const writes = separateWrites();
  const listed: string[] = [];
  for (const email of key.addresses) {
    await writes.attempt(async () => {
      await addOutreachSuppression(db, {
        email,
        reason: "unsubscribe",
        sourceCompanyId: key.companyId,
        note: "unsubscribe event (deleted prospect)",
      });
      listed.push(email);
    });
  }
  if (!key.recipientProven) {
    const failed = writes.anyFailed() ? key.addresses.filter((email) => !listed.includes(email)) : null;
    await openOptOutAddressReview(db, { message: key, listed, failed, sender });
  }
  writes.throwIfAnyFailed();
}
