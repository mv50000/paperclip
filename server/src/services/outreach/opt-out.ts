// RK9-1444: a refusal that names one of our messages: the link in the mail, a mail to
// `unsub@` in the thread, or an event that the board records by hand.
import type { Db } from "@paperclipai/db";
import type { CreateOutreachEvent } from "@paperclipai/shared";
import { optOutAddress } from "./bounced-address.js";
import { recordEvent, type RecordEventResult } from "./events.js";
import { getMessage } from "./messages.js";
import { openOptOutAddressReview } from "./opt-out-review.js";
import { listAnsweredAddresses } from "./reply-send.js";
import { addOutreachSuppression } from "./suppressions.js";

/**
 * Puts the address that the mail went to on the suppression list, also when somebody has
 * edited the prospect's address since. When nothing proves that address, the present one
 * goes on the list and a human gets an issue: the opt-out must not be lost.
 *
 * We wrote to info@, a colleague answered, and we answered the colleague. All mails of the
 * thread have the same link, so nobody can tell who refused. Both addresses go on the list.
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

  for (const email of await listAnsweredAddresses(db, message)) {
    await addOutreachSuppression(db, {
      email,
      reason: input.type,
      sourceCompanyId: companyId,
      note: `${input.type} event`,
      // This prospect gets `unsubscribed` below.
      excludeProspectId: message.prospectId,
    });
  }
  const { address, proven } = await optOutAddress(db, message, sender ? [sender] : []);
  try {
    return await recordEvent(db, companyId, input, { address });
  } finally {
    // Also after a failure: the address can be on the permanent list already.
    if (!proven) await openOptOutAddressReview(db, { message, listed: address, sender });
  }
}
