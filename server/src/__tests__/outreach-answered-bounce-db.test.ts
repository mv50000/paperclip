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
import { describeBounceReason } from "../services/outreach/bounces.js";
import { processOutreachInboundMail } from "../services/outreach/inbound.js";
import {
  buildOutreachDigest,
  collectOutreachPrometheusMetrics,
  renderOutreachPrometheusText,
} from "../services/outreach/metrics.js";
import { listActivePauses } from "../services/outreach/sender-pauses.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const IDENTITY = "rk9@outreach.rk9.fi";
const OWN = { ownDomains: ["outreach.rk9.fi"] };
const SUBJECT = "Puhelinnumero ei näy puhelimella";

const mime = (lines: string[]) => Buffer.from(lines.join("\r\n"), "utf-8");

function dsn(rfc822Id: string, diagnostic?: string): Buffer {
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
    "Action: failed",
    "Status: 5.0.0",
    ...(diagnostic ? [`Diagnostic-Code: ${diagnostic}`] : []),
    "",
    "--AAA",
    "Content-Type: message/rfc822",
    "",
    `Message-ID: ${rfc822Id}`,
    "",
    "Original body",
    "",
    "--AAA--",
  ]);
}

function reply(rfc822Id: string, opts: { from?: string; subject?: string; headers?: string[] } = {}): Buffer {
  return mime([
    `From: Prospekti <${opts.from ?? "matti@putki.example"}>`,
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
        .values({ companyId, orgName, email, source: "manual", status: "in_sequence" })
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

  it("a prospect on a shared mailbox domain counts only from the exact address", async () => {
    const a = await sendTo("Gmail Oy", "firma@gmail.com");
    const b = await sendTo("Kuollut Oy", "info@kuollut.example");
    await receive(dsn(a.rfc822Id));
    await receive(dsn(b.rfc822Id));
    await receive(reply(a.rfc822Id, { from: "joku.muu@gmail.com" }));
    expect((await check()).newlyPaused).toBe(true);

    await db.delete(outreachSenderPauses);
    await receive(reply(a.rfc822Id, { from: "Firma@gmail.com", subject: `VS: ${SUBJECT}` }));
    expect((await check()).decision.shouldPause).toBe(false);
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
      `outreach_sender_pause_bounce{sender="${IDENTITY}",org="Putki \\"Oy\\" X",reason="palvelin ei kertonut syytä (5.0.0)",answered="no"} 1`,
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
      '  tauon palautus: Putki "Oy" X, palvelin ei kertonut syytä (5.0.0) — vastasi palautuksen jälkeen, joten palautus on luultavasti väärä',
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
