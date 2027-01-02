// RK9-1444: a refusal that names one of our messages: the link in the mail, a mail to
// `unsub@` in the thread, or an event that the board records by hand.
import type { Db } from "@paperclipai/db";
import type { CreateOutreachEvent } from "@paperclipai/shared";
import { optOutAddress } from "./bounced-address.js";
import { recordEvent, type RecordEventResult } from "./events.js";
import { getMessage } from "./messages.js";
import { openOptOutAddressReview } from "./opt-out-review.js";

/**
 * Puts the address that the mail went to on the suppression list, also when somebody has
 * edited the prospect's address since. When nothing proves that address, the present one
 * goes on the list and a human gets an issue: the opt-out must not be lost.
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
  // Without a message of this prospect, the event is about the prospect as it is now, or it is refused.
  if (!message || message.prospectId !== input.prospectId) return recordEvent(db, companyId, input);

  const { address, proven } = await optOutAddress(db, message, sender ? [sender] : []);
  const result = await recordEvent(db, companyId, input, { address });
  if (result.ok && !proven) await openOptOutAddressReview(db, { message, listed: address, sender });
  return result;
}
