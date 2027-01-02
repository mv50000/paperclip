// RK9-197: end-to-end (real Postgres) coverage for the auto-pause gate. A
// mocked-service route test can't catch a gap between two DB query
// functions the way this can — an independent adversarial review of this
// PR found exactly that gap (queueDueMessages gated the approved→queued
// promotion but listSendQueue, what the sender daemon actually polls, did
// not), so this test exists specifically to keep that fixed.
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  createDb,
  companies,
  outreachProspects,
  outreachSequences,
  outreachMessages,
  outreachSenderPauses,
  outreachEvents,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { okResolver } from "./helpers/recipient-domain-resolver.js";
import { listSendQueue, markMessageFailed, queueDueMessages } from "../services/outreach/scheduler.js";
import { pauseSender, resumeSender } from "../services/outreach/sender-pauses.js";
import { pauseAllSendersForDnsblListing, runOutreachAutoPauseCheck } from "../services/outreach/auto-pause.js";
import { getOutreachDnsblState } from "../services/outreach/dnsbl.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres outreach auto-pause gate tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const NOW = new Date(Date.UTC(2026, 0, 13, 8, 0, 0));
// Always open: `listSendQueue` reads the real clock here. The window has its own test (outreach-queue-cap-db.test.ts).
const SEND_WINDOW = { tz: "Europe/Helsinki", days: [1, 2, 3, 4, 5, 6, 7], startHour: 0, endHour: 24 };

describeEmbeddedPostgres("outreach auto-pause gate (real DB)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId!: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-outreach-pause-gate-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(outreachSenderPauses);
    await db.delete(outreachEvents);
    await db.delete(outreachMessages);
    await db.delete(outreachSequences);
    await db.delete(outreachProspects);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const id = randomUUID();
    await db.insert(companies).values({ id, name: `test-${id}`, issuePrefix: id.slice(0, 6).toUpperCase() });
    return id;
  }

  async function seedSequence(senderIdentity: string, active = true) {
    const [seq] = await db
      .insert(outreachSequences)
      .values({
        companyId,
        name: `seq-${senderIdentity}`,
        senderIdentity,
        dailyCap: 20,
        sendWindow: SEND_WINDOW,
        rampSchedule: [],
        active,
      })
      .returning();
    return seq;
  }

  async function seedProspect(email: string) {
    const [p] = await db
      .insert(outreachProspects)
      .values({ companyId, orgName: `org-${email}`, email, source: "manual", status: "approved" })
      .returning();
    return p;
  }

  async function seedMessage(sequenceId: string, prospectId: string, status: "approved" | "queued") {
    const [m] = await db
      .insert(outreachMessages)
      .values({
        companyId,
        prospectId,
        sequenceId,
        subject: "hi",
        bodyText: "hi",
        status,
        queuedAt: status === "queued" ? NOW : null,
      })
      .returning();
    return m;
  }

  it("queueDueMessages does not promote approved messages for a paused sender identity", async () => {
    companyId = await seedCompany();
    const seq = await seedSequence("paused@acme-oy.fi");
    const prospect = await seedProspect("prospect1@acme-oy.fi");
    await seedMessage(seq.id, prospect.id, "approved");
    await pauseSender(db, { senderIdentity: "paused@acme-oy.fi", reason: "hard_bounce_rate" });

    const result = await queueDueMessages(db, NOW, okResolver);
    expect(result.queued).toBe(0);

    const [message] = await db.select().from(outreachMessages).where(eq(outreachMessages.sequenceId, seq.id));
    expect(message.status).toBe("approved");
  });

  it("queueDueMessages promotes normally once resumed", async () => {
    companyId = await seedCompany();
    const seq = await seedSequence("resumable@acme-oy.fi");
    const prospect = await seedProspect("prospect2@acme-oy.fi");
    await seedMessage(seq.id, prospect.id, "approved");

    const result = await queueDueMessages(db, NOW, okResolver);
    expect(result.queued).toBe(1);
  });

  // RK9-1116: `sent` sent messages, the first `bounces` of them hard-bounced,
  // all inside the rolling window. RK9-1226: two bounces is the least that
  // can pause an identity, so that is the default.
  async function seedSentWithBounces(sequenceId: string, tag: string, at: Date, bounces = 2, sent = 10) {
    for (let i = 0; i < sent; i++) {
      const prospect = await seedProspect(`${tag}-${i}@acme-oy.fi`);
      const [m] = await db
        .insert(outreachMessages)
        .values({ companyId, prospectId: prospect.id, sequenceId, subject: "hi", bodyText: "hi", status: "sent", sentAt: at })
        .returning();
      if (i < bounces) {
        await db
          .insert(outreachEvents)
          .values({ companyId, prospectId: prospect.id, messageId: m.id, type: "bounce_hard", occurredAt: at });
      }
    }
  }

  const outcomeFor = (outcomes: Awaited<ReturnType<typeof runOutreachAutoPauseCheck>>, identity: string) =>
    outcomes.find((o) => o.senderIdentity === identity);

  it("a resumed auto pause stays resumed: the acknowledged bounce does not pause the identity again (RK9-1116)", async () => {
    companyId = await seedCompany();
    const identity = "ack@acme-oy.fi";
    const seq = await seedSequence(identity);
    const bouncedAt = new Date(Date.now() - 60 * 60 * 1000);
    await seedSentWithBounces(seq.id, "ack", bouncedAt);

    const first = outcomeFor(await runOutreachAutoPauseCheck(db), identity);
    expect(first?.newlyPaused).toBe(true);
    expect(first?.decision.reason).toBe("hard_bounce_rate");

    expect((await resumeSender(db, identity, "user-1")).ok).toBe(true);
    const afterResume = outcomeFor(await runOutreachAutoPauseCheck(db), identity);
    expect(afterResume?.decision.shouldPause).toBe(false);
    expect(await db.select().from(outreachSenderPauses).where(eq(outreachSenderPauses.senderIdentity, identity))).toHaveLength(1);
  });

  async function addEvent(sequenceId: string, tag: string, type: "bounce_hard" | "complaint", at: Date, status: "sent" | "failed") {
    const prospect = await seedProspect(`${tag}@acme-oy.fi`);
    const [m] = await db
      .insert(outreachMessages)
      .values({ companyId, prospectId: prospect.id, sequenceId, subject: "hi", bodyText: "hi", status, sentAt: status === "sent" ? at : null })
      .returning();
    await db.insert(outreachEvents).values({ companyId, prospectId: prospect.id, messageId: m.id, type, occurredAt: at });
  }

  async function pausedThenResumed(identity: string) {
    const seq = await seedSequence(identity);
    await seedSentWithBounces(seq.id, identity.split("@")[0], new Date(Date.now() - 60 * 60 * 1000));
    expect(outcomeFor(await runOutreachAutoPauseCheck(db), identity)?.newlyPaused).toBe(true);
    return seq;
  }

  it("two synchronous 5xx after the resume pause again: the sent count keeps the full window (RK9-1116, RK9-1226)", async () => {
    companyId = await seedCompany();
    const identity = "again@acme-oy.fi";
    const seq = await pausedThenResumed(identity);
    await resumeSender(db, identity, "user-1");

    // RK9-1226: one dead address after the resume is not enough.
    await addEvent(seq.id, "dead-after-1", "bounce_hard", new Date(Date.now() + 60 * 1000), "failed");
    const one = outcomeFor(await runOutreachAutoPauseCheck(db, new Date(Date.now() + 2 * 60 * 1000)), identity);
    expect(one?.decision.shouldPause).toBe(false);

    // A 5xx never becomes a `sent` row; with a denominator restarted at the
    // resume these bounces would be invisible until 10 more deliveries.
    await addEvent(seq.id, "dead-after-2", "bounce_hard", new Date(Date.now() + 60 * 1000), "failed");
    const outcome = outcomeFor(await runOutreachAutoPauseCheck(db, new Date(Date.now() + 2 * 60 * 1000)), identity);
    expect(outcome?.newlyPaused).toBe(true);
    expect(outcome?.decision.detail).toMatchObject({ sentCount: 10, hardBounceCount: 2 });
  });

  // RK9-1226: the 14.12.2026 case. Ten sends a day, one `550 user unknown`
  // in a week of ~40 sends (2.5 %) paused the identity until a human resumed.
  it("one hard bounce at ten sends a day does not pause; a second one does (RK9-1226)", async () => {
    companyId = await seedCompany();
    const identity = "lowvolume@acme-oy.fi";
    const seq = await seedSequence(identity);
    await seedSentWithBounces(seq.id, "lowvol", new Date(Date.now() - 24 * 60 * 60 * 1000), 1, 40);

    const one = outcomeFor(await runOutreachAutoPauseCheck(db), identity);
    expect(one?.decision.shouldPause).toBe(false);
    expect(await db.select().from(outreachSenderPauses).where(eq(outreachSenderPauses.senderIdentity, identity))).toHaveLength(0);

    await addEvent(seq.id, "lowvol-second", "bounce_hard", new Date(), "failed");
    const two = outcomeFor(await runOutreachAutoPauseCheck(db), identity);
    expect(two?.newlyPaused).toBe(true);
    expect(two?.decision.detail).toMatchObject({ sentCount: 40, hardBounceCount: 2, minHardBounceCount: 2 });
  });

  it("a complaint that arrived while paused pauses the identity again after the resume (RK9-1116)", async () => {
    companyId = await seedCompany();
    const identity = "during@acme-oy.fi";
    const seq = await pausedThenResumed(identity);
    await addEvent(seq.id, "complainer", "complaint", new Date(), "sent");
    await resumeSender(db, identity, "user-1");

    const outcome = outcomeFor(await runOutreachAutoPauseCheck(db, new Date(Date.now() + 60 * 1000)), identity);
    expect(outcome?.newlyPaused).toBe(true);
    expect(outcome?.decision.reason).toBe("spam_complaint");
  });

  it("a complaint after the resume pauses at once (RK9-1116)", async () => {
    companyId = await seedCompany();
    const identity = "later@acme-oy.fi";
    const seq = await pausedThenResumed(identity);
    await resumeSender(db, identity, "user-1");
    await addEvent(seq.id, "complainer2", "complaint", new Date(Date.now() + 60 * 1000), "sent");

    const outcome = outcomeFor(await runOutreachAutoPauseCheck(db, new Date(Date.now() + 2 * 60 * 1000)), identity);
    expect(outcome?.decision.reason).toBe("spam_complaint");
  });

  it("a bounce recorded while paused pauses again after the resume: the bound is pausedAt, not resumedAt (RK9-1116)", async () => {
    companyId = await seedCompany();
    const identity = "late-dsn@acme-oy.fi";
    const seq = await pausedThenResumed(identity);
    // RK9-1226: two, because one bounce alone never pauses.
    await addEvent(seq.id, "late-arrival-1", "bounce_hard", new Date(), "sent");
    await addEvent(seq.id, "late-arrival-2", "bounce_hard", new Date(), "sent");
    await resumeSender(db, identity, "user-1");

    const outcome = outcomeFor(await runOutreachAutoPauseCheck(db, new Date(Date.now() + 60 * 1000)), identity);
    expect(outcome?.newlyPaused).toBe(true);
    expect(outcome?.decision.detail).toMatchObject({ hardBounceCount: 2 });
  });

  it("resuming a complaint pause does not forgive earlier bounces, and a backdated complaint still counts (RK9-1116)", async () => {
    companyId = await seedCompany();
    const identity = "cross@acme-oy.fi";
    const seq = await seedSequence(identity);
    const earlier = new Date(Date.now() - 2 * 60 * 60 * 1000);
    // 100 sent, 2 hard bounces: exactly 2 %, not above the threshold.
    for (let i = 0; i < 98; i++) {
      const p = await seedProspect(`cross-${i}@acme-oy.fi`);
      await db.insert(outreachMessages).values({ companyId, prospectId: p.id, sequenceId: seq.id, subject: "hi", bodyText: "hi", status: "sent", sentAt: earlier });
    }
    await addEvent(seq.id, "cross-b1", "bounce_hard", earlier, "sent");
    await addEvent(seq.id, "cross-b2", "bounce_hard", earlier, "sent");
    expect(outcomeFor(await runOutreachAutoPauseCheck(db), identity)?.decision.shouldPause).toBe(false);

    await addEvent(seq.id, "cross-c1", "complaint", new Date(), "sent"); // 101 sent
    expect(outcomeFor(await runOutreachAutoPauseCheck(db), identity)?.decision.reason).toBe("spam_complaint");
    await resumeSender(db, identity, "user-1");
    expect(outcomeFor(await runOutreachAutoPauseCheck(db), identity)?.decision.shouldPause).toBe(false);

    // One more bounce: 3 of 101 over the week. The two earlier ones still count.
    await addEvent(seq.id, "cross-b3", "bounce_hard", new Date(), "failed");
    const bounced = outcomeFor(await runOutreachAutoPauseCheck(db), identity);
    expect(bounced?.decision.reason).toBe("hard_bounce_rate");
    expect(bounced?.decision.detail).toMatchObject({ hardBounceCount: 3 });
    await resumeSender(db, identity, "user-1");
    expect(outcomeFor(await runOutreachAutoPauseCheck(db), identity)?.decision.shouldPause).toBe(false);

    // Entered today by hand, dated before both pauses: `occurredAt` does not hide it.
    await addEvent(seq.id, "cross-c2", "complaint", earlier, "sent");
    expect(outcomeFor(await runOutreachAutoPauseCheck(db), identity)?.decision.reason).toBe("spam_complaint");
  });

  // RK9-1124: `n` messages that took one SMTP 4xx at `at`, in the given final state.
  async function seedTook4xx(sequenceId: string, tag: string, n: number, status: "queued" | "sent" | "failed" | "rejected", at: Date) {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
      const prospect = await seedProspect(`${tag}-${i}@acme-oy.fi`);
      const [m] = await db
        .insert(outreachMessages)
        .values({
          companyId,
          prospectId: prospect.id,
          sequenceId,
          subject: "hi",
          bodyText: "hi",
          status,
          attempts: 1,
          queuedAt: at,
          sentAt: status === "sent" ? at : null,
          updatedAt: at,
        })
        .returning();
      ids.push(m.id);
    }
    return ids;
  }

  it("messages that took a 4xx and were then delivered do not pause the identity (RK9-1124)", async () => {
    companyId = await seedCompany();
    const identity = "greylisted@acme-oy.fi";
    const seq = await seedSequence(identity);
    await seedTook4xx(seq.id, "grey", 10, "sent", new Date(Date.now() - 60 * 60 * 1000));

    const outcome = outcomeFor(await runOutreachAutoPauseCheck(db), identity);
    expect(outcome?.decision.shouldPause).toBe(false);
  });

  it("messages still waiting for a retry, or given up, do pause the identity (RK9-1124)", async () => {
    companyId = await seedCompany();
    const identity = "deferred@acme-oy.fi";
    const seq = await seedSequence(identity);
    const at = new Date(Date.now() - 60 * 60 * 1000);
    await seedTook4xx(seq.id, "ok", 8, "sent", at);
    await seedTook4xx(seq.id, "wait", 2, "queued", at);
    await seedTook4xx(seq.id, "gone", 1, "failed", at);

    const outcome = outcomeFor(await runOutreachAutoPauseCheck(db), identity);
    expect(outcome?.newlyPaused).toBe(true);
    expect(outcome?.decision.reason).toBe("delivery_error_rate");
    // 3 undelivered of 8 delivered + 3 undelivered; the 8 retried-and-delivered rows are sends only.
    expect(outcome?.decision.detail).toMatchObject({ deliveryErrorCount: 3, deliveryAttemptCount: 11 });
  });

  it("a resumed delivery-error pause stays resumed until a row takes another 4xx (RK9-1124)", async () => {
    companyId = await seedCompany();
    const identity = "resume4xx@acme-oy.fi";
    const seq = await seedSequence(identity);
    const at = new Date(Date.now() - 60 * 60 * 1000);
    await seedTook4xx(seq.id, "r-ok", 7, "sent", at);
    const waiting = await seedTook4xx(seq.id, "r-wait", 3, "queued", at);
    expect(outcomeFor(await runOutreachAutoPauseCheck(db), identity)?.decision.reason).toBe("delivery_error_rate");

    await resumeSender(db, identity, "user-1");
    expect(outcomeFor(await runOutreachAutoPauseCheck(db), identity)?.decision.shouldPause).toBe(false);

    // The retries after the resume are rejected again: `updatedAt` moves past the bound.
    const retriedAt = new Date(Date.now() + 60 * 1000);
    for (const id of waiting) {
      await db.update(outreachMessages).set({ attempts: 2, updatedAt: retriedAt }).where(eq(outreachMessages.id, id));
    }
    const again = outcomeFor(await runOutreachAutoPauseCheck(db, new Date(Date.now() + 2 * 60 * 1000)), identity);
    expect(again?.newlyPaused).toBe(true);
    expect(again?.decision.detail).toMatchObject({ deliveryErrorCount: 3, deliveryAttemptCount: 10 });
  });

  // RK9-1440: a fault of Postfix on a quiet day. The rate rule needs ten messages.
  it("three messages in a row that the relay did not take pause the identity, and a delivery in between starts over", async () => {
    companyId = await seedCompany();
    const identity = "inarow@acme-oy.fi";
    const seq = await seedSequence(identity);
    const minutesAgo = (n: number) => new Date(Date.now() - n * 60 * 1000);
    await seedTook4xx(seq.id, "row-a", 2, "queued", minutesAgo(30));
    await seedTook4xx(seq.id, "row-ok", 1, "sent", minutesAgo(20));
    await seedTook4xx(seq.id, "row-b", 2, "queued", minutesAgo(10));
    expect(outcomeFor(await runOutreachAutoPauseCheck(db), identity)?.decision.shouldPause).toBe(false);

    await seedTook4xx(seq.id, "row-c", 1, "queued", minutesAgo(5));
    const outcome = outcomeFor(await runOutreachAutoPauseCheck(db), identity);
    expect(outcome).toMatchObject({
      newlyPaused: true,
      decision: { reason: "delivery_error_rate", detail: { deliveryErrorsInARow: 3, deliveryErrorCount: 5 } },
    });
    // The queue gives nothing out, so no message uses up its last try.
    await resumeSender(db, identity, "user-1");
    expect(outcomeFor(await runOutreachAutoPauseCheck(db), identity)?.decision.shouldPause).toBe(false);
  });

  // The daemon goes on with the batch it holds when a pause starts, whatever the reason of the pause.
  it.each(["delivery_error_rate", "manual"] as const)("messages that failed during a %s pause do not pause again after the resume", async (reason) => {
    companyId = await seedCompany();
    const identity = "inbatch@acme-oy.fi";
    const seq = await seedSequence(identity);
    await pauseSender(db, { senderIdentity: identity, reason });
    await seedTook4xx(seq.id, "during", 4, "queued", new Date());
    await resumeSender(db, identity, "user-1");
    expect(outcomeFor(await runOutreachAutoPauseCheck(db), identity)?.decision.shouldPause).toBe(false);

    // Not repaired: three new failures pause it again.
    await seedTook4xx(seq.id, "after", 3, "queued", new Date(Date.now() + 1000));
    expect(outcomeFor(await runOutreachAutoPauseCheck(db), identity)?.decision).toMatchObject({
      shouldPause: true,
      detail: { deliveryErrorsInARow: 3 },
    });
  });

  // RK9-1444: the rate rule, with its minimum sample.
  it.each(["delivery_error_rate", "manual"] as const)("the 20 % rule skips messages that failed during a %s pause, and counts new failures", async (reason) => {
    companyId = await seedCompany();
    const identity = "rate-during@acme-oy.fi";
    const seq = await seedSequence(identity);
    const minutesAgo = (n: number) => new Date(Date.now() - n * 60 * 1000);
    await seedTook4xx(seq.id, "d-ok", 7, "sent", minutesAgo(60));
    // An older pause of the same identity does not matter.
    await db.insert(outreachSenderPauses).values({ senderIdentity: identity, reason: "manual", pausedAt: minutesAgo(600), resumedAt: minutesAgo(590) });
    await db.insert(outreachSenderPauses).values({ senderIdentity: identity, reason, pausedAt: minutesAgo(50) });
    const failed = await seedTook4xx(seq.id, "d-wait", 4, "queued", minutesAgo(40));
    await resumeSender(db, identity, "user-1");
    expect(outcomeFor(await runOutreachAutoPauseCheck(db), identity)?.decision.shouldPause).toBe(false);

    // Two fail again and two others fail, with a delivery after each: 4 of 15 by rate, never three in a row.
    const later = (n: number) => new Date(Date.now() + n * 1000);
    await db.update(outreachMessages).set({ attempts: 2, updatedAt: later(1) }).where(eq(outreachMessages.id, failed[0]));
    await db.update(outreachMessages).set({ attempts: 2, updatedAt: later(2) }).where(eq(outreachMessages.id, failed[1]));
    await seedTook4xx(seq.id, "d-ok2", 4, "sent", later(3));
    expect(outcomeFor(await runOutreachAutoPauseCheck(db, later(10)), identity)?.decision.shouldPause).toBe(false);
    await seedTook4xx(seq.id, "d-new", 2, "queued", later(4));
    expect(outcomeFor(await runOutreachAutoPauseCheck(db, later(10)), identity)).toMatchObject({
      newlyPaused: true,
      decision: { reason: "delivery_error_rate", detail: { deliveryErrorCount: 4, deliveryAttemptCount: 15 } },
    });
  });

  it("a manual pause does not hide messages that failed before it from the 20 % rule (RK9-1444)", async () => {
    companyId = await seedCompany();
    const identity = "rate-before@acme-oy.fi";
    const seq = await seedSequence(identity);
    await seedTook4xx(seq.id, "b-ok", 7, "sent", new Date(Date.now() - 60 * 60 * 1000));
    await seedTook4xx(seq.id, "b-wait", 4, "queued", new Date(Date.now() - 50 * 60 * 1000));
    await pauseSender(db, { senderIdentity: identity, reason: "manual" });
    await resumeSender(db, identity, "user-1");
    expect(outcomeFor(await runOutreachAutoPauseCheck(db), identity)?.decision.detail).toMatchObject({
      deliveryErrorRate: 4 / 11,
    });
  });

  it("a waiting row rejected after the resume is not a fresh 4xx (RK9-1124)", async () => {
    companyId = await seedCompany();
    const identity = "rejected4xx@acme-oy.fi";
    const seq = await seedSequence(identity);
    const at = new Date(Date.now() - 60 * 60 * 1000);
    await seedTook4xx(seq.id, "j-ok", 7, "sent", at);
    const waiting = await seedTook4xx(seq.id, "j-wait", 3, "queued", at);
    expect(outcomeFor(await runOutreachAutoPauseCheck(db), identity)?.decision.reason).toBe("delivery_error_rate");
    await resumeSender(db, identity, "user-1");

    // The prospects replied during the pause: the next poll rejects the rows and bumps updatedAt.
    const rejectedAt = new Date(Date.now() + 60 * 1000);
    for (const id of waiting) {
      await db.update(outreachMessages).set({ status: "rejected", updatedAt: rejectedAt }).where(eq(outreachMessages.id, id));
    }
    const outcome = outcomeFor(await runOutreachAutoPauseCheck(db, new Date(Date.now() + 2 * 60 * 1000)), identity);
    expect(outcome?.decision.shouldPause).toBe(false);
  });

  it("resuming a bounce pause does not acknowledge 4xx rows (RK9-1124)", async () => {
    companyId = await seedCompany();
    const identity = "cross4xx@acme-oy.fi";
    const seq = await pausedThenResumed(identity); // paused for hard_bounce_rate, not yet resumed
    await resumeSender(db, identity, "user-1");
    await seedTook4xx(seq.id, "c-wait", 4, "queued", new Date(Date.now() - 2 * 60 * 60 * 1000));

    const outcome = outcomeFor(await runOutreachAutoPauseCheck(db), identity);
    expect(outcome?.decision.reason).toBe("delivery_error_rate");
  });

  it("resuming a manual pause (deploy cutover) does not forgive a bounce (RK9-1116)", async () => {
    companyId = await seedCompany();
    const identity = "cutover@acme-oy.fi";
    const seq = await seedSequence(identity);
    await pauseSender(db, { senderIdentity: identity, reason: "manual" });
    await seedSentWithBounces(seq.id, "cut", new Date(Date.now() - 60 * 60 * 1000));
    await resumeSender(db, identity, "user-1");

    const outcome = outcomeFor(await runOutreachAutoPauseCheck(db), identity);
    expect(outcome?.newlyPaused).toBe(true);
    expect(outcome?.decision.reason).toBe("hard_bounce_rate");
  });

  // RK9-1226: a DNSBL listing pauses every identity, not only alerts.
  it("a DNSBL listing pauses every sender identity and keeps an existing pause as it is (RK9-1226)", async () => {
    companyId = await seedCompany();
    const listedSeq = await seedSequence("listed@acme-oy.fi");
    await seedSequence("already@acme-oy.fi");
    const prospect = await seedProspect("dnsbl-q1@acme-oy.fi");
    await seedMessage(listedSeq.id, prospect.id, "queued");
    await pauseSender(db, { senderIdentity: "already@acme-oy.fi", reason: "hard_bounce_rate" });
    const listing = { productionIp: "203.0.113.5", listedOn: [{ list: "zen.spamhaus.org", codes: ["127.0.0.2"] }] };

    const outcomes = await pauseAllSendersForDnsblListing(db, listing);
    expect(outcomes.find((o) => o.senderIdentity === "listed@acme-oy.fi")?.newlyPaused).toBe(true);
    expect(outcomes.find((o) => o.senderIdentity === "already@acme-oy.fi")?.newlyPaused).toBe(false);

    const [listedPause] = await db.select().from(outreachSenderPauses).where(eq(outreachSenderPauses.senderIdentity, "listed@acme-oy.fi"));
    expect(listedPause.reason).toBe("dnsbl_listed");
    expect(listedPause.detail).toMatchObject(listing);
    const [alreadyPause] = await db.select().from(outreachSenderPauses).where(eq(outreachSenderPauses.senderIdentity, "already@acme-oy.fi"));
    expect(alreadyPause.reason).toBe("hard_bounce_rate");
    expect(await listSendQueue(db, { unsubscribeBaseUrl: "https://acme-oy.fi" })).toHaveLength(0);

    // The auto-pause tick keeps a DNSBL pause; only a human resumes it, and
    // a listing still in place at the next daily check pauses again.
    expect(outcomeFor(await runOutreachAutoPauseCheck(db), "listed@acme-oy.fi")?.decision.reason).toBe("dnsbl_listed");
    await resumeSender(db, "listed@acme-oy.fi", "user-1");
    expect(outcomeFor(await runOutreachAutoPauseCheck(db), "listed@acme-oy.fi")?.decision.shouldPause).toBe(false);
    const again = await pauseAllSendersForDnsblListing(db, listing);
    expect(again.find((o) => o.senderIdentity === "listed@acme-oy.fi")?.newlyPaused).toBe(true);
  });

  // RK9-1289: a resume must not let a listed IP send until the next daily check.
  it("the tick pauses a resumed identity again while the DNSBL listing stands (RK9-1289)", async () => {
    companyId = await seedCompany();
    const identity = "relisted@acme-oy.fi";
    const seq = await seedSequence(identity);
    const prospect = await seedProspect("relisted-q1@acme-oy.fi");
    await seedMessage(seq.id, prospect.id, "queued");
    const listing = { productionIp: "203.0.113.5", listedOn: [{ list: "zen.spamhaus.org", codes: ["127.0.0.2"] }] };

    // Paused for another reason first: the listing found it already paused.
    await pauseSender(db, { senderIdentity: identity, reason: "hard_bounce_rate" });
    expect((await pauseAllSendersForDnsblListing(db, listing))[0]?.newlyPaused).toBe(false);
    await resumeSender(db, identity, "user-1");

    const outcome = outcomeFor(await runOutreachAutoPauseCheck(db, new Date(), { dnsblListing: listing }), identity);
    expect(outcome?.newlyPaused).toBe(true);
    expect(outcome?.decision.reason).toBe("dnsbl_listed");
    expect(await listSendQueue(db, { unsubscribeBaseUrl: "https://acme-oy.fi" })).toHaveLength(0);

    // Resumed after the IP is delisted: the tick leaves it running.
    await resumeSender(db, identity, "user-1");
    const delisted = outcomeFor(await runOutreachAutoPauseCheck(db, new Date(), { dnsblListing: null }), identity);
    expect(delisted?.decision.shouldPause).toBe(false);
  });

  // RK9-1289 (verifier L3): without the test seam the tick reads the last
  // daily check's in-process state.
  it("the tick reads the daily DNSBL check's listing by default (RK9-1289)", async () => {
    companyId = await seedCompany();
    const identity = "default-path@acme-oy.fi";
    await seedSequence(identity);
    const state = getOutreachDnsblState();
    const saved = { ...state };
    const ok = (list: string, ip: string, listed: boolean) => ({ list, ip, listed, codes: listed ? ["127.0.0.2"] : [], error: null, viaAuthoritative: false });
    Object.assign(state, {
      productionIp: "203.0.113.5",
      selfTests: [ok("zen.spamhaus.org", "127.0.0.2", true)],
      negativeSelfTests: [ok("zen.spamhaus.org", "127.0.0.1", false)],
      results: [ok("zen.spamhaus.org", "203.0.113.5", true)],
    });
    try {
      const outcome = outcomeFor(await runOutreachAutoPauseCheck(db), identity);
      expect(outcome?.newlyPaused).toBe(true);
      expect(outcome?.decision.reason).toBe("dnsbl_listed");
    } finally {
      Object.assign(state, saved);
    }
  });

  // RK9-1289: automatic pauses leave an activity_log row, like the manual route.
  it("automatic pauses write an outreach.sender.paused activity row per company (RK9-1289)", async () => {
    companyId = await seedCompany();
    const firstCompany = companyId;
    await seedSequence("logged@acme-oy.fi");
    companyId = await seedCompany();
    await seedSequence("logged@acme-oy.fi"); // same identity used by a second company
    const listing = { productionIp: "203.0.113.5", listedOn: [{ list: "zen.spamhaus.org", codes: ["127.0.0.2"] }] };

    await pauseAllSendersForDnsblListing(db, listing);
    const dnsblRows = await db.select().from(activityLog).where(eq(activityLog.action, "outreach.sender.paused"));
    expect(dnsblRows.map((r) => r.companyId).sort()).toEqual([firstCompany, companyId].sort());
    expect(dnsblRows[0]).toMatchObject({ actorType: "system", actorId: "outreach-dnsbl-check", entityType: "outreach_sender_pause" });
    expect(dnsblRows[0]?.details).toMatchObject({ senderIdentity: "logged@acme-oy.fi", reason: "dnsbl_listed", automatic: true });

    // An already-paused identity writes nothing new.
    await pauseAllSendersForDnsblListing(db, listing);
    expect(await db.select().from(activityLog)).toHaveLength(2);

    await resumeSender(db, "logged@acme-oy.fi", "user-1");
    await runOutreachAutoPauseCheck(db, new Date(), { dnsblListing: listing });
    const tickRows = await db.select().from(activityLog).where(eq(activityLog.actorId, "outreach-auto-pause"));
    expect(tickRows).toHaveLength(2);
  });

  it("listSendQueue excludes already-queued messages for a paused sender identity", async () => {
    companyId = await seedCompany();
    const pausedSeq = await seedSequence("paused-daemon@acme-oy.fi");
    const activeSeq = await seedSequence("active-daemon@acme-oy.fi");
    const pausedProspect = await seedProspect("pd1@acme-oy.fi");
    const activeProspect = await seedProspect("ad1@acme-oy.fi");
    // The paused identity's message was queued BEFORE the pause tripped —
    // this is exactly the gap the adversarial review found: the promotion
    // gate alone doesn't stop something already sitting in `queued`.
    await seedMessage(pausedSeq.id, pausedProspect.id, "queued");
    await seedMessage(activeSeq.id, activeProspect.id, "queued");

    await pauseSender(db, { senderIdentity: "paused-daemon@acme-oy.fi", reason: "spam_complaint" });

    const items = await listSendQueue(db, { unsubscribeBaseUrl: "https://acme-oy.fi" });
    expect(items).toHaveLength(1);
    expect(items[0].envelopeFrom).toBe("active-daemon@acme-oy.fi");
  });

  it("queued mail advertises only this message's one-click link as the opt-out target (RK9-272)", async () => {
    companyId = await seedCompany();
    const seq = await seedSequence("opt-out@acme-oy.fi");
    const prospect = await seedProspect("oo1@acme-oy.fi");
    const message = await seedMessage(seq.id, prospect.id, "queued");

    const [item] = await listSendQueue(db, { unsubscribeBaseUrl: "https://acme-oy.fi" });
    const [stored] = await db.select().from(outreachMessages).where(eq(outreachMessages.id, message.id));
    expect(stored.unsubscribeToken).toBeTruthy();
    const headerLines = item.raw.split("\r\n\r\n")[0].split("\r\n");
    expect(headerLines).toContain(`List-Unsubscribe: <https://acme-oy.fi/u/${stored.unsubscribeToken}>`);
    expect(headerLines).toContain("List-Unsubscribe-Post: List-Unsubscribe=One-Click");
    expect(item.raw).not.toContain("mailto:");
  });

  // RK9-1399: the attempt is counted only when the daemon's report arrives.
  it("a handed-out message is not in the next poll, and the handout is not a delivery error", async () => {
    companyId = await seedCompany();
    const seq = await seedSequence("lease@acme-oy.fi");
    const prospect = await seedProspect("lease1@acme-oy.fi");
    const { id } = await seedMessage(seq.id, prospect.id, "queued");
    const poll = () => listSendQueue(db, { limit: 5, unsubscribeBaseUrl: "https://acme-oy.fi" });
    const stored = async () => (await db.select().from(outreachMessages).where(eq(outreachMessages.id, id)))[0];

    // Polls at the same time: one gets the message, with the stored Message-ID.
    const items = (await Promise.all([poll(), poll(), poll()])).flat();
    expect(items.map((item) => item.id)).toEqual([id]);
    const first = await stored();
    expect(items[0].raw).toContain(`Message-ID: ${first.messageId}`);
    expect(first).toMatchObject({ status: "queued", attempts: 0 });
    const minutes = (first.nextRetryAt!.getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(20); // 5 min per item of the batch
    expect(minutes).toBeLessThanOrEqual(25);
    expect(await poll()).toEqual([]);

    // The lease ends without a report: the same mail again. `updatedAt` stays,
    // because the auto-pause reads it as the time of the last failed attempt.
    await db.update(outreachMessages).set({ nextRetryAt: new Date(Date.now() - 1000) }).where(eq(outreachMessages.id, id));
    expect(await poll()).toHaveLength(1);
    expect((await stored()).updatedAt).toEqual(first.updatedAt);
    expect((await stored()).messageId).toBe(first.messageId);

    // A report overrides the lease.
    expect((await markMessageFailed(db, id, 421, "try later")).ok).toBe(true);
    const retry = await stored();
    expect(retry.attempts).toBe(1);
    expect((retry.nextRetryAt!.getTime() - Date.now()) / 60_000).toBeLessThanOrEqual(5);
  });

  it("a paused identity with many queued messages does not starve another identity's newer message out of a small LIMIT", async () => {
    companyId = await seedCompany();
    const pausedSeq = await seedSequence("bulk-paused@acme-oy.fi");
    const activeSeq = await seedSequence("bulk-active@acme-oy.fi");
    const pausedProspect = await seedProspect("bp1@acme-oy.fi");
    const activeProspect = await seedProspect("ba1@acme-oy.fi");

    // Queue 5 messages for the paused identity, all older than the active one's single message.
    for (let i = 0; i < 5; i += 1) {
      await seedMessage(pausedSeq.id, pausedProspect.id, "queued");
    }
    await seedMessage(activeSeq.id, activeProspect.id, "queued");
    await pauseSender(db, { senderIdentity: "bulk-paused@acme-oy.fi", reason: "hard_bounce_rate" });

    // A limit smaller than the paused backlog: if the pause were filtered
    // post-query (after LIMIT) instead of in the WHERE, this would return 0
    // items even though the active identity has one ready to send.
    const items = await listSendQueue(db, { limit: 3, unsubscribeBaseUrl: "https://acme-oy.fi" });
    expect(items).toHaveLength(1);
    expect(items[0].envelopeFrom).toBe("bulk-active@acme-oy.fi");
  });
});
