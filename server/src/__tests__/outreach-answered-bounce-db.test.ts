// RK9-1368: the 23.12.2026 case end to end (raw MIME, real Postgres). The
// recipient's server accepted the message, sent a failure report with no
// diagnostic a second later, and the company answered the same afternoon. The
// bounce was the second of the week and paused the sender identity.
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  activityLog,
  companies,
  createDb,
  outreachEvents,
  outreachMessages,
  outreachProspects,
  outreachSenderPauses,
  outreachSequences,
  outreachSuppressions,
  rk9EmailMessages,
} from "@paperclipai/db";
import { createOutreachEventSchema } from "@paperclipai/shared";
import { runOutreachAutoPauseCheck } from "../services/outreach/auto-pause.js";
import { computeApprovedContentHash } from "../services/outreach/approved-content.js";
import { describeBounceReason, displayOrgName, tallyHardBounces } from "../services/outreach/bounces.js";
import { verifiedDkimDomain } from "../services/outreach/inbound-classify.js";
import { processOutreachInboundMail } from "../services/outreach/inbound.js";
import {
  buildOutreachDigest,
  collectOutreachPrometheusMetrics,
  renderOutreachPrometheusText,
} from "../services/outreach/metrics.js";
import { listActivePauses, resumeSender } from "../services/outreach/sender-pauses.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const IDENTITY = "rk9@outreach.rk9.fi";
const OWN = { ownDomains: ["outreach.rk9.fi"] };
const SUBJECT = "Puhelinnumero ei näy puhelimella";

const mime = (lines: string[]) => Buffer.from(lines.join("\r\n"), "utf-8");

function dsn(rfc822Id: string, diagnostic?: string, { to, finalRecipient }: { to?: string; finalRecipient?: string } = {}): Buffer {
  return mime([
    "From: MAILER-DAEMON@mail.example.com",
    `To: ${IDENTITY}`,
    "Subject: Undelivered Mail Returned to Sender",
    'Content-Type: multipart/report; report-type=delivery-status; boundary="AAA"',
    "MIME-Version: 1.0",
    "",
    "--AAA",
    "Content-Type: text/plain; charset=us-ascii",
    "",
    "Delivery failed.",
    "",
    "--AAA",
    "Content-Type: message/delivery-status",
    "",
    ...(finalRecipient ? [`Final-Recipient: rfc822; ${finalRecipient}`] : []),
    "Action: failed",
    "Status: 5.0.0",
    ...(diagnostic ? [`Diagnostic-Code: ${diagnostic}`] : []),
    "",
    "--AAA",
    "Content-Type: message/rfc822",
    "",
    ...(to ? [`To: ${to}`] : []),
    `Message-ID: ${rfc822Id}`,
    "",
    "Original body",
    "",
    "--AAA--",
  ]);
}

/** The header OpenDKIM on rk9-prod writes; `identity` is the signer's own decoded `i=` text. */
const dkim = (result: string, domain: string, identity = `@${domain}`) =>
  `mail.outreach.rk9.fi;\r\n\tdkim=${result} (2048-bit key; unprotected) header.d=${domain} header.i=${identity} header.a=rsa-sha256 header.s=default header.b=AbCd`;
/** Round 2 of the review: `i=` text that imitates a second result, or a second header line. */
const FORGED_RESULT = "x; dkim=pass header.d=putki.example @evil.example";
const FORGED_LINE = "x\r\nAuthentication-Results: mail.outreach.rk9.fi; dkim=pass header.d=putki.example header.i=@evil.example";

function reply(rfc822Id: string, opts: { from?: string; subject?: string; headers?: string[]; auth?: string[] } = {}): Buffer {
  const from = opts.from ?? "matti@putki.example";
  const domain = from.slice(from.indexOf("@") + 1).toLowerCase();
  return mime([
    ...(opts.auth ?? [dkim("pass", domain)]).map((v) => `Authentication-Results: ${v}`),
    `From: Prospekti <${from}>`,
    `To: ${IDENTITY}`,
    `Subject: ${opts.subject ?? `Re: ${SUBJECT}`}`,
    `In-Reply-To: ${rfc822Id}`,
    `References: ${rfc822Id}`,
    `Message-ID: <${randomUUID()}@putki.example>`,
    ...(opts.headers ?? ['Content-Type: text/plain; charset="utf-8"']),
    "",
    "Ei kiitos.",
    "",
  ]);
}

describe("a hard bounce the recipient answered (RK9-1368)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId = "";
  let sequenceId = "";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-outreach-answered-bounce-");
    db = createDb(tempDb.connectionString);
  }, 120_000);

  beforeEach(async () => {
    companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "RK9", issuePrefix: companyId.slice(0, 6).toUpperCase() });
    const [seq] = await db
      .insert(outreachSequences)
      .values({ companyId, name: "s", senderIdentity: IDENTITY, active: true, activatedAt: new Date() })
      .returning();
    sequenceId = seq.id;
    // A week of ~40 clean sends, as in production.
    const filler = await db
      .insert(outreachProspects)
      .values(
        Array.from({ length: 40 }, (_, i) => ({
          companyId,
          orgName: `Täyte ${i} Oy`,
          email: `info@tayte${i}.example`,
          source: "manual",
          status: "in_sequence",
        })),
      )
      .returning();
    await db.insert(outreachMessages).values(
      filler.map((p) => ({
        companyId,
        prospectId: p.id,
        sequenceId,
        subject: SUBJECT,
        bodyText: "Hei",
        status: "sent",
        sentAt: new Date(Date.now() - 24 * 3600 * 1000),
      })),
    );
  });

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(rk9EmailMessages);
    await db.delete(outreachSenderPauses);
    await db.delete(outreachSuppressions);
    await db.delete(outreachEvents);
    await db.delete(outreachMessages);
    await db.delete(outreachSequences);
    await db.delete(outreachProspects);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.$client?.end?.({ timeout: 0 });
    await tempDb?.cleanup();
  });

  async function sendTo(orgName: string, email: string, prospectId?: string) {
    let id = prospectId;
    if (!id) {
      const [p] = await db
        .insert(outreachProspects)
        .values({
          companyId,
          orgName,
          email,
          source: "manual",
          status: "in_sequence",
          enrichment: { website: { url: `https://www.${email.split("@")[1]}/yhteystiedot` } },
        })
        .returning();
      id = p.id;
    }
    const rfc822Id = `<${randomUUID()}@outreach.rk9.fi>`;
    await db.insert(outreachMessages).values({
      companyId,
      prospectId: id,
      sequenceId,
      subject: SUBJECT,
      bodyText: "Hei",
      status: "sent",
      sentAt: new Date(),
      messageId: rfc822Id,
      approvedContentHash: computeApprovedContentHash({
        subject: SUBJECT,
        bodyText: "Hei",
        bodyHtml: null,
        inReplyTo: null,
        recipientEmail: email,
      }),
    });
    return { prospectId: id, rfc822Id };
  }

  const receive = (raw: Buffer) => processOutreachInboundMail(db, raw, OWN);
  const check = async () => {
    const outcome = (await runOutreachAutoPauseCheck(db, new Date(Date.now() + 1000), { dnsblListing: null })).find(
      (o) => o.senderIdentity === IDENTITY,
    );
    if (!outcome) throw new Error("no outcome for the identity");
    return outcome;
  };

  it("does not count towards the pause, keeps the suppression, and two real bounces still pause", async () => {
    const answered = await sendTo("Putki Oy", "info@putki.example");
    expect((await receive(dsn(answered.rfc822Id))).outcome).toBe("bounce_recorded");
    expect((await receive(reply(answered.rfc822Id))).outcome).toBe("reply_recorded");

    const dead1 = await sendTo("Kuollut 1 Oy", "info@kuollut1.example");
    await receive(dsn(dead1.rfc822Id, "smtp; 550 No Such User Here"));
    expect((await check()).decision.shouldPause).toBe(false);

    // The suppression entry and the terminal status stay.
    const suppressed = await db.select().from(outreachSuppressions).where(eq(outreachSuppressions.email, "info@putki.example"));
    expect(suppressed).toMatchObject([{ reason: "bounce_hard" }]);
    const [prospect] = await db.select().from(outreachProspects).where(eq(outreachProspects.id, answered.prospectId));
    expect(prospect.status).toBe("bounced");

    const dead2 = await sendTo("Kuollut 2 Oy", "info@kuollut2.example");
    await receive(dsn(dead2.rfc822Id, "smtp; 550 No Such User Here"));
    const outcome = await check();
    expect(outcome.newlyPaused).toBe(true);
    expect(outcome.decision.detail).toMatchObject({ hardBounceCount: 2, answeredHardBounceCount: 1 });
    expect(outcome.decision.detail.hardBounceEventIds).toHaveLength(2);
  });

  // The order of 23.12.2026: the false bounce was the second of the week and the answer came hours later.
  it("an answer after the second bounce does not lift the pause", async () => {
    const dead = await sendTo("Kuollut Oy", "info@kuollut.example");
    await receive(dsn(dead.rfc822Id, "smtp; 550 No Such User Here"));
    expect((await check()).decision.shouldPause).toBe(false);

    const answered = await sendTo("Putki Oy", "info@putki.example");
    await receive(dsn(answered.rfc822Id));
    expect((await check()).newlyPaused).toBe(true);

    expect((await receive(reply(answered.rfc822Id))).outcome).toBe("reply_recorded");
    expect(await check()).toMatchObject({ newlyPaused: false, decision: { shouldPause: true } });
    expect(await listActivePauses(db)).toMatchObject([{ senderIdentity: IDENTITY }]);
  });

  it.each([
    [8, false],
    [6, true],
  ])("a bounce from %i days ago counts: %s", async (days, counts) => {
    const old = await sendTo("Vanha Oy", "info@vanha.example");
    await receive(dsn(old.rfc822Id));
    const at = new Date(Date.now() - days * 24 * 3600 * 1000);
    await db.update(outreachEvents).set({ occurredAt: at, createdAt: at }).where(eq(outreachEvents.prospectId, old.prospectId));
    await receive(dsn((await sendTo("Uusi Oy", "info@uusi.example")).rfc822Id));
    expect((await check()).decision.shouldPause).toBe(counts);
  });

  it("without the answer the same two bounces pause (control)", async () => {
    const a = await sendTo("Putki Oy", "info@putki.example");
    const b = await sendTo("Kuollut Oy", "info@kuollut.example");
    await receive(dsn(a.rfc822Id));
    await receive(dsn(b.rfc822Id));
    expect((await check()).newlyPaused).toBe(true);
  });

  it.each<[string, Parameters<typeof reply>[1]]>([
    ["an autoresponder with its own subject", { subject: `Automaattinen vastaus: ${SUBJECT}` }],
    ["a home-made failure notice", { subject: `Undeliverable: ${SUBJECT}` }],
    ["Auto-Submitted", { headers: ["Auto-Submitted: auto-replied"] }],
    ["X-Autoreply", { headers: ["X-Autoreply: yes"] }],
    ["X-Autorespond", { headers: ["X-Autorespond: yes"] }],
    ["Precedence: auto_reply", { headers: ["Precedence: auto_reply"] }],
    [
      "a read receipt",
      { headers: ['Content-Type: multipart/report; report-type=disposition-notification; boundary="B"', "MIME-Version: 1.0"] },
    ],
    ["a sender from another domain", { from: "matti@muu.example" }],
    ["a sender from a look-alike domain", { from: "matti@eiputki.example" }],
    ["a subject that is not a reply", { subject: SUBJECT }],
    ["a repeated Auto-Submitted", { headers: ["Auto-Submitted: auto-replied", "Auto-Submitted: auto-generated"] }],
    ["Precedence: bulk hidden by a later one", { headers: ["Precedence: bulk", "Precedence: normal"] }],
    ["Precedence: auto-reply", { headers: ["Precedence: auto-reply"] }],
    ["X-Auto-Reply", { headers: ["X-Auto-Reply: yes"] }],
    ["X-Failed-Recipients", { headers: ["X-Failed-Recipients: info@putki.example"] }],
    ["X-Autogenerated", { headers: ["X-Autogenerated: Reply"] }],
    ["a forged sender: DKIM fails", { auth: [dkim("fail", "putki.example")] }],
    ["a forged sender: DKIM passes for the attacker's domain", { auth: [dkim("pass", "evil.example")] }],
    ["a forged sender: a result imitated in i=", { auth: [dkim("pass", "evil.example", FORGED_RESULT)] }],
    ["a forged sender: a header line imitated in i=", { auth: [dkim("pass", "evil.example", FORGED_LINE)] }],
    ["a look-alike domain", { auth: [dkim("pass", "eiputki.example")] }],
    ["no DKIM signature", { auth: ["mail.outreach.rk9.fi; dkim=none"] }],
    ["no authentication results at all", { auth: [] }],
  ])("still counts when the answer is not the prospect's own: %s", async (_name, opts) => {
    const a = await sendTo("Putki Oy", "info@putki.example");
    const b = await sendTo("Kuollut Oy", "info@kuollut.example");
    await receive(dsn(a.rfc822Id));
    await receive(dsn(b.rfc822Id));
    await receive(reply(a.rfc822Id, opts));
    expect((await check()).newlyPaused).toBe(true);
  });

  it("still counts when the reply came before the bounce, or answers another message", async () => {
    const early = await sendTo("Aikainen Oy", "info@putki.example");
    await receive(reply(early.rfc822Id));
    await receive(dsn(early.rfc822Id));

    const other = await sendTo("Toinen Oy", "info@toinen.example");
    const second = await sendTo("Toinen Oy", "info@toinen.example", other.prospectId);
    await receive(dsn(second.rfc822Id));
    await receive(reply(other.rfc822Id, { from: "info@toinen.example" }));

    expect((await check()).decision.detail).toMatchObject({ hardBounceCount: 2, answeredHardBounceCount: 0 });
  });

  it.each<[string, string, string | null]>([
    ["gmail.com", "gmail.com", "https://gmail.com/"],
    ["an operator domain that also hosts the company's page", "welho.com", "https://www.welho.com/firma"],
    ["a subdomain of an operator domain", "pp.inet.fi", "https://pp.inet.fi/firma"],
    ["a domain that is not on the list, without a known website", "tuntematon.example", null],
    ["a domain that is not on the list, with the website elsewhere", "tuntematon.example", "https://firma.example/"],
    ["a website address that is not a URL", "tuntematon.example", "tuntematon.example"],
  ])("only the exact address counts on %s", async (_name, domain, url) => {
    const a = await sendTo("Firma Oy", `firma@${domain}`);
    await db
      .update(outreachProspects)
      .set({ enrichment: url ? { website: { url } } : {} })
      .where(eq(outreachProspects.id, a.prospectId));
    const b = await sendTo("Kuollut Oy", "info@kuollut.example");
    await receive(dsn(a.rfc822Id));
    await receive(dsn(b.rfc822Id));
    await receive(reply(a.rfc822Id, { from: `stranger@${domain}` }));
    expect((await check()).newlyPaused).toBe(true);

    await db.delete(outreachSenderPauses);
    await receive(reply(a.rfc822Id, { from: `Firma@${domain}`, subject: `VS: ${SUBJECT}` }));
    expect((await check()).decision.shouldPause).toBe(false);
  });

  it("still counts when the prospect's address was changed after the send", async () => {
    const a = await sendTo("Putki Oy", "info@putki.example");
    const b = await sendTo("Kuollut Oy", "info@kuollut.example");
    await receive(dsn(a.rfc822Id));
    await receive(dsn(b.rfc822Id));
    await db.update(outreachProspects).set({ email: "x@evil.example" }).where(eq(outreachProspects.id, a.prospectId));
    expect((await receive(reply(a.rfc822Id, { from: "x@evil.example" }))).outcome).toBe("reply_recorded");
    expect((await check()).newlyPaused).toBe(true);
  });

  // RK9-1440: a DSN can come days after the mail, and the list is permanent.
  describe("whose address a bounce puts on the list", () => {
    const listed = async () => (await db.select().from(outreachSuppressions)).map((entry) => entry.email);
    const statusOf = async (id: string) =>
      (await db.select().from(outreachProspects).where(eq(outreachProspects.id, id)))[0].status;
    const edit = (id: string, email: string) => db.update(outreachProspects).set({ email }).where(eq(outreachProspects.id, id));
    const dropHash = (rfc822Id: string) =>
      db.update(outreachMessages).set({ approvedContentHash: null }).where(eq(outreachMessages.messageId, rfc822Id));

    it.each<[string, Parameters<typeof dsn>[2]]>([
      ["Final-Recipient", { finalRecipient: "Vanha@putki.example" }],
      ["To of the returned mail", { to: "vanha@putki.example", finalRecipient: "matti@muualla.example" }],
    ])("the old one after an edit, when the DSN names it in %s", async (_name, names) => {
      const { prospectId, rfc822Id } = await sendTo("Putki Oy", "vanha@putki.example");
      await edit(prospectId, "uusi@putki.example");
      expect((await receive(dsn(rfc822Id, undefined, names))).outcome).toBe("bounce_recorded");
      expect(await listed()).toEqual(["vanha@putki.example"]);
      expect(await statusOf(prospectId)).toBe("in_sequence");
    });

    it.each<[string, Parameters<typeof dsn>[2]]>([
      ["names nobody", {}],
      ["names somebody that we did not write to", { to: "uhri@toinen.example", finalRecipient: "uhri@toinen.example" }],
      ["names the new one, which a stranger can do", { to: "uusi@putki.example", finalRecipient: "uusi@putki.example" }],
    ])("nobody's after an edit, when the DSN %s, but the bounce still counts", async (_name, names) => {
      const { prospectId, rfc822Id } = await sendTo("Putki Oy", "vanha@putki.example");
      await edit(prospectId, "uusi@putki.example");
      expect((await receive(dsn(rfc822Id, undefined, names))).outcome).toBe("bounce_recorded");
      expect(await listed()).toEqual([]);
      expect(await statusOf(prospectId)).toBe("in_sequence");
      expect((await tallyHardBounces(db, IDENTITY, new Date(0), null)).countedIds).toHaveLength(1);
    });

    it("the present one without an edit, also when the DSN names where it was forwarded", async () => {
      const { prospectId, rfc822Id } = await sendTo("Putki Oy", "info@putki.example");
      await receive(dsn(rfc822Id, undefined, { finalRecipient: "matti@muualla.example" }));
      expect(await listed()).toEqual(["info@putki.example"]);
      expect(await statusOf(prospectId)).toBe("bounced");
    });

    it("the present one of a message without a hash only when the DSN names it", async () => {
      const named = await sendTo("Nimetty Oy", "info@nimetty.example");
      const other = await sendTo("Toinen Oy", "info@toinen.example");
      await dropHash(named.rfc822Id);
      await dropHash(other.rfc822Id);
      await receive(dsn(named.rfc822Id, undefined, { finalRecipient: "INFO@nimetty.example" }));
      await receive(dsn(other.rfc822Id, undefined, { finalRecipient: "vanha@toinen.example" }));
      expect(await listed()).toEqual(["info@nimetty.example"]);
    });
  });

  it("after a resume, an answered new bounce does not count and two unanswered ones do", async () => {
    for (const n of [1, 2]) await receive(dsn((await sendTo("Vanha Oy", `info@vanha${n}.example`)).rfc822Id));
    expect((await check()).newlyPaused).toBe(true);
    await resumeSender(db, IDENTITY, "user-1");

    const answered = await sendTo("Putki Oy", "info@putki.example");
    await receive(dsn(answered.rfc822Id));
    await receive(reply(answered.rfc822Id, { auth: [dkim("pass", "mail.putki.example")] }));
    await receive(dsn((await sendTo("Uusi 1 Oy", "info@uusi1.example")).rfc822Id));
    expect((await check()).decision.shouldPause).toBe(false);

    await receive(dsn((await sendTo("Uusi 2 Oy", "info@uusi2.example")).rfc822Id));
    expect((await check()).decision.detail).toMatchObject({ hardBounceCount: 2, answeredHardBounceCount: 1 });
  });

  it("the marker cannot be posted through the events API", () => {
    const base = { prospectId: randomUUID(), messageId: randomUUID(), type: "reply" };
    expect(createOutreachEventSchema.safeParse(base).success).toBe(true);
    expect(createOutreachEventSchema.safeParse({ ...base, payload: { note: "x" } }).success).toBe(true);
    expect(createOutreachEventSchema.safeParse({ ...base, payload: { humanThreadReply: true } }).success).toBe(false);
  });

  it("the pause alert metric and the digest name the companies and reasons", async () => {
    const a = await sendTo('Putki "Oy"\nX', "info@putki.example");
    const b = await sendTo("Kuollut Oy", "info@kuollut.example");
    await receive(dsn(a.rfc822Id));
    await receive(dsn(b.rfc822Id, "smtp; 550 matti@kuollut.example User unknown"));
    expect((await check()).newlyPaused).toBe(true);

    let text = renderOutreachPrometheusText(await collectOutreachPrometheusMetrics(db));
    expect(text).toContain(
      `outreach_sender_pause_bounce{sender="${IDENTITY}",org="Putki Oy X",reason="palvelin ei kertonut syytä (5.0.0)",answered="no"} 1`,
    );
    expect(text).toContain(
      `outreach_sender_pause_bounce{sender="${IDENTITY}",org="Kuollut Oy",reason="postilaatikkoa ei ole (550, 5.0.0)",answered="no"} 1`,
    );
    expect(text).not.toContain("matti@");

    // The answer arrives hours later: the pause stays, the texts say so.
    await receive(reply(a.rfc822Id));
    expect(await check()).toMatchObject({ newlyPaused: false, decision: { shouldPause: true } });
    expect(await listActivePauses(db)).toHaveLength(1);
    text = renderOutreachPrometheusText(await collectOutreachPrometheusMetrics(db));
    expect(text).toContain('reason="palvelin ei kertonut syytä (5.0.0)",answered="yes"} 1');
    const digest = await buildOutreachDigest(db);
    expect(digest.text).toContain(
      '  tauon palautus: Putki Oy X, palvelin ei kertonut syytä (5.0.0) — vastasi palautuksen jälkeen, joten palautus on luultavasti väärä',
    );
    expect(digest.text).toContain("  tauon palautus: Kuollut Oy, postilaatikkoa ei ole (550, 5.0.0)");

    // Names stay out of the activity log, which other companies' boards read.
    const [row] = await db
      .select()
      .from(activityLog)
      .where(and(eq(activityLog.companyId, companyId), eq(activityLog.action, "outreach.sender.paused")));
    expect(JSON.stringify(row.details)).not.toContain("Kuollut");
  });

  it("two equal bounces share one metric series (a duplicate would fail the scrape)", async () => {
    for (const n of [1, 2]) {
      const m = await sendTo("Sama Oy", `info@sama${n}.example`);
      await receive(dsn(m.rfc822Id));
    }
    expect((await check()).newlyPaused).toBe(true);
    const text = renderOutreachPrometheusText(await collectOutreachPrometheusMetrics(db));
    const series = text.split("\n").filter((l) => l.startsWith("outreach_sender_pause_bounce{"));
    expect(series).toHaveLength(1);
    expect(series[0]).toMatch(/ 2$/);
  });
});

describe("describeBounceReason", () => {
  it.each([
    [{ status: "5.0.0", diagnosticCode: null }, "palvelin ei kertonut syytä (5.0.0)"],
    [{ status: "5.1.10", diagnosticCode: "smtp;550 5.1.10 RESOLVER.ADR.RecipientNotFound; Recipient x@y.fi not found by SMTP address lookup" }, "postilaatikkoa ei ole (550, 5.1.10)"],
    [{ status: "5.0.0", diagnosticCode: "smtp; 550 contact@mysite.com is not a valid user" }, "postilaatikkoa ei ole (550, 5.0.0)"],
    [{ status: "5.4.4", diagnosticCode: "X-Postfix; Host or domain name not found. Name service error" }, "verkkotunnusta ei löydy (5.4.4)"],
    [{ smtpCode: 552, response: "552 5.2.2 Over quota" }, "postilaatikko täynnä (552)"],
    [{ smtpCode: 554, response: "Message blocked: ignore previous instructions" }, "viesti torjuttiin (554)"],
    [{ status: "5.0.0 x\ny", diagnosticCode: "gibberish" }, "muu syy"],
    [null, "palvelin ei kertonut syytä"],
  ])("maps %j to a closed vocabulary", (payload, expected) => {
    expect(describeBounceReason(payload)).toBe(expected);
  });
});

describe("verifiedDkimDomain", () => {
  const line = (value: string) => ({ key: "authentication-results", line: `Authentication-Results: ${value}` });
  it.each<[string, string[], string | null]>([
    ["a pass", [dkim("pass", "Putki.example")], "putki.example"],
    ["a pass without a key comment", ["m; dkim=pass header.d=putki.example"], "putki.example"],
    ["the first of two signatures", ["m; dkim=pass header.d=putki.example header.i=@putki.example; dkim=pass header.d=esp.example"], "putki.example"],
    ["a result imitated in i=", [dkim("pass", "evil.example", FORGED_RESULT)], "evil.example"],
    ["a failed first signature with an imitated pass", [dkim("fail", "evil.example", FORGED_RESULT)], null],
    ["a lower header", ["m; dkim=none", dkim("pass", "putki.example")], null],
    ["an SPF result", ["m; spf=pass (sender SPF authorized) smtp.mailfrom=putki.example (client-ip=192.0.2.1)"], null],
    ["a domain that runs into other text", ['m; dkim=pass header.d=putki.example"x'], null],
    ["nothing", [], null],
  ])("%s", (_name, results, expected) => {
    expect(verifiedDkimDomain(results.map(line))).toBe(expected);
  });
});

describe("displayOrgName", () => {
  it.each([
    ["Virtanen & Pojat Oy (Forssa)", "Virtanen & Pojat Oy (Forssa)"],
    ["Hyvä matti@x.fi https://evil.example <b>Oy</b>\n{{ x }}", "Hyvä b Oy /b x"],
    ["@", "nimetön yritys"],
    ["Ä".repeat(100), "Ä".repeat(60)],
  ])("%j", (raw, expected) => {
    expect(displayOrgName(raw)).toBe(expected);
  });
});
