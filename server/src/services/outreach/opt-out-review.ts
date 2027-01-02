// RK9-272: an opt-out request to `unsub@` that the server could not apply by
// itself becomes an issue for a human. The mail was accepted with 250, so the
// sender believes that the request succeeded; a log line alone would lose it.
import { createHash } from "node:crypto";
import { and, desc, eq, inArray, notInArray, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companies, emailRoutes, issueComments, issues, outreachProspects, type outreachMessages } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { logActivity } from "../activity-log.js";
import { allocateIssueIdentifier } from "../issue-number.js";
import { visibleIssueCondition } from "../issue-visibility.js";
import { addressDomain, isSharedMailboxDomain } from "./inbound-classify.js";
import type { ParsedInboundMail } from "./inbound-mime.js";
import { normalizeEmail } from "./logic.js";
import { isProspectEmail } from "./prospects.js";
import { errorFields } from "./send-report.js";
import { findOutreachRefused } from "./suppressions.js";

export const OPT_OUT_REVIEW_ORIGIN_KIND = "outreach_opt_out_review";

/**
 * `unsub@` is a public address, and a forged sender costs nothing. Past this
 * many open issues of unknown senders in one company, the next ones share one
 * issue as comments. A sender that matches a prospect always gets an issue.
 */
export const MAX_OPEN_UNKNOWN_SENDER_REVIEWS = 20;
/** Past this many comments an issue takes no more; the server log has each request after that. */
const MAX_REVIEW_COMMENTS = 200;
const SHARED_FINGERPRINT = "shared";

const MAX_PROSPECTS_SHOWN = 5;
const MAX_CELL_CHARS = 200;
const PLAIN_ADDRESS_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+$/;

export type OptOutReviewReason = "unauthenticated" | "no_sender" | "sender_not_a_prospect" | "sender_not_in_thread";

const REASON_TEXT: Record<OptOutReviewReason, string> = {
  unauthenticated:
    "Lähettäjää ei voitu todentaa (DKIM-allekirjoitus puuttuu, ei kelpaa tai on eri verkkotunnuksesta), joten lähettäjä voi olla väärennetty. Osoitetta EI lisätty estolistalle.",
  no_sender: "Viestissä ei ole luettavaa lähettäjää. Mitään EI lisätty estolistalle.",
  sender_not_a_prospect:
    "Lähettäjä todennettiin ja lisättiin estolistalle, mutta osoite ei ole kenenkään prospektin osoite. Olemme luultavasti kirjoittaneet toiseen osoitteeseen, joka EI ole estolistalla.",
  sender_not_in_thread:
    "Pyyntö kuuluu viestiketjuumme, mutta lähettäjän osoite EI ole estolistalla. Se ei ole osoite, johon kirjoitimme, eikä prospektin nykyinen osoite. Lähettäjä voi olla väärennetty, joten osoitetta ei lisätty automaattisesti. (Sama tiketti syntyy, jos opt-outin kirjaus epäonnistui. Tarkista siksi, että prospektin tila on `unsubscribed`, ellei prospektia ole poistettu.)",
};

type ProspectMatch = {
  id: string;
  companyId: string;
  orgName: string;
  email: string | null;
  /** The address is on the suppression list with a refusal. A hard bounce does not count. */
  listed: boolean;
};

/**
 * Prospects with the sender's address, on the sender's mail domain, on a parent
 * of it (`matti@posti.yritys.fi` answers for `info@yritys.fi`) or on a subdomain
 * of it. The exact address comes first, then the one that changed last.
 */
async function findRelatedProspects(db: Db, email: string): Promise<ProspectMatch[]> {
  const domain = addressDomain(email);
  if (!domain) return [];
  const labels = domain.split(".").slice(-6);
  const domains = labels.slice(0, -1).map((_, i) => labels.slice(i).join("."));
  const prospectDomain = sql`split_part(${outreachProspects.email}, '@', 2)`;
  // Not LIKE: the sender can write its wildcards in the domain.
  const subdomainSuffix = `.${domain}`;
  const rows = await db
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
        : or(
            inArray(prospectDomain, domains),
            sql`right(${prospectDomain}, length(${subdomainSuffix}::text)) = ${subdomainSuffix}`,
          ),
    )
    .orderBy(desc(sql`${outreachProspects.email} = ${email}`), desc(outreachProspects.updatedAt));
  const listed = await findOutreachRefused(db, rows.flatMap((p) => (p.email ? [p.email] : [])));
  return rows.map((p) => ({ ...p, listed: p.email !== null && listed.has(p.email) }));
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

const prospectItem = (p: ProspectMatch) =>
  `${cell(p.email ?? "")} (${cell(p.orgName)}${p.listed ? ", jo estolistalla" : ""})`;

/**
 * Identifies the whole set of prospects in the issue text, so that the repeat
 * check also sees a change among those that the text does not name.
 */
function prospectSetLine(prospects: ProspectMatch[]): string {
  const set = prospects.map((p) => `${p.id} ${p.email} ${p.listed}`).sort();
  const hash = createHash("sha256").update(set.join("\n")).digest("hex").slice(0, 16);
  return `Prospektiluettelon tunniste: \`${hash}\` (${prospects.length} kpl)`;
}

/** `earlier`: the texts that the issue has already. Prospects that they do not name come first. */
function describeRequest(
  reason: OptOutReviewReason,
  parsed: ParsedInboundMail,
  prospects: ProspectMatch[],
  earlier: string[] = [],
): string {
  const items = prospects.map(prospectItem);
  const isNamed = (item: string) => earlier.some((text) => text.includes(item));
  const shown = [...items.filter((item) => !isNamed(item)), ...items.filter(isNamed)].slice(0, MAX_PROSPECTS_SHOWN);
  const more = items.length - shown.length;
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
    ...(shown.length > 0
      ? [
          `Prospektit samalla osoitteella tai verkkotunnuksella: ${shown.join(", ")}${more > 0 ? `, +${more}` : ""}`,
          "",
          prospectSetLine(prospects),
        ]
      : ["Prospektia samalla osoitteella tai verkkotunnuksella ei löytynyt."]),
  ].join("\n");
}

function buildDescription(reason: OptOutReviewReason, details: string, hasOpenProspects: boolean): string {
  const fromThread = reason === "sender_not_in_thread";
  const step = fromThread
    ? "Lisää lähettäjän osoite estolistalle, jos pyyntö voi olla aito (esimerkiksi sama yritys tai tuttu nimi)"
    : hasOpenProspects
      ? "Lisää estolistalle ne tässä ja kommenteissa luetellut prospektien osoitteet, joita pyyntö koskee"
      : "Etsi prospekteista osoite, jota pyyntö voi koskea (nimi, aihe, yritys). Jos se löytyy, lisää se estolistalle";
  return [
    "# Opt-out-pyyntö, joka vaatii käsittelyn käsin",
    "",
    details,
    "",
    "## Mitä tehdä",
    "",
    "1. Lue myös kommentit. Tiketti kokoaa useita pyyntöjä, ja aito pyyntö voi olla kommentissa, vaikka ensimmäinen pyyntö olisi väärennetty.",
    `2. ${step}: \`POST /api/companies/{companyId}/outreach/suppressions\`, runko \`{"email": "...", "reason": "unsubscribe"}\`. Estolista on pysyvä.`,
    fromThread
      ? "3. Jos osaat sanoa, että lähettäjä on väärennetty, älä lisää osoitetta."
      : "3. Älä lisää osoitetta, joka ei ole prospektin. Jos mikään ei täsmää, viesti on luultavasti roskapostia.",
    "4. Sulje tiketti.",
    "",
    "Viestin runkoa ei tallenneta.",
  ].join("\n");
}

/**
 * What an open issue is about. It comes from our own prospect, never from the
 * sender's text alone, so that invented senders cannot open issues without end:
 * the prospect's address, or else the prospect's mail domain that covers the
 * sender (the most specific one), or else, when every prospect is on a subdomain
 * of the sender's domain, that domain. An authenticated request has its own issue and never sits behind a
 * forged one. Null for a sender that matches no prospect.
 */
function prospectFingerprint(email: string, reason: OptOutReviewReason, prospects: ProspectMatch[]): string | null {
  if (prospects.length === 0) return null;
  if (prospects.some((p) => p.email === email)) return `${reason}:${email}`;
  const senderDomain = addressDomain(email);
  const covering = prospects
    .map((p) => addressDomain(p.email ?? ""))
    .filter((domain) => senderDomain === domain || senderDomain.endsWith(`.${domain}`));
  const key = covering.reduce((best, domain) => (domain.length > best.length ? domain : best), "");
  return `${reason}:@${key || senderDomain}`;
}

async function openInCompany(
  db: Db,
  companyId: string,
  input: {
    email: string;
    parsed: ParsedInboundMail;
    reason: OptOutReviewReason;
    prospects: ProspectMatch[];
    fingerprint?: string;
  },
): Promise<string> {
  const { email, parsed, reason, prospects } = input;
  const known = prospects.length > 0;
  const fingerprint = input.fingerprint ?? prospectFingerprint(email, reason, prospects) ?? email;

  const stillOpen = and(
    eq(issues.companyId, companyId),
    eq(issues.originKind, OPT_OUT_REVIEW_ORIGIN_KIND),
    notInArray(issues.status, ["done", "cancelled"]),
    visibleIssueCondition(),
  );

  const result = await db.transaction(async (tx) => {
    // Serializes concurrent requests, so that one sender cannot open two issues.
    await tx.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId)).for("no key update");
    const open = await tx
      .select({
        id: issues.id,
        fingerprint: issues.originFingerprint,
        originId: issues.originId,
      })
      .from(issues)
      .where(stillOpen);
    const same = email ? open.find((issue) => issue.fingerprint === fingerprint) : undefined;
    const unknownOpen = open.filter((issue) => issue.originId === null).length;
    const shared = !same && (!email || (!known && unknownOpen >= MAX_OPEN_UNKNOWN_SENDER_REVIEWS));
    const candidate = same ?? (shared ? open.find((issue) => issue.fingerprint === SHARED_FINGERPRINT) : undefined);
    // A human may be closing the issue right now. The lock waits for that and
    // checks the status again, so that no request ends up on a closed issue.
    const [existing] = candidate
      ? await tx
          .select({ id: issues.id, description: issues.description })
          .from(issues)
          .where(and(eq(issues.id, candidate.id), stillOpen))
          .for("no key update")
      : [];
    if (existing) {
      // Another sender, subject or set of prospects is a new fact for the human; a plain repeat is not.
      const comments = await tx
        .select({ body: issueComments.body })
        .from(issueComments)
        .where(eq(issueComments.issueId, existing.id));
      const facts = [REASON_TEXT[reason], senderRow(parsed), subjectRow(parsed), ...(known ? [prospectSetLine(prospects)] : [])];
      const texts = [existing.description ?? "", ...comments.map((c) => c.body)];
      const repeat =
        email !== "" &&
        texts.some((text) => {
          const lines = new Set(text.split("\n"));
          return facts.every((fact) => lines.has(fact));
        });
      if (!repeat && comments.length >= MAX_REVIEW_COMMENTS) {
        logger.warn(
          { companyId, issueId: existing.id, from: parsed.from, subject: parsed.subject.slice(0, MAX_CELL_CHARS), reason },
          "outreach inbound: opt-out request is only in this log, its review issue has the maximum number of comments",
        );
      } else if (!repeat) {
        const body = describeRequest(reason, parsed, prospects, texts);
        await tx.insert(issueComments).values({ companyId, issueId: existing.id, body });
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
        description: buildDescription(reason, describeRequest(reason, parsed, prospects), prospects.some((p) => !p.listed)),
        status: "todo",
        priority: "high",
        originKind: OPT_OUT_REVIEW_ORIGIN_KIND,
        originId: prospects[0]?.id ?? null,
        originFingerprint: shared ? SHARED_FINGERPRINT : fingerprint,
      })
      .returning({ id: issues.id });
    return { issueId: issue.id, created: true };
  });

  if (result.created) await logReviewCreated(db, companyId, result.issueId, reason);
  return result.issueId;
}

async function logReviewCreated(
  db: Db,
  companyId: string,
  issueId: string,
  reason: OptOutReviewReason | "address_not_proven",
): Promise<void> {
  try {
    await logActivity(db, {
      companyId,
      actorType: "system",
      actorId: "outreach-inbound",
      action: "issue.created",
      entityType: "issue",
      entityId: issueId,
      details: { source: "outreach.opt_out_review", reason },
    });
  } catch (err) {
    // The issue is committed: the caller must not report the request as lost.
    logger.error(
      { err, companyId, issueId, reason },
      "outreach inbound: the opt-out review issue is open, but its activity log entry failed",
    );
  }
}

/** A message, or what is left of it after the delete of its prospect (RK9-1450). */
type RefusedMessage = Pick<typeof outreachMessages.$inferSelect, "id" | "messageId" | "sentAt"> & {
  companyId: string | null;
  prospectId?: string;
};

interface AddressReview {
  message: RefusedMessage;
  /** What went on the suppression list instead. */
  listed: string[];
  /** Null when every write succeeded. Otherwise the addresses that are possibly not on the list, if we know them. */
  failed: string[] | null;
  sender?: string;
}

function describeAddressReview({ message, listed, failed, sender }: AddressReview, orgName: string | null): string {
  const rfc822Id = message.messageId ?? "(puuttuu)";
  const addresses = listed.map(cell).join(", ");
  const missing = failed?.map(cell).join(", ");
  const failedLine =
    "- ⚠️ Osa kiellon kirjauksista epäonnistui, ja virhe on palvelimen lokissa. " +
    (missing ? `Lisää nämä osoitteet estolistalle käsin: ${missing}.` : "Tarkista, että prospektin osoitteet ovat estolistalla.") +
    (orgName === null ? "" : " Tarkista myös, että prospektin tila on `unsubscribed`.");
  const nothingListed = failed && !addresses;
  const listedLine = nothingListed
    ? "- Ei ole varmaa, että kielto lisäsi estolistalle mitään."
    : orgName === null
      ? addresses
        ? `- Kielto lisäsi estolistalle prospektin tiedossa olleet osoitteet: ${addresses}`
        : "- Kielto EI lisännyt estolistalle mitään. Prospektilla ei ollut muita osoitteita, tai ne olivat listalla jo."
      : addresses
        ? `- Estolistalla on nyt prospektin nykyinen osoite: ${addresses}`
        : "- Prospektilla ei ole nyt osoitetta, joten estolistalle EI lisätty mitään.";
  return [
    "# Opt-out-pyyntö, jonka osoite pitää tarkistaa",
    "",
    "Vastaanottaja kielsi viestit, mutta mikään ei todista, mihin osoitteeseen viesti lähti. Joku on ehkä muokannut prospektin osoitetta lähetyksen jälkeen. Prospekti ei saa enää viestejä, mutta vanha osoite voi puuttua estolistalta.",
    "",
    orgName === null ? "- Prospekti: poistettu ennen kieltoa" : `- Prospekti: ${cell(orgName)}`,
    listedLine,
    ...(failed ? [failedLine] : []),
    ...(sender ? [`- Kieltoviestin lähettäjä (lähettäjän kirjoittama, epäluotettava): ${cell(sender)}`] : []),
    `- Viesti: ${cell(message.id)}`,
    `- Message-ID: ${cell(rfc822Id)}`,
    `- Lähetetty: ${message.sentAt?.toISOString() ?? "(ei tiedossa)"}`,
    "",
    "## Mitä tehdä",
    "",
    "1. Hae Message-ID rk9-prodin postilokista: `sudo journalctl -u 'postfix*' | grep -F '<Message-ID>'`. Rivillä on jonotunnus.",
    "2. Hae jonotunnuksella rivi, jossa on `to=<osoite>`. Viesti lähti siihen osoitteeseen.",
    '3. Jos osoite on eri kuin yllä, lisää se estolistalle: `POST /api/companies/{companyId}/outreach/suppressions`, runko `{"email": "...", "reason": "unsubscribe"}`. Estolista on pysyvä.',
    "4. Jos loki ei ulotu lähetyspäivään, hae prospektin vanha osoite tietokannan varmuuskopiosta.",
    "5. Sulje tiketti.",
  ].join("\n");
}

/**
 * RK9-1444: an opt-out whose message we know, but not the address that it went to.
 * One issue per message, also after a human has closed it: a link can be opened many
 * times. Never throws, because the other writes of the opt-out are done already. Returns
 * null when the issue could not be opened.
 */
export async function openOptOutAddressReview(db: Db, input: AddressReview): Promise<string | null> {
  const { message } = input;
  const { companyId, prospectId } = message;
  const notOpened = "outreach opt-out: nothing proves the address of the mail, and the review issue could not be opened";
  if (!companyId) {
    logger.error({ messageId: message.id }, `${notOpened}, because the company is deleted`);
    return null;
  }
  try {
    const result = await db.transaction(async (tx) => {
      // As in `openInCompany`: two clicks at the same time cannot open two issues.
      await tx.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId)).for("no key update");
      const [existing] = await tx
        .select({ id: issues.id })
        .from(issues)
        .where(
          and(
            eq(issues.companyId, companyId),
            eq(issues.originKind, OPT_OUT_REVIEW_ORIGIN_KIND),
            eq(issues.originId, message.id),
            visibleIssueCondition(),
          ),
        )
        .limit(1);
      if (existing) return { issueId: existing.id, created: false };
      const [prospect] = prospectId
        ? await tx
            .select({ orgName: outreachProspects.orgName })
            .from(outreachProspects)
            .where(eq(outreachProspects.id, prospectId))
        : [];
      const { issueNumber, identifier } = await allocateIssueIdentifier(tx, companyId);
      const [issue] = await tx
        .insert(issues)
        .values({
          companyId,
          issueNumber,
          identifier,
          title: "🛑 Opt-out käsin: tarkista, mihin osoitteeseen viesti lähti",
          description: describeAddressReview(input, prospect?.orgName ?? null),
          status: "todo",
          priority: "high",
          originKind: OPT_OUT_REVIEW_ORIGIN_KIND,
          originId: message.id,
          originFingerprint: `message:${message.id}`,
        })
        .returning({ id: issues.id });
      return { issueId: issue.id, created: true };
    });
    if (result.created) await logReviewCreated(db, companyId, result.issueId, "address_not_proven");
    return result.issueId;
  } catch (err) {
    // The message of a failed query repeats the text of the issue, with its addresses.
    logger.error({ ...errorFields(err), companyId, messageId: message.id }, notOpened);
    return null;
  }
}

/**
 * RK9-1444: an opt-out mail in one of our threads, after `recordOptOut`. When its sender is
 * none of the addresses that are now on the list, the person who refused can still get
 * mail, for example from another company. Anybody can write the sender, so a human decides.
 * One open issue per prospect; another sender becomes a comment. Never throws.
 *
 * RK9-1450: after a delete, `prospectId` is the id of the key. No prospect has it, so the
 * issue names none, and there is one open issue per mail.
 */
export async function reviewThreadSender(
  db: Db,
  parsed: ParsedInboundMail,
  thread: { companyId: string | null; prospectId: string },
): Promise<void> {
  const { companyId, prospectId } = thread;
  const email = normalizeEmail(parsed.from);
  if (!email) return;
  const reason = "sender_not_in_thread";
  try {
    if (!companyId) throw new Error("the company of the message is deleted");
    const [prospect] = await db
      .select({ orgName: outreachProspects.orgName, email: outreachProspects.email })
      .from(outreachProspects)
      .where(eq(outreachProspects.id, prospectId));
    const present = prospect?.email ? normalizeEmail(prospect.email) : null;
    const refused = await findOutreachRefused(db, present ? [email, present] : [email]);
    if (refused.has(email)) return;
    const prospects = prospect
      ? [{ id: prospectId, companyId, ...prospect, listed: present !== null && refused.has(present) }]
      : [];
    await openInCompany(db, companyId, { email, parsed, reason, prospects, fingerprint: `${reason}:${prospectId}` });
  } catch (err) {
    logger.error(
      { err, companyId, prospectId, from: parsed.from, reason },
      "outreach inbound: could not open the opt-out review issue",
    );
  }
}

/**
 * Opens a review issue in each company that has a matching prospect, or in the
 * fallback company. Never throws: the relay has no retry for a processing
 * error, so a failure here is logged as an error with the sender in it.
 * Returns the issues of the request. `senderJustListed`: this same mail put the
 * sender's refusal on the list, so that entry does not settle the request.
 */
export async function openOptOutReview(
  db: Db,
  input: { parsed: ParsedInboundMail; reason: OptOutReviewReason; ownDomains: string[]; senderJustListed?: boolean },
): Promise<string[]> {
  const { parsed, reason, ownDomains } = input;
  const email = normalizeEmail(parsed.from);
  const issueIds: string[] = [];
  const logFailure = (err: unknown, companyId?: string) =>
    logger.error({ err, companyId, from: parsed.from, reason }, "outreach inbound: could not open the opt-out review issue");
  try {
    const logSkip = (why: string) =>
      logger.info({ from: parsed.from, reason, why }, "outreach inbound: opt-out request needs no review issue");
    const senderListed = !input.senderJustListed && (await findOutreachRefused(db, [email])).size > 0;
    if (reason === "unauthenticated" && senderListed && (await isProspectEmail(db, email))) {
      logSkip("the sender is a prospect and is on the suppression list");
      return issueIds;
    }
    const matches = await findRelatedProspects(db, email);
    const notListed = matches.filter((p) => !p.listed);
    // Every prospect that we found is on the list. That settles the request only
    // when the sender was on it before this mail. Otherwise the request can mean an address
    // that the lookup does not find, so a human gets the listed ones to start from.
    if (matches.length > 0 && notListed.length === 0 && senderListed) {
      logSkip("the sender and every related prospect are on the suppression list");
      return issueIds;
    }
    const related = notListed.length > 0 ? notListed : matches;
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
