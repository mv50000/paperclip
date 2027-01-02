// RK9-1450: an opt-out link and a mail to unsub@ still work after somebody has deleted the
// prospect, and the delete keeps no more than they need. Real Postgres.
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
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
  outreachOptOutKeys,
  outreachProspects,
  outreachSuppressions,
  rk9EmailMessages,
} from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { unsubscribeRoutes } from "../routes/unsubscribe.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { computeApprovedContentHash } from "../services/outreach/approved-content.js";
import { processOutreachInboundMail } from "../services/outreach/inbound.js";
import {
  OPT_OUT_KEY_RETENTION_DAYS,
  deleteExpiredOptOutKeys,
  deleteProspect,
  registerOptOutKeyExpiry,
} from "../services/outreach/opt-out-keys.js";
import { OPT_OUT_REVIEW_ORIGIN_KIND } from "../services/outreach/opt-out-review.js";
import * as prospects from "../services/outreach/prospects.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const MATTI = "matti@putki.example";
const INFO = "info@putki.example";
const SALES = "sales@putki.example";
const DOMAIN = "outreach.example";
const DAY_MS = 24 * 3600 * 1000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);

describe("an opt-out of a deleted prospect", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  const otherCompanyId = randomUUID();

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-outreach-opt-out-deleted-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values([
      { id: companyId, name: "RK9", issuePrefix: "RKN" },
      { id: otherCompanyId, name: "Saatavilla", issuePrefix: "SAA" },
    ]);
  }, 120_000);

  beforeEach(async () => {
    for (const table of [activityLog, issueComments, rk9EmailMessages, issues, outreachEvents, outreachMessages, outreachProspects, outreachSuppressions, outreachOptOutKeys]) {
      await db.delete(table);
    }
  });

  afterAll(async () => {
    await db?.$client?.end?.({ timeout: 0 });
    await tempDb?.cleanup();
  });

  async function seedProspect(email: string | null = MATTI, company = companyId) {
    const [prospect] = await db
      .insert(outreachProspects)
      .values({ companyId: company, orgName: "Putki Oy", email, source: "manual", status: "in_sequence" })
      .returning();
    return prospect.id;
  }
  async function seedMessage(prospectId: string, values: Partial<typeof outreachMessages.$inferInsert> = {}) {
    const [message] = await db
      .insert(outreachMessages)
      .values({
        companyId,
        prospectId,
        subject: "s",
        bodyText: "b",
        status: "sent",
        sentAt: daysAgo(10),
        messageId: `<${randomUUID()}@${DOMAIN}>`,
        recipientEmail: MATTI,
        unsubscribeToken: randomUUID(),
        ...values,
      })
      .returning();
    return message;
  }
  /** One sent mail to matti@, and the prospect is gone. */
  async function seedDeleted(values: Partial<typeof outreachMessages.$inferInsert> = {}) {
    const prospectId = await seedProspect();
    const message = await seedMessage(prospectId, values);
    expect(await deleteProspect(db, companyId, prospectId)).toBe(true);
    expect(await db.select().from(outreachMessages)).toEqual([]);
    return message;
  }
  const seedAnswer = async (
    thread: string,
    to: string,
    values: Partial<typeof rk9EmailMessages.$inferInsert> = {},
  ) => {
    const providerMessageId = `<${randomUUID()}@${DOMAIN}>`;
    await db.insert(rk9EmailMessages).values({
      companyId,
      direction: "outbound",
      routeKey: "outreach",
      providerMessageId,
      fromAddress: `rk9@${DOMAIN}`,
      toAddresses: [to],
      subject: "Re: s",
      status: "sent",
      headers: { references: `${thread} <their-reply@putki.example>` },
      sentAt: daysAgo(8),
      ...values,
    });
    return providerMessageId;
  };
  const click = async (token: string | null) => {
    const res = await request(express().use(unsubscribeRoutes(db))).post(`/u/${token}`);
    expect(res.status).toBe(200);
    return res.text;
  };
  const mailTo = (from: string, rfc822Id: string | null, headers: string[] = []) =>
    processOutreachInboundMail(
      db,
      Buffer.from(
        [`From: ${from}`, `To: unsub@${DOMAIN}`, "Subject: stop", `In-Reply-To: ${rfc822Id}`, `Message-ID: <${randomUUID()}@x.example>`, ...headers, "", "stop"].join("\r\n"),
      ),
      { ownDomains: [DOMAIN] },
    );
  const listed = async () =>
    (await db.select().from(outreachSuppressions).orderBy(outreachSuppressions.email)).map((row) => row.email);
  const keys = () => db.select().from(outreachOptOutKeys);
  const reviews = () => db.select().from(issues).where(eq(issues.originKind, OPT_OUT_REVIEW_ORIGIN_KIND));
  const importAgain = (email: string) =>
    prospects.importProspects(db, companyId, [
      { orgName: "P", email, source: "manual", legalBasis: "b2b_legitimate_interest" } as never,
    ]);

  it("records the click on the old link, and a new import of the address is refused", async () => {
    const message = await seedDeleted();
    // The same address came back before the click, and it is a prospect of another company.
    const imported = await importAgain(MATTI);
    expect(imported.imported).toBe(1);
    const other = await seedProspect(MATTI, otherCompanyId);

    await click(message.unsubscribeToken);

    expect(await db.select().from(outreachSuppressions)).toMatchObject([
      { email: MATTI, reason: "unsubscribe", sourceCompanyId: companyId },
    ]);
    for (const id of [imported.ids[0], other]) {
      const [row] = await db.select().from(outreachProspects).where(eq(outreachProspects.id, id));
      expect(row.status).toBe("suppressed");
    }
    expect(await reviews()).toEqual([]);

    await deleteProspect(db, companyId, imported.ids[0]);
    expect(await importAgain(MATTI)).toMatchObject({ imported: 0, rejected: [{ email: MATTI, reason: "suppressed" }] });
  });

  it("keeps the ids of the mail and the addresses, and nothing else", async () => {
    const message = await seedDeleted();
    expect(await keys()).toEqual([
      {
        id: message.id,
        companyId,
        unsubscribeToken: message.unsubscribeToken,
        messageId: message.messageId,
        addresses: [MATTI],
        recipientProven: true,
        sentAt: message.sentAt,
        expiresAt: new Date(message.sentAt!.getTime() + OPT_OUT_KEY_RETENTION_DAYS * DAY_MS),
      },
    ]);
  });

  it("lists every address of the prospect from any of its links", async () => {
    const prospectId = await seedProspect(SALES);
    const first = await seedMessage(prospectId, { recipientEmail: MATTI, sentAt: daysAgo(20) });
    const second = await seedMessage(prospectId, { recipientEmail: INFO, sentAt: daysAgo(5) });
    await seedAnswer(second.messageId!, "Liisa@putki.example");
    await deleteProspect(db, companyId, prospectId);

    // The address stays as long as the last contact allows, so the old link works as long.
    const expiresAt = new Date(second.sentAt!.getTime() + OPT_OUT_KEY_RETENTION_DAYS * DAY_MS);
    expect((await keys()).map((key) => key.expiresAt)).toEqual([expiresAt, expiresAt]);
    await click(first.unsubscribeToken);
    expect(await listed()).toEqual([INFO, "liisa@putki.example", MATTI, SALES]);
    expect(await reviews()).toEqual([]);
  });

  // Our answer has the same link, so the person can use it as long after the answer.
  it("counts the retention from our last answer", async () => {
    const answeredAt = daysAgo(3);
    const cases = [
      { values: { sentAt: answeredAt }, contact: answeredAt },
      { values: { sentAt: null, createdAt: answeredAt, status: "unknown" }, contact: answeredAt },
      // It can leave now.
      { values: { sentAt: null, createdAt: daysAgo(4), status: "queued" }, contact: new Date() },
    ];
    for (const { values, contact } of cases) {
      const prospectId = await seedProspect();
      const message = await seedMessage(prospectId, { sentAt: daysAgo(OPT_OUT_KEY_RETENTION_DAYS + 1) });
      await seedAnswer(message.messageId!, "liisa@putki.example", values);
      await deleteProspect(db, companyId, prospectId);
      const [key] = await keys();
      const expected = contact.getTime() + OPT_OUT_KEY_RETENTION_DAYS * DAY_MS;
      expect(Math.abs(key.expiresAt.getTime() - expected)).toBeLessThan(60_000);
      await click(message.unsubscribeToken);
      expect(await listed()).toEqual(["liisa@putki.example", MATTI]);
      for (const table of [outreachSuppressions, outreachOptOutKeys, rk9EmailMessages]) await db.delete(table);
    }
  });

  it("does not count an answer that never arrived", async () => {
    const prospectId = await seedProspect();
    const message = await seedMessage(prospectId, { sentAt: daysAgo(OPT_OUT_KEY_RETENTION_DAYS + 1) });
    await seedAnswer(message.messageId!, MATTI, { status: "failed", sentAt: null });
    await deleteProspect(db, companyId, prospectId);
    expect(await keys()).toEqual([]);
  });

  describe("in a mail to unsub@ in the thread", () => {
    it("needs no human when the address of the mail refuses", async () => {
      const message = await seedDeleted();
      expect((await mailTo(MATTI, message.messageId)).outcome).toBe("unsubscribed_by_thread");
      expect(await listed()).toEqual([MATTI]);
      expect(await reviews()).toEqual([]);
    });

    it("is found when the mail names only our answer", async () => {
      const prospectId = await seedProspect();
      const message = await seedMessage(prospectId);
      const answer = await seedAnswer(message.messageId!, MATTI);
      await deleteProspect(db, companyId, prospectId);
      expect((await mailTo(MATTI, answer)).outcome).toBe("unsubscribed_by_thread");
      expect(await listed()).toEqual([MATTI]);
    });

    describe("that also names a live prospect", () => {
      const seedBoth = async () => {
        const gone = await seedDeleted();
        const prospectId = await seedProspect(INFO);
        const live = await seedMessage(prospectId, { recipientEmail: INFO });
        return { gone, live, prospectId };
      };

      it("does not hide that the writes for the live one failed", async () => {
        const { gone, live } = await seedBoth();
        const spy = vi.spyOn(prospects, "setProspectStatus").mockRejectedValueOnce(new Error(`params: ${INFO}`));
        const error = vi.spyOn(logger, "error");
        try {
          await expect(mailTo(MATTI, live.messageId, [`References: ${gone.messageId}`])).rejects.toThrow("params");
          expect(error).toHaveBeenCalledTimes(1);
          expect(error.mock.calls[0][0]).toMatchObject({ companyId, messageId: live.id });
          expect(JSON.stringify(error.mock.calls[0])).not.toContain(INFO);
        } finally {
          spy.mockRestore();
          error.mockRestore();
        }
        // Both threads are on the list all the same.
        expect(await listed()).toEqual([INFO, MATTI]);
      });

      // The delete leaves no key then, because the list has every address already.
      it("reports no failure when the delete came after the addresses were listed", async () => {
        const prospectId = await seedProspect();
        const live = await seedMessage(prospectId);
        const real = prospects.setProspectStatus as (...args: unknown[]) => Promise<never>;
        const spy = vi.spyOn(prospects, "setProspectStatus").mockImplementationOnce(async (...args: unknown[]) => {
          await deleteProspect(db, companyId, prospectId);
          return real(...args);
        });
        try {
          await mailTo(MATTI, live.messageId);
          expect(spy).toHaveBeenCalled();
        } finally {
          spy.mockRestore();
        }
        expect(await keys()).toEqual([]);
        expect(await listed()).toEqual([MATTI]);
      });

      it("records both when the live one is deleted during the writes", async () => {
        const { gone, live, prospectId } = await seedBoth();
        const real = prospects.setProspectStatus as (...args: unknown[]) => Promise<never>;
        const spy = vi.spyOn(prospects, "setProspectStatus").mockImplementationOnce(async (...args: unknown[]) => {
          await db.delete(outreachSuppressions);
          await deleteProspect(db, companyId, prospectId);
          return real(...args);
        });
        try {
          const mail = await mailTo(MATTI, gone.messageId, [`References: ${live.messageId}`]);
          expect(mail.outcome).toBe("unsubscribed_by_thread");
          expect(spy).toHaveBeenCalled();
        } finally {
          spy.mockRestore();
        }
        expect(await listed()).toEqual([INFO, MATTI]);
      });
    });

    it("asks a human once about a sender that we never mailed", async () => {
      const message = await seedDeleted();
      await mailTo("boss@else.example", message.messageId);
      await mailTo("boss@else.example", message.messageId);
      expect(await listed()).toEqual([MATTI]);
      const open = await reviews();
      expect(open).toMatchObject([{ companyId, status: "todo", title: "🛑 Opt-out käsin: boss@else.example" }]);
      expect(await db.select().from(issueComments)).toEqual([]);
    });

    it("lists another sender whose domain has signed the mail", async () => {
      const message = await seedDeleted();
      await mailTo("boss@else.example", message.messageId, [
        "Authentication-Results: mail.outreach.example; dkim=pass header.d=else.example header.i=@else.example",
      ]);
      expect(await listed()).toEqual(["boss@else.example", MATTI]);
      expect(await reviews()).toEqual([]);
    });
  });

  it("asks a human once when nothing proved where the mail went", async () => {
    const hash = computeApprovedContentHash({ subject: "s", bodyText: "b", bodyHtml: null, inReplyTo: null, recipientEmail: MATTI });
    const prospectId = await seedProspect(INFO);
    const message = await seedMessage(prospectId, { recipientEmail: null, approvedContentHash: hash });
    await deleteProspect(db, companyId, prospectId);
    expect(await keys()).toMatchObject([{ recipientProven: false, addresses: [INFO] }]);

    await click(message.unsubscribeToken);
    await click(message.unsubscribeToken);
    expect(await listed()).toEqual([INFO]);
    const [issue, ...others] = await reviews();
    expect(others).toEqual([]);
    expect(issue).toMatchObject({ companyId, originId: message.id });
    expect(issue.description).toContain("Prospekti: poistettu ennen kieltoa");
    expect(issue.description).toContain(`\`${INFO}\``);
    expect(issue.description).toContain(`\`${message.messageId}\``);
  });

  it("tells the human which address did not go on the list", async () => {
    const prospectId = await seedProspect(INFO);
    const message = await seedMessage(prospectId, { recipientEmail: null });
    await deleteProspect(db, companyId, prospectId);
    const suppressions = await import("../services/outreach/suppressions.js");
    const spy = vi.spyOn(suppressions, "addOutreachSuppression").mockRejectedValueOnce(new Error(`params: ${INFO}`));
    const error = vi.spyOn(logger, "error");
    try {
      await click(message.unsubscribeToken);
      expect(error).toHaveBeenCalledTimes(1);
      // The message of a failed query repeats its values.
      expect(JSON.stringify(error.mock.calls[0])).not.toContain(INFO);
    } finally {
      spy.mockRestore();
      error.mockRestore();
    }
    expect(await listed()).toEqual([]);
    const [issue] = await reviews();
    expect(issue.description).not.toContain("Kielto lisäsi");
    expect(issue.description).toContain(`Lisää nämä osoitteet estolistalle käsin: \`${INFO}\``);
  });

  it("is recorded in full although one write fails", async () => {
    const prospectId = await seedProspect(INFO);
    const message = await seedMessage(prospectId);
    await deleteProspect(db, companyId, prospectId);
    const suppressions = await import("../services/outreach/suppressions.js");
    const spy = vi.spyOn(suppressions, "addOutreachSuppression").mockRejectedValueOnce(new Error("connection lost"));
    try {
      await click(message.unsubscribeToken);
    } finally {
      spy.mockRestore();
    }
    expect(await listed()).toHaveLength(1);
    await click(message.unsubscribeToken);
    expect(await listed()).toEqual([INFO, MATTI]);
  });

  // The first reads the prospect, the second writes its status. After that, the event has no prospect.
  it.each(["getProspect", "setProspectStatus"] as const)("is recorded when the delete comes before %s of the click", async (step) => {
    const prospectId = await seedProspect(INFO);
    const message = await seedMessage(prospectId);
    const real = prospects[step] as (...args: unknown[]) => Promise<never>;
    const spy = vi.spyOn(prospects, step).mockImplementationOnce(async (...args: unknown[]) => {
      // As if the click had seen the old address only.
      await db.delete(outreachSuppressions);
      await deleteProspect(db, companyId, prospectId);
      return real(...args);
    });
    try {
      await click(message.unsubscribeToken);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    expect(await listed()).toEqual([INFO, MATTI]);
  });

  it("is recorded also when the delete and the click run at the same time", async () => {
    for (let round = 0; round < 10; round += 1) {
      const prospectId = await seedProspect(INFO);
      const message = await seedMessage(prospectId);
      await Promise.all([deleteProspect(db, companyId, prospectId), click(message.unsubscribeToken)]);
      expect(await listed()).toEqual([INFO, MATTI]);
      await db.delete(outreachSuppressions);
    }
  });

  describe("when a transaction holds a row at the delete", () => {
    /** Starts the delete while `change` is not committed yet, and commits when the delete waits. */
    async function deleteDuring(prospectId: string, change: (tx: Pick<typeof db, "update">) => Promise<unknown>) {
      let deleted: Promise<boolean> | undefined;
      await db.transaction(async (tx) => {
        await change(tx);
        deleted = deleteProspect(db, companyId, prospectId);
        await vi.waitFor(
          async () => {
            const waiting = await db.execute(
              sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
            );
            expect(waiting).toHaveLength(1);
          },
          { timeout: 10_000 },
        );
      });
      expect(await deleted).toBe(true);
    }

    it("keeps the address of an edit that is going on", async () => {
      const prospectId = await seedProspect(INFO);
      await seedMessage(prospectId);
      await deleteDuring(prospectId, (tx) =>
        tx.update(outreachProspects).set({ email: SALES }).where(eq(outreachProspects.id, prospectId)),
      );
      expect((await keys())[0].addresses.sort()).toEqual([MATTI, SALES]);
    });

    it("keeps the key of a handout that is going on", async () => {
      const prospectId = await seedProspect();
      const message = await seedMessage(prospectId, { status: "queued", sentAt: null, messageId: null, recipientEmail: null });
      const messageId = `<${randomUUID()}@${DOMAIN}>`;
      await deleteDuring(prospectId, (tx) =>
        tx.update(outreachMessages).set({ messageId, recipientEmail: MATTI }).where(eq(outreachMessages.id, message.id)),
      );
      expect(await keys()).toMatchObject([{ id: message.id, messageId, addresses: [MATTI], recipientProven: true }]);
    });
  });

  describe("when somebody has restored the prospect by hand", () => {
    async function restore(message: typeof outreachMessages.$inferSelect, email: string, values = {}) {
      await db.insert(outreachProspects).values({ id: message.prospectId, companyId, orgName: "Putki Oy", email, source: "manual" });
      await db.insert(outreachMessages).values({ ...message, ...values });
    }

    it("deletes it again, and keeps the later deadline and the addresses of both", async () => {
      const message = await seedDeleted({ sentAt: daysAgo(10) });
      const [{ expiresAt }] = await keys();
      await restore(message, INFO, { sentAt: daysAgo(30), recipientEmail: INFO });
      expect(await deleteProspect(db, companyId, message.prospectId)).toBe(true);
      expect(await keys()).toMatchObject([{ id: message.id, expiresAt }]);

      await restore(message, INFO, { sentAt: daysAgo(2), recipientEmail: INFO });
      await deleteProspect(db, companyId, message.prospectId);
      const [key, ...others] = await keys();
      expect(others).toEqual([]);
      expect(key.expiresAt.getTime()).toBeGreaterThan(expiresAt.getTime());
      await click(message.unsubscribeToken);
      expect(await listed()).toEqual([INFO, MATTI]);
    });

    it("deletes it again also when the message got a new id", async () => {
      const message = await seedDeleted();
      const id = randomUUID();
      await restore(message, MATTI, { id });
      expect(await deleteProspect(db, companyId, message.prospectId)).toBe(true);
      expect(await keys()).toMatchObject([{ id, unsubscribeToken: message.unsubscribeToken, addresses: [MATTI] }]);
    });

    it("does not take the old key for a record of a failed opt-out", async () => {
      const message = await seedDeleted();
      await restore(message, INFO, { recipientEmail: INFO });
      const spy = vi.spyOn(prospects, "setProspectStatus").mockRejectedValueOnce(new Error("connection lost"));
      try {
        await expect(mailTo(INFO, message.messageId)).rejects.toThrow("connection lost");
      } finally {
        spy.mockRestore();
      }
      expect(await listed()).toEqual([INFO, MATTI]);
    });

    it("takes no address from a row that has expired", async () => {
      const message = await seedDeleted();
      await db.update(outreachOptOutKeys).set({ expiresAt: daysAgo(1) });
      await restore(message, INFO, { recipientEmail: INFO });
      await deleteProspect(db, companyId, message.prospectId);
      expect(await keys()).toMatchObject([{ addresses: [INFO] }]);
    });
  });

  it("outlives the company that sent the mail", async () => {
    const goneId = randomUUID();
    await db.insert(companies).values({ id: goneId, name: "Gone", issuePrefix: "GON" });
    const prospectId = await seedProspect(MATTI, goneId);
    const message = await seedMessage(prospectId, { companyId: goneId });
    await deleteProspect(db, goneId, prospectId);
    await db.delete(companies).where(eq(companies.id, goneId));
    await click(message.unsubscribeToken);
    expect(await listed()).toEqual([MATTI]);
  });

  describe("keeps nothing", () => {
    it("of a prospect that nobody has mailed", async () => {
      const prospectId = await seedProspect();
      await seedMessage(prospectId, { status: "draft", sentAt: null, messageId: null, recipientEmail: null, unsubscribeToken: null });
      await seedMessage(prospectId, { status: "queued", sentAt: null, messageId: null, recipientEmail: null });
      await deleteProspect(db, companyId, prospectId);
      expect(await keys()).toEqual([]);
    });

    it("when every address has refused already, but a bounce is no refusal", async () => {
      await db.insert(outreachSuppressions).values({ email: MATTI, reason: "manual" });
      await seedDeleted();
      expect(await keys()).toEqual([]);

      await db.update(outreachSuppressions).set({ reason: "bounce_hard" });
      const message = await seedDeleted();
      await click(message.unsubscribeToken);
      expect(await db.select().from(outreachSuppressions)).toMatchObject([{ email: MATTI, reason: "unsubscribe" }]);
    });

    // A human still has to find the address in the mail log.
    it("but the ids when nothing proves where the mail went", async () => {
      await db.insert(outreachSuppressions).values({ email: MATTI, reason: "manual" });
      const message = await seedDeleted({ recipientEmail: null });
      expect(await keys()).toMatchObject([{ id: message.id, addresses: [], recipientProven: false }]);
      await click(message.unsubscribeToken);
      expect((await reviews())[0].description).toContain("Kielto EI lisännyt estolistalle mitään");
    });

    it("when the last contact is older than the privacy notice allows", async () => {
      await seedDeleted({ sentAt: daysAgo(OPT_OUT_KEY_RETENTION_DAYS + 1) });
      expect(await keys()).toEqual([]);
    });

    it("when the prospect belongs to another company", async () => {
      const prospectId = await seedProspect();
      await seedMessage(prospectId);
      expect(await deleteProspect(db, otherCompanyId, prospectId)).toBe(false);
      expect(await db.select().from(outreachMessages)).toHaveLength(1);
      expect(await keys()).toEqual([]);
    });
  });

  it("counts a mail that the daemon still holds from the delete", async () => {
    const before = Date.now();
    const message = await seedDeleted({ status: "queued", sentAt: null });
    const [key] = await keys();
    expect(key.expiresAt.getTime()).toBeGreaterThanOrEqual(before + OPT_OUT_KEY_RETENTION_DAYS * DAY_MS);
    await click(message.unsubscribeToken);
    expect(await listed()).toEqual([MATTI]);
  });

  describe("after the retention time", () => {
    it("is not recorded, and the key is deleted", async () => {
      const message = await seedDeleted();
      await db.update(outreachOptOutKeys).set({ expiresAt: daysAgo(1) });
      await click(message.unsubscribeToken);
      await mailTo(MATTI, message.messageId);
      expect(await listed()).toEqual([]);
      expect(await deleteExpiredOptOutKeys(db)).toBe(1);
      expect(await keys()).toEqual([]);
    });

    it("deletes at the deadline, and a new delete sets it", async () => {
      const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: (err) => { throw err; } });
      try {
        await seedDeleted();
        await db.update(outreachOptOutKeys).set({ expiresAt: daysAgo(1) });
        const worker = registerOptOutKeyExpiry(coordinator, db);
        await worker.ready;
        expect(await keys()).toEqual([]);
        // No key, no timer.
        expect(coordinator.nextWakeAt()).toBeNull();

        await seedDeleted();
        const [{ expiresAt }] = await keys();
        await vi.waitFor(() => expect(coordinator.nextWakeAt()).toBe(expiresAt.getTime()));

        // The timer itself deletes the row, and then there is no timer.
        await db.update(outreachOptOutKeys).set({ expiresAt: new Date(Date.now() + 1_000) });
        worker.wake();
        await vi.waitFor(async () => expect(await keys()).toEqual([]), { timeout: 10_000 });
        await vi.waitFor(() => expect(coordinator.nextWakeAt()).toBeNull());
      } finally {
        await coordinator.stop();
      }
    });

    it("sets the deadline after a drain that the server started in, or in which the delete came", async () => {
      let open = false;
      const coordinator = createDeliveryWorkCoordinator({
        owner: db,
        canRun: () => open,
        canReconcile: () => true,
        onError: (err) => { throw err; },
      });
      try {
        await seedDeleted();
        await db.update(outreachOptOutKeys).set({ expiresAt: daysAgo(1) });
        const worker = registerOptOutKeyExpiry(coordinator, db);
        await worker.ready;
        // The row is still there, so the worker must come back by itself.
        expect(await keys()).toHaveLength(1);
        expect(coordinator.nextWakeAt()).not.toBeNull();
        open = true;
        worker.wake();
        await vi.waitFor(async () => expect(await keys()).toEqual([]));
        await vi.waitFor(() => expect(coordinator.nextWakeAt()).toBeNull());

        open = false;
        await seedDeleted();
        await vi.waitFor(() => expect(coordinator.nextWakeAt()).toBeGreaterThan(Date.now() + 60_000));
        const [{ expiresAt }] = await keys();
        open = true;
        worker.wake();
        await vi.waitFor(() => expect(coordinator.nextWakeAt()).toBe(expiresAt.getTime()));
      } finally {
        await coordinator.stop();
      }
    });
  });

  it("leaves a log line for an unknown link, and the page is the same", async () => {
    const message = await seedDeleted();
    const warn = vi.spyOn(logger, "warn");
    try {
      const known = await click(message.unsubscribeToken);
      expect(warn).not.toHaveBeenCalled();
      expect(await click("no-such-token")).toBe(known);
      expect(warn).toHaveBeenCalledTimes(1);
      // The token itself is not in this line. The HTTP log has the path of each request.
      expect(JSON.stringify(warn.mock.calls[0])).not.toContain("no-such-token");
      expect(warn.mock.calls[0][1]).toContain("nothing was recorded");
    } finally {
      warn.mockRestore();
    }
  });
});
