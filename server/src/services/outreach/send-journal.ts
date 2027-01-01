// RK9-1434: what the `outreach-sender` daemon must still know after a crash.
// One JSON object per line. It holds message ids, times and SMTP codes, never an
// address or a mail. Bundled into the daemon like sender-daemon.ts: node:fs only.
//
// A line is on the disk BEFORE the mail is handed over, so every mail that the
// server may have is in the file. A `handover` without an outcome means that the
// process died in between: nobody knows whether that mail left.

import fs from "node:fs";
import path from "node:path";
import type { SendReport } from "./sender-daemon.js";

const FILE_NAME = "send-journal.jsonl";
/** A restored server database can put an old mail back in the queue (doc/upgrade/cutover-runbook.md). */
const KEEP_DAYS = 90;

type JournalLine = { id: string; at: string } & (
  | { event: "handover" }
  /** `report.response` is left out: the text of a mail server can name the recipient. */
  | { event: "outcome"; report: SendReport }
  | { event: "settled" }
);

interface Entry {
  report: SendReport;
  at: string;
  settled: boolean;
}

/** The file is not the one that this process writes to, or it knows more. Only a new process can read it. */
export class JournalReplacedError extends Error {}

/**
 * A mail that never goes out again: the mail server took it or may have taken
 * it, or (RK9-1437) refused it for good. A restored database can put even a
 * refused one back in the queue, and lose the address from the suppression list.
 */
export function isFinal(report: SendReport): boolean {
  return report.outcome === "sent" || report.smtpCode >= 500;
}

export interface SendJournal {
  /** Mails from earlier processes that must not go out again (`isFinal`). */
  finished: Map<string, SendReport>;
  /** Reports from earlier processes that the API server has not taken. */
  unreported: Map<string, SendReport>;
  /** RK9-1440: when an earlier process last handed a mail over whose outcome nobody knows. */
  unconfirmedAt: string | undefined;
  /**
   * Throws when the line is not on the disk: then the mail must not be handed
   * over. `JournalReplacedError`: no later call can work either.
   */
  handover(id: string): void;
  outcome(id: string, report: SendReport): void;
  settled(id: string): void;
  /**
   * RK9-1439: reads the file and writes back what somebody has cleared from it, so
   * that a sudden death loses nothing. Throws when that fails, and
   * `JournalReplacedError` like `handover`.
   */
  verify(): void;
  /**
   * For the end of the process: makes sure that the file that the next one reads
   * has all that this process knows, also when the file is no longer its own. False:
   * the next process would send a mail again whose report is still open.
   */
  handToNextProcess(): boolean;
  close(): void;
}

const LOST_RESPONSE = "(the response was lost when the sender restarted)";

function applyLine(entries: Map<string, Entry>, line: JournalLine): void {
  if (line.event === "handover") {
    entries.set(line.id, {
      report: { outcome: "sent", confirmed: false, sentAt: line.at },
      at: line.at,
      settled: false,
    });
  } else if (line.event === "outcome") {
    const report = line.report.outcome === "failed" ? { ...line.report, response: LOST_RESPONSE } : line.report;
    entries.set(line.id, { report, at: line.at, settled: false });
  } else {
    const entry = entries.get(line.id);
    if (entry) entry.settled = true;
  }
}

function isJournalLine(value: unknown): value is JournalLine {
  const line = value as JournalLine | null;
  if (typeof line?.id !== "string" || typeof line.at !== "string") return false;
  if (line.event === "outcome") return line.report?.outcome === "sent" || line.report?.outcome === "failed";
  return line.event === "handover" || line.event === "settled";
}

const LOST_MEMORY = "A mail that left without a report can go out again: check the open ids before you let the daemon send";

/** `quiet`: for a check by a process that still has its memory, so nothing is lost. */
function read(file: string, { quiet = false } = {}): Map<string, Entry> {
  const warn = (text: string) => {
    if (!quiet) console.error(`outreach-sender: ${text}`);
  };
  const entries = new Map<string, Entry>();
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
    // `openSendJournal` always leaves at least a line break.
    if (!text) warn(`WARNING ${file} is empty, so somebody or a full disk cleared it. ${LOST_MEMORY}`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    warn(`WARNING ${file} does not exist. This is normal only at the first start. ${LOST_MEMORY}`);
  }
  const lines = text.split("\n").filter(Boolean);
  for (const [index, line] of lines.entries()) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      // A crash can cut a line. Then the step that the line was for did not start.
    }
    if (isJournalLine(value)) applyLine(entries, value);
    else if (index === lines.length - 1) {
      warn(`skipped the last journal line, which a crash has cut (${line.length} characters)`);
    } else {
      warn(`WARNING journal line ${index + 1} of ${lines.length} is damaged (${line.length} characters). ${LOST_MEMORY}`);
    }
  }
  return entries;
}

const toLine = (line: JournalLine) => `${JSON.stringify(line)}\n`;

function toLines(id: string, { report, at, settled }: Entry): string {
  const outcome = toLine({ id, at, event: "outcome", report: withoutAddress(report) });
  return settled ? outcome + toLine({ id, at, event: "settled" }) : outcome;
}

/** The text of a mail server can name the recipient too. */
function withoutAddress(report: SendReport): SendReport {
  if (report.outcome === "sent") return report;
  const { envelopeTo: _envelopeTo, ...rest } = report;
  return { ...rest, response: "" };
}

/** A new process needs this entry: to repeat the report, or to never send the mail again. */
const isNeeded = (entry: Entry) => !entry.settled || isFinal(entry.report);

function syncDirectory(dir: string): void {
  const fd = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Throws when the directory cannot be read or written: the daemon must not start without its memory. */
export function openSendJournal(dir: string, now: Date = new Date()): SendJournal {
  const file = path.join(dir, FILE_NAME);
  const oldest = new Date(now.getTime() - KEEP_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const finished = new Map<string, SendReport>();
  const unreported = new Map<string, SendReport>();
  let unconfirmedAt: string | undefined;
  /** What the file should hold. It outlives the file, which somebody can remove. */
  const entries = read(file);
  let kept = "";
  for (const [id, entry] of entries) {
    const { report, at, settled } = entry;
    if (!isNeeded(entry) || (settled && at < oldest)) {
      entries.delete(id);
      continue;
    }
    if (isFinal(report)) finished.set(id, report);
    if (!settled) unreported.set(id, report);
    if (report.outcome === "sent" && report.confirmed === false && at > (unconfirmedAt ?? "")) unconfirmedAt = at;
    kept += toLines(id, entry);
  }

  // A new file instead of the old one: it drops what is too old and a line that a crash has cut.
  const next = `${file}.new`;
  const fd = fs.openSync(next, "w", 0o600);
  try {
    fs.writeFileSync(fd, kept || "\n");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(next, file);
  syncDirectory(dir);

  let log = fs.openSync(file, "a", 0o600);
  let inode = fs.fstatSync(log).ino;
  /** Never true again after `handToNextProcess` has found another file: what that file says can come from another process. */
  let isOwnFile = true;
  /** RK9-1440: mails whose line in the file can be wrong, or can be lost with the power. */
  const doubtful = new Set<string>();
  /** A second process, or a person, replaced the file: the next process would not see what this one writes. */
  function assertStillTheFile(): void {
    const current = fs.statSync(file, { throwIfNoEntry: false });
    if (current?.ino !== inode) {
      throw new JournalReplacedError(current ? `another process has replaced ${file}` : `somebody has removed ${file}`);
    }
  }
  function append(line: JournalLine): void {
    // The line break comes first too: a full disk can leave half a line behind, and this line must not join it.
    fs.writeFileSync(log, `\n${toLine(line)}`);
    fs.fsyncSync(log);
  }
  /** After the handover the process still has its memory, so a failed write is no reason to stop. */
  function tryAppend(line: JournalLine): void {
    applyLine(entries, line);
    try {
      append(line);
    } catch (err) {
      console.error(`outreach-sender: could not write "${line.event}" of ${line.id} to the journal`, err);
    }
  }
  /** What this process knows and the file does not say in the same way. */
  function missingLines(): string {
    const inFile = read(file, { quiet: true });
    let lines = "";
    for (const [id, entry] of entries) {
      const other = inFile.get(id);
      if (!other && !isNeeded(entry)) continue;
      // Another process can have sent the mail after this one failed to.
      if (!isOwnFile && other && isFinal(other.report) && !isFinal(entry.report)) continue;
      if (!other || doubtful.has(id) || toLines(id, other) !== toLines(id, entry)) lines += toLines(id, entry);
    }
    return lines;
  }
  /** Returns only when the file has everything. A copy that is still running can overwrite the first try. */
  function writeMissing(fd: number): void {
    for (let attempt = 1; ; attempt += 1) {
      const lines = missingLines();
      if (!lines) {
        doubtful.clear();
        return;
      }
      if (attempt > 3) throw new Error(`${file} does not keep what this process writes`);
      console.error(`outreach-sender: WARNING ${file} is not what this process wrote. Writing back what it lacks`);
      fs.writeFileSync(fd, `\n${lines}`);
      fs.fsyncSync(fd);
      doubtful.clear();
    }
  }
  function verify(): void {
    assertStillTheFile();
    for (const [id, entry] of read(file, { quiet: true })) {
      // For example a backup that somebody copied over a lost journal.
      if (!entries.has(id) && isNeeded(entry)) {
        throw new JournalReplacedError(`${file} names mails that this process does not know`);
      }
    }
    writeMissing(log);
  }
  function handToNextProcess(): boolean {
    let next: number | undefined;
    try {
      if (fs.statSync(file, { throwIfNoEntry: false })?.ino === inode) {
        // RK9-1439: the same file can still have lost its content (`> file`, `cp backup file`).
        writeMissing(log);
        return true;
      }
      isOwnFile = false;
      next = fs.openSync(file, "a", 0o600);
      writeMissing(next);
      syncDirectory(dir);
      fs.closeSync(log);
      log = next;
      inode = fs.fstatSync(log).ino;
      return true;
    } catch (err) {
      if (next !== undefined && next !== log) fs.closeSync(next);
      console.error(`outreach-sender: could not write the open reports to ${file}`, err);
      return false;
    }
  }
  const at = () => new Date().toISOString();
  return {
    finished,
    unreported,
    unconfirmedAt,
    handover: (id) => {
      verify();
      const line: JournalLine = { id, at: at(), event: "handover" };
      try {
        append(line);
      } catch (err) {
        // The line can be in the file all the same, and it would say that the mail may have left. So `verify`
        // must know better: the mail is not handed over, and nothing about it is open.
        const report: SendReport = { outcome: "failed", smtpCode: 451, response: "" };
        if (!entries.has(id)) entries.set(id, { report, at: line.at, settled: true });
        // RK9-1440: now, because the process can die before the next check. That one tries again.
        doubtful.add(id);
        try {
          writeMissing(log);
        } catch (again) {
          console.error(`outreach-sender: could not take the handover of ${id} back in the journal`, again);
        }
        throw err;
      }
      applyLine(entries, line);
    },
    outcome: (id, report) => tryAppend({ id, at: at(), event: "outcome", report: withoutAddress(report) }),
    settled: (id) => tryAppend({ id, at: at(), event: "settled" }),
    verify,
    handToNextProcess,
    close: () => fs.closeSync(log),
  };
}
