// RK9-1434: what a report of the sender daemon changes, when it is repeated, late,
// or fails halfway. Real Postgres; nothing here talks to a mail server.
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  activityLog,
  companies,
  createDb,
  issueComments,
  issues,
  outreachEvents,
  outreachMessages,
  outreachProspects,
  outreachSenderPauses,
  outreachSequences,
  outreachSuppressions,
} from "@paperclipai/db";
import { computeApprovedContentHash } from "../services/outreach/approved-content.js";
import { buildOutreachDigest, collectOutreachPrometheusMetrics } from "../services/outreach/metrics.js";
import {
  clearMessage,
  listSendQueue,
  markMessageFailed,
  markMessageSent,
  markMessageUnconfirmed,
  queueDueMessages,
} from "../services/outreach/scheduler.js";
import { waitForBlockedQuery } from "./helpers/blocked-query.js";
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
    for (const table of [activityLog, outreachSenderPauses, issueComments, issues, outreachEvents, outreachMessages, outreachSequences, outreachProspects, outreachSuppressions]) {
      await db.delete(table);
    }
    const [sequence] = await db
      .insert(outreachSequences)
      .values({
        companyId,
        name: "s",
        senderIdentity: "rk9@outreach.example",
        active: true,
        dailyCap: 20,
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
        approvedContentHash: computeApprovedContentHash({
          subject: "s",
          bodyText: "b",
          bodyHtml: null,
          inReplyTo: null,
          recipientEmail: email,
        }),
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

  // RK9-1437: the report does not name the address, and a suppression is permanent.
  it("does not suppress the new address of a prospect who was edited before the report of a 5xx", async () => {
    const { id, prospectId } = await seed("queued");
    await poll();
    await db.update(outreachProspects).set({ email: "uusi@putki.example" }).where(eq(outreachProspects.id, prospectId));
    expect((await markMessageFailed(db, id, 550, "no such user", 1)).ok).toBe(true);
    expect(await suppressed()).toEqual([]);
    expect(await db.select().from(outreachEvents)).toEqual([]);
    expect(await stored(id)).toMatchObject({ status: "failed", lastError: "no such user" });
    await endLease(id);
    expect(await poll()).toEqual([]);
  });

  // RK9-1439
  describe("a 5xx whose report names the recipient", () => {
    const NEW = "uusi@putki.example";
    const edit = (prospectId: string) => db.update(outreachProspects).set({ email: NEW }).where(eq(outreachProspects.id, prospectId));
    const report = (id: string, envelopeTo?: string) => markMessageFailed(db, id, 550, "no such user", 1, envelopeTo);
    const prospect = async (id: string) => (await db.select().from(outreachProspects).where(eq(outreachProspects.id, id)))[0];

    it("counts although somebody has changed the text of the queued message", async () => {
      const { id, prospectId } = await seed("queued");
      await poll();
      await db.update(outreachMessages).set({ bodyText: "changed" }).where(eq(outreachMessages.id, id));
      expect((await report(id, " Info@putki.example")).ok).toBe(true);
      expect(await suppressed()).toEqual([[EMAIL, "bounce_hard"]]);
      expect(await db.select().from(outreachEvents)).toMatchObject([{ type: "bounce_hard", messageId: id }]);
      expect(await prospect(prospectId)).toMatchObject({ status: "bounced" });
    });

    it.each(["queued", "rejected"])("suppresses the old address of an edited prospect, and keeps the prospect (%s)", async (status) => {
      const { id, prospectId } = await seed("queued");
      await poll();
      await edit(prospectId);
      if (status === "rejected") {
        await endLease(id);
        expect(await poll()).toEqual([]);
      }
      expect(await stored(id)).toMatchObject({ status });
      expect((await report(id, EMAIL)).ok).toBe(true);
      expect(await suppressed()).toEqual([[EMAIL, "bounce_hard"]]);
      // The bounce counts for the auto-pause, but the new address may work.
      expect(await db.select().from(outreachEvents)).toMatchObject([{ type: "bounce_hard", messageId: id, prospectId }]);
      expect(await prospect(prospectId)).toMatchObject({ status: "in_sequence", email: NEW });
      expect(await stored(id)).toMatchObject({ status: "failed" });
    });

    it("suppresses no address that the message was never for", async () => {
      const { id } = await seed("queued");
      await poll();
      expect((await report(id, "stranger@putki.example")).ok).toBe(true);
      expect(await suppressed()).toEqual([]);
      expect(await db.select().from(outreachEvents)).toEqual([]);
      expect(await stored(id)).toMatchObject({ status: "failed" });
    });

    it.each([["named", EMAIL], ["not named", undefined]])("does not take an address that is edited while the report is stored (%s)", async (_name, envelopeTo) => {
      const { id, prospectId } = await seed("queued");
      await poll();
      await db.execute(sql`CREATE FUNCTION wait_for_test() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(1439); RETURN NEW; END $$`);
      // After the check of the address, and before the event.
      await db.execute(sql`CREATE TRIGGER wait BEFORE UPDATE ON outreach_messages FOR EACH ROW EXECUTE FUNCTION wait_for_test()`);
      try {
        let reporting!: ReturnType<typeof report>;
        await db.transaction(async (tx) => {
          await tx.execute(sql`select pg_advisory_xact_lock(1439)`);
          reporting = report(id, envelopeTo);
          await waitForBlockedQuery(db);
          await edit(prospectId);
        });
        expect((await reporting).ok).toBe(true);
      } finally {
        await db.execute(sql`DROP TRIGGER wait ON outreach_messages`);
        await db.execute(sql`DROP FUNCTION wait_for_test()`);
      }
      expect(await suppressed()).toEqual([[EMAIL, "bounce_hard"]]);
      expect(await prospect(prospectId)).toMatchObject({ status: "in_sequence", email: NEW });
    });
  });

  it("suppresses the address of a message from before the approved content had a hash", async () => {
    const { id } = await seed("queued");
    await db.update(outreachMessages).set({ approvedContentHash: null }).where(eq(outreachMessages.id, id));
    expect((await markMessageFailed(db, id, 550, "no such user", 1)).ok).toBe(true);
    expect(await suppressed()).toEqual([[EMAIL, "bounce_hard"]]);
  });

  // RK9-1437
  describe("the clearance right before a mail leaves", () => {
    const setProspect = (id: string, values: Partial<typeof outreachProspects.$inferInsert>) =>
      db.update(outreachProspects).set(values).where(eq(outreachProspects.id, id));

    it("lets a fetched message go", async () => {
      const { id } = await seed("queued");
      const [item] = await poll();
      const before = await stored(id);
      expect(await clearMessage(db, id, item.envelopeTo)).toEqual({ send: true });
      expect(await clearMessage(db, id, item.envelopeTo.toUpperCase())).toEqual({ send: true });
      expect(await stored(id)).toEqual(before);
    });

    it.each<[string, (prospectId: string) => Promise<unknown>]>([
      ["refused", () => db.insert(outreachSuppressions).values({ email: EMAIL, reason: "unsubscribe" })],
      ["bounced", () => db.insert(outreachSuppressions).values({ email: EMAIL, reason: "bounce_hard" })],
      ["answered", (id) => setProspect(id, { status: "replied" })],
    ])("stops it when the recipient has %s since the fetch", async (_name, change) => {
      const { id, prospectId } = await seed("queued");
      await poll();
      await change(prospectId);
      expect(await clearMessage(db, id, EMAIL)).toEqual({ send: false, reason: "not_contactable" });
      expect(await stored(id)).toMatchObject({ status: "rejected", rejectReason: "prospect_no_longer_contactable" });
      expect(await clearMessage(db, id, EMAIL)).toEqual({ send: false, reason: "not_queued" });
    });

    it("holds it while the sender is paused, and keeps it in the queue", async () => {
      const { id } = await seed("queued");
      await poll();
      await db.insert(outreachSenderPauses).values({ senderIdentity: "rk9@outreach.example", reason: "manual" });
      expect(await clearMessage(db, id, EMAIL)).toEqual({ send: false, reason: "sender_paused" });
      expect((await stored(id)).status).toBe("queued");
      await db.update(outreachSenderPauses).set({ resumedAt: new Date() });
      expect(await clearMessage(db, id, EMAIL)).toEqual({ send: true });
    });

    it("holds a copy whose recipient has been edited, also when the old address refused", async () => {
      const { id, prospectId } = await seed("queued");
      await poll();
      await db.insert(outreachSuppressions).values({ email: EMAIL, reason: "unsubscribe" });
      await setProspect(prospectId, { email: "uusi@putki.example" });
      expect(await clearMessage(db, id, EMAIL)).toEqual({ send: false, reason: "recipient_changed" });
      await setProspect(prospectId, { email: null });
      expect(await clearMessage(db, id, EMAIL)).toEqual({ send: false, reason: "recipient_changed" });
      expect((await stored(id)).status).toBe("queued");
    });

    it("still decides when another poll is handing the message out at the time of the refusal", async () => {
      const { id } = await seed("queued");
      await db.insert(outreachSuppressions).values({ email: EMAIL, reason: "unsubscribe" });
      let second: Promise<unknown> = Promise.resolve();
      await db.transaction(async (first) => {
        const nextRetryAt = new Date(Date.now() + MINUTE);
        await first.update(outreachMessages).set({ nextRetryAt }).where(eq(outreachMessages.id, id));
        second = poll();
        await waitForBlockedQuery(db);
      });
      expect(await second).toEqual([]);
      // The poll leaves a message that is no longer its own, and the clearance stops it.
      expect((await stored(id)).status).toBe("queued");
      expect(await clearMessage(db, id, EMAIL)).toEqual({ send: false, reason: "not_contactable" });
    });

    it("does not know a strange id", async () => {
      expect(await clearMessage(db, randomUUID(), EMAIL)).toBeNull();
    });
  });

  describe("how long the queue has waited", () => {
    const age = async () => (await collectOutreachPrometheusMetrics(db)).queueOldestAgeSeconds;

    it("is the age of the oldest message, and the digest warns after three hours", async () => {
      expect(await age()).toBe(0);
      const { id } = await seed("queued");
      await seed("queued", "b@putki.example");
      expect(await age()).toBeGreaterThanOrEqual(3600);
      expect((await buildOutreachDigest(db)).text).not.toContain("Lähetysjono seisoo");
      await db.update(outreachMessages).set({ queuedAt: new Date(Date.now() - 5 * 60 * MINUTE) }).where(eq(outreachMessages.id, id));
      expect(await age()).toBeGreaterThanOrEqual(5 * 3600);
      expect((await buildOutreachDigest(db)).text).toContain("Lähetysjono seisoo: vanhin viesti on odottanut 5 h");
      // A paused sender waits on purpose.
      await db.insert(outreachSenderPauses).values({ senderIdentity: "rk9@outreach.example", reason: "manual" });
      expect(await age()).toBe(0);
    });
  });

  it("rejects a changed message together with its activity row, and one failure does not stop the poll", async () => {
    const { id } = await seed("queued");
    await seed("queued", "b@putki.example");
    await db.update(outreachMessages).set({ approvedContentHash: `sha256-v1:${"0".repeat(64)}` }).where(eq(outreachMessages.id, id));
    await whileRefused("activity_log", async () => expect(await poll()).toHaveLength(1));
    expect((await stored(id)).status).toBe("queued");
    expect(await poll()).toEqual([]);
    expect((await stored(id)).status).toBe("rejected");
    expect(await db.select().from(activityLog)).toMatchObject([{ action: "outreach.message.send_blocked", entityId: id }]);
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

    // RK9-1437, the second acceptance criterion. The prospect has answered, so the address is not on the list yet.
    async function rejectedAfterAnswer() {
      const { id, prospectId } = await seed("queued");
      expect(await poll()).toHaveLength(1);
      await endLease(id);
      await db.update(outreachProspects).set({ status: "replied" });
      expect(await poll()).toEqual([]);
      expect((await stored(id)).status).toBe("rejected");
      expect(await suppressed()).toEqual([]);
      return { id, prospectId };
    }

    it("puts the address of a late 5xx on the suppression list, once", async () => {
      const { id } = await rejectedAfterAnswer();
      expect((await markMessageFailed(db, id, 550, "no such user", 1)).ok).toBe(true);
      expect(await suppressed()).toEqual([[EMAIL, "bounce_hard"]]);
      expect(await stored(id)).toMatchObject({ status: "failed", lastError: "no such user" });
      expect(await markMessageFailed(db, id, 550, "no such user", 1)).toEqual({ ok: false, reason: "invalid_transition" });
      expect(await db.select().from(outreachEvents)).toMatchObject([{ type: "bounce_hard", messageId: id }]);
    });

    it("does not weaken a refusal with a late 5xx", async () => {
      const id = await rejectedAfterHandout();
      expect((await markMessageFailed(db, id, 550, "no such user", 1)).ok).toBe(true);
      expect(await suppressed()).toEqual([[EMAIL, "unsubscribe"]]);
    });

    it("does not count a late 4xx", async () => {
      const { id } = await rejectedAfterAnswer();
      expect(await markMessageFailed(db, id, 450, "busy", 1)).toEqual({ ok: false, reason: "invalid_transition" });
      expect((await stored(id)).status).toBe("rejected");
    });

    it("does not suppress the new address of a prospect whose address was edited", async () => {
      const { id, prospectId } = await rejectedAfterAnswer();
      await db.update(outreachProspects).set({ email: "uusi@putki.example" }).where(eq(outreachProspects.id, prospectId));
      expect(await markMessageFailed(db, id, 550, "no such user", 1)).toEqual({ ok: false, reason: "invalid_transition" });
      expect(await suppressed()).toEqual([]);
    });

    it("does not suppress an address that nobody can check", async () => {
      const { id } = await rejectedAfterAnswer();
      await db.update(outreachMessages).set({ approvedContentHash: null }).where(eq(outreachMessages.id, id));
      expect(await markMessageFailed(db, id, 550, "no such user", 1)).toEqual({ ok: false, reason: "invalid_transition" });
      expect(await suppressed()).toEqual([]);
    });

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
      expect(await markMessageFailed(db, id, 550, "no")).toEqual({ ok: false, reason: "invalid_transition" });
      await db.update(outreachMessages).set({ messageId: "<a@b>", rejectedBy: "board" }).where(eq(outreachMessages.id, id));
      expect(await markMessageSent(db, id)).toEqual({ ok: false, reason: "invalid_transition" });
      expect(await markMessageFailed(db, id, 550, "no")).toEqual({ ok: false, reason: "invalid_transition" });
      expect((await stored(id)).status).toBe("rejected");
      expect(await db.select().from(outreachEvents)).toEqual([]);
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

    // RK9-1437
    it("is corrected on the shared issue when it had left after all", async () => {
      const [first, second] = [await seed("queued"), await seed("queued", "b@putki.example")];
      for (const { id } of [first, second]) await markMessageUnconfirmed(db, id);
      const corrections = async () =>
        (await db.select().from(issueComments)).map((c) => c.body).filter((body) => body.includes("lähti sittenkin"));
      // One is in the description, the other in a comment.
      for (const [index, { id }] of [first, second].entries()) {
        expect((await markMessageSent(db, id)).ok).toBe(true);
        expect(await corrections()).toHaveLength(index + 1);
        expect((await corrections()).join("\n")).toContain(id);
      }
      const third = await seed("queued", "c@putki.example");
      await markMessageUnconfirmed(db, third.id);
      await db.update(issues).set({ status: "done" });
      await markMessageSent(db, third.id);
      expect(await corrections()).toHaveLength(2);
    });

    it("stays in the queue when the issue cannot be opened", async () => {
      const { id } = await seed("queued");
      await whileRefused("issues", () => expect(markMessageUnconfirmed(db, id)).rejects.toThrow());
      expect((await stored(id)).status).toBe("queued");
    });

    it("uses the daily cap", async () => {
      await db.update(outreachSequences).set({ dailyCap: 1 });
      const { id } = await seed("queued");
      await db.update(outreachMessages).set({ queuedAt: new Date() });
      await markMessageUnconfirmed(db, id);
      await seed("approved", "b@putki.example");
      expect(await queueDueMessages(db, new Date(), okResolver)).toEqual({ queued: 0, rejected: 0 });
    });
  });
});
