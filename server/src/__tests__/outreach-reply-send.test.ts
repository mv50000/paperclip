// RK9-1396: an answer to an outreach reply goes out from the outreach address
// that the prospect wrote to, stays in the thread, and never reaches a person
// who refused. Real Postgres; nothing here talks to a mail server.
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, desc, eq, sql } from "drizzle-orm";
import {
  activityLog,
  agents,
  approvals,
  companies,
  companyEmailConfig,
  createDb,
  emailOutboundAudit,
  emailRateLimits,
  emailRoutes,
  issueApprovals,
  issueComments,
  issues,
  outreachEvents,
  outreachMessages,
  outreachProspects,
  outreachSenderPauses,
  outreachSequences,
  outreachSuppressions,
  rk9EmailMessages,
} from "@paperclipai/db";
import { outreachSenderRoutes } from "../routes/outreach-sender.ts";
import { rk9EmailRoutes } from "../routes/rk9-email.ts";
import { unsubscribeRoutes } from "../routes/unsubscribe.ts";
import { createEmailService } from "../services/email/index.ts";
import { COMPANY_AGENT_SENTINEL } from "../services/email/rate-limiter.ts";
import { processOutreachInboundMail } from "../services/outreach/inbound.ts";
import { recordEvent } from "../services/outreach/events.ts";
import { buildOutreachDigest, collectOutreachPrometheusMetrics } from "../services/outreach/metrics.ts";
import { markReplyBounced } from "../services/outreach/reply-send.ts";
import { listSendQueue } from "../services/outreach/scheduler.ts";
import { toSendReport } from "../services/outreach/sender-daemon.ts";
import { addOutreachSuppression } from "../services/outreach/suppressions.ts";
import { waitForBlockedQuery } from "./helpers/blocked-query.ts";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.ts";

const DOMAIN = "outreach.rk9.fi";
const BASE_URL = "https://paperclip.example";
const SENDER_KEY = "test-sender-key";

describe("answer to an outreach reply", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  // RK9 sends outreach without a company_email_config row, as in production.
  const rk9 = randomUUID();
  const saa = randomUUID();
  const agentId = randomUUID();

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-outreach-reply-send-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values([
      { id: rk9, name: "RK9", issuePrefix: "RKN" },
      { id: saa, name: "Saatavilla", issuePrefix: "SAA" },
    ]);
    await db.insert(agents).values({ id: agentId, companyId: rk9, name: "Myyjä", role: "general", adapterType: "process" });
    await db.insert(companyEmailConfig).values({
      companyId: saa,
      primaryDomain: "saatavilla.fi",
      sendingDomain: "saatavilla.fi",
      mailProvider: "ses",
      status: "verified",
    });
    await db.insert(emailRoutes).values([
      // Two identities with the same key: the address decides, not the key.
      { companyId: rk9, localPart: "outreach", domain: DOMAIN, routeKey: "outreach" },
      { companyId: rk9, localPart: "rk9", domain: DOMAIN, routeKey: "outreach" },
      { companyId: saa, localPart: "saatavilla", domain: DOMAIN, routeKey: "outreach" },
      { companyId: saa, localPart: "tuki", domain: "saatavilla.fi", routeKey: "tuki" },
    ]);
  }, 120_000);

  beforeEach(async () => {
    for (const table of [
      issueApprovals,
      approvals,
      emailOutboundAudit,
      emailRateLimits,
      rk9EmailMessages,
      issueComments,
      activityLog,
      issues,
      outreachEvents,
      outreachMessages,
      outreachSequences,
      outreachProspects,
      outreachSuppressions,
      outreachSenderPauses,
    ]) {
      await db.delete(table);
    }
  });

  afterAll(async () => {
    await db?.$client?.end?.({ timeout: 0 });
    await tempDb?.cleanup();
  });

  async function prospect(email: string, companyId = rk9) {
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
      unsubscribeToken: `token-${prospectId}`,
    });
    return { companyId, prospectId, email, messageId };
  }

  async function inbound(headers: Record<string, string>) {
    const id = `<${randomUUID()}@mail.example.com>`;
    const raw = [...Object.entries(headers).map(([k, v]) => `${k}: ${v}`), `Message-ID: ${id}`, "", "Kiinnostaa."].join("\r\n");
    const { outcome } = await processOutreachInboundMail(db, Buffer.from(raw), { ownDomains: [DOMAIN] });
    const [mail] = await db.select().from(rk9EmailMessages).where(eq(rk9EmailMessages.providerMessageId, id));
    return { outcome, mail };
  }

  async function reply(p: Awaited<ReturnType<typeof prospect>>, opts: { from?: string; to?: string; cc?: string } = {}) {
    const { outcome, mail } = await inbound({
      From: opts.from ?? p.email,
      To: opts.to ?? `${p.companyId === rk9 ? "rk9" : "saatavilla"}@${DOMAIN}`,
      ...(opts.cc ? { Cc: opts.cc } : {}),
      Subject: "Re: Hei",
      "In-Reply-To": p.messageId,
      References: p.messageId,
    });
    expect(outcome).toBe("reply_recorded");
    return mail;
  }

  const answer = (parentId: string, companyId = rk9) =>
    createEmailService(db).replyToMessage({
      companyId,
      agentId: null,
      runId: null,
      inReplyToMessageId: parentId,
      bodyMarkdown: "Kiitos! Sopiiko **tiistai**?",
    });
  const queue = () => listSendQueue(db, { unsubscribeBaseUrl: BASE_URL });
  const mailById = async (id: string) =>
    (await db.select().from(rk9EmailMessages).where(eq(rk9EmailMessages.id, id)))[0];
  const openReplies = async () => (await buildOutreachDigest(db)).openReplies.length;
  const comments = async (issueId: string) =>
    (await db.select().from(issueComments).where(eq(issueComments.issueId, issueId))).map((c) => c.body);
  const refuse = (email: string, reason = "unsubscribe") => db.insert(outreachSuppressions).values({ email, reason });

  function post(route: "report" | "clearance", id: string, body: Record<string, unknown>) {
    const app = express();
    app.use(express.json());
    app.use("/api", outreachSenderRoutes(db, { apiKey: SENDER_KEY, unsubscribeBaseUrl: BASE_URL }));
    app.use((err: { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(err.status ?? 500).json({});
    });
    return request(app).post(`/api/outreach/messages/${id}/${route}`).set("authorization", `Bearer ${SENDER_KEY}`).send(body);
  }

  const report = (id: string, body: Record<string, unknown>) => post("report", id, body);
  const clear = async (id: string) => (await post("clearance", id, { envelopeTo: "a@example.com" })).body;
  const sharedIssues = (originKind: string) => db.select().from(issues).where(eq(issues.originKind, originKind));

  async function queued(p?: Awaited<ReturnType<typeof prospect>>) {
    const parent = await reply(p ?? (await prospect("a@example.com")));
    const result = await answer(parent.id);
    if (!result.ok) throw new Error(result.reason);
    return { parent, id: result.messageId, rfc822Id: result.providerMessageId };
  }

  it("sends from the address that the prospect wrote to, in the thread, and clears the digest", async () => {
    const p = await prospect("a@example.com");
    const parent = await reply(p);
    const result = await answer(parent.id);
    expect(result).toMatchObject({ ok: true, queued: true });
    if (!result.ok) return;

    const [item, ...rest] = await queue();
    expect(rest).toEqual([]);
    expect(item).toMatchObject({ id: result.messageId, envelopeFrom: `rk9@${DOMAIN}`, envelopeTo: "a@example.com" });
    const [head, body] = [item.raw.slice(0, item.raw.indexOf("\r\n\r\n")), item.raw];
    expect(head).toContain(`From: rk9@${DOMAIN}\r\n`);
    expect(head).toContain("Subject: Re: Hei\r\n");
    expect(head).toContain(`Message-ID: ${result.providerMessageId}\r\n`);
    expect(head).toContain(`In-Reply-To: ${parent.providerMessageId}\r\n`);
    expect(head).toContain(`References: ${p.messageId} ${parent.providerMessageId}\r\n`);
    expect(head).toContain(`List-Unsubscribe: <${BASE_URL}/u/token-${p.prospectId}>\r\n`);
    expect(body).toContain(Buffer.from("Kiitos! Sopiiko **tiistai**?").toString("base64"));

    // Not an answer before Postfix has it.
    expect(await openReplies()).toBe(1);
    const res = await report(result.messageId, { outcome: "sent" });
    expect(res.status).toBe(200);
    expect(await mailById(result.messageId)).toMatchObject({ status: "sent", inReplyToId: parent.id, issueId: parent.issueId });
    expect(await openReplies()).toBe(0);
    expect(await queue()).toEqual([]);
    expect((await report(result.messageId, { outcome: "sent" })).status).toBe(404);
  });

  it("lists the colleague too when somebody uses the link, which the answer and the first mail share (RK9-1444)", async () => {
    const p = await prospect("info@example.com");
    const other = await prospect("info@other.example");
    const parent = await reply(p, { from: "Matti@example.com" });
    expect(await answer(parent.id)).toMatchObject({ ok: true });
    const [item] = await queue();
    expect(item.envelopeTo.toLowerCase()).toBe("matti@example.com");
    expect((await report(item.id, { outcome: "sent" })).status).toBe(200);

    await request(express().use(unsubscribeRoutes(db))).post(`/u/token-${p.prospectId}`).expect(200);
    const listed = (await db.select().from(outreachSuppressions)).map((row) => [row.email, row.reason]);
    expect(listed.sort()).toEqual([["info@example.com", "unsubscribe"], ["matti@example.com", "unsubscribe"]]);
    const statuses = await db.select({ id: outreachProspects.id, status: outreachProspects.status }).from(outreachProspects);
    expect(statuses.find((row) => row.id === p.prospectId)?.status).toBe("unsubscribed");
    expect(statuses.find((row) => row.id === other.prospectId)?.status).toBe("new");
  });

  it("does not use the company's own mail provider when it has one", async () => {
    const parent = await reply(await prospect("a@example.com", saa));
    expect(await answer(parent.id, saa)).toMatchObject({ ok: true, queued: true });
    expect((await queue())[0].envelopeFrom).toBe(`saatavilla@${DOMAIN}`);
  });

  it("answers from our address also when the prospect put it in Cc", async () => {
    const parent = await reply(await prospect("a@example.com"), { to: "kollega@example.com", cc: `rk9@${DOMAIN}` });
    expect(await answer(parent.id)).toMatchObject({ ok: true, queued: true });
    expect((await queue())[0]).toMatchObject({ envelopeFrom: `rk9@${DOMAIN}`, envelopeTo: "a@example.com" });
  });

  it("refuses to pick another address when the route is gone, and another company's mail", async () => {
    const parent = await reply(await prospect("a@example.com"));
    expect(await answer(parent.id, saa)).toMatchObject({ ok: false, reason: "parent_not_found" });
    await db.update(rk9EmailMessages).set({ toAddresses: [`poistettu@${DOMAIN}`] }).where(eq(rk9EmailMessages.id, parent.id));
    expect(await answer(parent.id)).toMatchObject({ ok: false, reason: "unknown_route_key" });
    expect(await queue()).toEqual([]);
  });

  describe("opt-out", () => {
    it.each([
      ["the person", "a@example.com", "a@example.com", "manual"],
      ["the person, whose address bounced", "a@example.com", "a@example.com", "bounce_hard"],
      ["the prospect address, when a colleague answers", "info@example.com", "matti@example.com", "unsubscribe"],
      ["the prospect address, when a private address answers", "info@example.com", "matti@gmail.example", "unsubscribe"],
    ])("blocks an answer when the global list has %s", async (_name, prospectEmail, from, reason) => {
      const parent = await reply(await prospect(prospectEmail), { from });
      await refuse(prospectEmail, reason);
      expect(await answer(parent.id)).toEqual({ ok: false, reason: "suppressed", addresses: [prospectEmail] });
      expect(await queue()).toEqual([]);
    });

    it("answers a colleague when the prospect address only bounced", async () => {
      const parent = await reply(await prospect("info@example.com"), { from: "matti@example.com" });
      await refuse("info@example.com", "bounce_hard");
      expect(await answer(parent.id)).toMatchObject({ ok: true });
    });

    describe("holds a refusal that is stored on the prospect address", () => {
      const event = (prospectId: string, type: "bounce_hard" | "unsubscribe") =>
        recordEvent(db, rk9, { prospectId, messageId: null, type, payload: {} });
      const listed = (reason: "manual") => addOutreachSuppression(db, { email: "info@example.com", reason });
      const edit = (prospectId: string) =>
        db.update(outreachProspects).set({ email: "matti@example.com" }).where(eq(outreachProspects.id, prospectId));

      it.each([
        ["one-click opt-out, then the address is edited", async (id: string) => {
          await event(id, "unsubscribe");
          await edit(id);
        }],
        ["listed by hand, then the address is edited", async (id: string) => {
          await listed("manual");
          await edit(id);
        }],
        ["bounce, then one-click opt-out", async (id: string) => {
          await event(id, "bounce_hard");
          await event(id, "unsubscribe");
        }],
        ["bounce, then listed by hand, then the address is edited", async (id: string) => {
          await event(id, "bounce_hard");
          await listed("manual");
          await edit(id);
        }],
        ["bounce, then listed by hand", async (id: string) => {
          await event(id, "bounce_hard");
          await listed("manual");
        }],
      ])("%s", async (_name, refusal) => {
        const p = await prospect("info@example.com");
        const parent = await reply(p, { from: "matti@example.com" });
        const waiting = await answer(parent.id);
        if (!waiting.ok) throw new Error(waiting.reason);
        await refusal(p.prospectId);
        expect(await answer(parent.id)).toMatchObject({ ok: false, reason: "suppressed" });
        expect(await queue()).toEqual([]);
        expect((await mailById(waiting.messageId)).status).toBe("failed");
      });

      it("and a later bounce does not weaken it", async () => {
        await listed("manual");
        const again = await addOutreachSuppression(db, { email: "info@example.com", reason: "bounce_hard" });
        expect(again).toMatchObject({ created: false, reasonChanged: false, entry: { reason: "manual" } });
      });
    });

    it("stops a queued answer when the refusal comes before it leaves", async () => {
      const { id, parent } = await queued();
      await refuse("a@example.com");
      expect(await queue()).toEqual([]);
      expect((await mailById(id)).status).toBe("failed");
      expect(await comments(parent.issueId!)).toEqual([expect.stringContaining("estolistalla")]);
      expect(await openReplies()).toBe(1);
    });

    it("holds in an outreach thread for a send from the company's own address too", async () => {
      const parent = await reply(await prospect("a@example.com", saa));
      await refuse("a@example.com");
      const send = (to: string, inReplyToMessageId: string | null) =>
        createEmailService(db).sendEmail({
          companyId: saa,
          agentId: null,
          runId: null,
          routeKey: "tuki",
          to: [to],
          subject: "Hei",
          bodyMarkdown: "Hei",
          inReplyToMessageId,
        });
      expect(await send("a@example.com", parent.id)).toMatchObject({ ok: false, reason: "suppressed" });
      expect(await send("toinen@example.com", parent.id)).toMatchObject({ ok: false, reason: "suppressed" });
    });
  });

  it("parks an agent's answer behind an approval, with the real sender in the audit", async () => {
    const parent = await reply(await prospect("a@example.com"));
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = { type: "agent", companyId: rk9, agentId, runId: null } as never;
      next();
    });
    app.use("/api", rk9EmailRoutes(db));
    const res = await request(app)
      .post(`/api/companies/${rk9}/email/reply`)
      .send({ inReplyToMessageId: parent.id, bodyMarkdown: "Kiitos!" });
    expect(res.status).toBe(202);
    expect(res.body.status).toBe("pending_approval");
    expect(await queue()).toEqual([]);
    const [audit] = await db.select().from(emailOutboundAudit).orderBy(desc(emailOutboundAudit.createdAt));
    expect(audit).toMatchObject({ status: "pending_approval", fromAddress: `rk9@${DOMAIN}` });
  });

  describe("delivery", () => {
    it("waits after a 4xx, tries again and gives up after three attempts", async () => {
      const { id, parent } = await queued();
      const busy = { outcome: "failed", smtpCode: 421, response: "try later" };
      const passTime = async () => {
        const { headers } = await mailById(id);
        const past = new Date(Date.now() - 1000).toISOString();
        await db
          .update(rk9EmailMessages)
          .set({ headers: { ...(headers as object), "x-retry-at": past } })
          .where(eq(rk9EmailMessages.id, id));
      };
      for (const minutes of [5, 30]) {
        expect((await report(id, busy)).body.status).toBe("queued");
        // The daemon polls again at once: an item here would be a hot loop.
        expect(await queue()).toEqual([]);
        const retryAt = Date.parse(((await mailById(id)).headers as Record<string, string>)["x-retry-at"]);
        expect(Math.abs(retryAt - Date.now() - minutes * 60_000)).toBeLessThan(30_000);
        await passTime();
        const [item] = await queue();
        expect(item.id).toBe(id);
        expect(item.raw).not.toContain("x-retry-at");
      }
      expect((await report(id, busy)).body.status).toBe("failed");
      expect(await queue()).toEqual([]);
      expect(await comments(parent.issueId!)).toEqual([expect.stringContaining("SMTP 421")]);
    });

    // RK9-1440: the daemon sends a 5xx that is not about the recipient as 451.
    it("names the code that the mail server gave, on the issue", async () => {
      const { id, parent } = await queued();
      const denied = toSendReport({ ok: false, code: 554, response: "554 5.7.1 <a@example.com>: Relay access denied" });
      for (const status of ["queued", "queued", "failed"]) expect((await report(id, denied)).body.status).toBe(status);
      expect(await comments(parent.issueId!)).toEqual([expect.stringContaining("SMTP 554")]);
    });

    // RK9-1433: the answer took its quota when it was queued.
    describe("daily quota", () => {
      const used = async () =>
        Object.fromEntries((await db.select().from(emailRateLimits)).map((row) => [row.agentId, row.count]));
      const oneEach = { [agentId]: 1, [COMPANY_AGENT_SENTINEL]: 1 };
      const noneLeft = { [agentId]: 0, [COMPANY_AGENT_SENTINEL]: 0 };
      const refused = (smtpCode: number) => ({ outcome: "failed", smtpCode, response: "no" });

      const queuedByAgent = async () => {
        const parent = await reply(await prospect("a@example.com"));
        const result = await createEmailService(db).replyToMessage({
          companyId: rk9,
          agentId,
          runId: null,
          inReplyToMessageId: parent.id,
          bodyMarkdown: "Kiitos!",
        });
        if (!result.ok) throw new Error(result.reason);
        expect(await used()).toEqual(oneEach);
        return result.messageId;
      };

      it("comes back once after a final refusal by the mail server", async () => {
        const id = await queuedByAgent();
        expect((await report(id, refused(550))).body.status).toBe("failed");
        expect(await used()).toEqual(noneLeft);
        expect((await report(id, refused(550))).status).toBe(404);
        expect(await used()).toEqual(noneLeft);
      });

      it("comes back to the day that it was taken from", async () => {
        const id = await queuedByAgent();
        const yesterday = new Date(Date.now() - 24 * 3600 * 1000);
        yesterday.setUTCHours(0, 0, 0, 0);
        await db.insert(emailRateLimits).values({ companyId: rk9, agentId, windowStart: yesterday, count: 5 });
        const { headers } = await mailById(id);
        await db
          .update(rk9EmailMessages)
          .set({ headers: { ...(headers as object), "x-quota-day": yesterday.toISOString() } })
          .where(eq(rk9EmailMessages.id, id));
        await report(id, refused(550));
        const rows = await db.select().from(emailRateLimits).where(eq(emailRateLimits.agentId, agentId));
        expect(rows.map((row) => row.count).sort()).toEqual([1, 4]);
      });

      it("comes back when an opt-out stops the answer", async () => {
        await queuedByAgent();
        await refuse("a@example.com");
        expect(await queue()).toEqual([]);
        expect(await used()).toEqual(noneLeft);
      });

      it("comes back when the thread is gone", async () => {
        const id = await queuedByAgent();
        await db.update(rk9EmailMessages).set({ inReplyToId: null }).where(eq(rk9EmailMessages.id, id));
        expect(await queue()).toEqual([]);
        expect((await mailById(id)).status).toBe("failed");
        expect(await used()).toEqual(noneLeft);
      });

      it.each([
        [450, undefined, noneLeft],
        [421, undefined, oneEach], // an old daemon reports a broken connection so too: the mail may have left
        [421, 1, noneLeft], // RK9-1434: this daemon would have said that it does not know
      ])("after SMTP %i (attempt %s) and then a refusal", async (first, attempt, expected) => {
        const id = await queuedByAgent();
        expect((await report(id, { ...refused(first), attempt })).body.status).toBe("queued");
        expect((await report(id, refused(550))).body.status).toBe("failed");
        expect(await used()).toEqual(expected);
      });

      const passLease = async (id: string) => {
        const { headers } = await mailById(id);
        await db
          .update(rk9EmailMessages)
          .set({ headers: { ...(headers as object), "x-retry-at": new Date(Date.now() - 1000).toISOString() } })
          .where(eq(rk9EmailMessages.id, id));
      };

      // RK9-1437
      it("comes back when an opt-out stops the answer after the fetch", async () => {
        const id = await queuedByAgent();
        expect(await queue()).toHaveLength(1);
        expect(await clear(id)).toEqual({ send: true });
        await refuse("a@example.com");
        expect(await clear(id)).toEqual({ send: false, reason: "not_contactable" });
        expect((await mailById(id)).status).toBe("failed");
        expect(await used()).toEqual(noneLeft);
        expect(await clear(id)).toEqual({ send: false, reason: "not_queued" });
      });

      it("stays used when the daemon fetched the answer without a report, before an opt-out", async () => {
        const id = await queuedByAgent();
        expect(await queue()).toHaveLength(1);
        await passLease(id);
        await refuse("a@example.com");
        expect(await queue()).toEqual([]);
        expect((await mailById(id)).status).toBe("failed");
        expect(await used()).toEqual(oneEach);
      });

      it("stays used when the daemon fetched the answer without a report, and the second copy is refused", async () => {
        const id = await queuedByAgent();
        expect(await queue()).toHaveLength(1);
        await passLease(id);
        expect(await queue()).toHaveLength(1);
        expect((await report(id, refused(550))).body.status).toBe("failed");
        expect(await used()).toEqual(oneEach);
      });

      it("comes back when the daemon reported a refusal before the opt-out", async () => {
        const id = await queuedByAgent();
        expect(await queue()).toHaveLength(1);
        expect((await report(id, refused(450))).body.status).toBe("queued");
        await passLease(id);
        await refuse("a@example.com");
        expect(await queue()).toEqual([]);
        expect(await used()).toEqual(noneLeft);
      });

      it("stays used after a delivery", async () => {
        const id = await queuedByAgent();
        expect((await queue())[0].raw).not.toMatch(/x-quota-day|x-unreported/);
        await report(id, { outcome: "sent" });
        expect(await used()).toEqual(oneEach);
      });
    });

    // RK9-1434
    describe("a repeated, late or broken report", () => {
      const change = async (id: string, headers: Record<string, string>) =>
        db
          .update(rk9EmailMessages)
          .set({ headers: { ...((await mailById(id)).headers as object), ...headers } })
          .where(eq(rk9EmailMessages.id, id));
      const endLease = (id: string) => change(id, { "x-retry-at": new Date(Date.now() - 1000).toISOString() });
      const quota = async () => (await db.select().from(emailRateLimits)).map((row) => row.count);
      const busy = (attempt: number) => ({ outcome: "failed", smtpCode: 450, response: "busy", attempt });

      it("counts one try once", async () => {
        const { id } = await queued();
        const [item] = await queue();
        expect(item.attempt).toBe(1);
        await Promise.all([report(id, busy(1)), report(id, busy(1))]);
        const first = await mailById(id);
        expect((await report(id, busy(1))).body.status).toBe("queued");
        expect(await mailById(id)).toEqual(first);
        await endLease(id);
        expect((await queue())[0].attempt).toBe(2);
      });

      it.each(["email_outbound_audit", "issue_comments"])(
        "changes nothing when the write to %s fails, and the next report does all of it",
        async (table) => {
          const { id, parent } = await queued();
          await queue();
          const refusal = { outcome: "failed", smtpCode: 550, response: "no such user", attempt: 1 };
          await db.execute(sql`CREATE OR REPLACE FUNCTION refuse_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$`);
          await db.execute(sql.raw(`CREATE TRIGGER refuse BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION refuse_write()`));
          try {
            expect((await report(id, refusal)).status).toBe(500);
            // The queue has the same step for an opt-out. One broken answer must not stop the poll.
            await endLease(id);
            await refuse("a@example.com");
            expect(await queue()).toEqual([]);
          } finally {
            await db.execute(sql.raw(`DROP TRIGGER refuse ON ${table}`));
          }
          expect((await mailById(id)).status).toBe("queued");
          expect(await quota()).toEqual([1]);

          expect((await report(id, refusal)).body.status).toBe("failed");
          expect(await quota()).toEqual([0]);
          expect(await comments(parent.issueId!)).toEqual([expect.stringContaining("SMTP 550")]);
        },
      );

      // RK9-1437
      it.each([
        ["gives the quota back when a pause held the answer and it never left", false, [0]],
        ["keeps the quota when an earlier copy may have left before the pause", true, [1]],
      ])("%s", async (_name, hasEarlierCopy, expected) => {
        const { id } = await queued();
        await queue();
        if (hasEarlierCopy) {
          await endLease(id);
          await queue();
        }
        await db.insert(outreachSenderPauses).values({ senderIdentity: `rk9@${DOMAIN}`, reason: "manual" });
        expect(await clear(id)).toEqual({ send: false, reason: "sender_paused" });
        await db.delete(outreachSenderPauses);
        await endLease(id);
        await refuse("a@example.com");
        expect(await queue()).toEqual([]);
        expect((await mailById(id)).status).toBe("failed");
        expect(await quota()).toEqual(expected);
        // The report of the earlier copy can still come.
        expect((await report(id, { outcome: "sent" })).status).toBe(hasEarlierCopy ? 200 : 404);
      });

      it("corrects the issue when the answer had left before the queue stopped it", async () => {
        const { id, parent } = await queued();
        await queue();
        await endLease(id);
        await refuse("a@example.com");
        await queue();
        expect((await mailById(id)).status).toBe("failed");
        expect((await report(id, { outcome: "sent" })).body.status).toBe("sent");
        expect(await comments(parent.issueId!)).toEqual([
          expect.stringContaining("estolistalla"),
          expect.stringContaining("lähti sittenkin"),
        ]);
        expect(await quota()).toEqual([1]);
      });

      it("does not take a late delivery of an answer that the daemon never had, or has reported as refused", async () => {
        const never = await queued();
        await refuse("a@example.com");
        await queue();
        expect((await report(never.id, { outcome: "sent" })).status).toBe(404);
        const refused = await queued(await prospect("b@example.com"));
        await queue();
        await report(refused.id, { outcome: "failed", smtpCode: 550, response: "no" });
        expect((await report(refused.id, { outcome: "sent" })).status).toBe(404);
      });

      it("asks a human when nobody knows whether the answer left, and never sends it again", async () => {
        const { id, parent, rfc822Id } = await queued();
        await queue();
        const lost = { outcome: "sent", confirmed: false, sentAt: new Date().toISOString() };
        expect((await report(id, lost)).body.status).toBe("unknown");
        expect((await report(id, lost)).status).toBe(404);
        await endLease(id);
        expect(await queue()).toEqual([]);
        expect(await comments(parent.issueId!)).toEqual([expect.stringContaining(rfc822Id)]);
        expect(await openReplies()).toBe(1);
        expect(await quota()).toEqual([1]);
      });

      it.each(["done", "cancelled"])("opens an issue for it when the reply's own issue is %s", async (status) => {
        const { id, parent } = await queued();
        await db.update(issues).set({ status }).where(eq(issues.id, parent.issueId!));
        await report(id, { outcome: "sent", confirmed: false });
        expect(await db.select().from(issues).where(eq(issues.originKind, "outreach_send_unconfirmed"))).toHaveLength(1);
      });

      it("opens an issue for it when the reply's own issue is hidden", async () => {
        const { id, parent } = await queued();
        await db.update(issues).set({ hiddenAt: new Date() }).where(eq(issues.id, parent.issueId!));
        await report(id, { outcome: "sent", confirmed: false });
        expect(await sharedIssues("outreach_send_unconfirmed")).toHaveLength(1);
        expect(await comments(parent.issueId!)).toEqual([]);
      });

      // RK9-1437: nobody reads a comment on a closed issue.
      describe("when the reply's own issue is closed", () => {
        const close = (issueId: string) => db.update(issues).set({ status: "done" }).where(eq(issues.id, issueId));

        it.each<[string, (id: string, rfc822Id: string) => Promise<unknown>, string]>([
          ["a refusal", (id) => report(id, { outcome: "failed", smtpCode: 550, response: "<a@example.com> unknown" }), "SMTP 550"],
          ["an opt-out", (id) => refuse("a@example.com").then(() => clear(id)), "estolistalla"],
          [
            "a bounce",
            async (id, rfc822Id) => {
              await report(id, { outcome: "sent" });
              expect(await markReplyBounced(db, rfc822Id)).toBe(true);
            },
            "palautui",
          ],
        ])("tells about %s on a shared issue, which the digest names", async (_name, fail, why) => {
          const { id, parent, rfc822Id } = await queued();
          await queue();
          await close(parent.issueId!);
          await fail(id, rfc822Id);
          const [issue, ...others] = await sharedIssues("outreach_reply_undelivered");
          expect(others).toEqual([]);
          const [own] = await db.select().from(issues).where(eq(issues.id, parent.issueId!));
          expect(issue).toMatchObject({ companyId: rk9, status: "todo", description: expect.stringContaining(why) });
          expect(issue.description).toContain(own.identifier);
          expect(issue.description).not.toContain("a@example.com");
          expect((await buildOutreachDigest(db)).text).toContain(`Vastaus ei mennyt perille, tarkista 1: ${issue.identifier}`);
          expect(await comments(parent.issueId!)).toEqual([]);
        });

        it("corrects an unknown answer on the shared issue", async () => {
          const { id, parent } = await queued();
          await queue();
          await close(parent.issueId!);
          await report(id, { outcome: "sent", confirmed: false });
          expect((await report(id, { outcome: "sent" })).body.status).toBe("sent");
          const [issue] = await sharedIssues("outreach_send_unconfirmed");
          expect(await comments(issue.id)).toEqual([expect.stringContaining("lähti sittenkin")]);
        });
      });

      it("opens an issue for it when the thread has none", async () => {
        const { id } = await queued();
        await db.update(rk9EmailMessages).set({ issueId: null }).where(eq(rk9EmailMessages.id, id));
        await report(id, { outcome: "sent", confirmed: false });
        expect(await db.select().from(issues).where(eq(issues.originKind, "outreach_send_unconfirmed"))).toHaveLength(1);
      });
    });

    // RK9-1399: without a lease, the next poll gets the same mail at once.
    it("does not hand out an answer again at once when the daemon's report is rejected", async () => {
      const { id } = await queued();
      expect(await queue()).toHaveLength(1);
      expect((await report(id, { outcome: "failed", smtpCode: 354, response: "go ahead" })).ok).toBe(false);
      expect((await report(id, { outcome: "failed", smtpCode: 421, response: "x".repeat(2001) })).ok).toBe(false);
      expect(await queue()).toEqual([]);

      const { headers } = await mailById(id);
      const minutes = (Date.parse((headers as Record<string, string>)["x-retry-at"]) - Date.now()) / 60_000;
      expect(minutes).toBeGreaterThan(45); // 5 min per item, ten items by default
      expect(minutes).toBeLessThanOrEqual(50);
      await db
        .update(rk9EmailMessages)
        .set({ headers: { ...(headers as object), "x-retry-at": new Date(Date.now() - 1000).toISOString() } })
        .where(eq(rk9EmailMessages.id, id));
      expect(await queue()).toHaveLength(1);
      // A late report still counts.
      expect((await report(id, { outcome: "sent" })).body.status).toBe("sent");
    });

    it("gives an answer to one of two polls at the same time", async () => {
      await queued();
      expect((await Promise.all([queue(), queue(), queue()])).flat()).toHaveLength(1);
    });

    // RK9-1437: the second poll read the row before the first one took it.
    it("does not stop an answer that another poll is handing out", async () => {
      const { id } = await queued();
      await refuse("a@example.com");
      let second: Promise<unknown> = Promise.resolve();
      await db.transaction(async (first) => {
        const { headers } = await mailById(id);
        const leased = { ...(headers as object), "x-retry-at": new Date(Date.now() + 60_000).toISOString() };
        await first.update(rk9EmailMessages).set({ headers: leased }).where(eq(rk9EmailMessages.id, id));
        second = queue();
        await waitForBlockedQuery(db);
      });
      expect(await second).toEqual([]);
      expect((await mailById(id)).status).toBe("queued");
      // The daemon asks before it sends, so the mail stops there.
      expect(await clear(id)).toEqual({ send: false, reason: "not_contactable" });
    });

    it("asks for the clearance with the sender's key and a known id only", async () => {
      const { id } = await queued();
      expect((await post("clearance", randomUUID(), { envelopeTo: "a@example.com" })).status).toBe(404);
      expect((await post("clearance", "no-uuid", { envelopeTo: "a@example.com" })).status).toBe(404);
      expect((await post("clearance", id, { envelopeTo: "a@example.com" }).set("authorization", "Bearer wrong")).status).toBe(401);
      await db.insert(outreachSenderPauses).values({ senderIdentity: `RK9@${DOMAIN}`, reason: "manual" });
      expect(await clear(id)).toEqual({ send: false, reason: "sender_paused" });
      expect((await mailById(id)).status).toBe("queued");
    });

    it("counts a waiting answer in the queue depth", async () => {
      const { id } = await queued();
      expect((await collectOutreachPrometheusMetrics(db)).queueDepth).toBe(1);
      await report(id, { outcome: "sent" });
      expect((await collectOutreachPrometheusMetrics(db)).queueDepth).toBe(0);
    });

    it("tells the issue about a 5xx and does not show the answer as given", async () => {
      const { id, parent } = await queued();
      expect((await report(id, { outcome: "failed", smtpCode: 550, response: "no such user" })).body.status).toBe("failed");
      expect(await comments(parent.issueId!)).toEqual([expect.stringContaining("SMTP 550")]);
      expect(await openReplies()).toBe(1);
    });

    it("puts the issue back on the digest when the answer bounces later", async () => {
      const { id, rfc822Id } = await queued();
      await report(id, { outcome: "sent" });
      expect(await openReplies()).toBe(0);
      const raw = [
        `From: mailer-daemon@${DOMAIN}`,
        `To: rk9@${DOMAIN}`,
        "Subject: Undelivered",
        'Content-Type: multipart/report; report-type=delivery-status; boundary="b"',
        "MIME-Version: 1.0",
        "",
        "--b",
        "Content-Type: text/plain",
        "",
        "Failed.",
        "--b",
        "Content-Type: message/delivery-status",
        "",
        "Reporting-MTA: dns; mail.outreach.rk9.fi",
        "",
        "Final-Recipient: rfc822; a@example.com",
        "Action: failed",
        "Status: 5.1.1",
        "Diagnostic-Code: smtp; 550 5.1.1 no such user",
        "",
        "--b",
        "Content-Type: message/rfc822",
        "",
        `From: rk9@${DOMAIN}`,
        "To: a@example.com",
        `Message-ID: ${rfc822Id}`,
        "Subject: Re: Hei",
        "",
        "x",
        "--b--",
        "",
      ].join("\r\n");
      const { outcome } = await processOutreachInboundMail(db, Buffer.from(raw), { ownDomains: [DOMAIN] });
      expect(outcome).toBe("bounce_recorded");
      expect((await mailById(id)).status).toBe("bounced");
      expect(await openReplies()).toBe(1);
    });

    it("waits while the sender identity is paused", async () => {
      await queued();
      await db.insert(outreachSenderPauses).values({ senderIdentity: `rk9@${DOMAIN}`, reason: "manual" });
      expect(await queue()).toEqual([]);
      await db.delete(outreachSenderPauses);
      expect(await queue()).toHaveLength(1);
    });
  });

  it("recognises the next replies, also when the client names only our answer", async () => {
    const p = await prospect("a@example.com");
    let parent = await reply(p);
    const issueId = parent.issueId;
    for (let round = 0; round < 12; round += 1) {
      const result = await answer(parent.id);
      if (!result.ok) throw new Error(result.reason);
      await report(result.messageId, { outcome: "sent" });
      const next = await inbound({
        From: p.email,
        To: `rk9@${DOMAIN}`,
        Subject: "Re: Hei",
        "In-Reply-To": result.providerMessageId,
      });
      expect(next.outcome).toBe("reply_recorded");
      expect(next.mail.issueId).toBe(issueId);
      expect(await openReplies()).toBe(1);
      parent = next.mail;
    }
    const replies = await db
      .select()
      .from(outreachEvents)
      .where(and(eq(outreachEvents.prospectId, p.prospectId), eq(outreachEvents.type, "reply")));
    expect(replies).toHaveLength(13);
  });

  it("keeps References within one header line and drops forged header text", async () => {
    const p = await prospect("a@example.com");
    const parent = await reply(p);
    const long = Array.from({ length: 40 }, () => `<${randomUUID()}@mail.example.com>`);
    await db
      .update(rk9EmailMessages)
      .set({
        headers: {
          "message-id": parent.providerMessageId,
          "in-reply-to": p.messageId,
          references: [...long, "<a\r\nBcc:x@evil.example>"].join(" "),
        },
      })
      .where(eq(rk9EmailMessages.id, parent.id));
    expect(await answer(parent.id)).toMatchObject({ ok: true });
    const [{ raw }] = await queue();
    const line = raw.split("\r\n").find((l) => l.startsWith("References: "))!;
    expect(line.length).toBeLessThan(998);
    expect(line.startsWith(`References: ${p.messageId} `)).toBe(true);
    expect(line.endsWith(parent.providerMessageId)).toBe(true);
    expect(raw).not.toContain("evil.example");
  });
});
