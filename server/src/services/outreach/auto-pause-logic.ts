// RK9-197: pure auto-pause rule evaluation — no DB, no network. The DB
// orchestration (counting events/messages per sender identity, writing the
// pause row) lives in `auto-pause.ts`; this module only decides, given
// already-counted numbers, whether a sender identity should be paused.
//
// The three rules from the issue text and one later one, in the order they're checked:
//   1. >=1 spam complaint (rolling 7d)              -> pause, reason "spam_complaint"
//   2. >=2 hard bounces AND hard bounce rate >2% (rolling 7d) -> pause, reason "hard_bounce_rate"
//   3. SMTP 4xx delivery-error rate >20% (last 24h)  -> pause, reason "delivery_error_rate"
//   4. >=3 messages with a 4xx since the last delivered one (last 24h) -> pause, same reason (RK9-1440)
// A single spam complaint is checked first and unconditionally — one
// complaint is a compliance signal regardless of volume, unlike the two
// rate-based rules which need a minimum sample so a single early bounce out
// of one send doesn't read as a 100% rate.
//
// RK9-1226: the hard-bounce rule also needs at least two hard bounces. At
// ten sends a day the 7-day window holds at most ~49 sends, so one bounce is
// always above 2 % (1/40 = 2.5 %): every dead mailbox paused the identity
// until a human resumed it (9.12. and twice on 14.12.2026, each time one
// `550 user unknown`). One dead address is a list-quality signal, not a
// reputation signal; two in a week is. Operator decision 15.12.2026. A spam
// complaint still pauses at once, and so does a DNSBL listing (`dnsbl.ts`,
// not this module).
import type { OutreachPauseReason } from "@paperclipai/shared";

/** >2% hard bounce rate over the rolling window pauses the identity. */
export const OUTREACH_HARD_BOUNCE_RATE_THRESHOLD = 0.02;
/**
 * RK9-1226: the hard-bounce rule needs at least this many hard bounces in the
 * rolling window, on top of the rate. One bounce alone never pauses.
 */
export const OUTREACH_HARD_BOUNCE_MIN_COUNT = 2;
/** >20% SMTP 4xx rate over the delivery-error window pauses the identity. */
export const OUTREACH_DELIVERY_ERROR_RATE_THRESHOLD = 0.2;
/**
 * RK9-1440: so many different messages in a row that the relay did not take pause the
 * identity without a minimum sample. The relay is our own Postfix, so this is a fault
 * of it or of its settings, and each message has only `MAX_SEND_ATTEMPTS` tries. The
 * third try comes at the earliest 35 minutes after the first. So no message is used up
 * when three of the identity fail within that time.
 */
export const OUTREACH_DELIVERY_ERRORS_IN_A_ROW = 3;
/** Rolling window for the hard-bounce and spam-complaint rules. */
export const OUTREACH_AUTO_PAUSE_ROLLING_DAYS = 7;
/** Window for the 4xx delivery-error rule — shorter than the other two so a burst of transient rejects doesn't wait a week to matter (and doesn't get diluted by a week of otherwise-clean sends). */
export const OUTREACH_DELIVERY_ERROR_WINDOW_HOURS = 24;
/**
 * Neither rate rule fires below this many samples — otherwise 1 bounce out
 * of 1 send (100%) or 1 out of 3 (33%) would pause an identity that has
 * barely started sending. The AC's own test scenario (3 hard bounces / 100
 * sent = 3%) clears this floor comfortably.
 */
export const OUTREACH_AUTO_PAUSE_MIN_SAMPLE = 10;

export interface OutreachAutoPauseWindowCounts {
  /** Messages with status='sent' in the rolling window. */
  sentCount: number;
  /** `bounce_hard` events in the rolling window, without those the prospect answered afterwards (RK9-1368, `bounces.ts`). */
  hardBounceCount: number;
  /** `complaint` events in the rolling window. */
  complaintCount: number;
  /** Messages that took an SMTP 4xx in the delivery-error window and are NOT delivered: still waiting for a retry, or given up (RK9-1124). */
  deliveryErrorCount: number;
  /** sentCount + deliveryErrorCount within the delivery-error window — the denominator for the 4xx rate (see auto-pause.ts for why this is an approximation). */
  deliveryAttemptCount: number;
  /** The part of `deliveryErrorCount` whose last attempt came after the last delivered message and the last resume. */
  deliveryErrorsInARow: number;
}

export interface OutreachAutoPauseDecision {
  shouldPause: boolean;
  reason: OutreachPauseReason | null;
  /** Rule snapshot for operator triage — stored verbatim in `outreach_sender_pauses.detail`. */
  detail: Record<string, unknown>;
}

const NO_PAUSE: OutreachAutoPauseDecision = { shouldPause: false, reason: null, detail: {} };

export function evaluateAutoPause(counts: OutreachAutoPauseWindowCounts): OutreachAutoPauseDecision {
  if (counts.complaintCount >= 1) {
    return {
      shouldPause: true,
      reason: "spam_complaint",
      detail: { complaintCount: counts.complaintCount, windowDays: OUTREACH_AUTO_PAUSE_ROLLING_DAYS },
    };
  }

  if (counts.sentCount >= OUTREACH_AUTO_PAUSE_MIN_SAMPLE && counts.hardBounceCount >= OUTREACH_HARD_BOUNCE_MIN_COUNT) {
    const hardBounceRate = counts.hardBounceCount / counts.sentCount;
    if (hardBounceRate > OUTREACH_HARD_BOUNCE_RATE_THRESHOLD) {
      return {
        shouldPause: true,
        reason: "hard_bounce_rate",
        detail: {
          hardBounceRate,
          hardBounceCount: counts.hardBounceCount,
          sentCount: counts.sentCount,
          thresholdRate: OUTREACH_HARD_BOUNCE_RATE_THRESHOLD,
          minHardBounceCount: OUTREACH_HARD_BOUNCE_MIN_COUNT,
          windowDays: OUTREACH_AUTO_PAUSE_ROLLING_DAYS,
        },
      };
    }
  }

  if (counts.deliveryAttemptCount >= OUTREACH_AUTO_PAUSE_MIN_SAMPLE) {
    const deliveryErrorRate = counts.deliveryErrorCount / counts.deliveryAttemptCount;
    if (deliveryErrorRate > OUTREACH_DELIVERY_ERROR_RATE_THRESHOLD) {
      return {
        shouldPause: true,
        reason: "delivery_error_rate",
        detail: {
          deliveryErrorRate,
          deliveryErrorCount: counts.deliveryErrorCount,
          deliveryAttemptCount: counts.deliveryAttemptCount,
          thresholdRate: OUTREACH_DELIVERY_ERROR_RATE_THRESHOLD,
          windowHours: OUTREACH_DELIVERY_ERROR_WINDOW_HOURS,
        },
      };
    }
  }

  if (counts.deliveryErrorsInARow >= OUTREACH_DELIVERY_ERRORS_IN_A_ROW) {
    return {
      shouldPause: true,
      reason: "delivery_error_rate",
      detail: {
        deliveryErrorsInARow: counts.deliveryErrorsInARow,
        deliveryErrorCount: counts.deliveryErrorCount,
        deliveryAttemptCount: counts.deliveryAttemptCount,
        windowHours: OUTREACH_DELIVERY_ERROR_WINDOW_HOURS,
      },
    };
  }

  return NO_PAUSE;
}
