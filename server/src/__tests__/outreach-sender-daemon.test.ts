// RK9-1411: a mail that the SMTP server accepted must not go out twice when its
// report does not get through. Nothing here talks to a mail server.
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  companies,
  createDb,
  outreachEvents,
  outreachMessages,
  outreachProspects,
  outreachSequences,
} from "@paperclipai/db";
import { reportOutreachSendResultSchema } from "@paperclipai/shared";
import { errorHandler } from "../middleware/index.js";
import { outreachSenderRoutes } from "../routes/outreach-sender.js";
import {
  MAX_REFUSED_REPORTS,
  MAX_REPORT_RESPONSE_CHARS,
  UNEXPECTED_SMTP_CODE,
  runOutreachSender,
  toSendReport,
} from "../services/outreach/sender-daemon.js";
import { handoutLeaseMs } from "../services/outreach/scheduler-logic.js";
import type { SmtpResult } from "../services/outreach/smtp-client.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const OK: SmtpResult = { ok: true, code: 250, response: "250 OK" };
const failed = (code: number, response: string): SmtpResult => ({ ok: false, code, response });

beforeEach(() => {
  for (const method of ["log", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation(() => {});
});

describe("toSendReport", () => {
  it.each([
    ["a long response", failed(550, "x".repeat(5000)), 550],
    ["an emoji at the cut", failed(550, `${"x".repeat(MAX_REPORT_RESPONSE_CHARS - 1)}😀`), 550],
    ["an empty response", failed(450, " \r\n"), 450],
    ["a control character", failed(450, "450 a\u0000b"), 450],
    ["a 3xx code", failed(354, "354 go ahead"), UNEXPECTED_SMTP_CODE],
    ["a 2xx code in the wrong step", failed(252, "252 maybe"), UNEXPECTED_SMTP_CODE],
    ["a code above 599", failed(999, "999 ?"), UNEXPECTED_SMTP_CODE],
    ["no code", failed(Number.NaN, "?"), UNEXPECTED_SMTP_CODE],
  ])("makes %s valid for the report route", (_name, result, smtpCode) => {
    const report = toSendReport(result);
    expect(reportOutreachSendResultSchema.parse(report)).toEqual(report);
    expect(report).toMatchObject({ outcome: "failed", smtpCode });
    expect(JSON.stringify(report)).not.toMatch(/\\u(0000|d[89ab])/i);
  });

  it("keeps the original code in the text, and a normal failure as it is", () => {
    expect(toSendReport(failed(354, "354 go ahead"))).toMatchObject({ response: "(SMTP code 354) 354 go ahead" });
    expect(toSendReport(failed(550, "550 no such user"))).toEqual({
      outcome: "failed",
      smtpCode: 550,
      response: "550 no such user",
    });
    expect(toSendReport(OK)).toEqual({ outcome: "sent" });
  });
});

describe("runOutreachSender", () => {
  /**
   * `polls`: the ids in each answer of the queue; the daemon stops after the last one, or after 12 poll intervals.
   * `reports`: the status of each report answer, "down" for a network error; 200 after the last one.
   */
  async function run(polls: string[][], reports: Array<number | "down">, smtp: SmtpResult[] = []) {
    const stop = new AbortController();
    const posted: Array<{ id: string; body: unknown }> = [];
    const sleeps: number[] = [];
    const sendMail = vi.fn(async () => smtp.shift() ?? OK);
    const fetchStub = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/send-queue")) {
        const ids = polls.shift() ?? [];
        if (polls.length === 0 && ids.length === 0) stop.abort();
        return Response.json({ items: ids.map((id) => ({ id, envelopeFrom: "a@x.fi", envelopeTo: "b@y.fi", raw: id })) });
      }
      posted.push({ id: path.split("/").at(-2)!, body: JSON.parse(String(init?.body)) });
      const answer = reports.shift() ?? 200;
      if (answer === "down") throw new TypeError("fetch failed");
      return new Response("{}", { status: answer });
    });
    await runOutreachSender({
      apiUrl: "http://api.test",
      apiKey: "k",
      smtpHost: "127.0.0.1",
      smtpPort: 25,
      pollMs: 7,
      batchSize: 5,
      signal: stop.signal,
      fetch: fetchStub as unknown as typeof fetch,
      sendMail,
      sleep: async (ms) => {
        sleeps.push(ms);
        if (sleeps.filter((s) => s === 7).length === 12) stop.abort();
      },
    });
    return { posted, sleeps, sends: sendMail.mock.calls.length, pollsLeft: polls.length };
  }
  const sent = (id: string) => ({ id, body: { outcome: "sent" } });

  it.each<[string, Array<number | "down">]>([
    ["a 5xx answer", [500, 503]],
    ["a network error", ["down", "down"]],
  ])("repeats the report after %s and sends the mail once", async (_name, reports) => {
    const { posted, sends } = await run([["m1"], []], reports);
    expect(posted).toEqual([sent("m1"), sent("m1"), sent("m1")]);
    expect(sends).toBe(1);
  });

  it("reports before the next poll when every try failed, and never sends the mail again", async () => {
    // 4 tries at once, then one before each poll. The server hands the message out again meanwhile.
    const { posted, sends } = await run([["m1"], ["m1"], ["m1"], []], [500, 500, 500, 500, 500, 500, 500, 500]);
    expect(sends).toBe(1);
    expect(posted.length).toBeGreaterThan(8);
    expect(new Set(posted.map((p) => JSON.stringify(p)))).toEqual(new Set([JSON.stringify(sent("m1"))]));
  });

  it("does not repeat a refused report at once, and does not send the mail again", async () => {
    const { posted, sends } = await run([["m1"], ["m1"], []], [400, 400]);
    expect(sends).toBe(1);
    expect(posted).toEqual([sent("m1"), sent("m1"), sent("m1")]);
  });

  it("does not send an accepted mail again even after the server took the report", async () => {
    const { posted, sends } = await run([["m1"], ["m1"], []], []);
    expect(sends).toBe(1);
    expect(posted).toEqual([sent("m1"), sent("m1")]);
  });

  it("repeats an undelivered failure, and sends again only after the server knows it", async () => {
    const busy = failed(450, "450 busy");
    const report = { id: "m1", body: { outcome: "failed", smtpCode: 450, response: "450 busy" } };
    const { posted, sends } = await run([["m1"], ["m1"], ["m1"], []], [400, 400, 200], [busy, OK]);
    expect(posted).toEqual([report, report, report, sent("m1")]);
    expect(sends).toBe(2);
  });

  it.each([404, 409])("settles a report on %i", async (status) => {
    const { posted } = await run([["m1"], [], []], [status]);
    expect(posted).toEqual([sent("m1")]);
  });

  const newMails = () => Array.from({ length: 12 }, (_, i) => [`m${i}a`, `m${i}b`]);

  it.each<[string, number | "down", number, number]>([
    ["503", 503, 1, 1],
    ["a network error", "down", 1, 1],
    ["400", 400, MAX_REFUSED_REPORTS, 2],
  ])("stops sending new mails when every report gets %s", async (_name, answer, expectedSends, expectedPolls) => {
    const { sends, pollsLeft } = await run(newMails(), Array(200).fill(answer));
    expect(sends).toBe(expectedSends);
    expect(pollsLeft).toBe(12 - expectedPolls);
  });

  it("continues by itself when the server takes reports again", async () => {
    const { sends, posted } = await run([["m1"], ["m2"], []], Array(6).fill(503));
    expect(sends).toBe(2);
    expect(posted.at(-1)).toEqual(sent("m2"));
  });

  it("does not send the rest of a batch after its lease has ended", async () => {
    let now = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const { sends } = await run([["m1", "m2", "m3"], []], [], [
        // The first send lasts until the lease of the batch (5 items) is over.
        new Proxy(OK, { get: (target, key) => ((now = handoutLeaseMs(5)), Reflect.get(target, key)) }),
      ]);
      expect(sends).toBe(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("sends nothing more from the batch while the server takes no reports", async () => {
    const { posted, sends } = await run([["m1", "m2"], ["m3"], []], [503, 503, 503, 503]);
    expect(sends).toBe(2);
    expect(posted).toEqual([...Array(5).fill(sent("m1")), sent("m3")]);
  });

  it("does the same when the report of an earlier mail in the batch fails", async () => {
    const { posted, sends } = await run([["m1"], ["m1", "m2"], ["m3"], []], [200, 503]);
    expect(sends).toBe(2);
    expect(posted).toEqual([sent("m1"), sent("m1"), sent("m1"), sent("m3")]);
  });

  it("continues with the batch after one refused report", async () => {
    const { posted, sends } = await run([["m1", "m2"], []], [400]);
    expect(sends).toBe(2);
    expect(posted).toEqual([sent("m1"), sent("m2"), sent("m1")]);
  });

  it("waits for the poll interval when it sent nothing, so a repeated handout is no busy loop", async () => {
    const { sleeps } = await run([["m1"], ["m1"], []], []);
    expect(sleeps).toEqual([7, 7]);
  });

  it("names the undelivered reports when it stops", async () => {
    await run([["m1"], []], Array(100).fill(500));
    const log = vi.mocked(console.error).mock.calls.flat().join("\n");
    expect(log).toContain("stopping with undelivered reports, trying once more: m1 (sent)");
    expect(log).toContain("stopped with undelivered reports, a restart can send these again: m1 (sent)");
  });

  it("stops at once in the middle of a pause", async () => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 50);
    await runOutreachSender({
      apiUrl: "http://api.test",
      apiKey: "k",
      smtpHost: "127.0.0.1",
      smtpPort: 25,
      pollMs: 600_000,
      batchSize: 5,
      signal: stop.signal,
      fetch: (async () => Response.json({ items: [] })) as unknown as typeof fetch,
    });
    expect(stop.signal.aborted).toBe(true);
  });
});

describe("the daemon against the real routes", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let server: Server;
  let apiUrl = "";
  /** Answers of a broken server, before the request reaches the route. */
  let brokenReports = 0;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-outreach-sender-daemon-");
    db = createDb(tempDb.connectionString);
    const app = express();
    app.use(express.json());
    app.post("/api/outreach/messages/:id/report", (_req, res, next) => {
      if (brokenReports === 0) return next();
      brokenReports -= 1;
      res.status(500).end();
    });
    app.use("/api", outreachSenderRoutes(db, { apiKey: "k", unsubscribeBaseUrl: "https://paperclip.example" }));
    app.use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 120_000);

  afterAll(async () => {
    await new Promise((resolve) => server?.close(resolve));
    await db?.$client?.end?.({ timeout: 0 });
    await tempDb?.cleanup();
  });

  async function queueMessage() {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "RK9", issuePrefix: companyId.slice(0, 6).toUpperCase() });
    const [sequence] = await db
      .insert(outreachSequences)
      .values({ companyId, name: "s", senderIdentity: "rk9@outreach.example", active: true })
      .returning();
    const [prospect] = await db
      .insert(outreachProspects)
      .values({ companyId, orgName: "P", email: `${companyId}@p.example`, source: "manual", status: "in_sequence" })
      .returning();
    const [message] = await db
      .insert(outreachMessages)
      .values({
        companyId,
        prospectId: prospect.id,
        sequenceId: sequence.id,
        subject: "s",
        bodyText: "b",
        status: "queued",
        queuedAt: new Date(),
      })
      .returning();
    return message.id;
  }

  /** Runs until the daemon has nothing left to send; each idle poll also ends every handout lease. */
  async function runDaemon(result: SmtpResult) {
    const stop = new AbortController();
    const sendMail = vi.fn(async () => result);
    let idle = 0;
    await runOutreachSender({
      apiUrl,
      apiKey: "k",
      smtpHost: "127.0.0.1",
      smtpPort: 25,
      pollMs: 7,
      batchSize: 5,
      signal: stop.signal,
      sendMail,
      sleep: async (ms) => {
        if (ms !== 7) return;
        await db.update(outreachMessages).set({ nextRetryAt: null });
        idle += 1;
        if (idle === 5) stop.abort();
      },
    });
    return sendMail.mock.calls.length;
  }

  const stored = async (id: string) =>
    (await db.select().from(outreachMessages).where(eq(outreachMessages.id, id)))[0];

  it("stores a hard failure whose response is too long and ends in half an emoji", async () => {
    const id = await queueMessage();
    expect(await runDaemon(failed(550, `\u0000${"x".repeat(MAX_REPORT_RESPONSE_CHARS - 1)}😀 tail`))).toBe(1);
    expect(await stored(id)).toMatchObject({ status: "failed" });
    const events = await db.select().from(outreachEvents).where(eq(outreachEvents.messageId, id));
    expect(events).toMatchObject([{ type: "bounce_hard" }]);
  });

  it("stores a code outside 400-599 as a failure to retry, without a bounce", async () => {
    const id = await queueMessage();
    expect(await runDaemon(failed(354, "354 go ahead"))).toBe(3);
    expect(await stored(id)).toMatchObject({ status: "failed", attempts: 3 });
    expect(await db.select().from(outreachEvents).where(eq(outreachEvents.messageId, id))).toEqual([]);
  });

  it("sends once when the reports fail for longer than the handout lease", async () => {
    const id = await queueMessage();
    brokenReports = 6;
    expect(await runDaemon(OK)).toBe(1);
    expect(brokenReports).toBe(0);
    expect(await stored(id)).toMatchObject({ status: "sent" });
  });
});
