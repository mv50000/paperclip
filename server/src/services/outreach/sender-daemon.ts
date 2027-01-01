// RK9-1411: the loop of the `outreach-sender` daemon (server/scripts/outreach-sender.ts),
// kept here so that it is testable. It runs on rk9-prod from one bundled file:
// import nothing that needs a database, a config file or a native module.
//
// Main rule: a mail that the SMTP server has accepted never goes out again from
// this process, whatever happens to its report.

import { setTimeout as delay } from "node:timers/promises";
import { handoutLeaseMs, jitterMs } from "./scheduler-logic.js";
import { sendMail as smtpSendMail, type SmtpResult } from "./smtp-client.js";

interface SendQueueItem {
  id: string;
  envelopeFrom: string;
  envelopeTo: string;
  raw: string;
}

export type SendReport = { outcome: "sent" } | { outcome: "failed"; smtpCode: number; response: string };

// The limits of `reportOutreachSendResultSchema`. Not imported: the bundle stays free of zod.
export const MAX_REPORT_RESPONSE_CHARS = 2000;
/** "Local error in processing": a retry, not a bounce, so an odd reply never suppresses the recipient. */
export const UNEXPECTED_SMTP_CODE = 451;

/** Pauses before the 2nd, 3rd and 4th try of one report. After them, every poll tries again. */
const REPORT_RETRY_DELAYS_MS = [2_000, 10_000, 30_000];
const REPORT_TIMEOUT_MS = 30_000;
/** So many reports may stay refused before the daemon stops sending: one bad message must not block the queue. */
export const MAX_REFUSED_REPORTS = 3;

/** What the report route accepts, for any outcome of the SMTP dialog. */
export function toSendReport(result: SmtpResult): SendReport {
  if (result.ok) return { outcome: "sent" };
  const codeAllowed = Number.isInteger(result.code) && result.code >= 400 && result.code <= 599;
  const text = codeAllowed ? result.response : `(SMTP code ${result.code}) ${result.response}`;
  const response = text
    // Postgres stores neither a NUL character nor half of a surrogate pair (a cut
    // emoji) in jsonb. Each would make the route answer 500 every time.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, MAX_REPORT_RESPONSE_CHARS)
    .replace(/[\ud800-\udbff]$/, "");
  return {
    outcome: "failed",
    smtpCode: codeAllowed ? result.code : UNEXPECTED_SMTP_CODE,
    response: response || "(empty SMTP response)",
  };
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
  fetch?: typeof fetch;
  sendMail?: typeof smtpSendMail;
  sleep?: (ms: number) => Promise<void>;
}

/** Polls the send queue until `signal` is aborted. */
export async function runOutreachSender(opts: OutreachSenderOptions): Promise<void> {
  const { apiUrl, apiKey, signal } = opts;
  const doFetch = opts.fetch ?? fetch;
  const sendMail = opts.sendMail ?? smtpSendMail;
  const sleep =
    opts.sleep ??
    ((ms: number) =>
      delay(ms, undefined, { signal }).catch((err) => {
        if (!signal.aborted) throw err;
      }));

  /** Mails that the SMTP server accepted. Kept for the life of the process: some tens of ids a day. */
  const accepted = new Set<string>();
  /** Outcomes that the server does not know yet. */
  const unreported = new Map<string, { report: SendReport; refused: boolean }>();

  async function fetchQueue(): Promise<SendQueueItem[]> {
    const res = await doFetch(`${apiUrl}/api/outreach/send-queue?limit=${opts.batchSize}`, {
      headers: { authorization: `Bearer ${apiKey}` },
      signal,
    });
    if (!res.ok) throw new Error(`send-queue fetch failed: ${res.status} ${await res.text()}`);
    const body = (await res.json()) as { items?: SendQueueItem[] } | null;
    if (!Array.isArray(body?.items)) throw new Error("send-queue fetch failed: the answer has no items");
    return body.items;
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
      if (res.ok) {
        await res.body?.cancel().catch(() => {});
        return "settled";
      }
      console.error(`outreach-sender: report for ${id} failed: ${res.status} ${await res.text().catch(() => "")}`);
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

  /** False: the mail was not sent, because this process has already sent it or still owes its report. */
  async function handle(item: SendQueueItem): Promise<boolean> {
    const known: SendReport | undefined =
      unreported.get(item.id)?.report ?? (accepted.has(item.id) ? { outcome: "sent" } : undefined);
    if (known) {
      console.warn(`outreach-sender: ${item.id} is in the queue again, reporting "${known.outcome}" instead of sending`);
      await deliverReport(item.id, known);
      return false;
    }
    const result = await sendMail({
      host: opts.smtpHost,
      port: opts.smtpPort,
      envelopeFrom: item.envelopeFrom,
      envelopeTo: item.envelopeTo,
      data: item.raw,
    });
    if (result.ok) {
      accepted.add(item.id);
      console.log(`outreach-sender: sent ${item.id} to ${item.envelopeTo}`);
    } else {
      console.warn(`outreach-sender: send failed ${item.id} (${result.code}): ${result.response}`);
    }
    await deliverReport(item.id, toSendReport(result), REPORT_RETRY_DELAYS_MS);
    return true;
  }

  while (!signal.aborted) {
    await deliverOpenReports();
    if (!maySend()) {
      console.error(`outreach-sender: sending is on hold until the server takes the ${unreported.size} open report(s)`);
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
      const sent = await handle(item);
      if (!maySend()) {
        // The lease covers the rest of the batch.
        waitForPoll = true;
        break;
      }
      if (sent) waitForPoll = false;
      // Jitter BETWEEN sends, not after the last one in a batch.
      if (sent && index < items.length - 1) await sleep(jitterMs());
    }
    if (waitForPoll) await sleep(opts.pollMs);
  }

  if (unreported.size > 0) {
    // The next process does not know these, and the server still has them in the queue. Name them
    // before the last try, because systemd can kill the process while it waits for an answer.
    const list = () => [...unreported].map(([id, { report }]) => `${id} (${report.outcome})`).join(", ");
    console.error(`outreach-sender: stopping with undelivered reports, trying once more: ${list()}`);
    await deliverOpenReports();
    if (unreported.size === 0) console.log("outreach-sender: all reports delivered");
    else console.error(`outreach-sender: stopped with undelivered reports, a restart can send these again: ${list()}`);
  }
}
