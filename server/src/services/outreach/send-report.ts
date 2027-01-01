// RK9-1434: what the two report handlers share (`markMessage*` in scheduler.ts
// for cold messages, `reportReplySend` in reply-send.ts for our answers).
// See "RK9-1434 addendum" in docs/implementation-notes/outreach-sender.md.
import { and, eq, notInArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companies, issueComments, issues } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { logActivity, publishActivity, type ActivityPublication } from "../activity-log.js";
import { allocateIssueIdentifier, type Tx } from "../issue-number.js";
import { visibleIssueCondition } from "../issue-visibility.js";

export const UNCONFIRMED_SEND_ORIGIN_KIND = "outreach_send_unconfirmed";

/** A transaction that the services written for a `Db` take too. */
export type ReportTx = Tx & Db;

/**
 * Everything that one report changes, or nothing. When `fn` throws, the message
 * is still in the queue and the daemon's next try of the same report does the
 * whole work again. So `fn` must not catch a database error: Postgres has then
 * aborted the transaction already.
 */
export async function inReportTransaction<T>(
  db: Db,
  fn: (tx: ReportTx, publications: ActivityPublication[]) => Promise<T>,
): Promise<T> {
  const publications: ActivityPublication[] = [];
  const result = await db.transaction((tx) => fn(tx as ReportTx, publications));
  for (const publication of publications) {
    try {
      publishActivity(publication);
    } catch (err) {
      logger.warn({ err }, "outreach report: could not publish the activity");
    }
  }
  return result;
}

/** The daemon's clock decides the day whose cap the mail uses, so a wrong clock must not move it out of reach. */
export function plausibleSentAt(reported: Date | undefined, earliest: Date, now: Date): Date {
  if (!reported || reported > now) return now;
  return reported < earliest ? earliest : reported;
}

/**
 * Tells a human about a mail that may or may not have left. One open issue per
 * company: when Postfix hangs, every message of the day ends up here.
 */
export async function reportUnconfirmedSend(
  tx: ReportTx,
  publications: ActivityPublication[],
  mail: { companyId: string; messageId: string; rfc822Id: string | null; handedOverAt: Date },
): Promise<void> {
  const { companyId } = mail;
  const details = [
    `- Viesti: \`${mail.messageId}\``,
    `- Message-ID: \`${mail.rfc822Id ?? "(puuttuu)"}\``,
    `- Annettu postipalvelimelle: ${mail.handedOverAt.toISOString()}`,
  ].join("\n");

  // Serializes the reports of one company, so that they share the issue.
  await tx.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId)).for("no key update");
  const [open] = await tx
    .select({ id: issues.id })
    .from(issues)
    .where(
      and(
        eq(issues.companyId, companyId),
        eq(issues.originKind, UNCONFIRMED_SEND_ORIGIN_KIND),
        notInArray(issues.status, ["done", "cancelled"]),
        visibleIssueCondition(),
      ),
    )
    .limit(1)
    .for("no key update");
  if (open) {
    const body = `Toinen viesti, jonka lähtöä ei tiedetä:\n\n${details}`;
    const [comment] = await tx
      .insert(issueComments)
      .values({ companyId, issueId: open.id, body })
      .returning({ id: issueComments.id });
    await tx.update(issues).set({ updatedAt: new Date() }).where(eq(issues.id, open.id));
    await logActivity(
      tx,
      {
        companyId,
        actorType: "system",
        actorId: "outreach-sender",
        action: "issue.comment_added",
        entityType: "issue",
        entityId: open.id,
        details: { commentId: comment.id, source: "outreach.send_unconfirmed" },
      },
      publications,
    );
    return;
  }

  const { issueNumber, identifier } = await allocateIssueIdentifier(tx, companyId);
  const [issue] = await tx
    .insert(issues)
    .values({
      companyId,
      issueNumber,
      identifier,
      title: "❓ Outreach-viestin lähtöä ei tiedetä",
      description: [
        "Lähetyspalvelu antoi viestin postipalvelimelle, mutta yhteys katkesi ennen vastausta. Viesti on ehkä lähtenyt. Jono ei lähetä sitä uudelleen.",
        "",
        details,
        "",
        "## Mitä tehdä",
        "",
        "1. Lue myös kommentit: seuraavat samanlaiset viestit tulevat tähän tikettiin.",
        "2. Hae Message-ID rk9-prodin postilokista: `sudo journalctl -u 'postfix*' | grep -F '<Message-ID>'`.",
        "3. Jos loki näyttää viestin lähteneen, mitään ei tarvitse tehdä.",
        "4. Jos viestiä ei ole lokissa, se ei lähtenyt. Tee tarvittaessa uusi luonnos.",
        "5. Sulje tiketti.",
      ].join("\n"),
      status: "todo",
      priority: "high",
      originKind: UNCONFIRMED_SEND_ORIGIN_KIND,
      originId: mail.messageId,
    })
    .returning({ id: issues.id });
  await logActivity(
    tx,
    {
      companyId,
      actorType: "system",
      actorId: "outreach-sender",
      action: "issue.created",
      entityType: "issue",
      entityId: issue.id,
      details: { source: "outreach.send_unconfirmed" },
    },
    publications,
  );
}
