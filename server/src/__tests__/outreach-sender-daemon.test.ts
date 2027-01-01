// RK9-1411: a mail that the SMTP server accepted must not go out twice when its
// report does not get through. Nothing here talks to a mail server.
import { randomUUID } from "node:crypto";
import { eq, like } from "drizzle-orm";
import express from "express";
import type { Server } from "node:http";
import fs, {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  companies,
  createDb,
  issues,
  outreachEvents,
  outreachMessages,
  outreachProspects,
  outreachSequences,
  outreachSuppressions,
} from "@paperclipai/db";
import { reportOutreachSendResultSchema } from "@paperclipai/shared";
import { errorHandler } from "../middleware/index.js";
import { outreachSenderRoutes } from "../routes/outreach-sender.js";
import {
  MAX_REFUSED_REPORTS,
  MAX_REPORT_RESPONSE_CHARS,
  MAX_SERVER_FAILURES,
  NO_SERVICE_PAUSE_MS,
  SERVER_FAILURE_PAUSE_MS,
  UNCONFIRMED_PAUSE_MS,
  UNEXPECTED_SMTP_CODE,
  runOutreachSender,
  toSendReport,
} from "../services/outreach/sender-daemon.js";
import { computeApprovedContentHash } from "../services/outreach/approved-content.js";
import { handoutLeaseMs } from "../services/outreach/scheduler-logic.js";
import { JournalReplacedError, openSendJournal, type SendJournal } from "../services/outreach/send-journal.js";
import type { SmtpResult, SmtpSendOptions } from "../services/outreach/smtp-client.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const OK: SmtpResult = { ok: true, code: 250, response: "250 OK" };
/** A refusal of the recipient. */
const failed = (code: number, response: string): SmtpResult => ({ ok: false, code, response, recipientRefused: true });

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

  // RK9-1439
  it("is no bounce when the 5xx is not about the recipient", () => {
    const report = toSendReport({ ok: false, code: 554, response: "554 no service" }, 1, "matti@y.fi");
    expect(report).toEqual({ outcome: "failed", smtpCode: UNEXPECTED_SMTP_CODE, response: "(SMTP code 554) 554 no service", attempt: 1 });
    expect(toSendReport({ ok: false, code: 450, response: "450 busy" })).toMatchObject({ smtpCode: 450, response: "450 busy" });
  });

  it("keeps the original code in the text, and a normal failure as it is", () => {
    expect(toSendReport(failed(354, "354 go ahead"))).toMatchObject({ response: "(SMTP code 354) 354 go ahead" });
    expect(toSendReport(failed(550, "550 no such user"))).toEqual({
      outcome: "failed",
      smtpCode: 550,
      response: "550 no such user",
    });
  });

  // RK9-1439
  it("names the recipient of a 5xx, and only of that", () => {
    const report = toSendReport(failed(550, "550 no"), 1, "matti@y.fi");
    expect(report).toMatchObject({ attempt: 1, envelopeTo: "matti@y.fi" });
    expect(reportOutreachSendResultSchema.parse(report)).toEqual(report);
    for (const result of [OK, failed(450, "450 busy"), failed(999, "999 ?")]) {
      expect(toSendReport(result, 1, "matti@y.fi")).not.toHaveProperty("envelopeTo");
    }
  });

  it("tells when the mail left, and whether the mail server confirmed it", () => {
    expect(toSendReport(OK)).toEqual({ outcome: "sent", sentAt: expect.any(String) });
    const report = toSendReport({ ...failed(421, "smtp response timeout"), unconfirmed: true }, 2);
    expect(report).toEqual({ outcome: "sent", confirmed: false, sentAt: expect.any(String) });
    expect(reportOutreachSendResultSchema.parse(report)).toMatchObject({ outcome: "sent", confirmed: false });
  });

  // The schema of the server before RK9-1434. zod drops the fields that it does not know.
  it("is valid for an older server, which then never sends an unconfirmed mail again", () => {
    const older = z.discriminatedUnion("outcome", [
      z.object({ outcome: z.literal("sent"), sentAt: z.coerce.date().optional() }),
      z.object({
        outcome: z.literal("failed"),
        smtpCode: z.number().int().min(400).max(599),
        response: z.string().trim().min(1).max(2000),
      }),
    ]);
    expect(older.parse(toSendReport(failed(450, "450 busy"), 1))).toMatchObject({ outcome: "failed", smtpCode: 450 });
    expect(older.parse(toSendReport(failed(550, "550 no"), 1, "matti@y.fi"))).toMatchObject({ outcome: "failed", smtpCode: 550 });
    expect(older.parse(toSendReport({ ...failed(421, "timeout"), unconfirmed: true }))).toMatchObject({ outcome: "sent" });
  });
});

describe("runOutreachSender", () => {
  /**
   * `polls`: the ids in each answer of the queue; the daemon stops after the last one, or after 12 poll intervals.
   * `reports`: the status of each report answer, "down" for a network error; 200 after the last one.
   * `clearance`: the server's answer before each send. Without it the server is older than RK9-1437.
   * `onPoll`: runs when the daemon asks for the queue, with the number of the poll from 1.
   * `onDial`: runs during the SMTP dialog, before the mail is handed over. `onSent`: right after that.
   */
  async function run(
    polls: string[][],
    reports: Array<number | "down">,
    smtp: SmtpResult[] = [],
    {
      journal,
      attempt,
      clearance,
      onPoll,
      onDial,
      onSent,
      onSleep,
      envelopeTo = () => "matti@y.fi",
    }: {
      journal?: SendJournal;
      attempt?: number;
      clearance?: (id: string) => Response | Promise<Response>;
      onPoll?: (poll: number) => void;
      onDial?: (id: string) => void;
      onSent?: (id: string) => void;
      onSleep?: () => void;
      envelopeTo?: (id: string) => string;
    } = {},
  ) {
    const stop = new AbortController();
    /** What happened, in order. */
    const steps: string[] = [];
    const posted: Array<{ id: string; body: unknown }> = [];
    const sleeps: number[] = [];
    let sends = 0;
    let pollCount = 0;
    const sendMail = async (mail: SmtpSendOptions) => {
      onDial?.(mail.data);
      await mail.beforeHandover?.();
      sends += 1;
      steps.push(`send ${mail.data}`);
      onSent?.(mail.data);
      return smtp.shift() ?? OK;
    };
    const fetchStub = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/send-queue")) {
        onPoll?.((pollCount += 1));
        const ids = polls.shift() ?? [];
        if (polls.length === 0 && ids.length === 0) stop.abort();
        return Response.json({
          items: ids.map((id) => ({ id, attempt, envelopeFrom: "a@x.fi", envelopeTo: envelopeTo(id), raw: id })),
          ...(clearance ? { clearance: true } : {}),
        });
      }
      if (path.endsWith("/clearance")) {
        const id = path.split("/").at(-2)!;
        steps.push(`clear ${id}`);
        expect(JSON.parse(String(init?.body))).toEqual({ envelopeTo: envelopeTo(id) });
        return clearance!(id);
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
      journal,
      fetch: fetchStub as unknown as typeof fetch,
      sendMail,
      sleep: async (ms) => {
        sleeps.push(ms);
        onSleep?.();
        if (ms !== 7) steps.push("pause");
        if (sleeps.filter((s) => s === 7).length === 12) stop.abort();
      },
    });
    return { posted, steps, sleeps, sends, pollsLeft: polls.length };
  }
  const sent = (id: string) => ({ id, body: { outcome: "sent", sentAt: expect.any(String) } });
  const unconfirmed = (id: string) => ({ id, body: { outcome: "sent", confirmed: false, sentAt: expect.any(String) } });
  const LOST_REPLY: SmtpResult = { ...failed(421, "smtp response timeout"), localError: "smtp response timeout", unconfirmed: true };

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
    expect(posted).toEqual(posted.map(() => sent("m1")));
    // Every try names the time of the delivery, not of the report.
    expect(new Set(posted.map((p) => JSON.stringify(p))).size).toBe(1);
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

  // RK9-1437
  describe("the clearance right before each mail", () => {
    const yes = () => Response.json({ send: true });
    const no = () => Response.json({ send: false, reason: "not_contactable" });

    it("is asked after the pause, and not for the whole batch at once", async () => {
      const { steps } = await run([["m1", "m2"], []], [], [], { clearance: yes });
      expect(steps).toEqual(["clear m1", "send m1", "pause", "clear m2", "send m2"]);
    });

    it("stops a mail whose recipient refused after the fetch, and lets the others go", async () => {
      const { steps, posted } = await run([["m1", "m2", "m3"], []], [], [], {
        clearance: (id) => (id === "m2" ? no() : yes()),
      });
      expect(steps.filter((s) => s.startsWith("send"))).toEqual(["send m1", "send m3"]);
      // Nothing to report: the mail never left.
      expect(posted).toEqual([sent("m1"), sent("m3")]);
    });

    it.each<[string, () => Response | Promise<Response>]>([
      ["a 500", () => new Response("{}", { status: 500 })],
      ["a 404, as after a rollback of the server", () => new Response("{}", { status: 404 })],
      ["a network error", () => Promise.reject(new TypeError("fetch failed"))],
      ["an answer that is not JSON", () => new Response("<html>")],
      ["an empty answer", () => Response.json({})],
      ["null", () => Response.json(null)],
    ])("sends nothing after %s, and does not keep the rest of the batch waiting", async (_name, answer) => {
      const { steps, sleeps } = await run([["m1", "m2"], []], [], [], {
        clearance: (id) => (id === "m1" ? answer() : yes()),
      });
      expect(steps.filter((s) => s.startsWith("send"))).toEqual(["send m2"]);
      // Only after the last poll, which was empty.
      expect(sleeps).toEqual([7]);
    });

    it("waits for the poll interval when it stopped every mail", async () => {
      const { sleeps, sends } = await run([["m1", "m2"], ["m1"], []], [], [], { clearance: no });
      expect(sends).toBe(0);
      expect(sleeps).toEqual([7, 7, 7]);
    });

    it("does not send when the lease ended while the server answered", async () => {
      let now = 0;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      try {
        const { sends } = await run([["m1"], []], [], [], {
          clearance: () => {
            now = handoutLeaseMs(5);
            return yes();
          },
        });
        expect(sends).toBe(0);
      } finally {
        clock.mockRestore();
      }
    });

    // RK9-1439: a slow dialog left more than a minute between the clearance and the mail.
    it("sees a refusal that comes during the SMTP dialog", async () => {
      let refused = false;
      const { sends, posted } = await run([["m1"], []], [], [], {
        onDial: () => {
          refused = true;
        },
        clearance: () => (refused ? no() : yes()),
      });
      expect(sends).toBe(0);
      expect(posted).toEqual([]);
    });

    it("sends no second mail to a refused address while the server does not know of the refusal", async () => {
      const envelopeTo = (id: string) => (id === "m3" ? "other@y.fi" : id === "m2" ? " Matti@Y.fi" : "matti@y.fi");
      // The server refuses the report of m1 once, and then takes it and stops the address itself.
      let suppressed = false;
      const { steps, posted } = await run([["m1", "m2", "m3"], ["m2"], []], [400, 200, 200], [failed(550, "550 no such user")], {
        envelopeTo,
        onPoll: (poll) => {
          suppressed = poll > 1;
        },
        clearance: (id) => (suppressed && id === "m2" ? no() : yes()),
      });
      expect(steps.filter((step) => step !== "pause")).toEqual(["clear m1", "send m1", "clear m3", "send m3", "clear m2"]);
      expect(posted.filter(({ id }) => id === "m1")).toHaveLength(2);
      const log = (["log", "warn", "error"] as const).flatMap((m) => vi.mocked(console[m]).mock.calls.flat()).join("\n");
      expect(log).toContain("did not send m2, its recipient was refused");
      expect(log).not.toMatch(/matti|@/i);
    });

    it("is not asked from an older server, and the log says so once", async () => {
      const { sends, steps } = await run([["m1"], ["m2"], []], []);
      expect(sends).toBe(2);
      expect(steps).toEqual(["send m1", "send m2"]);
      expect(vi.mocked(console.warn).mock.calls.flat().filter((line) => String(line).includes("the server is older"))).toHaveLength(1);
    });

    it("does not put the address in the log", async () => {
      await run([["m1", "m2"], []], [], [], { clearance: (id) => (id === "m1" ? no() : new Response("matti@y.fi", { status: 500 })) });
      const log = (["log", "warn", "error"] as const).flatMap((m) => vi.mocked(console[m]).mock.calls.flat()).join("\n");
      expect(log).toContain("did not send m1, the server stopped it (not_contactable)");
      expect(log).toContain("did not send m2, because the clearance failed: 500");
      expect(log).not.toMatch(/matti|@/);
    });
  });

  it("does not send a mail again after a final refusal, and repeats the refusal", async () => {
    const { posted, sends } = await run([["m1"], ["m1"], []], [], [failed(550, "550 no such user")]);
    expect(sends).toBe(1);
    const report = {
      id: "m1",
      body: { outcome: "failed", smtpCode: 550, response: "550 no such user", envelopeTo: "matti@y.fi" },
    };
    expect(posted).toEqual([report, report]);
  });

  it("names the undelivered reports when it stops", async () => {
    await run([["m1"], []], Array(100).fill(500));
    const log = vi.mocked(console.error).mock.calls.flat().join("\n");
    expect(log).toContain("stopping with undelivered reports, trying once more: m1 (sent)");
    expect(log).toContain("stopped with undelivered reports, a restart can send these again: m1 (sent)");
  });

  it("names the try of the queue in a failure", async () => {
    const { posted } = await run([["m1"], []], [], [failed(450, "450 busy")], { attempt: 2 });
    expect(posted).toEqual([{ id: "m1", body: { outcome: "failed", smtpCode: 450, response: "450 busy", attempt: 2 } }]);
  });

  it("never sends a mail again when the final reply was lost, and pauses before the next one", async () => {
    let now = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const pollTimes: number[] = [];
      const { posted, sends } = await run([["m1", "m2"], ["m1"], []], [500, 500, 500, 500, 500], [LOST_REPLY], {
        onPoll: () => pollTimes.push(now),
        onSleep: () => {
          now += UNCONFIRMED_PAUSE_MS / 6;
        },
      });
      expect(sends).toBe(1);
      expect(pollTimes[1] - pollTimes[0]).toBeGreaterThanOrEqual(UNCONFIRMED_PAUSE_MS);
      // The report goes on during the pause, and the queue hands m1 out once more after it.
      expect(posted).toEqual(Array(7).fill(unconfirmed("m1")));
    } finally {
      clock.mockRestore();
    }
  });

  // RK9-1440
  describe("a mail server that takes nothing", () => {
    const DENIED: SmtpResult = { ok: false, code: 554, response: "554 5.7.1 <matti@y.fi>: Relay access denied" };
    const NO_SERVICE: SmtpResult = { ok: false, code: 421, response: "connect ECONNREFUSED", localError: "connect ECONNREFUSED", noService: true };
    let now = 0;
    beforeEach(() => {
      now = 0;
      vi.spyOn(Date, "now").mockImplementation(() => now);
    });
    afterEach(() => {
      vi.mocked(Date.now).mockRestore();
    });
    /** Runs with a clock that moves `tickMs` at each sleep. Gives also the time of each poll. */
    async function timed(polls: string[][], smtp: SmtpResult[], tickMs: number) {
      const pollTimes: number[] = [];
      const onSleep = () => void (now += tickMs);
      const result = await run(polls, [], smtp, { onPoll: () => pollTimes.push(now), onSleep });
      return { ...result, pollTimes, sent: result.steps.filter((step) => step.startsWith("send")) };
    }

    it("stops after some different mails, tries one after the pause and stops again", async () => {
      const ids = ["m1", "m2", "m3", "m4", "m5"];
      const { sent: sends, posted, pollTimes } = await timed([ids, ids.slice(3), ids.slice(4), []], Array(4).fill(DENIED), SERVER_FAILURE_PAUSE_MS / 3);
      expect(MAX_SERVER_FAILURES).toBe(3);
      // m4 is the try after the pause. Then the server works, and m5 leaves.
      expect(sends).toEqual(["send m1", "send m2", "send m3", "send m4", "send m5"]);
      expect(posted).toHaveLength(5);
      expect(pollTimes[1] - pollTimes[0]).toBeGreaterThanOrEqual(SERVER_FAILURE_PAUSE_MS);
      expect(pollTimes[2] - pollTimes[1]).toBeGreaterThanOrEqual(SERVER_FAILURE_PAUSE_MS);
    });

    it.each<[string, string[][], SmtpResult[]]>([
      ["one mail fails each time", [["m1"], ["m1"], ["m1"], ["m1"], []], Array(4).fill(DENIED)],
      ["a mail leaves in between", [["m1", "m2", "m3", "m4", "m5"], []], [DENIED, DENIED, OK, DENIED, DENIED]],
      ["the recipients are refused", [["m1", "m2", "m3", "m4"], []], Array(4).fill(failed(550, "550 5.1.1 unknown"))],
    ])("does not pause when %s", async (_name, polls, smtp) => {
      const envelopeTo = (id: string) => `${id}@y.fi`;
      const mails = polls.flat().length;
      expect((await run(polls, [], smtp, { envelopeTo })).sends).toBe(mails);
      expect(vi.mocked(console.error).mock.calls.flat().join("\n")).not.toContain("pausing");
    });

    it("uses up no try while the server does not answer, and continues soon after it does", async () => {
      const { posted, pollTimes, sent: sends } = await timed([["m1", "m2"], ["m1"], []], [NO_SERVICE], NO_SERVICE_PAUSE_MS / 2);
      expect(sends).toEqual(["send m1", "send m1"]);
      expect(posted).toEqual([sent("m1")]);
      expect(pollTimes[1] - pollTimes[0]).toBe(NO_SERVICE_PAUSE_MS);
      expect(vi.mocked(console.error).mock.calls.flat().join("\n")).toContain("the mail server does not answer (421 connect ECONNREFUSED)");
    });
  });

  it("logs no address and no text of the mail server", async () => {
    const refusal = failed(550, "550 5.1.1 <matti@y.fi>: user matti unknown");
    const envelopeTo = (id: string) => (id === "m1" ? "matti@y.fi" : "maija@y.fi");
    await run([["m1", "m2", "m3"], []], [500, 400], [refusal, LOST_REPLY], { envelopeTo });
    await run([["m4"], []], [], []);
    const log = (["log", "warn", "error"] as const).flatMap((m) => vi.mocked(console[m]).mock.calls.flat()).join("\n");
    expect(log).not.toContain("maija");
    expect(log).toContain("send failed m1 to y.fi (550 5.1.1)");
    expect(log).toContain("nobody knows whether m2 to y.fi left (421 smtp response timeout)");
    expect(log).toContain("sent m4 to y.fi (250)");
    expect(log).not.toMatch(/matti|@/);
  });

  describe("journal", () => {
    let dir = "";
    const file = () => path.join(dir, "send-journal.jsonl");
    /** As after a crash: nothing but the file is left. */
    const restart = () => openSendJournal(dir);
    /** As `restart`, but the pause after an unknown outcome (RK9-1440) is over. */
    const afterThePause = (): SendJournal => ({ ...restart(), unconfirmedAt: undefined });

    beforeEach(() => {
      dir = mkdtempSync(path.join(tmpdir(), "outreach-journal-"));
    });
    afterEach(() => {
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    });

    it("reports an accepted mail after a crash instead of sending it again", async () => {
      // The reports never got through before the crash.
      const first = await run([["m1"], []], Array(100).fill(500), [], { journal: restart() });
      const { posted, sends } = await run([["m1"], []], [], [], { journal: restart() });
      expect(sends).toBe(0);
      expect(posted).toEqual([first.posted[0], first.posted[0]]);
      // Settled, but still known: a restored database can hand the mail out again.
      const later = await run([["m1"], []], [], [], { journal: restart() });
      expect(later).toMatchObject({ sends: 0, posted: [first.posted[0]] });
    });

    it("treats a crash during the handover as a mail that may have left", async () => {
      restart().handover("m1");
      const { posted, sends } = await run([["m1"], []], [], [], { journal: afterThePause() });
      expect(sends).toBe(0);
      expect(posted).toEqual([unconfirmed("m1"), unconfirmed("m1")]);
    });

    // RK9-1440: a Postfix that hangs does the same to the next mail.
    it("keeps the pause after an unknown outcome when a new process starts, but not for longer", async () => {
      const start = Date.now();
      await run([["m1"], []], [], [LOST_REPLY], { journal: restart() });
      let now = start + UNCONFIRMED_PAUSE_MS / 2;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      try {
        const pollTimes: number[] = [];
        const onSleep = () => void (now += UNCONFIRMED_PAUSE_MS / 10);
        const next = await run([["m2"], []], [], [], { journal: restart(), onPoll: () => pollTimes.push(now), onSleep });
        expect(next.posted).toEqual([sent("m2")]);
        expect(pollTimes[0]).toBeGreaterThanOrEqual(start + UNCONFIRMED_PAUSE_MS);
        expect(pollTimes[0]).toBeLessThan(start + UNCONFIRMED_PAUSE_MS * 1.2);
        // The mail stays in the journal, and it stops nothing later.
        expect((await run([["m3"], []], [], [], { journal: restart() })).sleeps).toEqual([7]);
      } finally {
        clock.mockRestore();
      }
    });

    it("sends a mail again after a reported failure, and repeats an unreported one first", async () => {
      await run([["m1"], []], [], [failed(450, "450 <matti@y.fi> busy")], { journal: restart(), attempt: 1 });
      expect(readFileSync(file(), "utf8")).not.toContain("matti");
      await run([["m1"], []], Array(100).fill(500), [failed(450, "450 busy")], { journal: restart(), attempt: 2 });
      const { posted, sends } = await run([["m1"], []], [], [], { journal: restart(), attempt: 3 });
      expect(posted).toEqual([
        { id: "m1", body: { outcome: "failed", smtpCode: 450, response: expect.any(String), attempt: 2 } },
        sent("m1"),
      ]);
      expect(reportOutreachSendResultSchema.safeParse(posted[0].body).success).toBe(true);
      expect(sends).toBe(1);
    });

    it("sends nothing while the journal cannot be written", async () => {
      const journal = restart();
      journal.close();
      const { posted, sleeps } = await run([["m1", "m2"], ["m1"], []], [], [], { journal });
      expect(posted).toEqual([]);
      expect(sleeps).toEqual([7, 7, 7]);
      expect(restart().finished.size).toBe(0);
    });

    it("hands nothing over after a second process has replaced the file", () => {
      const first = restart();
      first.handover("m1");
      const second = restart();
      expect(() => first.handover("m2")).toThrow("another process");
      second.handover("m3");
      expect([...restart().unreported.keys()]).toEqual(["m1", "m3"]);
    });

    // RK9-1437: systemd starts a new process, which reads the right file.
    it.each<[string, () => void]>([
      ["replaced", () => void restart()],
      ["removed", () => rmSync(file())],
    ])("ends the process after somebody has %s the file, and sends nothing more", async (_name, change) => {
      const journal = restart();
      const error = vi.spyOn(console, "error");
      change();
      await expect(run([["m1", "m2"], ["m3"], []], [], [], { journal })).rejects.toThrow(JournalReplacedError);
      expect(error.mock.calls.flat().join("\n")).not.toContain("m2");
      expect(restart().finished.size).toBe(0);
    });

    it("tries the open reports once more before the process ends", async () => {
      const journal = restart();
      const smtp = [OK];
      const clearance = (id: string) => {
        if (id === "m2") restart();
        return Response.json({ send: true });
      };
      // The report of m1 is refused once, so it is still open when m2 finds the new file.
      await expect(run([["m1", "m2"], []], [400], smtp, { journal, clearance })).rejects.toThrow(JournalReplacedError);
      expect(vi.mocked(console.log).mock.calls.flat()).toContain("outreach-sender: all reports delivered");
    });

    // The server refuses the report of m1, so only this process and its journal know that m1 left.
    it.each<[string, () => void]>([
      ["removed", () => rmSync(file())],
      ["emptied and replaced", () => {
        rmSync(file());
        writeFileSync(file(), "");
      }],
      ["replaced by an older copy", () => {
        rmSync(file());
        writeFileSync(file(), `${JSON.stringify({ id: "m0", at: new Date().toISOString(), event: "handover" })}\n`);
      }],
    ])("does not send a mail again after the file was %s while its report was open", async (_name, change) => {
      const clearance = (id: string) => {
        if (id === "m2") change();
        return Response.json({ send: true });
      };
      const journal = restart();
      await expect(run([["m1", "m2"], []], Array(100).fill(400), [], { journal, clearance })).rejects.toThrow(JournalReplacedError);
      expect(vi.mocked(console.error).mock.calls.flat().join("\n")).toContain("the next process reports these: m1 (sent)");
      const { posted, steps } = await run([["m1", "m2"], []], [], [], { journal: afterThePause(), clearance: () => Response.json({ send: true }) });
      expect(steps.filter((step) => step.startsWith("send"))).toEqual(["send m2"]);
      expect(posted).toContainEqual(sent("m1"));
    });

    // RK9-1439: these keep the inode, so the process did not see them.
    const withMail = (id: string) => `${JSON.stringify({ id, at: new Date().toISOString(), event: "handover" })}\n`;
    const inPlace: Array<[string, () => void]> = [
      ["emptied in place", () => truncateSync(file())],
      ["overwritten in place with an older copy", () => copyFileSync(`${file()}.backup`, file())],
    ];
    const withBackup = () => {
      const journal = restart();
      journal.handover("m0");
      journal.outcome("m0", { outcome: "sent", sentAt: new Date().toISOString() });
      journal.settled("m0");
      copyFileSync(file(), `${file()}.backup`);
      return journal;
    };
    const afterwards = async () => {
      const next = await run([["m1"], []], [], [], { journal: restart() });
      expect(next.sends).toBe(0);
      expect(next.posted).toContainEqual(sent("m1"));
    };

    it.each(inPlace)("does not send a mail again after the file was %s before the process ends", async (_name, change) => {
      const journal = withBackup();
      const inode = statSync(file()).ino;
      // The last poll: after it, the daemon only ends.
      await run([["m1"], []], Array(100).fill(400), [], { journal, onPoll: (poll) => void (poll === 2 && change()) });
      expect(statSync(file()).ino).toBe(inode);
      const log = vi.mocked(console.error).mock.calls.flat().join("\n");
      expect(log).toContain("the next process reports these: m1 (sent)");
      await afterwards();
    });

    it.each(inPlace)("writes the open report back at the next poll after the file was %s", async (_name, change) => {
      const journal = withBackup();
      let atPoll = "";
      await run([["m1"], [], []], Array(100).fill(400), [], {
        journal,
        onPoll: (poll) => {
          if (poll === 2) change();
          // What a SIGKILL here would leave.
          if (poll === 3) atPoll = readFileSync(file(), "utf8");
        },
      });
      writeFileSync(file(), atPoll);
      await afterwards();
    });

    it("writes the open report back before the next mail is handed over", async () => {
      const journal = withBackup();
      let atHandover = "";
      await run([["m1", "m2"], []], [400], [], {
        journal,
        onDial: (id) => void (id === "m2" && truncateSync(file())),
        onSent: () => {
          atHandover = readFileSync(file(), "utf8");
        },
      });
      expect(atHandover).toContain('"m1"');
      expect(atHandover).toContain('"m2"');
    });

    it("sends again after a 5xx that was not about the recipient, also after a restart", async () => {
      const relayDenied: SmtpResult = { ok: false, code: 554, response: "554 5.7.1 <matti@y.fi>: Relay access denied" };
      const { posted } = await run([["m1", "m2"], []], [], [relayDenied], { journal: restart(), attempt: 1 });
      // m2 goes to the same address, and nothing holds it.
      expect(posted).toEqual([
        { id: "m1", body: { outcome: "failed", smtpCode: 451, response: expect.stringContaining("(SMTP code 554)"), attempt: 1 } },
        sent("m2"),
      ]);
      const journal = restart();
      expect([...journal.finished.keys()]).toEqual(["m2"]);
      expect((await run([["m1"], []], [], [], { journal, attempt: 2 })).sends).toBe(1);
    });

    it("writes the open report back also in the long pause after an unknown outcome", async () => {
      const journal = withBackup();
      let sleeps = 0;
      let inPause = "";
      await run([["m1"], []], Array(100).fill(500), [LOST_REPLY], {
        journal,
        onSleep: () => {
          sleeps += 1;
          // After the three retries of the report and one poll interval.
          if (sleeps === 5) truncateSync(file());
          if (sleeps === 6) inPause = readFileSync(file(), "utf8");
        },
      });
      expect(inPause).toContain('"m1"');
    });

    // The line of m1 is in the file, but the process does not know that, and m1 never left.
    it.each([["with", true], ["without", false]])("sends a mail once when the disk failed right before its handover (%s a restart)", async (_name, restarts) => {
      const first = restart();
      const fsync = vi.spyOn(fs, "fsyncSync").mockImplementationOnce(() => {
        throw new Error("EIO");
      });
      const polls = restarts ? [["m1"], []] : [["m1"], ["m1"], []];
      const { sends, posted } = await run(polls, [], [], { journal: first });
      fsync.mockRestore();
      expect({ sends, posted }).toEqual(restarts ? { sends: 0, posted: [] } : { sends: 1, posted: [sent("m1")] });
      if (!restarts) return;
      const next = await run([["m1"], []], [], [], { journal: restart() });
      expect(next).toMatchObject({ sends: 1, posted: [sent("m1")] });
    });

    // RK9-1440
    const failFsync = (times: number) => {
      const fsync = vi.spyOn(fs, "fsyncSync");
      for (let i = 0; i < times; i += 1) {
        fsync.mockImplementationOnce(() => {
          throw new Error("EIO");
        });
      }
      return fsync;
    };

    it("takes the handover back at once, so that a sudden death right after the disk failure loses nothing", () => {
      const journal = restart();
      const fsync = failFsync(1);
      expect(() => journal.handover("m1")).toThrow("EIO");
      fsync.mockRestore();
      // No check in between, as after a SIGKILL.
      expect(restart()).toMatchObject({ finished: new Map(), unreported: new Map(), unconfirmedAt: undefined });
    });

    it("writes the correction again at the next check when the disk did not take it", () => {
      const journal = restart();
      const fsync = failFsync(3);
      expect(() => journal.handover("m1")).toThrow("EIO");
      // The disk still fails, so the daemon must hold the sending.
      expect(() => journal.verify()).toThrow("EIO");
      const before = readFileSync(file(), "utf8");
      journal.verify();
      const after = readFileSync(file(), "utf8");
      expect(after.length).toBeGreaterThan(before.length);
      journal.verify();
      expect(readFileSync(file(), "utf8")).toBe(after);
      fsync.mockRestore();
      expect(restart().unreported).toEqual(new Map());
    });

    it("does not lose an open report when the file is removed and the process then dies", async () => {
      const journal = restart();
      // The process finds it at the next poll, and ends by itself.
      const running = run([["m1"], [], ["m2"], []], Array(100).fill(400), [], {
        journal,
        onPoll: (poll) => void (poll === 2 && rmSync(file())),
      });
      await expect(running).rejects.toThrow(JournalReplacedError);
      await afterwards();
    });

    it("leaves the state of a mail to the process that knows it, and not to an older copy", () => {
      const journal = restart();
      journal.handover("m1");
      copyFileSync(file(), `${file()}.backup`);
      journal.outcome("m1", { outcome: "failed", smtpCode: 450, response: "" });
      journal.settled("m1");
      copyFileSync(`${file()}.backup`, file());
      expect(journal.handToNextProcess()).toBe(true);
      // The copy says that nobody knows whether m1 left. It did not, and the server knows that.
      expect(restart()).toMatchObject({ finished: new Map(), unreported: new Map() });
    });

    it("ends the process when somebody restores a journal with mails that it does not know", async () => {
      const journal = restart();
      const running = run([[], ["m0"], []], [], [], {
        journal,
        onPoll: (poll) => void (poll === 1 && writeFileSync(file(), withMail("m0"))),
      });
      await expect(running).rejects.toThrow("does not know");
      expect((await run([["m0"], []], [], [], { journal: restart() })).sends).toBe(0);
    });

    it("holds the sending while the file cannot be read, and writes nothing to an unchanged one", async () => {
      const journal = restart();
      journal.handover("m0");
      journal.settled("m0");
      const before = readFileSync(file(), "utf8");
      journal.verify();
      expect(journal.handToNextProcess()).toBe(true);
      expect(readFileSync(file(), "utf8")).toBe(before);

      const broken: SendJournal = {
        ...journal,
        verify: () => {
          throw new Error("EIO");
        },
      };
      const polls = [["m1"], []];
      const { sends } = await run(polls, [], [], { journal: broken });
      expect({ sends, polls }).toEqual({ sends: 0, polls: [["m1"], []] });
      expect(vi.mocked(console.error).mock.calls.flat().join("\n")).toContain("on hold until the journal works again");
    });

    it("stays and sends nothing when it cannot pass on an open report, and ends after the server took it", async () => {
      const clearance = (id: string) => {
        if (id === "m2") rmSync(dir, { recursive: true });
        return Response.json({ send: true });
      };
      const polls = [["m1", "m2"], ["m3"], []];
      const journal = restart();
      await expect(run(polls, [400, 400, 400], [], { journal, clearance })).rejects.toThrow(JournalReplacedError);
      expect(polls).toEqual([["m3"], []]);
      const log = vi.mocked(console.error).mock.calls.flat().join("\n");
      expect(log).toContain("sending is on hold until the server takes the 1 open report(s)");
      expect(log).not.toContain("the next process reports these");
    });

    it("does not forget that another process has sent the mail", () => {
      const first = restart();
      first.outcome("m1", { outcome: "failed", smtpCode: 450, response: "450 busy" });
      const second = restart();
      second.handover("m1");
      expect(first.handToNextProcess()).toBe(true);
      // The daemon calls it again at its end. The file is still that of the other process.
      expect(first.handToNextProcess()).toBe(true);
      expect([...restart().finished.keys()]).toEqual(["m1"]);
    });

    it("leaves the mail of another process alone when it ends, although its own try had failed", async () => {
      const running = run([["m1"], [], []], [], [failed(450, "450 busy")], {
        journal: restart(),
        // Another process starts, sends m1 and dies before the server has its report.
        onPoll: (poll) => {
          if (poll !== 2) return;
          const other = restart();
          other.handover("m1");
          other.outcome("m1", { outcome: "sent", sentAt: new Date().toISOString() });
        },
      });
      await expect(running).rejects.toThrow(JournalReplacedError);
      const next = await run([["m1"], []], [], [], { journal: restart() });
      expect(next.sends).toBe(0);
      // Once as an open report, and once because the queue still had the mail.
      const report = { id: "m1", body: { outcome: "sent", sentAt: expect.any(String) } };
      expect(next.posted).toEqual([report, report]);
    });

    it("remembers a final refusal after a restart, when a restored database has lost it", async () => {
      await run([["m1"], []], [], [failed(550, "550 <matti@y.fi> unknown")], { journal: restart(), attempt: 1 });
      const { posted, sends } = await run([["m1"], []], [], [], { journal: restart(), attempt: 1 });
      expect(sends).toBe(0);
      expect(posted).toEqual([
        { id: "m1", body: { outcome: "failed", smtpCode: 550, response: expect.any(String), attempt: 1 } },
      ]);
      expect(readFileSync(file(), "utf8")).not.toMatch(/matti|@/);
    });

    it("warns about a file that is missing, empty or damaged, and not about a normal one", () => {
      const warnings = () => {
        const lines = vi.mocked(console.error).mock.calls.flat().filter((line) => String(line).includes("WARNING"));
        vi.mocked(console.error).mockClear();
        return lines.join("\n");
      };
      restart();
      expect(warnings()).toContain("does not exist");
      restart().handover("m1");
      expect(warnings()).toBe("");
      // The last line: a crash during the write, which is normal.
      appendFileSync(file(), '{"id":"m2","at":"2026');
      restart();
      expect(warnings()).toBe("");
      writeFileSync(file(), `{"id":"m2","at\n${readFileSync(file(), "utf8")}`);
      expect([...restart().unreported.keys()]).toEqual(["m1"]);
      expect(warnings()).toContain("line 1 of 2 is damaged");
      writeFileSync(file(), "");
      restart();
      expect(warnings()).toContain("is empty");
      restart();
      expect(warnings()).toBe("");
    });

    it("survives a line that a crash has cut, also when a new line follows it", () => {
      const journal = restart();
      journal.handover("m1");
      appendFileSync(file(), '{"id":"m2","at":"2026');
      journal.handover("m3");
      expect([...restart().unreported.keys()]).toEqual(["m1", "m3"]);
      // The start has rewritten the file without the broken line.
      expect(readFileSync(file(), "utf8")).not.toContain("m2");
    });

    it("forgets a settled mail after 90 days, and never an unreported one", () => {
      vi.useFakeTimers({ now: new Date("2027-01-01T00:00:00Z") });
      const journal = restart();
      journal.handover("m1");
      journal.outcome("m1", toSendReport(OK));
      journal.settled("m1");
      journal.handover("m2");
      expect([...openSendJournal(dir, new Date("2027-03-31T00:00:00Z")).finished.keys()]).toEqual(["m1", "m2"]);
      const later = openSendJournal(dir, new Date("2027-04-02T00:00:00Z"));
      expect([...later.finished.keys()]).toEqual(["m2"]);
      expect([...later.unreported.keys()]).toEqual(["m2"]);
    });

    it("does not start with a directory that it cannot use", () => {
      expect(() => openSendJournal(path.join(dir, "missing"))).toThrow();
      mkdirSync(file());
      expect(() => restart()).toThrow();
    });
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
  let onBrokenReport: () => Promise<unknown> = async () => {};
  /** Answers that the daemon does not get although the route has done its work. */
  let lostAnswers = 0;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-outreach-sender-daemon-");
    db = createDb(tempDb.connectionString);
    const app = express();
    app.use(express.json());
    app.post("/api/outreach/messages/:id/report", async (_req, res, next) => {
      if (lostAnswers > 0) {
        lostAnswers -= 1;
        res.json = () => res.status(502).end();
      }
      if (brokenReports === 0) return next();
      brokenReports -= 1;
      await onBrokenReport();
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

  async function queueMessage(email?: string) {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "RK9", issuePrefix: companyId.slice(0, 6).toUpperCase() });
    const [sequence] = await db
      .insert(outreachSequences)
      .values({ companyId, name: "s", senderIdentity: "rk9@outreach.example", active: true })
      .returning();
    const [prospect] = await db
      .insert(outreachProspects)
      .values({ companyId, orgName: "P", email: email ?? `${companyId}@p.example`, source: "manual", status: "in_sequence" })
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
  async function runDaemon(result: SmtpResult, onPauseBetweenMails: () => Promise<unknown> = async () => {}) {
    const stop = new AbortController();
    recipients = [];
    const sendMail = async (mail: SmtpSendOptions) => {
      await mail.beforeHandover?.();
      recipients.push(mail.envelopeTo);
      return result;
    };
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
        if (ms !== 7) return void (await onPauseBetweenMails());
        await db.update(outreachMessages).set({ nextRetryAt: null });
        idle += 1;
        if (idle === 5) stop.abort();
      },
    });
    return recipients.length;
  }
  let recipients: string[] = [];

  const stored = async (id: string) =>
    (await db.select().from(outreachMessages).where(eq(outreachMessages.id, id)))[0];

  // RK9-1437, the first acceptance criterion.
  it("sends nothing to an address that came on the suppression list after the fetch", async () => {
    const first = await queueMessage("first@p.example");
    const second = await queueMessage("second@p.example");
    const third = await queueMessage("third@p.example");
    const refuse = () =>
      db.insert(outreachSuppressions).values({ email: "second@p.example", reason: "unsubscribe" }).onConflictDoNothing();
    expect(await runDaemon(OK, refuse)).toBe(2);
    expect(recipients).toEqual(["first@p.example", "third@p.example"]);
    expect(await stored(first)).toMatchObject({ status: "sent" });
    expect(await stored(second)).toMatchObject({
      status: "rejected",
      rejectReason: "prospect_no_longer_contactable",
      sentAt: null,
    });
    expect(await stored(third)).toMatchObject({ status: "sent" });
  });

  // RK9-1439
  it("suppresses the refused address although somebody edited the recipient before the report", async () => {
    const id = await queueMessage("old@p.example");
    const { prospectId } = await stored(id);
    await db
      .update(outreachMessages)
      .set({
        approvedContentHash: computeApprovedContentHash({ subject: "s", bodyText: "b", bodyHtml: null, inReplyTo: null, recipientEmail: "old@p.example" }),
      })
      .where(eq(outreachMessages.id, id));
    brokenReports = 1;
    onBrokenReport = () => db.update(outreachProspects).set({ email: "new@p.example" }).where(eq(outreachProspects.id, prospectId));
    expect(await runDaemon(failed(550, "550 no such user"))).toBe(1);
    expect(await stored(id)).toMatchObject({ status: "failed" });
    const entries = await db.select().from(outreachSuppressions).where(like(outreachSuppressions.email, "%@p.example"));
    expect(entries.map((entry) => entry.email)).toContain("old@p.example");
    expect(entries.map((entry) => entry.email)).not.toContain("new@p.example");
  });

  it("stores a hard failure whose response is too long and ends in half an emoji", async () => {
    const id = await queueMessage();
    expect(await runDaemon(failed(550, `\u0000${"x".repeat(MAX_REPORT_RESPONSE_CHARS - 1)}😀 tail`))).toBe(1);
    expect(await stored(id)).toMatchObject({ status: "failed" });
    const events = await db.select().from(outreachEvents).where(eq(outreachEvents.messageId, id));
    expect(events).toMatchObject([{ type: "bounce_hard" }]);
  });

  // RK9-1439: one wrong setting of Postfix must not burn the addresses of the day.
  it("suppresses nobody when Postfix refuses us and not the recipient", async () => {
    const id = await queueMessage("works@p.example");
    expect(await runDaemon({ ok: false, code: 554, response: "554 5.7.1 <works@p.example>: Relay access denied" })).toBe(3);
    expect(await stored(id)).toMatchObject({ status: "failed", attempts: 3 });
    expect(await db.select().from(outreachEvents).where(eq(outreachEvents.messageId, id))).toEqual([]);
    expect(await db.select().from(outreachSuppressions).where(eq(outreachSuppressions.email, "works@p.example"))).toEqual([]);
  });

  // RK9-1440
  it("keeps a mail in the queue with all its tries while Postfix is down", async () => {
    const id = await queueMessage();
    expect(await runDaemon({ ok: false, code: 421, response: "connect ECONNREFUSED", noService: true })).toBe(1);
    expect(await stored(id)).toMatchObject({ status: "queued", attempts: 0, lastError: null });
    // Otherwise the next test would send it.
    await db.delete(outreachMessages).where(eq(outreachMessages.id, id));
  });

  it("stores a code outside 400-599 as a failure to retry, without a bounce", async () => {
    const id = await queueMessage();
    expect(await runDaemon(failed(354, "354 go ahead"))).toBe(3);
    expect(await stored(id)).toMatchObject({ status: "failed", attempts: 3 });
    expect(await db.select().from(outreachEvents).where(eq(outreachEvents.messageId, id))).toEqual([]);
  });

  it("counts one try when the server took the report but its answer was lost", async () => {
    const id = await queueMessage();
    lostAnswers = 3;
    // Three tries in all: the lost answers must not use them up.
    expect(await runDaemon(failed(450, "450 busy"))).toBe(3);
    expect(lostAnswers).toBe(0);
    expect(await stored(id)).toMatchObject({ status: "failed", attempts: 3 });
  });

  it("opens one issue for the mails whose outcome nobody knows", async () => {
    const id = await queueMessage();
    const lost: SmtpResult = { ...failed(421, "smtp response timeout"), unconfirmed: true };
    expect(await runDaemon(lost)).toBe(1);
    const message = await stored(id);
    expect(message).toMatchObject({ status: "unknown", attempts: 0, sentAt: expect.any(Date) });
    const opened = await db.select().from(issues).where(eq(issues.companyId, message.companyId));
    expect(opened).toMatchObject([{ status: "todo", description: expect.stringContaining(message.messageId!) }]);
    expect(opened[0].description).not.toContain("@p.example");
  });

  it("sends once when the reports fail for longer than the handout lease", async () => {
    const id = await queueMessage();
    brokenReports = 6;
    expect(await runDaemon(OK)).toBe(1);
    expect(brokenReports).toBe(0);
    expect(await stored(id)).toMatchObject({ status: "sent" });
  });
});
