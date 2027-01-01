// RK9-1411: the loop of the `outreach-sender` daemon (server/scripts/outreach-sender.ts),
// kept here so that it is testable. It runs on rk9-prod from one bundled file:
// import nothing that needs a database, a config file or a native module.
//
// Main rule: a mail that the SMTP server has accepted, or may have accepted, never
// goes out again, whatever happens to its report. The journal (send-journal.ts)
// keeps that true after a restart.

import { setTimeout as delay } from "node:timers/promises";
import { JournalReplacedError, isFinal, type SendJournal } from "./send-journal.js";
import { handoutLeaseMs, jitterMs } from "./scheduler-logic.js";
import { sendMail as smtpSendMail, type SmtpResult } from "./smtp-client.js";

interface SendQueueItem {
  id: string;
  envelopeFrom: string;
  envelopeTo: string;
  raw: string;
  /** Missing from a server older than RK9-1434. */
  attempt?: number;
}

/** What goes to the report route. An older server ignores the optional fields and still never repeats a `sent` mail. */
export type SendReport =
  | { outcome: "sent"; sentAt: string; confirmed?: false }
  /** `envelopeTo`: whom a 5xx is about (RK9-1439). Missing after a restart, because the journal keeps no address. */
  | { outcome: "failed"; smtpCode: number; response: string; attempt?: number; envelopeTo?: string };

// The limits of `reportOutreachSendResultSchema`. Not imported: the bundle stays free of zod.
export const MAX_REPORT_RESPONSE_CHARS = 2000;
/** "Local error in processing": a retry, not a bounce, so an odd reply never suppresses the recipient. */
export const UNEXPECTED_SMTP_CODE = 451;

/** Pauses before the 2nd, 3rd and 4th try of one report. After them, every poll tries again. */
const REPORT_RETRY_DELAYS_MS = [2_000, 10_000, 30_000];
const REPORT_TIMEOUT_MS = 30_000;
const CLEARANCE_TIMEOUT_MS = 10_000;
/** So many reports may stay refused before the daemon stops sending: one bad message must not block the queue. */
export const MAX_REFUSED_REPORTS = 3;

/**
 * The pause after a mail whose outcome nobody knows. A mail server that hangs
 * does the same to every mail, and none of them is ever sent again.
 */
export const UNCONFIRMED_PAUSE_MS = 30 * 60_000;
/**
 * RK9-1440: the mail server takes nothing, for a reason that is not the recipient.
 * So many different mails without a delivered one in between, and then a pause.
 * After it, one more failure starts the next pause.
 */
export const MAX_SERVER_FAILURES = 3;
export const SERVER_FAILURE_PAUSE_MS = 30 * 60_000;
/** RK9-1440: the mail server does not answer at all. Short, because a restart of it is normal. */
export const NO_SERVICE_PAUSE_MS = 5 * 60_000;

/** What the report route accepts, for any outcome of the SMTP dialog. */
export function toSendReport(result: SmtpResult, attempt?: number, envelopeTo?: string): SendReport {
  const sentAt = new Date().toISOString();
  if (result.ok) return { outcome: "sent", sentAt };
  if (result.unconfirmed) return { outcome: "sent", sentAt, confirmed: false };
  // RK9-1439: a 5xx about us, the sender or the content is no bounce. The server would suppress the recipient for it.
  const highest = result.recipientRefused ? 599 : 499;
  const codeAllowed = Number.isInteger(result.code) && result.code >= 400 && result.code <= highest;
  const text = codeAllowed ? result.response : `(SMTP code ${result.code}) ${result.response}`;
  const response = text
    // Postgres stores neither a NUL character nor half of a surrogate pair (a cut
    // emoji) in jsonb. Each would make the route answer 500 every time.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, MAX_REPORT_RESPONSE_CHARS)
    .replace(/[\ud800-\udbff]$/, "");
  const smtpCode = codeAllowed ? result.code : UNEXPECTED_SMTP_CODE;
  return {
    outcome: "failed",
    smtpCode,
    response: response || "(empty SMTP response)",
    ...(attempt === undefined ? {} : { attempt }),
    ...(envelopeTo === undefined || smtpCode < 500 ? {} : { envelopeTo }),
  };
}

/**
 * One outcome for the log. The reply of a mail server can name the recipient,
 * so only its codes go to the log. The server stores the whole text.
 */
function describeResult(result: SmtpResult): string {
  const enhanced = /^\d{3}[ -]([245]\.\d{1,3}\.\d{1,3})(?=\s|$)/.exec(result.response)?.[1];
  return [String(result.code), enhanced, result.localError].filter(Boolean).join(" ");
}

const isSameAddress = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1);

const describeReport = (report: SendReport) =>
  report.outcome === "sent" && report.confirmed === false ? "sent, not confirmed" : report.outcome;

/** Ends the SMTP dialog before the mail is handed over. */
class StoppedError extends Error {
  constructor(readonly outcome: "skipped" | "stop") {
    super("the mail was stopped");
  }
}

export interface OutreachSenderOptions {
  apiUrl: string;
  apiKey: string;
  smtpHost: string;
  smtpPort: number;
  pollMs: number;
  batchSize: number;
  /** Aborted = finish the current message, deliver the open reports and return. */
  signal: AbortSignal;
  /** Without it, a crash between the SMTP reply and the report sends the mail again. */
  journal?: SendJournal;
  fetch?: typeof fetch;
  sendMail?: typeof smtpSendMail;
  sleep?: (ms: number) => Promise<void>;
}

/** Polls the send queue until `signal` is aborted. Throws when only a new process can go on. */
export async function runOutreachSender(opts: OutreachSenderOptions): Promise<void> {
  const { apiUrl, apiKey, signal, journal } = opts;
  const doFetch = opts.fetch ?? fetch;
  const sendMail = opts.sendMail ?? smtpSendMail;
  const sleep =
    opts.sleep ??
    ((ms: number) =>
      delay(ms, undefined, { signal }).catch((err) => {
        if (!signal.aborted) throw err;
      }));

  /** Mails that must not go out again (`isFinal`). Some tens of ids a day. */
  const finished = new Map<string, SendReport>(journal?.finished);
  /** Outcomes that the server does not know yet. */
  const unreported = new Map<string, { report: SendReport; refused: boolean }>();
  for (const [id, report] of journal?.unreported ?? []) {
    console.warn(`outreach-sender: the last process did not report ${id} (${describeReport(report)}), reporting it now`);
    unreported.set(id, { report, refused: false });
  }

  /** RK9-1437: false for an older server, which does not have the clearance route. */
  let serverClears = false;
  let warnedOldServer = false;
  /**
   * The end of the pause after a fault of the mail server. RK9-1440: a new process
   * keeps the pause after an unknown outcome. A time in the future is a wrong clock.
   */
  let pausedUntil = journal?.unconfirmedAt
    ? Math.min(Date.parse(journal.unconfirmedAt), Date.now()) + UNCONFIRMED_PAUSE_MS
    : 0;
  if (Date.now() < pausedUntil) {
    console.error(
      `outreach-sender: pausing until ${new Date(pausedUntil).toISOString()}, because nobody knows whether the last mail left. Check the mail server`,
    );
  }
  /** RK9-1440: mails that the mail server did not take since it last took one. */
  const serverFailures = new Set<string>();
  /** Set when only a new process can go on. */
  let fatal: Error | undefined;

  async function fetchQueue(): Promise<SendQueueItem[]> {
    const res = await doFetch(`${apiUrl}/api/outreach/send-queue?limit=${opts.batchSize}`, {
      headers: { authorization: `Bearer ${apiKey}` },
      signal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`send-queue fetch failed: ${res.status}`);
    }
    const body = (await res.json()) as { items?: SendQueueItem[]; clearance?: boolean } | null;
    if (!Array.isArray(body?.items)) throw new Error("send-queue fetch failed: the answer has no items");
    serverClears = body.clearance === true;
    if (!serverClears && !warnedOldServer) {
      warnedOldServer = true;
      console.warn("outreach-sender: the server is older, so nothing stops a mail whose recipient refuses after the fetch");
    }
    return body.items;
  }

  /**
   * RK9-1437: the batch is minutes old when its last mail leaves. So the server
   * says for each mail, right before it goes, that nothing has stopped it since.
   * RK9-1439: after the slow part of the SMTP dialog, not before it.
   * No clear yes means no: the lease ends, and the queue gives the mail out again.
   */
  async function isCleared(item: SendQueueItem): Promise<boolean> {
    try {
      const res = await doFetch(`${apiUrl}/api/outreach/messages/${item.id}/clearance`, {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ envelopeTo: item.envelopeTo }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(CLEARANCE_TIMEOUT_MS)]),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        console.error(`outreach-sender: did not send ${item.id}, because the clearance failed: ${res.status}`);
        return false;
      }
      const body = (await res.json()) as { send?: boolean; reason?: string } | null;
      if (body?.send === true) return true;
      console.warn(`outreach-sender: did not send ${item.id}, the server stopped it (${body?.reason ?? "no reason"})`);
    } catch (err) {
      console.error(`outreach-sender: did not send ${item.id}, because the clearance failed`, err);
    }
    return false;
  }

  /** One try. `refused`: the server answered, and the same report again at once would not help. */
  async function postReport(id: string, report: SendReport): Promise<"settled" | "unavailable" | "refused"> {
    try {
      const res = await doFetch(`${apiUrl}/api/outreach/messages/${id}/report`, {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify(report),
        signal: AbortSignal.timeout(REPORT_TIMEOUT_MS),
      });
      await res.body?.cancel().catch(() => {});
      if (res.ok) return "settled";
      // Not the body: an error of the server can repeat the report, and with it the recipient.
      console.error(`outreach-sender: report for ${id} failed: ${res.status}`);
      // The message is gone or no longer queued, for example because the answer to an earlier try was lost.
      if (res.status === 404 || res.status === 409) return "settled";
      return res.status >= 500 || res.status === 408 || res.status === 429 ? "unavailable" : "refused";
    } catch (err) {
      console.error(`outreach-sender: report for ${id} failed`, err);
      return "unavailable";
    }
  }

  async function deliverReport(id: string, report: SendReport, retryDelaysMs: number[] = []): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      unreported.set(id, { report, refused: false });
      const result = await postReport(id, report);
      if (result === "settled") {
        unreported.delete(id);
        journal?.settled(id);
        return;
      }
      if (result === "refused") {
        unreported.set(id, { report, refused: true });
        return;
      }
      if (attempt >= retryDelaysMs.length || signal.aborted) return;
      await sleep(retryDelaysMs[attempt]);
    }
  }

  async function deliverOpenReports(): Promise<void> {
    for (const [id, { report }] of [...unreported]) await deliverReport(id, report);
  }

  /**
   * Each mail sent while its report cannot be delivered is one more that a restart sends again.
   * So a server that takes no reports gets no new mail sent either.
   */
  function maySend(): boolean {
    const open = [...unreported.values()];
    return open.every((entry) => entry.refused) && open.length < MAX_REFUSED_REPORTS;
  }

  /**
   * RK9-1439: the server has not taken the report of a 5xx, so it does not know
   * that the address is dead, and it would clear the next mail to it.
   */
  function hasOpenRefusal(address: string): boolean {
    return [...unreported.values()].some(
      ({ report }) =>
        report.outcome === "failed" && report.envelopeTo !== undefined && isSameAddress(report.envelopeTo, address),
    );
  }

  /** Not a sleep: the loop goes on with the journal and the open reports. */
  function pauseSending(ms: number): "stop" {
    console.error(`outreach-sender: pausing ${ms / 60_000} minutes, check the mail server`);
    pausedUntil = Date.now() + ms;
    return "stop";
  }

  /**
   * `skipped`: the mail was not sent, because its outcome is already known here
   * or the server stopped it. `stop`: send nothing more from this batch.
   */
  async function handle(item: SendQueueItem, leaseEndsAt: number): Promise<"sent" | "skipped" | "stop"> {
    const known = unreported.get(item.id)?.report ?? finished.get(item.id);
    if (known) {
      console.warn(
        `outreach-sender: ${item.id} is in the queue again, reporting "${describeReport(known)}" instead of sending`,
      );
      await deliverReport(item.id, known);
      return "skipped";
    }
    if (hasOpenRefusal(item.envelopeTo)) {
      console.warn(`outreach-sender: did not send ${item.id}, its recipient was refused and the server does not know it yet`);
      return "skipped";
    }
    let result: SmtpResult;
    try {
      result = await sendMail({
        host: opts.smtpHost,
        port: opts.smtpPort,
        envelopeFrom: item.envelopeFrom,
        envelopeTo: item.envelopeTo,
        data: item.raw,
        beforeHandover: async () => {
          // Skips only this mail: one that always fails must not keep the rest of its batch waiting for ever.
          if (serverClears && !(await isCleared(item))) throw new StoppedError("skipped");
          // The dialog and the clearance took time too.
          if (signal.aborted || Date.now() >= leaseEndsAt) throw new StoppedError("stop");
          journal?.handover(item.id);
        },
      });
    } catch (err) {
      if (err instanceof StoppedError) return err.outcome;
      // `sendMail` throws only before the handover, so the queue can give this mail out again after its lease.
      console.error(`outreach-sender: did not send ${item.id}, because the journal cannot be written`, err);
      // RK9-1437: this process could never send again. A new one reads the right file.
      if (err instanceof JournalReplacedError) fatal = err;
      return "stop";
    }
    if (result.noService) {
      // RK9-1440: no report, because it would use up a try of a mail that the server has not seen.
      // The mail stays in the queue, and `outreach_queue_oldest_age_seconds` shows a long fault.
      console.error(`outreach-sender: did not send ${item.id}, the mail server does not answer (${describeResult(result)})`);
      return pauseSending(NO_SERVICE_PAUSE_MS);
    }
    const report = toSendReport(result, item.attempt, item.envelopeTo);
    if (isFinal(report)) finished.set(item.id, report);
    journal?.outcome(item.id, report);
    const to = `${item.id} to ${domainOf(item.envelopeTo)}`;
    if (result.ok) console.log(`outreach-sender: sent ${to} (${describeResult(result)})`);
    else if (result.unconfirmed) console.error(`outreach-sender: nobody knows whether ${to} left (${describeResult(result)})`);
    else console.warn(`outreach-sender: send failed ${to} (${describeResult(result)})`);
    await deliverReport(item.id, report, REPORT_RETRY_DELAYS_MS);
    if (result.unconfirmed) return pauseSending(UNCONFIRMED_PAUSE_MS);
    if (result.ok) serverFailures.clear();
    else if (!result.recipientRefused && serverFailures.add(item.id).size >= MAX_SERVER_FAILURES) {
      return pauseSending(SERVER_FAILURE_PAUSE_MS);
    }
    return "sent";
  }

  // RK9-1437: the process ends only when the next one will know the mails whose
  // report is open. Otherwise it stays, sends nothing and keeps trying the reports.
  while (!signal.aborted && !(fatal && journal?.handToNextProcess())) {
    let journalWorks = true;
    if (!fatal) {
      try {
        // RK9-1439: before each poll, because a sudden death leaves no time to hand anything over.
        journal?.verify();
      } catch (err) {
        console.error("outreach-sender: the check of the journal failed", err);
        if (err instanceof JournalReplacedError) {
          fatal = err;
          continue;
        }
        journalWorks = false;
      }
    }
    await deliverOpenReports();
    if (fatal && unreported.size === 0) break;
    if (fatal || !maySend() || !journalWorks) {
      const until = journalWorks ? `the server takes the ${unreported.size} open report(s)` : "the journal works again";
      console.error(`outreach-sender: sending is on hold until ${until}`);
      await sleep(opts.pollMs);
      continue;
    }
    if (Date.now() < pausedUntil) {
      await sleep(opts.pollMs);
      continue;
    }
    // The server reserves the batch for this long (`listSendQueue`, at most 50 items).
    const leaseEndsAt = Date.now() + handoutLeaseMs(Math.min(50, Math.max(1, opts.batchSize)));
    let items: SendQueueItem[] = [];
    try {
      items = await fetchQueue();
    } catch (err) {
      console.error("outreach-sender: poll failed", err);
    }
    let waitForPoll = true;
    for (const [index, item] of items.entries()) {
      // After the lease the server can hand the item out again, so this copy is no longer ours to send.
      if (signal.aborted || Date.now() >= leaseEndsAt) break;
      const outcome = await handle(item, leaseEndsAt);
      if (outcome === "stop" || !maySend()) {
        // The lease covers the rest of the batch.
        waitForPoll = true;
        break;
      }
      const sent = outcome === "sent";
      if (sent) waitForPoll = false;
      // Jitter BETWEEN sends, not after the last one in a batch.
      if (sent && index < items.length - 1) await sleep(jitterMs());
    }
    if (waitForPoll && !fatal) await sleep(opts.pollMs);
  }

  // Now and not only after the last try: systemd can kill the process while it waits for an answer.
  journal?.handToNextProcess();
  if (unreported.size > 0) {
    // The server still has these in the queue. Named before the last try for the same reason.
    const list = () => [...unreported].map(([id, { report }]) => `${id} (${describeReport(report)})`).join(", ");
    console.error(`outreach-sender: stopping with undelivered reports, trying once more: ${list()}`);
    await deliverOpenReports();
    if (unreported.size === 0) console.log("outreach-sender: all reports delivered");
    else {
      const next = journal?.handToNextProcess() ? "the next process reports these" : "a restart can send these again";
      console.error(`outreach-sender: stopped with undelivered reports, ${next}: ${list()}`);
    }
  }
  // The script then exits with an error, and systemd starts a new process.
  if (fatal) throw fatal;
}
