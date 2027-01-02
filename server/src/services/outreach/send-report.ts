// RK9-1434: what the two report handlers share (`markMessage*` in scheduler.ts
// for cold messages, `reportReplySend` in reply-send.ts for our answers).
// See "RK9-1434 addendum" in docs/implementation-notes/outreach-sender.md.
import { and, eq, exists, ilike, inArray, notInArray, or } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companies, issueComments, issues } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { logActivity, publishActivity, type ActivityPublication } from "../activity-log.js";
import { allocateIssueIdentifier, type Tx } from "../issue-number.js";
import { visibleIssueCondition } from "../issue-visibility.js";

export const UNCONFIRMED_SEND_ORIGIN_KIND = "outreach_send_unconfirmed";
/** RK9-1437: an answer that did not arrive, when its own issue is closed, hidden or missing. */
export const UNDELIVERED_REPLY_ORIGIN_KIND = "outreach_reply_undelivered";

/** RK9-1437: may the daemon send this mail right now? */
export type SendClearance =
  | { send: true }
  | { send: false; reason: "not_queued" | "sender_paused" | "recipient_changed" | "not_contactable" | "outside_window" };

/** The frames of a stack. It starts with the message, which can have many lines and look like a frame. */
function stackFrames({ stack, message }: Partial<Error>): string[] | undefined {
  if (typeof stack !== "string" || typeof message !== "string") return undefined;
  const start = stack.indexOf(message);
  // Somebody changed the message afterwards, so nobody knows where the old one ends.
  if (start === -1) return undefined;
  return stack
    .slice(start + message.length)
    .split("\n")
    .filter((line) => /^ {4}at .*:\d+:\d+\)?$/.test(line))
    .map((line) => line.trim());
}

interface ErrorFields {
  errorName?: string;
  code?: unknown;
  table?: unknown;
  constraint?: unknown;
  frames?: string[];
  errors?: ErrorFields[];
}

/**
 * RK9-1437: what the log may keep of a failed query. Its message repeats the
 * values, and here they name the recipient. RK9-1439: the frames tell where an
 * error that is not from the database happened.
 */
export function errorFields(err: unknown): ErrorFields {
  const error = (err ?? {}) as Partial<Error> & { cause?: Record<string, unknown> };
  const { code, table_name: table, constraint_name: constraint } = error.cause ?? {};
  return {
    errorName: error.name,
    code,
    table,
    constraint,
    frames: stackFrames(error),
    ...(err instanceof AggregateError ? { errors: err.errors.map(errorFields) } : {}),
  };
}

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

interface SharedIssue {
  companyId: string;
  originKind: typeof UNCONFIRMED_SEND_ORIGIN_KIND | typeof UNDELIVERED_REPLY_ORIGIN_KIND;
  messageId: string;
  title: string;
  description: string;
  /** What the next mail of the same kind adds to the open issue. */
  comment: string;
  /** For the activity log. */
  source: string;
}

const openSharedIssues = (companyId: string, originKinds: string[]) =>
  and(
    eq(issues.companyId, companyId),
    inArray(issues.originKind, originKinds),
    notInArray(issues.status, ["done", "cancelled"]),
    visibleIssueCondition(),
  );

async function commentOnSharedIssue(
  tx: ReportTx,
  publications: ActivityPublication[],
  comment: { companyId: string; issueId: string; body: string; source: string },
): Promise<void> {
  const { companyId, issueId, body, source } = comment;
  const [created] = await tx
    .insert(issueComments)
    .values({ companyId, issueId, body })
    .returning({ id: issueComments.id });
  await tx.update(issues).set({ updatedAt: new Date() }).where(eq(issues.id, issueId));
  await logActivity(
    tx,
    {
      companyId,
      actorType: "system",
      actorId: "outreach-sender",
      action: "issue.comment_added",
      entityType: "issue",
      entityId: issueId,
      details: { commentId: created.id, source },
    },
    publications,
  );
}

/**
 * One open issue per company and kind: when Postfix hangs, every message of the
 * day ends up here.
 */
async function reportOnSharedIssue(tx: ReportTx, publications: ActivityPublication[], report: SharedIssue): Promise<void> {
  const { companyId, originKind, source } = report;
  // Serializes the reports of one company, so that they share the issue.
  await tx.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId)).for("no key update");
  const [open] = await tx
    .select({ id: issues.id })
    .from(issues)
    .where(openSharedIssues(companyId, [originKind]))
    .limit(1)
    .for("no key update");
  if (open) {
    await commentOnSharedIssue(tx, publications, { companyId, issueId: open.id, body: report.comment, source });
    return;
  }

  const { issueNumber, identifier } = await allocateIssueIdentifier(tx, companyId);
  const [issue] = await tx
    .insert(issues)
    .values({
      companyId,
      issueNumber,
      identifier,
      title: report.title,
      description: report.description,
      status: "todo",
      priority: "high",
      originKind,
      originId: report.messageId,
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
      details: { source },
    },
    publications,
  );
}

/** Tells a human about a mail that may or may not have left. */
export async function reportUnconfirmedSend(
  tx: ReportTx,
  publications: ActivityPublication[],
  mail: { companyId: string; messageId: string; rfc822Id: string | null; handedOverAt: Date },
): Promise<void> {
  const details = [
    `- Viesti: \`${mail.messageId}\``,
    `- Message-ID: \`${mail.rfc822Id ?? "(puuttuu)"}\``,
    `- Annettu postipalvelimelle: ${mail.handedOverAt.toISOString()}`,
  ].join("\n");
  await reportOnSharedIssue(tx, publications, {
    companyId: mail.companyId,
    originKind: UNCONFIRMED_SEND_ORIGIN_KIND,
    messageId: mail.messageId,
    source: "outreach.send_unconfirmed",
    title: "❓ Outreach-viestin lähtöä ei tiedetä",
    comment: `Toinen viesti, jonka lähtöä ei tiedetä:\n\n${details}`,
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
  });
}

/** RK9-1437: nobody reads a comment on a closed issue, so an answer that did not arrive gets an open one. */
export async function reportUndeliveredReply(
  tx: ReportTx,
  publications: ActivityPublication[],
  mail: { companyId: string; messageId: string; rfc822Id: string; why: string; replyIssue: string | null },
): Promise<void> {
  const details = [
    `- Syy: ${mail.why}`,
    `- Vastauksen tiketti: ${mail.replyIssue ?? "(ei tikettiä)"}`,
    `- Viesti: \`${mail.messageId}\``,
    `- Message-ID: \`${mail.rfc822Id}\``,
  ].join("\n");
  await reportOnSharedIssue(tx, publications, {
    companyId: mail.companyId,
    originKind: UNDELIVERED_REPLY_ORIGIN_KIND,
    messageId: mail.messageId,
    source: "outreach.reply_undelivered",
    title: "⚠️ Vastaus outreach-viestiin ei mennyt perille",
    comment: `Toinen vastaus, joka ei mennyt perille:\n\n${details}`,
    description: [
      "Vastasimme prospektille, mutta vastaus ei mennyt perille. Vastauksen oma tiketti on jo suljettu tai sitä ei ole, joten tieto tulee tänne.",
      "",
      details,
      "",
      "## Mitä tehdä",
      "",
      "1. Lue myös kommentit: seuraavat samanlaiset vastaukset tulevat tähän tikettiin.",
      "2. Jos vastaanottaja on estolistalla, älä lähetä vastausta uudelleen.",
      "3. Muuten päätä, otetaanko yhteyttä toista kautta.",
      "4. Sulje tiketti.",
    ].join("\n"),
  });
}

/** RK9-1437: the mail had left after all. Says so on each open shared issue that names it. */
export async function correctSharedIssue(
  tx: ReportTx,
  publications: ActivityPublication[],
  mail: { companyId: string; messageId: string },
): Promise<void> {
  const named = `%${mail.messageId}%`;
  const inComment = tx
    .select({ id: issueComments.id })
    .from(issueComments)
    .where(and(eq(issueComments.issueId, issues.id), ilike(issueComments.body, named)));
  const open = await tx
    .select({ id: issues.id })
    .from(issues)
    .where(
      and(
        openSharedIssues(mail.companyId, [UNCONFIRMED_SEND_ORIGIN_KIND, UNDELIVERED_REPLY_ORIGIN_KIND]),
        or(eq(issues.originId, mail.messageId), exists(inComment)),
      ),
    );
  for (const { id } of open) {
    await commentOnSharedIssue(tx, publications, {
      companyId: mail.companyId,
      issueId: id,
      body: `✅ Korjaus: viesti \`${mail.messageId}\` lähti sittenkin.`,
      source: "outreach.send_confirmed",
    });
  }
}
