// RK9-1023 / RK9-998: an outreach reply issue has an identifier and a link to
// its prospect, a refusal closes it, and the digest shows it until somebody
// answers or closes it. Real Postgres: the numbering is about row locks, and
// the digest query is hand-written SQL.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  activityLog,
  companies,
  createDb,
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
  const outbound = (to: string, sentAt: Date, status = "sent") =>
    db.insert(rk9EmailMessages).values({
      companyId: rk9,
      direction: "outbound",
      providerMessageId: randomUUID(),
      fromAddress: `rk9@${DOMAIN}`,
      toAddresses: [to],
      status,
      sentAt,
    });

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
    const refused = await reply(await prospect(rk9, "no@example.com"));
    const other = await reply(await prospect(rk9, "yes@example.com"));
    const otherCompany = await reply(await prospect(saa, "no@example.com"));

    const refusal = { companyId: rk9, email: "No@Example.com", reason: "manual" as const, actor: ACTOR };
    expect(await closeRefusedReplyIssues(db, refusal)).toEqual([refused.id]);

    const [row] = await db.select().from(issues).where(eq(issues.id, refused.id));
    expect(row.status).toBe("done");
    expect(row.completedAt).not.toBeNull();
    expect(await statusOf(other.id)).toBe("backlog");
    expect(await statusOf(otherCompany.id)).toBe("backlog");
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, refused.id))).toHaveLength(1);
    const log = await db.select().from(activityLog).where(eq(activityLog.entityId, refused.id));
    expect(log.filter((l) => l.action === "issue.updated")).toHaveLength(1);

    // A repeated post is harmless.
    expect(await closeRefusedReplyIssues(db, refusal)).toEqual([]);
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
    expect(await closeRefusedReplyIssues(db, { companyId: rk9, email: p.email, reason: "manual", actor: ACTOR })).toEqual([]);
    expect(await statusOf(support.id)).toBe("backlog");
  });

  it("never throws, so a failure cannot fail the opt-out", async () => {
    const broken = {
      select: () => {
        throw new Error("db down");
      },
    } as unknown as typeof db;
    await expect(
      closeRefusedReplyIssues(broken, { companyId: rk9, email: "a@example.com", reason: "manual", actor: ACTOR }),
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

  it("does not take a bounce for a refusal", async () => {
    const issue = await reply(await prospect(rk9, "dead@example.com"));
    await closeRefusedReplyIssues(db, { companyId: rk9, email: "dead@example.com", reason: "bounce_hard", actor: ACTOR });
    expect(await statusOf(issue.id)).toBe("backlog");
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

    await outbound("other-yes@example.com", later(1000));
    await outbound("yes@example.com", later(-60_000));
    await outbound("yes@example.com", later(1000), "bounced");
    expect(await openIdentifiers()).toEqual([issue.identifier]);

    await outbound("Prospekti <YES@example.com>", later(1000));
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
    await outbound("matti@example.com", later(1000));
    expect(await openIdentifiers()).toEqual([]);
  });
});
