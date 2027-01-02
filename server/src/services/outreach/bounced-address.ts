// RK9-1439, RK9-1440: whom a hard bounce is about. RK9-1444: and whom an opt-out is
// about. The entries of the suppression list are permanent, and somebody can edit a
// prospect's address after the mail has left. So a wrong guess blocks a working address
// for good.
import { and, eq, isNotNull } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { outreachMessages, outreachProspects } from "@paperclipai/db";
import { verifyApprovedContent } from "./approved-content.js";
import { normalizeEmail } from "./logic.js";

type OutreachMessage = typeof outreachMessages.$inferSelect;

export async function presentAddress(db: Db, message: OutreachMessage): Promise<string | null> {
  const [prospect] = await db
    .select({ email: outreachProspects.email })
    .from(outreachProspects)
    .where(eq(outreachProspects.id, message.prospectId));
  return prospect?.email ?? null;
}

/**
 * RK9-1449: every address that a mail to this prospect was handed out for. Somebody can have
 * edited the prospect more than once, so these can differ from the present address.
 */
export async function listMailedAddresses(db: Db, prospectId: string): Promise<string[]> {
  const rows = await db
    .selectDistinct({ email: outreachMessages.recipientEmail })
    .from(outreachMessages)
    .where(and(eq(outreachMessages.prospectId, prospectId), isNotNull(outreachMessages.recipientEmail)));
  return rows.flatMap((row) => row.email ?? []);
}

/** The hash of the approval covers the recipient, so it proves whom the mail was for. */
function approvalFor(message: OutreachMessage, recipientEmail: string | null) {
  const { approvedContentHash, subject, bodyText, bodyHtml, inReplyTo } = message;
  const verdict = verifyApprovedContent(approvedContentHash, { subject, bodyText, bodyHtml, inReplyTo, recipientEmail });
  return { ok: verdict.ok, proven: verdict.ok && !verdict.legacy };
}

/**
 * For the daemon's report of a 5xx: the address that it is about, or null when
 * nobody can tell.
 *
 * RK9-1439: the daemon names the address (`envelopeTo`). It counts when it is the
 * prospect's present one, or the one that the approval was for. So an edited text
 * or an edited recipient does not hide that the address is dead.
 *
 * An older daemon, or one that has restarted, names nobody. Then the bounce counts
 * only while the message is as it was approved (RK9-1437). A message from before
 * RK9-475 has no hash of that: it counts while it is in the queue, but not after a
 * rejection.
 */
export async function bouncedAddress(
  db: Db,
  message: OutreachMessage,
  envelopeTo: string | undefined,
): Promise<string | null> {
  const present = await presentAddress(db, message);
  if (envelopeTo !== undefined) {
    if (present && normalizeEmail(present) === normalizeEmail(envelopeTo)) return present;
    return approvalFor(message, envelopeTo).proven ? envelopeTo : null;
  }
  const approval = approvalFor(message, present);
  return approval.ok && (approval.proven || message.status === "queued") ? present : null;
}

/**
 * RK9-1440: the same for a bounce that comes back as a mail (a DSN), up to some days
 * later. `named`: the addresses in it (`bouncedRecipients`). Anybody can write a DSN,
 * so they only help to find the address that the approval proves. A DSN can name
 * another one: info@ forwards to a person, and the person's server refuses.
 *
 * A message from before RK9-475 has no hash. Then the present address counts, but only
 * when the DSN names it. A hash that does not match is not the same: it says that the
 * mail went to another address, and a forged DSN can name the new one.
 */
export async function dsnAddress(db: Db, message: OutreachMessage, named: string[]): Promise<string | null> {
  const present = await presentAddress(db, message);
  const proven = [present, ...named].find((address) => address && approvalFor(message, address).proven);
  if (proven) return proven;
  if (!present || message.approvedContentHash) return null;
  const isNamed = named.some((address) => normalizeEmail(address) === normalizeEmail(present));
  return isNamed ? present : null;
}

/**
 * RK9-1444: whom an opt-out is about, that is, where the mail went. `named`: the sender
 * of an opt-out mail. A link names nobody.
 *
 * The queue stores the address of the handout (`recipientEmail`). For a mail from before
 * that, the rules of `dsnAddress` hold. When they find nobody, a wrong guess is better
 * than none, unlike with a bounce: the present address counts, and `proven` is false.
 */
export async function optOutAddress(
  db: Db,
  message: OutreachMessage,
  named: string[],
): Promise<{ address: string | null; proven: boolean }> {
  const proven = message.recipientEmail ?? (await dsnAddress(db, message, named));
  return proven ? { address: proven, proven: true } : { address: await presentAddress(db, message), proven: false };
}
