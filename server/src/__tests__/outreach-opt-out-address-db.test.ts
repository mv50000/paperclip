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
  issueComments,
  issues,
  outreachEvents,
  outreachMessages,
  outreachProspects,
  outreachSequences,
  outreachSuppressions,
} from "@paperclipai/db";
import { unsubscribeRoutes } from "../routes/unsubscribe.js";
import { computeApprovedContentHash } from "../services/outreach/approved-content.js";
import * as bouncedAddress from "../services/outreach/bounced-address.js";
import { recordEvent } from "../services/outreach/events.js";
import { processOutreachInboundMail } from "../services/outreach/inbound.js";
import { buildOutreachDigest } from "../services/outreach/metrics.js";
import { recordOptOut } from "../services/outreach/opt-out.js";
import { OPT_OUT_REVIEW_ORIGIN_KIND } from "../services/outreach/opt-out-review.js";
import * as prospects from "../services/outreach/prospects.js";
import * as replySend from "../services/outreach/reply-send.js";
import * as suppressions from "../services/outreach/suppressions.js";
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
    for (const table of [activityLog, issueComments, issues, outreachEvents, outreachMessages, outreachSequences, outreachProspects, outreachSuppressions]) {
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
  const listed = async () =>
    (await db.select().from(outreachSuppressions).orderBy(outreachSuppressions.email)).map((row) => [row.email, row.reason]);
  /** NEW sorts before OLD. */
  const both = (reason: string) => [[NEW, reason], [OLD, reason]];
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

    expect(await listed()).toEqual(both("unsubscribe"));
    // The refusal holds for the prospect with the new address too.
    expect(await statusOf(prospectId)).toBe("unsubscribed");
    expect(await statusOf(other.id)).toBe("suppressed");
    expect(await reviews()).toEqual([]);
    expect(await db.select().from(outreachEvents)).toMatchObject([{ type: "unsubscribe", messageId: message.id }]);

    // Nobody can go round the refusal with a new import of the present address.
    await db.delete(outreachProspects).where(eq(outreachProspects.id, prospectId));
    const again = await prospects.importProspects(db, companyId, [
      { orgName: "P", email: NEW, source: "manual", legalBasis: "b2b_legitimate_interest" } as never,
    ]);
    expect(again).toMatchObject({ imported: 0, rejected: [{ email: NEW, reason: "suppressed" }] });
  });

  describe("in a mail to unsub@ in the thread, after an edit", () => {
    it.each([["the address of the mail", OLD], ["the present address", NEW]])("needs no human when %s refuses", async (_name, from) => {
      const { prospectId, message } = await seed({ recipientEmail: OLD });
      await edit(prospectId);
      expect((await mailTo(from, message.messageId)).outcome).toBe("unsubscribed_by_thread");
      expect(await listed()).toEqual(both("unsubscribe"));
      expect(await statusOf(prospectId)).toBe("unsubscribed");
      expect(await reviews()).toEqual([]);
    });

    it("asks a human about a sender that we never mailed, in one issue for the prospect", async () => {
      const { message } = await seed({ recipientEmail: OLD });
      await mailTo("boss@else.example", message.messageId);
      await mailTo("boss@else.example", message.messageId);
      await mailTo("other@third.example", message.messageId);
      // The sender can be forged, so the address is not on the permanent list.
      expect(await listed()).toEqual([[OLD, "unsubscribe"]]);
      const [issue, ...others] = await reviews();
      expect(others).toEqual([]);
      expect(issue).toMatchObject({ companyId, status: "todo", title: "🛑 Opt-out käsin: boss@else.example" });
      expect(issue.description).toContain("Lisää lähettäjän osoite estolistalle");
      const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issue.id));
      expect(comments).toHaveLength(1);
      expect(comments[0].body).toContain("`other@third.example`");
    });

    it("asks no human about a sender that is on the list already", async () => {
      const { message } = await seed({ recipientEmail: OLD });
      await db.insert(outreachSuppressions).values({ email: "boss@else.example", reason: "manual" });
      await mailTo("Boss@else.example", message.messageId);
      expect(await reviews()).toEqual([]);
    });
  });

  it("keeps the address of the mail when a later write fails", async () => {
    const { prospectId, message } = await seed({ recipientEmail: OLD });
    await edit(prospectId);
    const spy = vi.spyOn(replySend, "listAnsweredAddresses").mockRejectedValueOnce(new Error("connection lost"));
    try {
      await click(message.unsubscribeToken);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
    expect(await listed()).toEqual(both("unsubscribe"));
  });

  describe("when one write fails (RK9-1449)", () => {
    const fail = new Error("connection lost");
    it.each([
      ["the address of the mail", () => vi.spyOn(suppressions, "addOutreachSuppression").mockRejectedValueOnce(fail)],
      ["the present address", () => {
        const real = suppressions.addOutreachSuppression;
        return vi.spyOn(suppressions, "addOutreachSuppression").mockImplementationOnce(real).mockRejectedValueOnce(fail);
      }],
      ["the lookup of the present address", () => vi.spyOn(bouncedAddress, "presentAddress").mockRejectedValueOnce(fail)],
      ["the lookup of the answers", () => vi.spyOn(replySend, "listAnsweredAddresses").mockRejectedValueOnce(fail)],
    ])("still stops the prospect and lists the others: %s", async (_name, arrange) => {
      const { prospectId, message } = await seed({ recipientEmail: OLD });
      await edit(prospectId);
      const spy = arrange();
      const event = { prospectId, messageId: message.id, type: "unsubscribe" as const, payload: {} };
      try {
        await expect(recordOptOut(db, companyId, event)).rejects.toThrow("connection lost");
      } finally {
        spy.mockRestore();
      }
      expect(await statusOf(prospectId)).toBe("unsubscribed");
      expect(await db.select().from(outreachEvents)).toHaveLength(1);
      expect((await listed()).length).toBeGreaterThanOrEqual(1);
      // The next click completes it.
      await click(message.unsubscribeToken);
      expect(await listed()).toEqual(both("unsubscribe"));
    });

    it("tells the human what is missing, when nothing proves the address either", async () => {
      const { prospectId, message } = await seed();
      await edit(prospectId);
      const spy = vi.spyOn(suppressions, "addOutreachSuppression").mockRejectedValue(fail);
      try {
        await click(message.unsubscribeToken);
      } finally {
        spy.mockRestore();
      }
      const [issue] = await reviews();
      expect(issue.description).not.toContain("Estolistalla on nyt");
      expect(issue.description).toContain(`Lisää nämä osoitteet estolistalle käsin: \`${NEW}\``);
    });

    it("stores the event also when the status does not change", async () => {
      const { prospectId, message } = await seed({ recipientEmail: OLD });
      const spy = vi.spyOn(prospects, "setProspectStatus").mockRejectedValueOnce(fail);
      try {
        await click(message.unsubscribeToken);
      } finally {
        spy.mockRestore();
      }
      expect(await listed()).toEqual([[OLD, "unsubscribe"]]);
      expect(await db.select().from(outreachEvents)).toMatchObject([{ type: "unsubscribe", prospectId }]);
    });
  });

  it("lists an address that the prospect had between two edits (RK9-1449)", async () => {
    const { prospectId, message } = await seed({ recipientEmail: OLD });
    await db.insert(outreachMessages).values({
      companyId,
      prospectId,
      subject: "s2",
      bodyText: "b",
      status: "sent",
      sentAt: new Date("2026-12-27T08:00:00Z"),
      messageId: `<${randomUUID()}@${DOMAIN}>`,
      recipientEmail: NEW,
    });
    await edit(prospectId, "sales@putki.example");
    await click(message.unsubscribeToken);
    expect((await listed()).map(([email]) => email)).toEqual([NEW, OLD, "sales@putki.example"]);
  });

  it("is the same for an event of the board", async () => {
    const byBoard = await seed({ recipientEmail: OLD });
    await edit(byBoard.prospectId);
    const event = { prospectId: byBoard.prospectId, messageId: byBoard.message.id, type: "complaint" as const, payload: {} };
    expect(await recordOptOut(db, companyId, event)).toMatchObject({ ok: true, prospectStatus: "unsubscribed" });
    expect(await listed()).toEqual(both("complaint"));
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
      expect(await listed()).toEqual(both("unsubscribe"));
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
      // Two questions: where did the mail go, and is the sender real?
      const open = await reviews();
      expect(open).toHaveLength(2);
      const issue = open.find((row) => row.originId === message.id)!;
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
