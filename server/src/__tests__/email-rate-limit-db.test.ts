// RK9-1398: the daily send limit against a real Postgres. The limiter read the
// counter in the shape of another driver, got 0 every time and never stopped a
// send. Only the mail provider is replaced here.
// RK9-1410: system mail has its own quotas, and a send that the provider checks
// stop uses no quota. These tests go through the real senders.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  companyEmailConfig,
  createDb,
  emailOutboundAudit,
  emailRateLimits,
  emailRoutes,
  emailTemplates,
  issues,
  rk9EmailMessages,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.ts";

const providerSend = vi.hoisted(() => vi.fn());
vi.mock("../services/email/provider.js", () => ({ createMailProvider: () => ({ send: providerSend }) }));

import { logger } from "../middleware/logger.ts";
import { maybeSendAutoReply } from "../services/email/auto-reply.ts";
import { startDeliverabilityMonitor } from "../services/email/deliverability-monitor.ts";
import { startEmailEscalationCron } from "../services/email/escalation.ts";
import { createEmailService, type SendEmailInput } from "../services/email/index.ts";
import { COMPANY_AGENT_SENTINEL } from "../services/email/rate-limiter.ts";

describe("daily e-mail limit", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  const [agentA, agentB, templateId] = [randomUUID(), randomUUID(), randomUUID()];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-email-rate-limit-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Saatavilla", issuePrefix: "SAA" });
    await db.insert(agents).values(
      [agentA, agentB].map((id) => ({ id, companyId, name: id, role: "general", adapterType: "process" })),
    );
    // No `noreply` route, as in production (RK9-1433). The key `tuki` has two routes.
    await db.insert(emailRoutes).values([
      { companyId, localPart: "tuki", domain: "saatavilla.fi", routeKey: "tuki" },
      { companyId, localPart: "tuki", domain: "toinen.example", routeKey: "tuki", escalateAfterHours: 36 },
      { companyId, localPart: "saatavilla", domain: "outreach.example", routeKey: "outreach" },
    ]);
    await db.insert(emailTemplates).values({ id: templateId, companyId, key: "generic", bodyMdTpl: "Kiitos viestistä." });
  }, 120_000);

  beforeEach(async () => {
    for (const table of [emailRateLimits, emailOutboundAudit, rk9EmailMessages, issues, companyEmailConfig]) {
      await db.delete(table);
    }
    providerSend.mockReset();
    providerSend.mockImplementation(async () => ({ ok: true, providerMessageId: randomUUID() }));
  });

  afterAll(async () => {
    await db?.$client?.end?.({ timeout: 5 });
    await tempDb?.cleanup();
  });

  const setLimits = (maxPerAgentPerDay: number, maxPerCompanyPerDay: number, mailProvider = "ses") =>
    db.insert(companyEmailConfig).values({
      companyId,
      primaryDomain: "saatavilla.fi",
      sendingDomain: "saatavilla.fi",
      mailProvider,
      status: "verified",
      maxPerAgentPerDay,
      maxPerCompanyPerDay,
    });

  const send = (agentId: string | null, extra: Partial<SendEmailInput> = {}) =>
    createEmailService(db).sendEmail({
      companyId,
      agentId,
      runId: null,
      routeKey: "tuki",
      to: ["asiakas@example.com"],
      subject: "Hei",
      bodyMarkdown: "Hei",
      ...extra,
    });

  const counts = async () =>
    Object.fromEntries((await db.select().from(emailRateLimits)).map((row) => [row.agentId, row.count]));

  const insertMail = async (values: Partial<typeof rk9EmailMessages.$inferInsert>) => {
    const [row] = await db
      .insert(rk9EmailMessages)
      .values({
        companyId,
        direction: "inbound",
        providerMessageId: randomUUID(),
        fromAddress: "asiakas@example.com",
        toAddresses: ["tuki@saatavilla.fi"],
        routeKey: "tuki",
        status: "received",
        receivedAt: new Date(),
        ...values,
      })
      .returning({ id: rk9EmailMessages.id });
    return row.id;
  };

  const autoReply = async (fromAddress: string) =>
    maybeSendAutoReply(db, createEmailService(db), {
      companyId,
      inboundMessageId: await insertMail({ fromAddress }),
      routeKey: "tuki",
      fromAddress,
      subject: "Kysymys",
      templateId,
    });

  /** Twenty bounced sends are enough for the monitor to alert. */
  const runAlert = async () => {
    for (let i = 0; i < 20; i++) await insertMail({ direction: "outbound", status: "bounced" });
    const monitor = startDeliverabilityMonitor(db, createEmailService(db), { ceoEmail: "johto@example.com" });
    await monitor.runNow();
    monitor.stop();
  };

  const insertOverdueMail = async (hours = 48, extra: Partial<typeof rk9EmailMessages.$inferInsert> = {}) => {
    const [issue] = await db.insert(issues).values({ companyId, title: "Apua", status: "todo" }).returning();
    return insertMail({ issueId: issue.id, receivedAt: new Date(Date.now() - hours * 3600 * 1000), ...extra });
  };

  const waitingMails = async () =>
    (await db.select().from(rk9EmailMessages)).filter((m) => m.direction === "inbound" && !m.escalatedAt).map((m) => m.id);

  const sentMails = () =>
    providerSend.mock.calls.map(([mail]) => mail as { from: string; subject: string; text: string });

  const runEscalation = async () => {
    const cron = startEmailEscalationCron(db, createEmailService(db), { ceoEmail: "johto@example.com" });
    await cron.runNow();
    cron.stop();
  };

  /** The first word of each subject that reached the provider. */
  const sentSubjects = () => providerSend.mock.calls.map(([mail]) => (mail.subject as string).split(" ")[0]);

  const refusedScopes = async () =>
    (await db.select().from(emailOutboundAudit))
      .filter((row) => row.status === "blocked_rate_limit")
      .map((row) => row.errorCode);

  it("stops the third send of an agent when the agent limit is 2", async () => {
    await setLimits(2, 500);
    expect(await send(agentA)).toMatchObject({ ok: true });
    expect(await send(agentA)).toMatchObject({ ok: true });
    expect(await send(agentA)).toEqual({ ok: false, reason: "rate_limit", scope: "agent" });
    expect(providerSend).toHaveBeenCalledTimes(2);
    // A refused send does not use up the company's quota, and another agent still has its own.
    expect(await counts()).toEqual({ [agentA]: 2, [COMPANY_AGENT_SENTINEL]: 2 });
    expect(await send(agentB)).toMatchObject({ ok: true });
  });

  it("stops the third send of the company when the company limit is 2, whoever sends", async () => {
    await setLimits(50, 2);
    expect(await send(agentA)).toMatchObject({ ok: true });
    expect(await send(null)).toMatchObject({ ok: true });
    expect(await send(agentB)).toEqual({ ok: false, reason: "rate_limit", scope: "company" });
    expect(await send(null)).toEqual({ ok: false, reason: "rate_limit", scope: "company" });
    expect(providerSend).toHaveBeenCalledTimes(2);
    expect(await counts()).toEqual({ [agentA]: 1, [agentB]: 0, [COMPANY_AGENT_SENTINEL]: 2 });
  });

  it("does not let sends at the same moment go over the limit", async () => {
    await setLimits(2, 500);
    const results = await Promise.all(Array.from({ length: 8 }, () => send(agentA)));
    expect(results.filter((result) => result.ok)).toHaveLength(2);
    expect(providerSend).toHaveBeenCalledTimes(2);
  });

  it("keeps agent mail, escalations and alerts going when the auto-reply quota is full", async () => {
    await setLimits(50, 5); // one auto-reply, one escalation and one alert per day
    expect(await autoReply("eka@example.com")).toEqual({ sent: true });
    expect(await autoReply("toka@example.com")).toEqual({ sent: false, reason: "rate_limit" });
    expect(await refusedScopes()).toEqual(["auto_reply"]);

    for (let i = 0; i < 5; i++) expect(await send(agentA)).toMatchObject({ ok: true });
    await insertOverdueMail();
    await runEscalation();
    await runAlert();
    expect(sentSubjects().slice(-2)).toEqual(["[Eskalaatio]", "[Hälytys]"]);
  });

  it("sends system mail when the company quota is full", async () => {
    await setLimits(50, 1);
    expect(await send(agentA)).toMatchObject({ ok: true });
    expect(await send(agentA)).toMatchObject({ reason: "rate_limit", scope: "company" });

    await insertOverdueMail();
    await runEscalation();
    await runAlert();
    expect(await autoReply("eka@example.com")).toEqual({ sent: true });
    expect(sentSubjects()).toEqual(["Hei", "[Eskalaatio]", "[Hälytys]", "Re:"]);
  });

  it("stops escalations at their own quota, keeps the rest for later and leaves the alerts alone", async () => {
    await setLimits(50, 5);
    await insertOverdueMail(72);
    await runEscalation();
    const later = [await insertOverdueMail(30), await insertOverdueMail(40)];
    await runEscalation();
    expect(sentSubjects()).toEqual(["[Eskalaatio]"]);
    // One refusal and one audit row per tick, not one per message.
    expect(await refusedScopes()).toEqual(["escalation"]);
    expect((await waitingMails()).sort()).toEqual(later.sort());

    await runAlert();
    expect(sentSubjects()).toEqual(["[Eskalaatio]", "[Hälytys]"]);
  });

  it("escalates a message that comes after a flood on the same day", async () => {
    await setLimits(50, 500); // 50 escalations per day
    for (let i = 0; i < 120; i++) {
      await insertOverdueMail(60, { fromAddress: i < 60 ? "tulva@example.com" : `tulva${i}@example.com` });
    }
    await runEscalation();
    const late = await insertOverdueMail(48, { fromAddress: "asiakas@example.com", subject: "Oikea\r\nasia" });
    await runEscalation();

    const [flood, real] = sentMails();
    expect(providerSend).toHaveBeenCalledTimes(2);
    expect(flood.subject).toBe("[Eskalaatio] 120 viestiä odottaa vastausta (saatavilla.fi)");
    // One line per sender.
    expect(flood.text.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(61);
    expect(flood.text).toContain("Lisäksi 59 muuta, uusin: (ei aihetta)");
    expect(real.subject).toBe("[Eskalaatio] Oikea asia");
    expect(await waitingMails()).not.toContain(late);
  });

  it("has room for a real message behind a long flood of one sender", async () => {
    await setLimits(50, 500);
    const [issue] = await db.insert(issues).values({ companyId, title: "Tulva", status: "todo" }).returning();
    await db.insert(rk9EmailMessages).values(
      Array.from({ length: 1200 }, () => ({
        companyId,
        direction: "inbound",
        providerMessageId: randomUUID(),
        fromAddress: "tulva@example.com",
        toAddresses: ["tuki@saatavilla.fi"],
        routeKey: "tuki",
        status: "received",
        issueId: issue.id,
        receivedAt: new Date(Date.now() - 60 * 3600 * 1000),
      })),
    );
    // The cut at 200 characters falls inside the emoji.
    await insertOverdueMail(48, { fromAddress: "asiakas@example.com", subject: `${"a".repeat(199)}😀` });
    await runEscalation();
    expect(providerSend).toHaveBeenCalledTimes(1);
    expect(sentMails()[0].text).toContain(`**asiakas@example.com**: ${"a".repeat(199)}. Saapunut`);
    expect(await waitingMails()).toEqual([]);
  });

  it("escalates a message once when the company has two routes with the same key", async () => {
    await setLimits(50, 500);
    await insertOverdueMail(48); // overdue on both routes
    await runEscalation();
    await runEscalation();
    expect(sentSubjects()).toEqual(["[Eskalaatio]"]);
    expect((await counts())["00000000-0000-0000-0000-000000000002"]).toBe(1);
  });

  it("escalates from noreply@ when the route of the message is on another domain", async () => {
    await setLimits(50, 500);
    await insertOverdueMail(48, { routeKey: "outreach" });
    await runEscalation();
    expect(sentMails().map((mail) => mail.from)).toEqual(["noreply@saatavilla.fi"]);
  });

  it("tries a refused escalation once per tick and keeps the messages for the next tick", async () => {
    await setLimits(50, 500);
    const mails = [await insertOverdueMail(), await insertOverdueMail()];
    providerSend.mockResolvedValue({ ok: false, status: 400, errorCode: "MessageRejected", errorMessage: null });
    await runEscalation();
    expect(providerSend).toHaveBeenCalledTimes(1);
    expect((await waitingMails()).sort()).toEqual(mails.sort());

    providerSend.mockRejectedValue(new Error("boom"));
    await runEscalation();
    expect((await waitingMails()).sort()).toEqual(mails.sort());
  });

  it("sends the deliverability alert without a noreply route, and once a day", async () => {
    await setLimits(50, 500);
    await runAlert();
    await runAlert(); // a restart runs the monitor again
    expect(sentMails().map((mail) => mail.from)).toEqual(["noreply@saatavilla.fi"]);
    expect(sentSubjects()).toEqual(["[Hälytys]"]);

    await db.update(emailOutboundAudit).set({ createdAt: new Date(Date.now() - 23.9 * 3600 * 1000) });
    await runAlert(); // the next daily run
    expect(sentSubjects()).toEqual(["[Hälytys]", "[Hälytys]"]);
  });

  it("alerts although an agent sent a mail with the template key of the alert", async () => {
    await setLimits(50, 500);
    await send(agentA, { templateKey: "system.deliverability_alert" });
    await runAlert();
    expect(sentSubjects()).toEqual(["Hei", "[Hälytys]"]);
  });

  it("refuses an ordinary send without a route and logs it as an error", async () => {
    await setLimits(50, 500);
    const error = vi.spyOn(logger, "error");
    expect(await send(agentA, { routeKey: "noreply" })).toEqual({ ok: false, reason: "unknown_route_key" });
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ companyId, routeKey: "noreply" }),
      expect.stringContaining("no such route"),
    );
    error.mockRestore();
    expect(providerSend).not.toHaveBeenCalled();
  });

  it("deletes the counters of past weeks with the first send of a day", async () => {
    await setLimits(50, 500);
    const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 3600 * 1000);
    const [old, recent] = [randomUUID(), randomUUID()];
    await db.insert(emailRateLimits).values([
      { companyId, agentId: old, windowStart: daysAgo(9), count: 1 },
      { companyId, agentId: recent, windowStart: daysAgo(3), count: 1 },
    ]);
    await send(agentA);
    expect(Object.keys(await counts()).sort()).toEqual([agentA, COMPANY_AGENT_SENTINEL, recent].sort());
  });

  it("answers one sender at most once a day, also at the same moment and from a tagged address", async () => {
    await setLimits(50, 500);
    const results = await Promise.all(
      ["Asiakas@example.com", "asiakas@example.com", "asiakas+1@example.com", "asiakas+2@example.com"].map(autoReply),
    );
    expect(results.filter((result) => result.sent)).toHaveLength(1);
    expect(await autoReply("asiakas@example.com")).toEqual({ sent: false, reason: "rate_limit" });
    expect(await refusedScopes()).toEqual(Array(4).fill("recipient"));

    // A refused reply uses nothing of the shared quota, and another sender still gets an answer.
    expect(await autoReply("muu@example.com")).toEqual({ sent: true });
    expect((await counts())["00000000-0000-0000-0000-000000000001"]).toBe(2);
  });

  it("does not let an API caller reach a system quota through the template key", async () => {
    await setLimits(50, 1);
    expect(await send(agentA)).toMatchObject({ ok: true });
    for (const templateKey of ["auto_reply.generic", "system.escalation", "system.deliverability_alert"]) {
      expect(await send(agentA, { templateKey })).toMatchObject({ reason: "rate_limit", scope: "company" });
    }
  });

  it("uses no quota when the send stops at the provider checks", async () => {
    await setLimits(50, 500, "resend"); // the company has no resend.api_key secret
    expect(await send(agentA)).toEqual({ ok: false, reason: "missing_api_key" });
    expect(await autoReply("eka@example.com")).toEqual({ sent: false, reason: "missing_api_key" });
    expect(await counts()).toEqual({});
  });

  it("gives the quota back when the provider refuses the send", async () => {
    await setLimits(1, 1);
    providerSend.mockResolvedValue({ ok: false, status: 400, errorCode: "MessageRejected", errorMessage: null });
    expect(await send(agentA)).toMatchObject({ ok: false, reason: "provider_error" });
    expect(await autoReply("eka@example.com")).toEqual({ sent: false, reason: "provider_error" });
    expect(Object.values(await counts())).toEqual([0, 0, 0, 0]);

    providerSend.mockImplementation(async () => ({ ok: true, providerMessageId: randomUUID() }));
    expect(await send(agentA)).toMatchObject({ ok: true });
    expect(await autoReply("eka@example.com")).toEqual({ sent: true });
  });

  it("follows the provider when it knows whether the mail left", async () => {
    await setLimits(50, 500);
    const refusal = { ok: false, errorCode: null, errorMessage: null };
    providerSend.mockResolvedValue({ ...refusal, status: 400, notSent: false }); // after a try that timed out
    await send(agentA);
    expect((await counts())[agentA]).toBe(1);
    providerSend.mockResolvedValue({ ...refusal, status: 502, notSent: true }); // no connection
    await send(agentA);
    expect((await counts())[agentA]).toBe(1);
  });

  it("keeps the quota used when the mail may have left", async () => {
    await setLimits(1, 500);
    providerSend.mockResolvedValue({ ok: false, status: 502, errorCode: "TimeoutError", errorMessage: null });
    expect(await send(agentA)).toMatchObject({ ok: false, reason: "provider_error" });
    expect(await send(agentA)).toMatchObject({ reason: "rate_limit", scope: "agent" });
  });

  it("sends nothing at all when the company limit is 0", async () => {
    await setLimits(50, 0);
    expect(await send(agentA)).toMatchObject({ reason: "rate_limit", scope: "company" });
    expect(await autoReply("eka@example.com")).toEqual({ sent: false, reason: "rate_limit" });
    await runAlert();
    expect(providerSend).not.toHaveBeenCalled();
  });
});
