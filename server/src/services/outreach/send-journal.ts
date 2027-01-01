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

/** The file is not the one that this process writes to. Only a new process can read the right one. */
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
  /**
   * Throws when the line is not on the disk: then the mail must not be handed
   * over. `JournalReplacedError`: no later call can work either.
   */
  handover(id: string): void;
  outcome(id: string, report: SendReport): void;
  settled(id: string): void;
  /**
   * For the end of the process: when the file is no longer this process's own,
   * puts what the process knows into the file that the next one reads. False: the
   * next process would send a mail again whose report is still open.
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

function read(file: string): Map<string, Entry> {
  const entries = new Map<string, Entry>();
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
    // `openSendJournal` always leaves at least a line break.
    if (!text) console.error(`outreach-sender: WARNING ${file} is empty, so somebody or a full disk cleared it. ${LOST_MEMORY}`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    console.error(`outreach-sender: WARNING ${file} does not exist. This is normal only at the first start. ${LOST_MEMORY}`);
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
      console.error(`outreach-sender: skipped the last journal line, which a crash has cut (${line.length} characters)`);
    } else {
      console.error(
        `outreach-sender: WARNING journal line ${index + 1} of ${lines.length} is damaged (${line.length} characters). ${LOST_MEMORY}`,
      );
    }
  }
  return entries;
}

const toLine = (line: JournalLine) => `${JSON.stringify(line)}\n`;

function toLines(id: string, { report, at, settled }: Entry): string {
  const outcome = toLine({ id, at, event: "outcome", report: withoutResponse(report) });
  return settled ? outcome + toLine({ id, at, event: "settled" }) : outcome;
}

function withoutResponse(report: SendReport): SendReport {
  return report.outcome === "failed" ? { ...report, response: "" } : report;
}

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
  /** What the file should hold. It outlives the file, which somebody can remove. */
  const entries = read(file);
  let kept = "";
  for (const [id, entry] of entries) {
    const { report, at, settled } = entry;
    if (settled && (!isFinal(report) || at < oldest)) {
      entries.delete(id);
      continue;
    }
    if (isFinal(report)) finished.set(id, report);
    if (!settled) unreported.set(id, report);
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
  function handToNextProcess(): boolean {
    let next: number | undefined;
    try {
      const current = fs.statSync(file, { throwIfNoEntry: false });
      if (current?.ino === inode) return true;
      const known = current ? read(file) : new Map<string, Entry>();
      let lines = "\n";
      for (const [id, entry] of entries) {
        const other = known.get(id);
        // Another process can have sent the mail after this one failed to.
        if (other && isFinal(other.report) && !isFinal(entry.report)) continue;
        lines += toLines(id, entry);
      }
      next = fs.openSync(file, "a", 0o600);
      fs.writeFileSync(next, lines);
      fs.fsyncSync(next);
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
    handover: (id) => {
      assertStillTheFile();
      const line: JournalLine = { id, at: at(), event: "handover" };
      append(line);
      applyLine(entries, line);
    },
    outcome: (id, report) => tryAppend({ id, at: at(), event: "outcome", report: withoutResponse(report) }),
    settled: (id) => tryAppend({ id, at: at(), event: "settled" }),
    handToNextProcess,
    close: () => fs.closeSync(log),
  };
}
