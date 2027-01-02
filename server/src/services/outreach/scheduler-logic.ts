// RK9-194: pure scheduler/sender logic (no DB, no network) — send-window and
// warm-up-ramp math, SMTP response classification, retry backoff, and jitter.
// Kept DB-free so it is unit-testable; `scheduler.ts` is the thin DB/IO glue.

export interface OutreachSendWindow {
  tz: string;
  /** ISO weekday numbers, 1 = Monday … 7 = Sunday. */
  days: number[];
  startHour: number;
  /** Exclusive. */
  endHour: number;
}

export interface OutreachRampStep {
  fromDay: number;
  dailyCap: number;
}

/** SMTP 4xx gets this many total send attempts before the message gives up. */
export const MAX_SEND_ATTEMPTS = 3;

/** Backoff between retries, indexed by `attempts` (1st failure → index 0). */
const RETRY_DELAYS_MS = [5 * 60_000, 30 * 60_000, 120 * 60_000];

/**
 * Is `now` inside the sequence's configured send window, in its own tz?
 * `days` are ISO weekdays (1 = Monday … 7 = Sunday); `endHour` is exclusive.
 */
export function isWithinSendWindow(window: OutreachSendWindow, now: Date): boolean {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: window.tz,
    weekday: "short",
    hour: "numeric",
    hourCycle: "h23",
  }).formatToParts(now);
  const weekdayStr = parts.find((p) => p.type === "weekday")?.value ?? "";
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "-1");
  const isoWeekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(weekdayStr);
  // Intl gives 0=Sun..6=Sat; ISO weekday is 1=Mon..7=Sun.
  const iso = isoWeekday === 0 ? 7 : isoWeekday;
  if (!window.days.includes(iso)) return false;
  return hour >= window.startHour && hour < window.endHour;
}

/**
 * The cap in force right now, given the warm-up ramp and days elapsed since
 * `activatedAt`. Falls back to `dailyCap` when the sequence has never been
 * activated, has no ramp configured, or the ramp doesn't cover `now` yet
 * (all steps are still in the future — treated as "ramp not started").
 */
export function effectiveDailyCap(
  seq: { dailyCap: number; rampSchedule: OutreachRampStep[]; activatedAt: Date | null },
  now: Date,
): number {
  if (!seq.activatedAt || seq.rampSchedule.length === 0) return seq.dailyCap;
  const daysSinceActivation = Math.floor(
    (now.getTime() - seq.activatedAt.getTime()) / (24 * 60 * 60 * 1000),
  );
  const applicable = seq.rampSchedule
    .filter((step) => step.fromDay <= daysSinceActivation)
    .sort((a, b) => b.fromDay - a.fromDay)[0];
  return applicable ? applicable.dailyCap : seq.dailyCap;
}

/** How many more messages this sender identity may send today, right now. */
export function remainingDailyCapacity(
  seq: { dailyCap: number; rampSchedule: OutreachRampStep[]; activatedAt: Date | null },
  now: Date,
  sentOrQueuedTodayForIdentity: number,
): number {
  return Math.max(0, effectiveDailyCap(seq, now) - sentOrQueuedTodayForIdentity);
}

export type SmtpOutcome = "ok" | "retry" | "bounce_hard";

/** 2xx → ok, 4xx → transient (retry), 5xx → hard failure (bounce + suppress). */
export function classifySmtpCode(code: number): SmtpOutcome {
  if (code >= 200 && code < 300) return "ok";
  if (code >= 400 && code < 500) return "retry";
  return "bounce_hard";
}

/**
 * RK9-1440: the code that the mail server gave, for a person to read. The daemon
 * sends a 5xx that is not about the recipient as 451, with the real code first in
 * the text (`toSendReport`).
 */
export function mailServerCode(smtpCode: number, response: string): number {
  const original = /^\(SMTP code (\d{3})\)/.exec(response)?.[1];
  return original ? Number(original) : smtpCode;
}

/** Backoff delay before the next retry, given attempts-so-far (1-indexed). */
export function retryDelayMs(attempts: number): number {
  const index = Math.min(Math.max(attempts, 1), RETRY_DELAYS_MS.length) - 1;
  return RETRY_DELAYS_MS[index];
}

/**
 * RK9-1434: has the server already counted the failure of this try? `counted`:
 * the failures so far. A daemon from before RK9-1434 sends no number, and each
 * of its reports counts.
 */
export function isCountedAttempt(attempt: number | undefined, counted: number): boolean {
  return attempt !== undefined && attempt <= counted;
}

/** The daemon's longest pause after a message (`jitterMs`, 3 min) plus the SMTP timeouts of one message. */
const HANDOUT_LEASE_PER_ITEM_MS = 5 * 60_000;

/**
 * RK9-1399: how long a message stays off the send queue after the daemon has
 * fetched it. A report sets the real retry time or ends the message. When the
 * report is rejected or lost, only this delay stops the daemon from sending the
 * same mail again at once. The daemon polls again after the whole batch, so
 * the lease grows with the batch.
 */
export function handoutLeaseMs(limit: number): number {
  return limit * HANDOUT_LEASE_PER_ITEM_MS;
}

/** Random jitter between messages so sends don't land in a burst. */
export function jitterMs(minMs = 30_000, maxMs = 180_000, rng: () => number = Math.random): number {
  return Math.floor(minMs + rng() * (maxMs - minMs));
}

/**
 * The [start, end) of "today" in `tz`, as actual UTC instants — used to scope
 * the daily-cap count to the sequence's own send-window day rather than the
 * server's local day. Accurate to the minute; a DST-transition day may be
 * 23 or 25 hours, which is fine for a send-cap window.
 */
export function zonedDayRange(tz: string, instant: Date): { start: Date; end: Date } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(instant);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
  const wallClockAsUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  const offsetMs = wallClockAsUtc - instant.getTime();
  const dayStartWallClockAsUtc = Date.UTC(get("year"), get("month") - 1, get("day"), 0, 0, 0);
  const start = new Date(dayStartWallClockAsUtc - offsetMs);
  return { start, end: new Date(start.getTime() + 24 * 60 * 60 * 1000) };
}

/**
 * RK9-1444: the latest opening of the send window, at most a week back. The window
 * is open now when `end` is after `now`. Openings that touch (0–24 h on each day)
 * are one. Null: no day of the last week was open.
 */
export function latestSendPeriod(window: OutreachSendWindow, now: Date): { start: Date; end: Date } | null {
  const hourMs = 60 * 60 * 1000;
  const today = zonedDayRange(window.tz, now).start.getTime();
  let period: { start: Date; end: Date } | null = null;
  for (let daysAgo = 0; daysAgo <= 7; daysAgo += 1) {
    // Noon is on the right day, and has the right UTC offset, also when the clocks change that night.
    const noon = new Date(today + (12 - 24 * daysAgo) * hourMs);
    const day = zonedDayRange(window.tz, noon).start.getTime();
    const start = new Date(day + window.startHour * hourMs);
    const end = new Date(day + window.endHour * hourMs);
    const isOpenDay = isWithinSendWindow({ ...window, startHour: 0, endHour: 24 }, noon);
    if (start > now) continue;
    if (!period) {
      if (isOpenDay) period = { start, end };
    } else if (isOpenDay && end >= period.start) period.start = start;
    else break;
  }
  return period;
}
