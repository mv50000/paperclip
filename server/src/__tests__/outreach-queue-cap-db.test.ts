// RK9-1444: messages that wait in the queue past their day (a pause, a retry) keep to the
// daily cap and the send window of the day when they leave. Real Postgres.
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  activityLog,
  companies,
  createDb,
  outreachMessages,
  outreachProspects,
  outreachSenderPauses,
  outreachSequences,
} from "@paperclipai/db";
import { buildOutreachDigest } from "../services/outreach/metrics.js";
import { clearMessage, listSendQueue, markMessageFailed, queueDueMessages } from "../services/outreach/scheduler.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { okResolver } from "./helpers/recipient-domain-resolver.js";

// Helsinki is UTC+2 in January 2026. The window is open 06:00–14:00 UTC from Monday to Friday.
const WINDOW = { tz: "Europe/Helsinki", days: [1, 2, 3, 4, 5], startHour: 8, endHour: 16 };
const MONDAY = new Date("2026-01-12T07:00:00Z");
const TUESDAY = new Date("2026-01-13T07:00:00Z");
const TUESDAY_EVENING = new Date("2026-01-13T17:00:00Z");
const WEDNESDAY = new Date("2026-01-14T07:00:00Z");
const MINUTE = 60_000;
const after = (at: Date, minutes: number) => new Date(at.getTime() + minutes * MINUTE);

describe("the cap and the window of the send queue", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  const identity = "rk9@outreach.example";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-outreach-queue-cap-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values({ id: companyId, name: "RK9", issuePrefix: "RKN" });
  }, 120_000);

  beforeEach(async () => {
    for (const table of [activityLog, outreachSenderPauses, outreachMessages, outreachSequences, outreachProspects]) {
      await db.delete(table);
    }
  });

  afterAll(async () => {
    await db?.$client?.end?.({ timeout: 0 });
    await tempDb?.cleanup();
  });

  async function sequence(values: Partial<typeof outreachSequences.$inferInsert> = {}) {
    const [row] = await db
      .insert(outreachSequences)
      .values({ companyId, name: randomUUID(), senderIdentity: identity, active: true, dailyCap: 5, sendWindow: WINDOW, ...values })
      .returning();
    return row.id;
  }
  async function messages(sequenceId: string, count: number, values: Partial<typeof outreachMessages.$inferInsert>) {
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const [prospect] = await db
        .insert(outreachProspects)
        .values({ companyId, orgName: "P", email: `${randomUUID()}@putki-oy.fi`, source: "manual", status: "in_sequence" })
        .returning();
      const [message] = await db
        .insert(outreachMessages)
        .values({ companyId, prospectId: prospect.id, sequenceId, subject: "s", bodyText: "b", ...values })
        .returning();
      ids.push(message.id);
    }
    return ids;
  }
  const poll = (now: Date, limit = 50) => listSendQueue(db, { now, limit, unsubscribeBaseUrl: "https://paperclip.example" });
  const sent = (ids: string[], at: Date) =>
    Promise.all(ids.map((id) => db.update(outreachMessages).set({ status: "sent", sentAt: at, nextRetryAt: null }).where(eq(outreachMessages.id, id))));
  const queuedIds = async () =>
    (await db.select().from(outreachMessages).where(eq(outreachMessages.status, "queued"))).map((row) => row.id);

  it("gives a day's cap when yesterday's messages are still in the queue, and no new ones on top", async () => {
    const id = await sequence();
    const held = await messages(id, 5, { status: "queued", queuedAt: MONDAY });
    await messages(id, 5, { status: "approved" });

    expect(await queueDueMessages(db, TUESDAY, okResolver)).toEqual({ queued: 0, rejected: 0 });
    const items = await poll(TUESDAY);
    expect(items.map((item) => item.id).sort()).toEqual([...held].sort());
    await sent(held, after(TUESDAY, 10));
    expect(await queueDueMessages(db, after(TUESDAY, 60), okResolver)).toEqual({ queued: 0, rejected: 0 });

    // The new ones leave on the next day.
    expect(await queueDueMessages(db, WEDNESDAY, okResolver)).toEqual({ queued: 5, rejected: 0 });
    expect(await poll(WEDNESDAY)).toHaveLength(5);
  });

  it("keeps to the cap when the queue holds more, over several polls of the day", async () => {
    const id = await sequence();
    await messages(id, 3, { status: "queued", queuedAt: TUESDAY });
    const oldest = await messages(id, 9, { status: "queued", queuedAt: MONDAY });

    const first = (await poll(TUESDAY, 2)).map((item) => item.id);
    expect(first).toHaveLength(2);
    await sent([first[0]], after(TUESDAY, 1));
    // The mail server did not take the other one. It waits for its next try and keeps its place.
    await markMessageFailed(db, first[1], 450, "busy", 1);
    await db.update(outreachMessages).set({ nextRetryAt: after(TUESDAY, 30) }).where(eq(outreachMessages.id, first[1]));

    const second = (await poll(after(TUESDAY, 5))).map((item) => item.id);
    expect(second).toHaveLength(3);
    await sent(second, after(TUESDAY, 6));
    expect(await poll(after(TUESDAY, 20))).toEqual([]);
    expect((await poll(after(TUESDAY, 31))).map((item) => item.id)).toEqual([first[1]]);
    await sent([first[1]], after(TUESDAY, 32));
    expect(await poll(after(TUESDAY, 60))).toEqual([]);
    expect([...first, ...second].every((id) => oldest.includes(id))).toBe(true);

    expect(await poll(WEDNESDAY)).toHaveLength(5);
  });

  it("does not exceed the cap when two polls come at the same time", async () => {
    const id = await sequence();
    await messages(id, 12, { status: "queued", queuedAt: MONDAY });
    const polls = await Promise.all([poll(TUESDAY), poll(TUESDAY), poll(TUESDAY)]);
    expect(polls.flat()).toHaveLength(5);
  });

  it("shares the cap between sequences of one identity, and a full one does not block another identity", async () => {
    const small = await sequence({ dailyCap: 2 });
    const large = await sequence({ dailyCap: 4 });
    const other = await sequence({ senderIdentity: "saa@outreach.example", dailyCap: 1 });
    await messages(small, 5, { status: "queued", queuedAt: MONDAY });
    await messages(large, 5, { status: "queued", queuedAt: after(MONDAY, 1) });
    const [last] = await messages(other, 1, { status: "queued", queuedAt: TUESDAY });
    const items = await poll(TUESDAY);
    expect(items).toHaveLength(5);
    expect(items.at(-1)?.id).toBe(last);
  });

  describe("messages that cannot leave today keep no place of the shared cap", () => {
    it.each([
      ["a sequence that somebody stopped with cap 0", { dailyCap: 0 }],
      ["a sequence that is closed today", { sendWindow: { ...WINDOW, days: [1] } }],
      ["a sequence whose window has closed for today", { sendWindow: { ...WINDOW, startHour: 6, endHour: 8 } }],
    ])("%s", async (_name, values) => {
      const stopped = await sequence(values);
      const running = await sequence();
      const held = await messages(stopped, 5, { status: "queued", queuedAt: MONDAY });
      await messages(running, 5, { status: "approved" });
      expect(await queueDueMessages(db, TUESDAY, okResolver)).toEqual({ queued: 5, rejected: 0 });
      const items = await poll(TUESDAY);
      expect(items).toHaveLength(5);
      expect(items.some((item) => held.includes(item.id))).toBe(false);
    });

    it("but a sequence that opens later today keeps its places", async () => {
      const later = await sequence({ sendWindow: { ...WINDOW, startHour: 12 } });
      const running = await sequence();
      await messages(later, 3, { status: "queued", queuedAt: MONDAY });
      await messages(running, 5, { status: "approved" });
      expect(await queueDueMessages(db, TUESDAY, okResolver)).toEqual({ queued: 2, rejected: 0 });
    });

    it("and a smaller cap keeps only that many", async () => {
      const small = await sequence({ dailyCap: 2 });
      const large = await sequence({ dailyCap: 6 });
      await messages(small, 5, { status: "queued", queuedAt: MONDAY });
      await messages(large, 9, { status: "approved" });
      expect(await queueDueMessages(db, TUESDAY, okResolver)).toEqual({ queued: 4, rejected: 0 });
      expect(await poll(TUESDAY)).toHaveLength(6);
    });
  });

  it("an invalid time zone stops only its own sequence", async () => {
    const broken = await sequence({
      senderIdentity: "saa@outreach.example",
      sendWindow: { ...WINDOW, tz: "Europe/Helsinky" },
    });
    const [stuck] = await messages(broken, 1, { status: "queued", queuedAt: MONDAY });
    await messages(broken, 1, { status: "approved" });
    await messages(await sequence(), 2, { status: "approved" });

    expect(await queueDueMessages(db, TUESDAY, okResolver)).toEqual({ queued: 2, rejected: 0 });
    expect(await poll(TUESDAY)).toHaveLength(2);
    const [row] = await db
      .select({ email: outreachProspects.email })
      .from(outreachMessages)
      .innerJoin(outreachProspects, eq(outreachMessages.prospectId, outreachProspects.id))
      .where(eq(outreachMessages.id, stuck));
    expect(await clearMessage(db, stuck, row.email!, TUESDAY)).toEqual({ send: false, reason: "outside_window" });
    // Somebody must hear about it.
    expect((await buildOutreachDigest(db, TUESDAY)).text).toContain("Lähetysjono seisoo");
  });

  it("gives nothing outside the send window, and stops the end of a batch there", async () => {
    const id = await sequence();
    const [first] = await messages(id, 2, { status: "queued", queuedAt: MONDAY });
    expect(await poll(TUESDAY_EVENING)).toEqual([]);
    expect(await poll(new Date("2026-01-17T07:00:00Z"))).toEqual([]);

    const almostClosed = new Date("2026-01-13T13:58:00Z");
    const items = await poll(almostClosed);
    expect(items).toHaveLength(2);
    const item = items.find((entry) => entry.id === first)!;
    expect(await clearMessage(db, first, item.envelopeTo, almostClosed)).toEqual({ send: true });
    expect(await clearMessage(db, first, item.envelopeTo, after(almostClosed, 3))).toEqual({
      send: false,
      reason: "outside_window",
    });
    // It waits for the next opening.
    expect(await queuedIds()).toHaveLength(2);
    expect(await poll(WEDNESDAY)).toHaveLength(2);
  });

  describe("the warning about a queue that stands still", () => {
    const warns = async (now: Date) => (await buildOutreachDigest(db, now)).text.includes("Lähetysjono seisoo");
    it("comes when nothing leaves during the window, and stays after it", async () => {
      const id = await sequence();
      await messages(id, 5, { status: "queued", queuedAt: TUESDAY });
      expect(await warns(after(TUESDAY, 60))).toBe(false);
      expect(await warns(after(TUESDAY, 181))).toBe(true);
      expect(await warns(TUESDAY_EVENING)).toBe(true);
      // The digest can come at the moment when the window opens.
      expect(await warns(new Date("2026-01-14T06:00:02Z"))).toBe(true);
    });

    it("adds the openings together when the window is short", async () => {
      const id = await sequence({ sendWindow: { ...WINDOW, startHour: 9, endHour: 11 } });
      await messages(id, 5, { status: "queued", queuedAt: MONDAY });
      expect(await warns(TUESDAY)).toBe(false);
      expect(await warns(after(TUESDAY, 61))).toBe(true);
    });

    it("does not come for messages that wait for the next day", async () => {
      const id = await sequence();
      await messages(id, 5, { status: "queued", queuedAt: MONDAY });
      await messages(id, 5, { status: "sent", sentAt: MONDAY });
      await messages(id, 5, { status: "sent", sentAt: TUESDAY });
      expect(await warns(after(TUESDAY, 300))).toBe(false);
      expect(await warns(TUESDAY_EVENING)).toBe(false);
      // The next morning, before the window opens.
      expect(await warns(new Date("2026-01-14T05:00:00Z"))).toBe(false);
    });

    it("does not come right after a resume", async () => {
      const id = await sequence();
      await messages(id, 5, { status: "queued", queuedAt: MONDAY });
      await db.insert(outreachSenderPauses).values({
        senderIdentity: identity,
        reason: "manual",
        pausedAt: after(MONDAY, 1),
        resumedAt: after(TUESDAY, 240),
      });
      expect(await warns(after(TUESDAY, 300))).toBe(false);
      expect(await warns(after(TUESDAY, 421))).toBe(true);
    });
  });
});
