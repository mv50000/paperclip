// RK9-272: an opt-out request to `unsub@` that the server could not apply by
// itself becomes an issue for a human. The mail was accepted with 250, so the
// sender believes that the request succeeded; a log line alone would lose it.
import { and, desc, eq, inArray, notInArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companies, emailRoutes, issueComments, issues, outreachProspects } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { logActivity } from "../activity-log.js";
import { allocateIssueIdentifier } from "../issue-number.js";
import { visibleIssueCondition } from "../issue-visibility.js";
import { addressDomain, isSharedMailboxDomain } from "./inbound-classify.js";
import type { ParsedInboundMail } from "./inbound-mime.js";
import { normalizeEmail } from "./logic.js";
import { isProspectEmail } from "./prospects.js";
import { findOutreachSuppressed } from "./suppressions.js";

export const OPT_OUT_REVIEW_ORIGIN_KIND = "outreach_opt_out_review";

/**
 * `unsub@` is a public address, and a forged sender costs nothing. Past this
 * many open issues of unknown senders in one company, the next ones share one
 * issue as comments. A sender that matches a prospect always gets an issue.
 */
export const MAX_OPEN_UNKNOWN_SENDER_REVIEWS = 20;
/** Past this many comments an issue takes no more; the server log still has each request. */
const MAX_REVIEW_COMMENTS = 200;
const SHARED_FINGERPRINT = "shared";

const MAX_PROSPECTS_SHOWN = 5;
const MAX_CELL_CHARS = 200;
const PLAIN_ADDRESS_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+$/;

export type OptOutReviewReason = "unauthenticated" | "no_sender" | "sender_not_a_prospect";

const REASON_TEXT: Record<OptOutReviewReason, string> = {
  unauthenticated:
    "Lähettäjää ei voitu todentaa (DKIM-allekirjoitus puuttuu, ei kelpaa tai on eri verkkotunnuksesta), joten lähettäjä voi olla väärennetty. Osoitetta EI lisätty estolistalle.",
  no_sender: "Viestissä ei ole luettavaa lähettäjää. Mitään EI lisätty estolistalle.",
  sender_not_a_prospect:
    "Lähettäjä todennettiin ja lisättiin estolistalle, mutta osoite ei ole kenenkään prospektin osoite. Olemme luultavasti kirjoittaneet toiseen osoitteeseen, joka EI ole estolistalla.",
};

type ProspectMatch = { id: string; companyId: string; orgName: string; email: string | null };

/**
 * Prospects with the sender's address, on the sender's mail domain, or on a
 * parent of it (`matti@posti.yritys.fi` answers for `info@yritys.fi`). The
 * exact address comes first.
 */
async function findRelatedProspects(db: Db, email: string): Promise<ProspectMatch[]> {
  const domain = addressDomain(email);
  if (!domain) return [];
  const labels = domain.split(".").slice(-6);
  const domains = labels.slice(0, -1).map((_, i) => labels.slice(i).join("."));
  return db
    .select({
      id: outreachProspects.id,
      companyId: outreachProspects.companyId,
      orgName: outreachProspects.orgName,
      email: outreachProspects.email,
    })
    .from(outreachProspects)
    .where(
      isSharedMailboxDomain(domain) || domains.length === 0
        ? eq(outreachProspects.email, email)
        : inArray(sql`split_part(${outreachProspects.email}, '@', 2)`, domains),
    )
    .orderBy(desc(sql`${outreachProspects.email} = ${email}`), desc(outreachProspects.updatedAt));
}

/** The `unsub` route of our domain names the owner; without one, the company with the oldest route does. */
async function resolveFallbackCompany(db: Db, ownDomains: string[]): Promise<string | null> {
  if (ownDomains.length === 0) return null;
  const [route] = await db
    .select({ companyId: emailRoutes.companyId })
    .from(emailRoutes)
    .where(inArray(emailRoutes.domain, ownDomains))
    .orderBy(desc(sql`${emailRoutes.localPart} = 'unsub'`), emailRoutes.createdAt)
    .limit(1);
  return route?.companyId ?? null;
}

/** Sender-controlled text as a code span in a table cell: no markup, no link, no extra row. */
function cell(value: string): string {
  const plain = value
    .slice(0, MAX_CELL_CHARS)
    .replace(/[\s\p{C}]+/gu, " ")
    .replace(/`/g, "'")
    .replace(/\|/g, "¦")
    .trim();
  return `\`${plain || "-"}\``;
}

const senderRow = (parsed: ParsedInboundMail) => `| Lähettäjä | ${cell(parsed.from || "(puuttuu)")} |`;
const subjectRow = (parsed: ParsedInboundMail) => `| Aihe | ${cell(parsed.subject || "(ei aihetta)")} |`;

function describeRequest(reason: OptOutReviewReason, parsed: ParsedInboundMail, prospects: ProspectMatch[]): string {
  const shown = prospects.slice(0, MAX_PROSPECTS_SHOWN).map((p) => `${cell(p.email ?? "")} (${cell(p.orgName)})`);
  const more = prospects.length - shown.length;
  return [
    REASON_TEXT[reason],
    "",
    "| Kenttä | Arvo (lähettäjän kirjoittama, epäluotettava) |",
    "|---|---|",
    senderRow(parsed),
    subjectRow(parsed),
    `| Message-ID | ${cell(parsed.messageId ?? "(puuttuu)")} |`,
    `| Saapui | ${new Date().toISOString()} |`,
    "",
    shown.length > 0
      ? `Prospektit samalla osoitteella tai verkkotunnuksella: ${shown.join(", ")}${more > 0 ? `, +${more}` : ""}`
      : "Prospektia samalla osoitteella tai verkkotunnuksella ei löytynyt.",
  ].join("\n");
}

function buildDescription(details: string, hasProspects: boolean): string {
  const step = hasProspects
    ? "Lisää estolistalle ne yllä luetellut prospektien osoitteet, joita pyyntö koskee"
    : "Etsi prospekteista osoite, jota pyyntö voi koskea (nimi, aihe, yritys). Jos se löytyy, lisää se estolistalle";
  return [
    "# Opt-out-pyyntö, joka vaatii käsittelyn käsin",
    "",
    details,
    "",
    "## Mitä tehdä",
    "",
    `1. ${step}: \`POST /api/companies/{companyId}/outreach/suppressions\`, runko \`{"email": "...", "reason": "unsubscribe"}\`. Estolista on pysyvä.`,
    "2. Älä lisää osoitetta, joka ei ole prospektin. Jos mikään ei täsmää, viesti on luultavasti roskapostia.",
    "3. Sulje tiketti.",
    "",
    "Viestin runkoa ei tallenneta.",
  ].join("\n");
}

/**
 * What an open issue is about. It comes from our own prospect, never from the
 * sender's text alone, so that invented senders cannot open issues without end:
 * the prospect's address, or else the prospect's mail domain (the most specific
 * one). An authenticated request has its own issue and never sits behind a
 * forged one. Null for a sender that matches no prospect.
 */
function prospectFingerprint(email: string, reason: OptOutReviewReason, prospects: ProspectMatch[]): string | null {
  if (prospects.length === 0) return null;
  if (prospects.some((p) => p.email === email)) return `${reason}:${email}`;
  const domains = prospects.map((p) => addressDomain(p.email ?? ""));
  return `${reason}:@${domains.reduce((best, domain) => (domain.length > best.length ? domain : best))}`;
}

async function openInCompany(
  db: Db,
  companyId: string,
  input: { email: string; parsed: ParsedInboundMail; reason: OptOutReviewReason; prospects: ProspectMatch[] },
): Promise<string> {
  const { email, parsed, reason, prospects } = input;
  const known = prospects.length > 0;
  const fingerprint = prospectFingerprint(email, reason, prospects) ?? email;
  const details = describeRequest(reason, parsed, prospects);

  const result = await db.transaction(async (tx) => {
    // Serializes concurrent requests, so that one sender cannot open two issues.
    await tx.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId)).for("no key update");
    const open = await tx
      .select({
        id: issues.id,
        fingerprint: issues.originFingerprint,
        originId: issues.originId,
        description: issues.description,
      })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          eq(issues.originKind, OPT_OUT_REVIEW_ORIGIN_KIND),
          notInArray(issues.status, ["done", "cancelled"]),
          visibleIssueCondition(),
        ),
      );
    const same = email ? open.find((issue) => issue.fingerprint === fingerprint) : undefined;
    const unknownOpen = open.filter((issue) => issue.originId === null).length;
    const shared = !same && (!email || (!known && unknownOpen >= MAX_OPEN_UNKNOWN_SENDER_REVIEWS));
    const existing = same ?? (shared ? open.find((issue) => issue.fingerprint === SHARED_FINGERPRINT) : undefined);
    if (existing) {
      // Another sender or subject is a new fact for the human; a plain repeat is not.
      const comments = await tx
        .select({ body: issueComments.body })
        .from(issueComments)
        .where(eq(issueComments.issueId, existing.id));
      const facts = [REASON_TEXT[reason], senderRow(parsed), subjectRow(parsed)];
      const repeat =
        email !== "" &&
        [existing.description ?? "", ...comments.map((c) => c.body)].some((text) => facts.every((fact) => text.includes(fact)));
      if (!repeat && comments.length < MAX_REVIEW_COMMENTS) {
        await tx.insert(issueComments).values({ companyId, issueId: existing.id, body: details });
        await tx.update(issues).set({ updatedAt: new Date() }).where(eq(issues.id, existing.id));
      }
      return { issueId: existing.id, created: false };
    }

    const { issueNumber, identifier } = await allocateIssueIdentifier(tx, companyId);
    const sender = PLAIN_ADDRESS_RE.test(email) ? email.slice(0, MAX_CELL_CHARS) : "epäselvä lähettäjä";
    const [issue] = await tx
      .insert(issues)
      .values({
        companyId,
        issueNumber,
        identifier,
        title: shared
          ? "🛑 Opt-out käsin: tuntemattomia lähettäjiä, katso myös kommentit"
          : `🛑 Opt-out käsin: ${sender}`,
        description: buildDescription(details, known),
        status: "todo",
        priority: "high",
        originKind: OPT_OUT_REVIEW_ORIGIN_KIND,
        originId: prospects[0]?.id ?? null,
        originFingerprint: shared ? SHARED_FINGERPRINT : fingerprint,
      })
      .returning({ id: issues.id });
    return { issueId: issue.id, created: true };
  });

  if (result.created) {
    await logActivity(db, {
      companyId,
      actorType: "system",
      actorId: "outreach-inbound",
      action: "issue.created",
      entityType: "issue",
      entityId: result.issueId,
      details: { source: "outreach.opt_out_review", reason },
    });
  }
  return result.issueId;
}

/**
 * Opens a review issue in each company that has a matching prospect, or in the
 * fallback company. Never throws: the relay has no retry for a processing
 * error, so a failure here is logged as an error with the sender in it.
 * Returns the issues that hold the request.
 */
export async function openOptOutReview(
  db: Db,
  input: { parsed: ParsedInboundMail; reason: OptOutReviewReason; ownDomains: string[] },
): Promise<string[]> {
  const { parsed, reason, ownDomains } = input;
  const email = normalizeEmail(parsed.from);
  const issueIds: string[] = [];
  const logFailure = (err: unknown, companyId?: string) =>
    logger.error({ err, companyId, from: parsed.from, reason }, "outreach inbound: could not open the opt-out review issue");
  try {
    // Two cases with nothing left to do: the sender is a prospect and is on the
    // list already, or every prospect that the request can mean is.
    if (
      reason === "unauthenticated" &&
      (await findOutreachSuppressed(db, [email])).size > 0 &&
      (await isProspectEmail(db, email))
    ) {
      return issueIds;
    }
    const matches = await findRelatedProspects(db, email);
    const listed = await findOutreachSuppressed(db, matches.flatMap((p) => (p.email ? [p.email] : [])));
    const related = matches.filter((p) => !p.email || !listed.has(p.email));
    if (matches.length > 0 && related.length === 0) return issueIds;
    const companyIds = new Set(related.map((p) => p.companyId));
    if (companyIds.size === 0) {
      const fallback = await resolveFallbackCompany(db, ownDomains);
      if (fallback) companyIds.add(fallback);
      else {
        logger.error(
          { from: parsed.from, reason },
          "outreach inbound: opt-out request needs a human, but no company owns the outreach domain",
        );
      }
    }
    for (const companyId of companyIds) {
      const prospects = related.filter((p) => p.companyId === companyId);
      try {
        issueIds.push(await openInCompany(db, companyId, { email, parsed, reason, prospects }));
      } catch (err) {
        logFailure(err, companyId);
      }
    }
  } catch (err) {
    logFailure(err);
  }
  return issueIds;
}
