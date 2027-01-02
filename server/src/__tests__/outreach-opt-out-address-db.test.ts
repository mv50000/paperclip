// RK9-1444: an opt-out is about the address that the mail went to, also when somebody has
// edited the prospect since. An opt-out that nobody can place is never lost. Real Postgres.
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  companies,
  createDb,
  issues,
  outreachEvents,
  outreachMessages,
  outreachProspects,
  outreachSequences,
  outreachSuppressions,
} from "@paperclipai/db";
import { unsubscribeRoutes } from "../routes/unsubscribe.js";
import { computeApprovedContentHash } from "../services/outreach/approved-content.js";
import { recordEvent } from "../services/outreach/events.js";
import { processOutreachInboundMail } from "../services/outreach/inbound.js";
import { buildOutreachDigest } from "../services/outreach/metrics.js";
import { recordOptOut } from "../services/outreach/opt-out.js";
import { OPT_OUT_REVIEW_ORIGIN_KIND } from "../services/outreach/opt-out-review.js";
import * as prospects from "../services/outreach/prospects.js";
import { listSendQueue, markMessageSent } from "../services/outreach/scheduler.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const OLD = "matti@putki.example";
const NEW = "info@putki.example";
const DOMAIN = "outreach.example";

describe("the address of an opt-out", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  const otherCompanyId = randomUUID();

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-outreach-opt-out-address-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values([
      { id: companyId, name: "RK9", issuePrefix: "RKN" },
      { id: otherCompanyId, name: "Saatavilla", issuePrefix: "SAA" },
    ]);
  }, 120_000);

  beforeEach(async () => {
    for (const table of [activityLog, issues, outreachEvents, outreachMessages, outreachSequences, outreachProspects, outreachSuppressions]) {
      await db.delete(table);
    }
  });

  afterAll(async () => {
    await db?.$client?.end?.({ timeout: 0 });
    await tempDb?.cleanup();
  });

  const hashFor = (recipientEmail: string) =>
    computeApprovedContentHash({ subject: "s", bodyText: "b", bodyHtml: null, inReplyTo: null, recipientEmail });

  async function seed(values: Partial<typeof outreachMessages.$inferInsert> = {}) {
    const [prospect] = await db
      .insert(outreachProspects)
      .values({ companyId, orgName: "Putki | Oy", email: OLD, source: "manual", status: "in_sequence" })
      .returning();
    const [message] = await db
      .insert(outreachMessages)
      .values({
        companyId,
        prospectId: prospect.id,
        subject: "s",
        bodyText: "b",
        approvedContentHash: hashFor(OLD),
        status: "sent",
        sentAt: new Date("2026-12-20T08:00:00Z"),
        messageId: `<${randomUUID()}@${DOMAIN}>`,
        unsubscribeToken: randomUUID(),
        ...values,
      })
      .returning();
    return { prospectId: prospect.id, message };
  }
  const edit = (prospectId: string, email: string | null = NEW) =>
    db.update(outreachProspects).set({ email }).where(eq(outreachProspects.id, prospectId));
  const click = async (token: string | null) => {
    const res = await request(express().use(unsubscribeRoutes(db))).post(`/u/${token}`);
    expect(res.status).toBe(200);
  };
  const mailTo = (from: string, rfc822Id: string | null) =>
    processOutreachInboundMail(
      db,
      Buffer.from(
        [`From: ${from}`, `To: unsub@${DOMAIN}`, "Subject: stop", `In-Reply-To: ${rfc822Id}`, `Message-ID: <${randomUUID()}@x.example>`, "", "stop"].join("\r\n"),
      ),
      { ownDomains: [DOMAIN] },
    );
  const listed = async () => (await db.select().from(outreachSuppressions)).map((row) => [row.email, row.reason]);
  const statusOf = async (id: string) =>
    (await db.select().from(outreachProspects).where(eq(outreachProspects.id, id)))[0].status;
  const reviews = () => db.select().from(issues).where(eq(issues.originKind, OPT_OUT_REVIEW_ORIGIN_KIND));

  it("is the one that the queue handed the mail out for: the link works after an edit", async () => {
    const [sequence] = await db
      .insert(outreachSequences)
      .values({
        companyId,
        name: "s",
        senderIdentity: `rk9@${DOMAIN}`,
        active: true,
        sendWindow: { tz: "UTC", days: [1, 2, 3, 4, 5, 6, 7], startHour: 0, endHour: 24 },
      })
      .returning();
    const { prospectId, message } = await seed({
      sequenceId: sequence.id,
      status: "queued",
      queuedAt: new Date(),
      sentAt: null,
      messageId: null,
      unsubscribeToken: null,
    });
    const [item] = await listSendQueue(db, { unsubscribeBaseUrl: "https://paperclip.example" });
    expect(item.envelopeTo).toBe(OLD);
    await markMessageSent(db, message.id);
    await edit(prospectId);
    // The same person is a prospect of another company.
    const [other] = await db
      .insert(outreachProspects)
      .values({ companyId: otherCompanyId, orgName: "P", email: OLD, source: "manual", status: "approved" })
      .returning();

    const [stored] = await db.select().from(outreachMessages);
    await click(stored.unsubscribeToken);

    expect(await listed()).toEqual([[OLD, "unsubscribe"]]);
    // The refusal holds for the prospect with the new address too.
    expect(await statusOf(prospectId)).toBe("unsubscribed");
    expect(await statusOf(other.id)).toBe("suppressed");
    expect(await reviews()).toEqual([]);
    expect(await db.select().from(outreachEvents)).toMatchObject([{ type: "unsubscribe", messageId: message.id }]);
  });

  it("is the same for a mail to unsub@ in the thread, and for an event of the board", async () => {
    const byMail = await seed({ recipientEmail: OLD });
    await edit(byMail.prospectId);
    expect((await mailTo("somebody@else.example", byMail.message.messageId)).outcome).toBe("unsubscribed_by_thread");
    expect(await listed()).toEqual([[OLD, "unsubscribe"]]);

    await db.delete(outreachSuppressions);
    await db.delete(outreachProspects);
    const byBoard = await seed({ recipientEmail: OLD });
    await edit(byBoard.prospectId);
    const event = { prospectId: byBoard.prospectId, messageId: byBoard.message.id, type: "complaint" as const, payload: {} };
    expect(await recordOptOut(db, companyId, event)).toMatchObject({ ok: true, prospectStatus: "unsubscribed" });
    expect(await listed()).toEqual([[OLD, "complaint"]]);
    expect(await reviews()).toEqual([]);
  });

  describe("of a mail from before the address was stored", () => {
    it("is the present one when the hash of the approval proves it", async () => {
      const { prospectId, message } = await seed();
      await click(message.unsubscribeToken);
      expect(await listed()).toEqual([[OLD, "unsubscribe"]]);
      expect(await statusOf(prospectId)).toBe("unsubscribed");
      expect(await reviews()).toEqual([]);
    });

    it("is the sender of the opt-out mail when the hash proves it", async () => {
      const { prospectId, message } = await seed();
      await edit(prospectId);
      await mailTo(`Matti <${OLD}>`, message.messageId);
      expect(await listed()).toEqual([[OLD, "unsubscribe"]]);
      expect(await statusOf(prospectId)).toBe("unsubscribed");
      expect(await reviews()).toEqual([]);
    });

    it("is not proven after an edit: the present one is listed, and one issue asks a human", async () => {
      const { prospectId, message } = await seed();
      await edit(prospectId);
      await Promise.all([click(message.unsubscribeToken), click(message.unsubscribeToken)]);

      expect(await listed()).toEqual([[NEW, "unsubscribe"]]);
      expect(await statusOf(prospectId)).toBe("unsubscribed");
      const [issue, ...others] = await reviews();
      expect(others).toEqual([]);
      expect(issue).toMatchObject({ companyId, status: "todo", priority: "high", originId: message.id });
      expect(issue.description).toContain(`\`${message.messageId}\``);
      expect(issue.description).toContain(`nykyinen osoite: \`${NEW}\``);
      expect(issue.description).toContain("`Putki ¦ Oy`");
      expect((await buildOutreachDigest(db)).text).toContain(issue.identifier!);

      // A human has answered the question, so another click does not ask again.
      await db.update(issues).set({ status: "done" });
      await click(message.unsubscribeToken);
      expect(await reviews()).toHaveLength(1);
    });

    it("is not proven by a sender that the hash does not know", async () => {
      const { prospectId, message } = await seed();
      await edit(prospectId);
      await mailTo("victim@elsewhere.example", message.messageId);
      expect(await listed()).toEqual([[NEW, "unsubscribe"]]);
      const [issue] = await reviews();
      expect(issue.description).toContain("epäluotettava): `victim@elsewhere.example`");
    });

    it("is not proven without a hash", async () => {
      const { message } = await seed({ approvedContentHash: null });
      await click(message.unsubscribeToken);
      expect(await listed()).toEqual([[OLD, "unsubscribe"]]);
      expect(await reviews()).toHaveLength(1);
    });

    it("asks a human also when the prospect has no address any more", async () => {
      const { prospectId, message } = await seed();
      await edit(prospectId, null);
      await click(message.unsubscribeToken);
      expect(await listed()).toEqual([]);
      expect(await statusOf(prospectId)).toBe("unsubscribed");
      expect((await reviews())[0].description).toContain("EI lisätty mitään");
    });
  });

  it("opens no issue for a draft, which went to nobody", async () => {
    const { prospectId, message } = await seed({ status: "draft", sentAt: null, approvedContentHash: null });
    const event = { prospectId, messageId: message.id, type: "unsubscribe" as const, payload: {} };
    expect(await recordOptOut(db, companyId, event)).toMatchObject({ ok: true, prospectStatus: "unsubscribed" });
    expect(await listed()).toEqual([[OLD, "unsubscribe"]]);
    expect(await reviews()).toEqual([]);
  });

  it("asks a human also when the write of the event fails after the guess is on the list", async () => {
    const { prospectId, message } = await seed();
    await edit(prospectId);
    const spy = vi.spyOn(prospects, "setProspectStatus").mockRejectedValueOnce(new Error("connection lost"));
    try {
      await click(message.unsubscribeToken);
    } finally {
      spy.mockRestore();
    }
    expect(await listed()).toEqual([[NEW, "unsubscribe"]]);
    expect(await reviews()).toHaveLength(1);
  });

  it("does not use a message of another prospect or company", async () => {
    const a = await seed({ recipientEmail: OLD });
    const [b] = await db
      .insert(outreachProspects)
      .values({ companyId, orgName: "B", email: "b@b.example", source: "manual", status: "approved" })
      .returning();
    const event = { messageId: a.message.id, type: "unsubscribe" as const, payload: {} };
    const refused = { ok: false, reason: "message_not_found" };
    expect(await recordOptOut(db, companyId, { ...event, prospectId: b.id })).toEqual(refused);
    expect((await recordOptOut(db, otherCompanyId, { ...event, prospectId: a.prospectId })).ok).toBe(false);
    expect(await listed()).toEqual([]);
  });

  it("stops the prospect although another event changes the status at the same time", async () => {
    const { prospectId, message } = await seed({ recipientEmail: OLD });
    await edit(prospectId);
    const real = prospects.getProspect;
    const spy = vi.spyOn(prospects, "getProspect").mockImplementationOnce(async (...args) => {
      const read = await real(...args);
      await db.update(outreachProspects).set({ status: "replied" }).where(eq(outreachProspects.id, prospectId));
      return read;
    });
    try {
      const event = { prospectId, messageId: message.id, type: "unsubscribe" as const, payload: {} };
      expect(await recordEvent(db, companyId, event, { address: OLD })).toMatchObject({ prospectStatus: "unsubscribed" });
    } finally {
      spy.mockRestore();
    }
    expect(await statusOf(prospectId)).toBe("unsubscribed");
  });
});
