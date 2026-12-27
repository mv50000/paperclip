// RK9-272: an opt-out request to `unsub@` that the server could not apply by
// itself becomes an issue for a human. The mail was accepted with 250, so the
// sender believes that the request succeeded; a log line alone would lose it.
import { and, desc, eq, inArray, notInArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companies, emailRoutes, issueComments, issues, outreachProspects } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { logActivity } from "../activity-log.js";
import { tableCell } from "../email/inbound-router.js";
import { allocateIssueIdentifier } from "../issue-number.js";
import { visibleIssueCondition } from "../issue-visibility.js";
import { addressDomain, isSharedMailboxDomain } from "./inbound-classify.js";
import type { ParsedInboundMail } from "./inbound-mime.js";
import { normalizeEmail } from "./logic.js";
import { findOutreachSuppressed } from "./suppressions.js";

export const OPT_OUT_REVIEW_ORIGIN_KIND = "outreach_opt_out_review";

/**
 * `unsub@` is a public address, and a forged sender costs nothing. Past this
 * many open issues in one company, a request becomes a comment on the newest.
 */
export const MAX_OPEN_OPT_OUT_REVIEWS = 20;

const MAX_PROSPECTS_SHOWN = 5;
const MAX_CELL_CHARS = 200;

export type OptOutReviewReason = "unauthenticated" | "no_sender" | "sender_not_a_prospect";

const REASON_TEXT: Record<OptOutReviewReason, string> = {
  unauthenticated:
    "Lähettäjää ei voitu todentaa (DKIM-allekirjoitus puuttuu, ei kelpaa tai on eri verkkotunnuksesta). Osoitetta EI lisätty estolistalle.",
  no_sender: "Viestissä ei ole luettavaa lähettäjää. Mitään EI lisätty estolistalle.",
  sender_not_a_prospect:
    "Lähettäjä todennettiin ja lisättiin estolistalle, mutta osoite ei ole kenenkään prospektin osoite. Olemme luultavasti kirjoittaneet saman yrityksen toiseen osoitteeseen, joka EI ole estolistalla.",
};

type ProspectMatch = { id: string; companyId: string; orgName: string; email: string | null };

/** Prospects with the sender's address, or on the sender's own mail domain. The exact address comes first. */
async function findRelatedProspects(db: Db, email: string): Promise<ProspectMatch[]> {
  const domain = addressDomain(email);
  if (!domain) return [];
  return db
    .select({
      id: outreachProspects.id,
      companyId: outreachProspects.companyId,
      orgName: outreachProspects.orgName,
      email: outreachProspects.email,
    })
    .from(outreachProspects)
    .where(
      isSharedMailboxDomain(domain)
        ? eq(outreachProspects.email, email)
        : sql`split_part(${outreachProspects.email}, '@', 2) = ${domain}`,
    )
    .orderBy(desc(sql`${outreachProspects.email} = ${email}`), desc(outreachProspects.updatedAt))
    .limit(50);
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

const cell = (value: string) => tableCell(value.slice(0, MAX_CELL_CHARS));

function describeRequest(reason: OptOutReviewReason, parsed: ParsedInboundMail, prospects: ProspectMatch[]): string {
  const shown = prospects.slice(0, MAX_PROSPECTS_SHOWN).map((p) => `${cell(p.orgName)} (${cell(p.email ?? "-")})`);
  const more = prospects.length - shown.length;
  return [
    REASON_TEXT[reason],
    "",
    "| Kenttä | Arvo (lähettäjän kirjoittama, epäluotettava) |",
    "|---|---|",
    `| Lähettäjä | ${cell(parsed.from || "(puuttuu)")} |`,
    `| Aihe | ${cell(parsed.subject || "(ei aihetta)")} |`,
    `| Message-ID | ${cell(parsed.messageId ?? "(puuttuu)")} |`,
    `| Saapui | ${new Date().toISOString()} |`,
    "",
    shown.length > 0
      ? `Prospektit samalla osoitteella tai verkkotunnuksella: ${shown.join(", ")}${more > 0 ? `, +${more}` : ""}`
      : "Prospektia samalla osoitteella tai verkkotunnuksella ei löytynyt.",
  ].join("\n");
}

function buildDescription(details: string): string {
  return [
    "# Opt-out-pyyntö, joka vaatii käsittelyn käsin",
    "",
    details,
    "",
    "## Mitä tehdä",
    "",
    '1. Lisää prospektin osoite estolistalle: `POST /api/companies/{companyId}/outreach/suppressions`, runko `{"email": "...", "reason": "unsubscribe"}`. Epäselvässä tapauksessa lisää se: turha esto on pienempi haitta kuin viesti kieltäytyneelle.',
    "2. Jos prospektia ei ole, viesti on luultavasti roskapostia.",
    "3. Sulje tiketti.",
    "",
    "Viestin runkoa ei tallenneta.",
  ].join("\n");
}

/**
 * Opens the review issue, at most one open issue per sender. Never throws: the
 * relay has no retry for a processing error, so a failure here is logged as an
 * error with the sender in it. Returns the issue that holds the request.
 */
export async function openOptOutReview(
  db: Db,
  input: { parsed: ParsedInboundMail; reason: OptOutReviewReason; ownDomains: string[] },
): Promise<string | null> {
  const { parsed, reason, ownDomains } = input;
  const email = normalizeEmail(parsed.from);
  try {
    // Already on the list: the request changes nothing.
    if (reason === "unauthenticated" && (await findOutreachSuppressed(db, [email])).size > 0) return null;

    const related = await findRelatedProspects(db, email);
    const companyId = related[0]?.companyId ?? (await resolveFallbackCompany(db, ownDomains));
    if (!companyId) {
      logger.error({ from: parsed.from, reason }, "outreach inbound: opt-out request needs a human, but no company owns the outreach domain");
      return null;
    }
    const details = describeRequest(reason, parsed, related.filter((p) => p.companyId === companyId));
    const fingerprint = email || "no_sender";

    const result = await db.transaction(async (tx) => {
      // Serializes concurrent requests, so that one sender cannot open two issues.
      await tx.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId)).for("update");
      const open = await tx
        .select({ id: issues.id, fingerprint: issues.originFingerprint })
        .from(issues)
        .where(
          and(
            eq(issues.companyId, companyId),
            eq(issues.originKind, OPT_OUT_REVIEW_ORIGIN_KIND),
            notInArray(issues.status, ["done", "cancelled"]),
            visibleIssueCondition(),
          ),
        )
        .orderBy(desc(issues.createdAt));
      const same = open.find((issue) => issue.fingerprint === fingerprint);
      if (same && email) return { issueId: same.id, created: false };
      if (same || open.length >= MAX_OPEN_OPT_OUT_REVIEWS) {
        const issueId = (same ?? open[0]).id;
        await tx.insert(issueComments).values({ companyId, issueId, body: details });
        return { issueId, created: false };
      }
      const { issueNumber, identifier } = await allocateIssueIdentifier(tx, companyId);
      const [issue] = await tx
        .insert(issues)
        .values({
          companyId,
          issueNumber,
          identifier,
          title: `🛑 Opt-out käsin: ${cell(parsed.from || "tuntematon lähettäjä")}`,
          description: buildDescription(details),
          status: "todo",
          priority: "high",
          originKind: OPT_OUT_REVIEW_ORIGIN_KIND,
          originId: related[0]?.id ?? null,
          originFingerprint: fingerprint,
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
  } catch (err) {
    logger.error({ err, from: parsed.from, reason }, "outreach inbound: could not open the opt-out review issue");
    return null;
  }
}
