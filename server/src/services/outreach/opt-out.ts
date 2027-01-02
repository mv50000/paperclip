// RK9-1444: a refusal that names one of our messages: the link in the mail, a mail to
// `unsub@` in the thread, or an event that the board records by hand.
import type { Db } from "@paperclipai/db";
import type { CreateOutreachEvent } from "@paperclipai/shared";
import { optOutAddress, presentAddress } from "./bounced-address.js";
import { recordEvent, type RecordEventResult } from "./events.js";
import { getMessage } from "./messages.js";
import { openOptOutAddressReview } from "./opt-out-review.js";
import { listAnsweredAddresses } from "./reply-send.js";
import { addOutreachSuppression } from "./suppressions.js";

/**
 * Puts on the suppression list each address that the refusal can be about:
 *
 * 1. The address that the mail went to, also when somebody has edited the prospect since.
 *    When nothing proves it, a human gets an issue: the opt-out must not be lost.
 * 2. The prospect's present address. Otherwise somebody could delete the prospect, import it
 *    again and mail it. A refusal too many does less harm than one that we go round.
 * 3. The addresses of our answers in the thread. We wrote to info@, a colleague answered, and
 *    we answered the colleague. All these mails have the same link, so nobody can tell who
 *    refused.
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

  const suppress = async (email: string | null) => {
    if (!email) return;
    await addOutreachSuppression(db, {
      email,
      reason: input.type,
      sourceCompanyId: companyId,
      note: `${input.type} event`,
      // This prospect gets `unsubscribed` from the event.
      excludeProspectId: message.prospectId,
    });
  };
  const { address, proven } = await optOutAddress(db, message, sender ? [sender] : []);
  try {
    // The most certain address first: a failure of a later write must not lose it.
    await suppress(address);
    await suppress(await presentAddress(db, message));
    for (const email of await listAnsweredAddresses(db, message)) await suppress(email);
    return await recordEvent(db, companyId, input, { address });
  } finally {
    // Also after a failure: the address can be on the permanent list already.
    if (!proven) await openOptOutAddressReview(db, { message, listed: address, sender });
  }
}
