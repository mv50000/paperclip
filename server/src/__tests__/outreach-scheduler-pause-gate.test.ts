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
import { queueDueMessages, listSendQueue } from "../services/outreach/scheduler.js";
import { pauseSender, resumeSender } from "../services/outreach/sender-pauses.js";
import { runOutreachAutoPauseCheck } from "../services/outreach/auto-pause.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres outreach auto-pause gate tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

// Tuesday 10:00 Europe/Helsinki, matches outreach-scheduler-logic.test.ts's fixture — inside the default send window.
const NOW = new Date(Date.UTC(2026, 0, 13, 8, 0, 0));
const SEND_WINDOW = { tz: "Europe/Helsinki", days: [1, 2, 3, 4, 5], startHour: 8, endHour: 16 };

describeEmbeddedPostgres("outreach auto-pause gate (real DB)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId!: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-outreach-pause-gate-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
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

  // RK9-1116: 10 sent + 1 hard bounce, all inside the rolling window.
  async function seedSentWithOneBounce(sequenceId: string, tag: string, at: Date) {
    for (let i = 0; i < 10; i++) {
      const prospect = await seedProspect(`${tag}-${i}@acme-oy.fi`);
      const [m] = await db
        .insert(outreachMessages)
        .values({ companyId, prospectId: prospect.id, sequenceId, subject: "hi", bodyText: "hi", status: "sent", sentAt: at })
        .returning();
      if (i === 0) {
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
    await seedSentWithOneBounce(seq.id, "ack", bouncedAt);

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
    await seedSentWithOneBounce(seq.id, identity.split("@")[0], new Date(Date.now() - 60 * 60 * 1000));
    expect(outcomeFor(await runOutreachAutoPauseCheck(db), identity)?.newlyPaused).toBe(true);
    return seq;
  }

  it("one synchronous 5xx after the resume pauses again: the sent count keeps the full window (RK9-1116)", async () => {
    companyId = await seedCompany();
    const identity = "again@acme-oy.fi";
    const seq = await pausedThenResumed(identity);
    await resumeSender(db, identity, "user-1");

    // A 5xx never becomes a `sent` row; with a denominator restarted at the
    // resume this bounce would be invisible until 10 more deliveries.
    await addEvent(seq.id, "dead-after", "bounce_hard", new Date(Date.now() + 60 * 1000), "failed");
    const outcome = outcomeFor(await runOutreachAutoPauseCheck(db, new Date(Date.now() + 2 * 60 * 1000)), identity);
    expect(outcome?.newlyPaused).toBe(true);
    expect(outcome?.decision.detail).toMatchObject({ sentCount: 10, hardBounceCount: 1 });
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
    await addEvent(seq.id, "late-arrival", "bounce_hard", new Date(), "sent");
    await resumeSender(db, identity, "user-1");

    const outcome = outcomeFor(await runOutreachAutoPauseCheck(db, new Date(Date.now() + 60 * 1000)), identity);
    expect(outcome?.newlyPaused).toBe(true);
    expect(outcome?.decision.detail).toMatchObject({ hardBounceCount: 1 });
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
    await seedSentWithOneBounce(seq.id, "cut", new Date(Date.now() - 60 * 60 * 1000));
    await resumeSender(db, identity, "user-1");

    const outcome = outcomeFor(await runOutreachAutoPauseCheck(db), identity);
    expect(outcome?.newlyPaused).toBe(true);
    expect(outcome?.decision.reason).toBe("hard_bounce_rate");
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
