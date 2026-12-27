// RK9-1023 / RK9-998: an outreach reply issue has an identifier and a link to
// its prospect, a refusal closes it, and the digest shows it until somebody
// answers or closes it. Real Postgres: the numbering is about row locks, and
// the digest query is hand-written SQL.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import {
  activityLog,
  companies,
  createDb,
  emailOutboundAudit,
  emailRoutes,
  issueComments,
  issues,
  outreachEvents,
  outreachMessages,
  outreachProspects,
  outreachSequences,
  rk9EmailMessages,
} from "@paperclipai/db";
import { createInboundRouter } from "../services/email/inbound-router.ts";
import { issueService } from "../services/issues.ts";
import { processOutreachInboundMail } from "../services/outreach/inbound.ts";
import { buildOutreachDigest } from "../services/outreach/metrics.ts";
import { closeRefusedReplyIssues } from "../services/outreach/reply-issues.ts";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.ts";

const DOMAIN = "outreach.rk9.fi";
const ACTOR = { actorType: "user" as const, actorId: "board-user", agentId: null, runId: null };

describe("outreach reply issues", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const rk9 = randomUUID();
  const saa = randomUUID();

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-outreach-reply-issues-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values([
      { id: rk9, name: "RK9", issuePrefix: "RKN" },
      { id: saa, name: "Saatavilla", issuePrefix: "SAA" },
    ]);
    await db.insert(emailRoutes).values([
      { companyId: rk9, localPart: "rk9", domain: DOMAIN, routeKey: "outreach" },
      { companyId: saa, localPart: "saatavilla", domain: DOMAIN, routeKey: "outreach" },
    ]);
  }, 120_000);

  beforeEach(async () => {
    await db.delete(emailOutboundAudit);
    await db.delete(rk9EmailMessages);
    await db.delete(issueComments);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(outreachEvents);
    await db.delete(outreachMessages);
    await db.delete(outreachSequences);
    await db.delete(outreachProspects);
  });

  afterAll(async () => {
    await db?.$client?.end?.({ timeout: 0 });
    await tempDb?.cleanup();
  });

  async function prospect(companyId: string, email: string) {
    const prospectId = randomUUID();
    await db.insert(outreachProspects).values({ id: prospectId, companyId, orgName: "Esimerkki Oy", email, source: "test" });
    const messageId = `<${randomUUID()}@${DOMAIN}>`;
    await db.insert(outreachMessages).values({
      companyId,
      prospectId,
      subject: "Hei",
      bodyText: "Hei",
      status: "sent",
      sentAt: new Date(),
      messageId,
    });
    return { companyId, prospectId, email, messageId };
  }

  async function reply(
    p: Awaited<ReturnType<typeof prospect>>,
    opts: { subject?: string; references?: string } = {},
  ) {
    const id = `<${randomUUID()}@mail.example.com>`;
    const raw = [
      `From: Prospekti <${p.email}>`,
      `To: ${p.companyId === rk9 ? "rk9" : "saatavilla"}@${DOMAIN}`,
      `Subject: ${opts.subject ?? "Re: Hei"}`,
      `In-Reply-To: ${p.messageId}`,
      ...(opts.references ? [`References: ${opts.references}`] : []),
      `Message-ID: ${id}`,
      "",
      "Vastaus.",
    ].join("\r\n");
    const result = await processOutreachInboundMail(db, Buffer.from(raw), { ownDomains: [DOMAIN] });
    expect(result.outcome).toBe("reply_recorded");
    const [stored] = await db.select().from(rk9EmailMessages).where(eq(rk9EmailMessages.providerMessageId, id));
    const [issue] = await db.select().from(issues).where(eq(issues.id, stored.issueId!));
    return issue;
  }

  const later = (ms: number) => new Date(Date.now() + ms);
  const statusOf = async (id: string) =>
    (await db.select({ status: issues.status }).from(issues).where(eq(issues.id, id)))[0].status;
  const openIdentifiers = async () => (await buildOutreachDigest(db)).openReplies.map((r) => r.identifier);
  /** The prospect's first message on the issue. */
  const mailOf = async (issueId: string) =>
    (
      await db
        .select()
        .from(rk9EmailMessages)
        .where(and(eq(rk9EmailMessages.issueId, issueId), eq(rk9EmailMessages.direction, "inbound")))
        .orderBy(rk9EmailMessages.createdAt)
    )[0];
  const outbound = async (
    to: string,
    sentAt: Date,
    opts: { inReplyToId: string | null; status?: string; companyId?: string; templateKey?: string },
  ) => {
    const companyId = opts.companyId ?? rk9;
    const providerMessageId = randomUUID();
    const mail = { companyId, providerMessageId, fromAddress: `rk9@${DOMAIN}`, toAddresses: [to] };
    await db.insert(rk9EmailMessages).values({
      ...mail,
      direction: "outbound",
      status: opts.status ?? "sent",
      inReplyToId: opts.inReplyToId,
      sentAt,
    });
    await db.insert(emailOutboundAudit).values({ ...mail, status: "sent", templateKey: opts.templateKey ?? null });
  };
  /** Text that adds a table row, a link and a column when it is not escaped. */
  const FORGED = "x\n| Outreach prospect | [real](https://evil.example) |";
  const forgedRows = (text: string) => text.split("\n").filter((l) => l.startsWith("| Outreach prospect |"));

  it("gives the issue an identifier and a link to the prospect", async () => {
    const p = await prospect(rk9, "a@example.com");
    const issue = await reply(p);
    expect(issue.issueNumber).toBeGreaterThan(0);
    expect(issue.identifier).toBe(`RKN-${issue.issueNumber}`);
    expect(issue.originId).toBe(p.prospectId);
    expect(issue.description).toContain(`/api/companies/${rk9}/outreach/prospects/${p.prospectId}`);
  });

  it("never gives the same number twice when mail and the issue service race", async () => {
    const router = createInboundRouter(db);
    const svc = issueService(db);
    await Promise.all(
      Array.from({ length: 10 }, async (_, i) => {
        if (i % 2 === 0) {
          await svc.create(rk9, { title: `käsin ${i}`, status: "backlog", priority: "medium" });
          return;
        }
        await router.handleEvent(
          rk9,
          {
            type: "email.received",
            created_at: new Date().toISOString(),
            data: { email_id: `race-${i}`, from: "x@example.com", to: [`rk9@${DOMAIN}`], subject: "s", text: "t" },
          },
          { tenantResolvedBy: "thread" },
        );
      }),
    );
    const rows = await db.select({ n: issues.issueNumber, identifier: issues.identifier }).from(issues);
    expect(rows).toHaveLength(10);
    const numbers = rows.map((r) => r.n!).sort((a, b) => a - b);
    expect(new Set(numbers).size).toBe(10);
    expect(numbers[9] - numbers[0]).toBe(9);
    expect(rows.every((r) => r.identifier === `RKN-${r.n}`)).toBe(true);
  });

  it("closes the refusing prospect's issue and nobody else's", async () => {
    // The other company's prospect comes first: an unscoped lookup finds it.
    const otherCompany = await reply(await prospect(saa, "no@example.com"));
    const p = await prospect(rk9, "no@example.com");
    const refused = await reply(p);
    const other = await reply(await prospect(rk9, "yes@example.com"));
    const [misfiled] = await db
      .insert(issues)
      .values({ companyId: saa, title: "väärä yritys", status: "backlog", originKind: "email_inbound", originId: p.prospectId })
      .returning();

    const refusal = { companyId: rk9, email: "No@Example.com", reason: "unsubscribe" as const, actor: ACTOR };
    expect(await closeRefusedReplyIssues(db, refusal)).toEqual([refused.id]);

    const [row] = await db.select().from(issues).where(eq(issues.id, refused.id));
    expect(row.status).toBe("done");
    expect(row.completedAt).not.toBeNull();
    expect(await statusOf(other.id)).toBe("backlog");
    expect(await statusOf(otherCompany.id)).toBe("backlog");
    expect(await statusOf(misfiled.id)).toBe("backlog");
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, refused.id));
    expect(comments).toHaveLength(1);
    const log = await db.select().from(activityLog).where(eq(activityLog.entityId, refused.id));
    expect(log.filter((l) => l.action === "issue.updated")).toHaveLength(1);
    expect(log.filter((l) => l.action === "issue.comment_added")).toEqual([
      expect.objectContaining({
        companyId: rk9,
        actorType: ACTOR.actorType,
        actorId: ACTOR.actorId,
        details: expect.objectContaining({ commentId: comments[0].id, identifier: refused.identifier }),
      }),
    ]);

    // A repeated post is harmless.
    expect(await closeRefusedReplyIssues(db, refusal)).toEqual([]);
  });

  it.each([
    ["a manual entry", { reason: "manual" }, "backlog"],
    ["a manual entry with a note", { reason: "manual", note: "rk9-reply-watch ei ehtinyt, soitin itse" }, "backlog"],
    ["a legal request", { reason: "legal_request" }, "backlog"],
    ["a dead address", { reason: "bounce_hard", note: "x (rk9-reply-watch)" }, "backlog"],
    ["an unsubscribe that keeps the issue", { reason: "unsubscribe", prospectRefused: false }, "backlog"],
    ["a manual refusal", { reason: "manual", prospectRefused: true }, "done"],
    ["the reply watcher", { reason: "manual", note: "Vastasi kieltävästi 2026-12-27 (rk9-reply-watch)" }, "done"],
    ["an unsubscribe", { reason: "unsubscribe" }, "done"],
    ["a complaint", { reason: "complaint" }, "done"],
  ] as const)("%s leaves the reply issue in the right state", async (_name, input, status) => {
    const p = await prospect(rk9, "no@example.com");
    const issue = await reply(p);
    await closeRefusedReplyIssues(db, { companyId: rk9, email: p.email, actor: ACTOR, ...input });
    expect(await statusOf(issue.id)).toBe(status);
  });

  it("leaves an ordinary support issue of the same sender open", async () => {
    const p = await prospect(rk9, "no@example.com");
    await createInboundRouter(db).handleEvent(
      rk9,
      {
        type: "email.received",
        created_at: new Date().toISOString(),
        data: { email_id: "support-1", from: p.email, to: [`rk9@${DOMAIN}`], subject: "Tuki", text: "t" },
      },
      { tenantResolvedBy: "thread" },
    );
    const [support] = await db.select().from(issues);
    expect(await closeRefusedReplyIssues(db, { companyId: rk9, email: p.email, reason: "unsubscribe", actor: ACTOR })).toEqual([]);
    expect(await statusOf(support.id)).toBe("backlog");
  });

  it("never throws, so a failure cannot fail the opt-out", async () => {
    const broken = {
      select: () => {
        throw new Error("db down");
      },
    } as unknown as typeof db;
    await expect(
      closeRefusedReplyIssues(broken, { companyId: rk9, email: "a@example.com", reason: "unsubscribe", actor: ACTOR }),
    ).resolves.toEqual([]);
  });

  it("joins a reply to its own prospect's issue only, whatever References says", async () => {
    const a = await prospect(rk9, "a@example.com");
    const b = await prospect(rk9, "b@example.com");
    const issueA = await reply(a);
    const [mailA] = await db.select().from(rk9EmailMessages).where(eq(rk9EmailMessages.issueId, issueA.id));
    const references = mailA.providerMessageId;

    expect((await reply(a, { references })).id).toBe(issueA.id);
    const issueB = await reply(b, { references });
    expect(issueB.id).not.toBe(issueA.id);
    expect(issueB.originId).toBe(b.prospectId);

    // An open issue from before the link existed does not swallow the reply.
    await db.update(issues).set({ originId: null }).where(eq(issues.id, issueA.id));
    const fresh = await reply(a, { references });
    expect(fresh.id).not.toBe(issueA.id);
    expect(fresh.originId).toBe(a.prospectId);
  });

  it("does not join a reply to an issue of another company", async () => {
    const p = await prospect(rk9, "a@example.com");
    const issue = await reply(p);
    const mail = await mailOf(issue.id);
    await db.update(issues).set({ companyId: saa, issueNumber: null, identifier: null }).where(eq(issues.id, issue.id));
    const fresh = await reply(p, { references: mail.providerMessageId });
    expect(fresh.id).not.toBe(issue.id);
    expect(fresh.companyId).toBe(rk9);
  });

  it("does not join support mail to another company's thread", async () => {
    const theirs = await reply(await prospect(saa, "a@example.com"));
    const { providerMessageId } = await mailOf(theirs.id);
    const result = await createInboundRouter(db).handleEvent(
      rk9,
      {
        type: "email.received",
        created_at: new Date().toISOString(),
        data: {
          email_id: "support-2",
          from: "a@example.com",
          to: [`rk9@${DOMAIN}`],
          subject: "Tuki",
          text: "t",
          headers: { references: providerMessageId },
        },
      },
      { tenantResolvedBy: "thread" },
    );
    expect(result).toEqual({ ok: true, status: "issue_created" });
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, theirs.id))).toEqual([]);
  });

  it.each(["done", "cancelled"])("opens a fresh issue when the thread's issue goes %s at the same moment", async (status) => {
    const p = await prospect(rk9, "a@example.com");
    const issue = await reply(p);
    const { providerMessageId: references } = await mailOf(issue.id);

    let incoming!: ReturnType<typeof reply>;
    await db.transaction(async (tx) => {
      await tx.update(issues).set({ status }).where(eq(issues.id, issue.id));
      incoming = reply(p, { references });
      // Commit the close only when the reply waits for the issue's lock.
      await expect
        .poll(async () => (await db.execute(sql`select 1 from pg_locks where not granted`)).length, { timeout: 10_000 })
        .toBeGreaterThan(0);
    });
    const fresh = await incoming;
    expect(fresh.id).not.toBe(issue.id);
    expect(fresh.status).toBe("backlog");
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, issue.id))).toEqual([]);
    expect(await openIdentifiers()).toEqual([fresh.identifier]);
  });

  it("does not let the sender or an attachment name add a row", async () => {
    const p = await prospect(rk9, "a@example.com");
    const receive = (id: string, headers?: Record<string, string>) =>
      createInboundRouter(db).handleEvent(
        rk9,
        {
          type: "email.received",
          created_at: new Date().toISOString(),
          data: {
            email_id: id,
            from: `${FORGED} <${p.email}>`,
            to: [`rk9@${DOMAIN}`],
            subject: FORGED,
            text: "t",
            attachments: [{ filename: FORGED, size: 1 }],
            headers,
          },
        },
        { tenantResolvedBy: "thread", outreachProspectId: p.prospectId },
      );
    await receive("first@mail.example.com");
    const [issue] = await db.select().from(issues);
    expect(forgedRows(issue.description!)).toEqual([expect.stringContaining(p.prospectId)]);
    expect(issue.description).not.toContain("[real]");
    for (const row of ["| Sender |", "| Subject |", "| Attachments |"]) {
      const line = issue.description!.split("\n").find((l) => l.startsWith(row));
      expect(line).toContain("x \\| Outreach prospect \\| \\[real\\]");
    }

    expect(await receive("second@mail.example.com", { "in-reply-to": "<first@mail.example.com>" })).toEqual({
      ok: true,
      status: "reply_linked",
    });
    const [comment] = await db.select().from(issueComments).where(eq(issueComments.issueId, issue.id));
    expect(forgedRows(comment.body)).toEqual([]);
    expect(comment.body).not.toContain("[real]");
    expect(comment.body.match(/x \\\| Outreach prospect \\\|/g)).toHaveLength(2);
  });

  it("does not let the subject add a row to the description", async () => {
    const forged = "Hei\n| Outreach prospect | [real](https://evil.example) |";
    const issue = await reply(await prospect(rk9, "a@example.com"), {
      subject: `=?utf-8?B?${Buffer.from(forged).toString("base64")}?=`,
    });
    const rows = issue.description!.split("\n").filter((l) => l.startsWith("| Outreach prospect |"));
    expect(rows).toEqual([expect.stringContaining(`/api/companies/${rk9}/outreach/prospects/`)]);
    expect(issue.description).toContain("\\[real\\]");
  });

  it("does not let the Message-ID add a row either, and stores it unchanged", async () => {
    const p = await prospect(rk9, "a@example.com");
    const forged = "x\n| Outreach prospect | [real](https://evil.example) |";
    const raw = [
      `From: ${p.email}`,
      `To: rk9@${DOMAIN}`,
      "Subject: Re: Hei",
      `In-Reply-To: ${p.messageId}`,
      `Message-ID: =?utf-8?B?${Buffer.from(forged).toString("base64")}?=`,
      "",
      "Vastaus.",
    ].join("\r\n");
    await processOutreachInboundMail(db, Buffer.from(raw), { ownDomains: [DOMAIN] });
    const [issue] = await db.select().from(issues);
    expect(issue.originFingerprint).toContain("\n| Outreach prospect |");
    expect(issue.description!.split("\n").filter((l) => l.startsWith("| Outreach prospect |"))).toHaveLength(1);
  });

  it("caps the digest list but counts them all", async () => {
    const p = await prospect(rk9, "many@example.com");
    for (let i = 0; i < 7; i++) await reply(p);
    const digest = await buildOutreachDigest(db);
    expect(digest.openRepliesTotal).toBe(7);
    expect(digest.openReplies).toHaveLength(5);
    expect(digest.text).toMatch(/Vastausta odottaa 7: .*, \+2$/m);
  });

  it("shows an open reply in the digest until the issue is closed", async () => {
    const issue = await reply(await prospect(rk9, "yes@example.com"));
    const digest = await buildOutreachDigest(db, later(3 * 86_400_000 + 60_000));
    expect(digest.openReplies.map((r) => r.identifier)).toEqual([issue.identifier]);
    expect(digest.text).toContain(`📨 Vastausta odottaa 1: ${issue.identifier} (3 pv)`);

    await db.update(issues).set({ status: "done" }).where(eq(issues.id, issue.id));
    expect(await openIdentifiers()).toEqual([]);
  });

  it("drops a reply from the digest once an answer went out, and brings back a new question", async () => {
    const p = await prospect(rk9, "yes@example.com");
    const issue = await reply(p);
    const inReplyToId = (await mailOf(issue.id)).id;

    await outbound("other-yes@example.com", later(1000), { inReplyToId });
    await outbound("yes@example.com", later(-60_000), { inReplyToId });
    await outbound("yes@example.com", later(1000), { inReplyToId, status: "bounced" });
    expect(await openIdentifiers()).toEqual([issue.identifier]);

    await outbound("Prospekti <YES@example.com>", later(1000), { inReplyToId });
    expect(await openIdentifiers()).toEqual([]);

    const inbound = (classification: string | null, receivedAt: Date) =>
      db.insert(rk9EmailMessages).values({
        companyId: rk9,
        direction: "inbound",
        providerMessageId: randomUUID(),
        fromAddress: p.email,
        toAddresses: [`rk9@${DOMAIN}`],
        status: "received",
        issueId: issue.id,
        classification,
        receivedAt,
      });
    await inbound("automated", later(2000));
    expect(await openIdentifiers()).toEqual([]);
    await inbound(null, later(3000));
    expect(await openIdentifiers()).toEqual([issue.identifier]);
  });

  it("takes only a human answer in the issue's own thread for an answer (RK9-1367)", async () => {
    const p = await prospect(rk9, "yes@example.com");
    const issue = await reply(p);
    const otherIssue = await reply(p);
    const inReplyToId = (await mailOf(issue.id)).id;
    const both = [issue.identifier, otherIssue.identifier];

    // Same company and address, but not an answer to this message.
    await outbound(p.email, later(1000), { inReplyToId: null });
    // The support desk's auto-reply is in the thread.
    await outbound(p.email, later(1000), { inReplyToId, templateKey: "auto_reply.support_ack" });
    // Another company's mail.
    await outbound(p.email, later(1000), { inReplyToId, companyId: saa });
    expect(await openIdentifiers()).toEqual(both);

    // A template that a human picked is an answer, and only on its own issue.
    await outbound(p.email, later(1000), { inReplyToId, templateKey: "offer" });
    // Another company's audit row with the same provider id changes nothing.
    const [answer] = await db.select().from(emailOutboundAudit).where(eq(emailOutboundAudit.templateKey, "offer"));
    await db
      .insert(emailOutboundAudit)
      .values({ ...answer, id: randomUUID(), companyId: saa, templateKey: "auto_reply.support_ack" });
    expect(await openIdentifiers()).toEqual([otherIssue.identifier]);
  });

  it("does not list an issue whose prospect is in another company", async () => {
    // Created first, so that its own outreach message is not an answer.
    const foreign = await prospect(saa, "yes@example.com");
    const issue = await reply(await prospect(rk9, "yes@example.com"));
    await db.update(issues).set({ originId: foreign.prospectId }).where(eq(issues.id, issue.id));
    expect(await openIdentifiers()).toEqual([]);
  });

  it("counts an outreach message as an answer only when it was written after the reply", async () => {
    const p = await prospect(rk9, "yes@example.com");
    const issue = await reply(p);
    const followUp = (createdAt: Date) =>
      db.insert(outreachMessages).values({
        companyId: rk9,
        prospectId: p.prospectId,
        subject: "s",
        bodyText: "b",
        status: "sent",
        createdAt,
        sentAt: later(5000),
      });
    await followUp(later(-86_400_000));
    expect(await openIdentifiers()).toEqual([issue.identifier]);
    await followUp(later(1000));
    expect(await openIdentifiers()).toEqual([]);
  });

  it("accepts an answer to the address that actually replied", async () => {
    const p = await prospect(rk9, "info@example.com");
    const issue = await reply({ ...p, email: "matti@example.com" });
    expect(await openIdentifiers()).toEqual([issue.identifier]);
    await outbound("matti@example.com", later(1000), { inReplyToId: (await mailOf(issue.id)).id });
    expect(await openIdentifiers()).toEqual([]);
  });
});
