// RK9-1434: what a report of the sender daemon changes, when it is repeated, late,
// or fails halfway. Real Postgres; nothing here talks to a mail server.
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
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
import { buildOutreachDigest } from "../services/outreach/metrics.js";
import {
  listSendQueue,
  markMessageFailed,
  markMessageSent,
  markMessageUnconfirmed,
  queueDueMessages,
} from "../services/outreach/scheduler.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { okResolver } from "./helpers/recipient-domain-resolver.js";

const EMAIL = "info@putki.example";
const MINUTE = 60_000;

describe("reports of the sender daemon", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  let sequenceId = "";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-outreach-send-report-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values({ id: companyId, name: "RK9", issuePrefix: "RKN" });
    await db.execute(sql`
      CREATE FUNCTION refuse_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$
    `);
  }, 120_000);

  beforeEach(async () => {
    for (const table of [issueComments, issues, outreachEvents, outreachMessages, outreachSequences, outreachProspects, outreachSuppressions]) {
      await db.delete(table);
    }
    const [sequence] = await db
      .insert(outreachSequences)
      .values({
        companyId,
        name: "s",
        senderIdentity: "rk9@outreach.example",
        active: true,
        dailyCap: 1,
        sendWindow: { tz: "UTC", days: [1, 2, 3, 4, 5, 6, 7], startHour: 0, endHour: 24 },
      })
      .returning();
    sequenceId = sequence.id;
  });

  afterAll(async () => {
    await db?.$client?.end?.({ timeout: 0 });
    await tempDb?.cleanup();
  });

  async function seed(status: "queued" | "approved", email = EMAIL) {
    const [prospect] = await db
      .insert(outreachProspects)
      .values({ companyId, orgName: "Putki Oy", email, source: "manual", status: "in_sequence" })
      .returning();
    const [message] = await db
      .insert(outreachMessages)
      .values({
        companyId,
        prospectId: prospect.id,
        sequenceId,
        subject: "s",
        bodyText: "b",
        status,
        queuedAt: status === "queued" ? new Date(Date.now() - 60 * MINUTE) : null,
      })
      .returning();
    return { id: message.id, prospectId: prospect.id };
  }
  const poll = () => listSendQueue(db, { unsubscribeBaseUrl: "https://paperclip.example" });
  const stored = async (id: string) =>
    (await db.select().from(outreachMessages).where(eq(outreachMessages.id, id)))[0];
  const endLease = (id: string) =>
    db.update(outreachMessages).set({ nextRetryAt: new Date(Date.now() - 1000) }).where(eq(outreachMessages.id, id));
  const suppressed = async () => (await db.select().from(outreachSuppressions)).map((row) => [row.email, row.reason]);

  async function whileRefused(table: string, action: () => Promise<unknown>) {
    await db.execute(sql.raw(`CREATE TRIGGER refuse BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION refuse_write()`));
    try {
      await action();
    } finally {
      await db.execute(sql.raw(`DROP TRIGGER refuse ON ${table}`));
    }
  }

  describe("a repeated failure", () => {
    it("counts one try once, also when the copies come at the same time", async () => {
      const { id } = await seed("queued");
      const [item] = await poll();
      expect(item.attempt).toBe(1);
      const report = () => markMessageFailed(db, id, 450, "busy", item.attempt);
      const results = await Promise.all([report(), report(), report()]);
      expect(results.every((result) => result.ok)).toBe(true);
      const first = await stored(id);
      expect(first).toMatchObject({ status: "queued", attempts: 1 });

      // A later copy does not move the retry either.
      expect((await report()).ok).toBe(true);
      expect(await stored(id)).toEqual(first);

      await endLease(id);
      const [second] = await poll();
      expect(second.attempt).toBe(2);
      await report();
      expect((await stored(id)).attempts).toBe(1);
      await markMessageFailed(db, id, 450, "busy", second.attempt);
      expect((await stored(id)).attempts).toBe(2);
    });

    it("counts each report of a daemon that does not number its tries", async () => {
      const { id } = await seed("queued");
      for (let i = 0; i < 3; i += 1) await markMessageFailed(db, id, 450, "busy");
      expect(await stored(id)).toMatchObject({ status: "failed", attempts: 3 });
    });

    it("never skips a hard failure, whatever its number is", async () => {
      const { id } = await seed("queued");
      await markMessageFailed(db, id, 450, "busy", 1);
      await markMessageFailed(db, id, 550, "no such user", 1);
      expect((await stored(id)).status).toBe("failed");
      expect(await suppressed()).toEqual([[EMAIL, "bounce_hard"]]);
    });
  });

  it.each(["outreach_events", "outreach_suppressions"])(
    "keeps the message in the queue when the write to %s fails, and the next report suppresses the address",
    async (table) => {
      const { id, prospectId } = await seed("queued");
      await poll();
      await whileRefused(table, () => expect(markMessageFailed(db, id, 550, "no such user", 1)).rejects.toThrow());
      expect((await stored(id)).status).toBe("queued");
      expect(await suppressed()).toEqual([]);

      expect((await markMessageFailed(db, id, 550, "no such user", 1)).ok).toBe(true);
      expect((await stored(id)).status).toBe("failed");
      expect(await suppressed()).toEqual([[EMAIL, "bounce_hard"]]);
      expect(await db.select().from(outreachEvents)).toMatchObject([{ type: "bounce_hard", messageId: id }]);
      const [prospect] = await db.select().from(outreachProspects).where(eq(outreachProspects.id, prospectId));
      expect(prospect.status).toBe("bounced");
    },
  );

  describe("the time of the delivery", () => {
    it("is stored as the daemon saw it, and the change has its own time", async () => {
      const { id } = await seed("queued");
      const sentAt = new Date(Date.now() - 30 * MINUTE);
      await markMessageSent(db, id, sentAt);
      const message = await stored(id);
      expect(message.sentAt).toEqual(sentAt);
      // The cutover export selects by `updated_at`: an old time would leave the row out.
      expect(Date.now() - message.updatedAt.getTime()).toBeLessThan(MINUTE);
    });

    it("stays between the queue time and now when the daemon's clock is wrong", async () => {
      const early = await seed("queued");
      await markMessageSent(db, early.id, new Date(0));
      const message = await stored(early.id);
      expect(message.sentAt).toEqual(message.queuedAt);
      const late = await seed("queued", "b@putki.example");
      await markMessageSent(db, late.id, new Date(Date.now() + 24 * 60 * MINUTE));
      expect((await stored(late.id)).sentAt!.getTime()).toBeLessThanOrEqual(Date.now());
    });
  });

  describe("a late report for a message that the queue has rejected", () => {
    async function rejectedAfterHandout() {
      const { id } = await seed("queued");
      await poll();
      await endLease(id);
      await db.insert(outreachSuppressions).values({ email: EMAIL, reason: "unsubscribe" });
      expect(await poll()).toEqual([]);
      expect((await stored(id)).status).toBe("rejected");
      return id;
    }

    it("stores that the mail left, and keeps the reason of the rejection", async () => {
      const id = await rejectedAfterHandout();
      expect((await markMessageSent(db, id)).ok).toBe(true);
      expect(await stored(id)).toMatchObject({ status: "sent", rejectReason: "prospect_no_longer_contactable" });
      expect(await poll()).toEqual([]);
    });

    it("stores that nobody knows", async () => {
      const id = await rejectedAfterHandout();
      expect((await markMessageUnconfirmed(db, id)).ok).toBe(true);
      expect((await stored(id)).status).toBe("unknown");
    });

    it("changes nothing when the daemon never had the message, or a person rejected it", async () => {
      const { id } = await seed("queued");
      await db.insert(outreachSuppressions).values({ email: EMAIL, reason: "unsubscribe" });
      await poll();
      expect(await markMessageSent(db, id)).toEqual({ ok: false, reason: "invalid_transition" });
      await db.update(outreachMessages).set({ messageId: "<a@b>", rejectedBy: "board" }).where(eq(outreachMessages.id, id));
      expect(await markMessageSent(db, id)).toEqual({ ok: false, reason: "invalid_transition" });
      expect((await stored(id)).status).toBe("rejected");
    });
  });

  describe("a mail whose outcome nobody knows", () => {
    it("never goes back to the queue, and one open issue tells a human", async () => {
      const first = await seed("queued");
      const second = await seed("queued", "b@putki.example");
      await poll();
      await Promise.all([first, second].map(({ id }) => markMessageUnconfirmed(db, id)));
      for (const { id } of [first, second]) await endLease(id);
      expect(await poll()).toEqual([]);

      const [issue, ...others] = await db.select().from(issues);
      expect(others).toEqual([]);
      const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issue.id));
      const text = [issue.description, ...comments.map((c) => c.body)].join("\n");
      for (const { id } of [first, second]) {
        expect(text).toContain(id);
        expect(text).toContain((await stored(id)).messageId);
      }
      expect((await buildOutreachDigest(db)).text).toContain(`Lähtöä ei tiedetä, tarkista 1: ${issue.identifier}`);

      // A repeated report opens nothing new. The next mail after the issue is closed opens another one.
      expect(await markMessageUnconfirmed(db, first.id)).toEqual({ ok: false, reason: "invalid_transition" });
      await db.update(issues).set({ status: "done" });
      expect((await buildOutreachDigest(db)).text).not.toContain("Lähtöä ei tiedetä");
      const third = await seed("queued", "c@putki.example");
      await markMessageUnconfirmed(db, third.id);
      expect(await db.select().from(issues)).toHaveLength(2);
    });

    it("stays in the queue when the issue cannot be opened", async () => {
      const { id } = await seed("queued");
      await whileRefused("issues", () => expect(markMessageUnconfirmed(db, id)).rejects.toThrow());
      expect((await stored(id)).status).toBe("queued");
    });

    it("uses the daily cap", async () => {
      const { id } = await seed("queued");
      await db.update(outreachMessages).set({ queuedAt: new Date() });
      await markMessageUnconfirmed(db, id);
      await seed("approved", "b@putki.example");
      expect(await queueDueMessages(db, new Date(), okResolver)).toEqual({ queued: 0, rejected: 0 });
    });
  });
});
