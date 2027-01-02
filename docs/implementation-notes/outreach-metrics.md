# Outreach metrics, auto-pause, DNSBL, digest (RK9-197)

Builds on [outreach-sender.md](./outreach-sender.md) (RK9-194) and
[outreach-inbound.md](./outreach-inbound.md) (RK9-195), both already deployed
to prod. This ticket is explicitly blocked from touching ENGINE (the send
scheduler's decision logic) and INBOUND (the reply/bounce classifier) — the
only ENGINE change here is the one line the auto-pause gate needs in
`scheduler.ts`'s `runQueueDueMessages` loop.

## Why no `prom-client`

CONSTITUTION.md blocks a `pnpm-lock.yaml` change on a feature branch — same
reasoning `outreach-sender.md` gives for hand-rolling the SMTP client instead
of pulling in nodemailer. `services/outreach/metrics.ts` builds the
Prometheus text exposition format by hand (a handful of `# HELP`/`# TYPE`
lines); there's no dependency to add.

## `GET /metrics`

Root path (not under `/api`) — the conventional path a Prometheus scrape
target lives at, same reasoning `unsubscribeRoutes` gives for `/u/:token`
living outside `/api`. Bearer-gated with `OUTREACH_METRICS_API_KEY`, same
fail-closed convention as `outreach-sender.ts`'s `OUTREACH_SENDER_API_KEY`
(401 on every call when unset). Prometheus's `bearer_token_file` scrape
config option supplies the header.

Gauges/counters exposed:

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `outreach_sent_total` | counter | `company`, `sender` | Messages with `status='sent'`. An `unknown` message does not count, here or in the auto-pause (RK9-1437): nobody knows that it left, and without it the bounce rate is a little too high, so a pause comes too early and not too late. |
| `outreach_bounce_total` | counter | `type` (`bounce_hard`/`bounce_soft`) | Bounce events recorded. |
| `outreach_reply_total` | counter | — | Reply events recorded. |
| `outreach_unsubscribe_total` | counter | — | Unsubscribe events recorded. |
| `outreach_queue_depth` | gauge | — | Outreach messages with `status='queued'`, plus queued answers to prospects (RK9-1396). |
| `outreach_queue_oldest_age_seconds` | gauge | — | RK9-1437: how long the oldest queued mail of a sender that is not paused has waited. 0 when the queue is empty. Since RK9-1444 a cold message counts only the time when it could leave: the last openings of its send window (at most 7) after the last resume, without the days whose cap was used up. So it does not grow while messages wait on purpose. A message in a sequence with an invalid time zone counts its whole wait. The daemon stops all sending while the server does not take one report, and it has no other way to tell. The digest warns from 3 hours on ("Lähetysjono seisoo"). |
| `outreach_sender_paused` | gauge | `sender` | 1 if that identity is currently auto/manually paused. |
| `outreach_sender_pause_bounce` | gauge | `sender`, `org`, `reason`, `answered` (`yes`/`no`) | RK9-1368: the hard bounces behind an active `hard_bounce_rate` pause, for the alert text. Value = bounces with equal labels. No series when no bounce pause is active. |
| `outreach_approved_without_sequence` | gauge | `company` | RK9-224: `approved` messages with `sequence_id IS NULL`, or (RK9-230) whose sequence was activated and then deactivated (`active = false AND activated_at IS NOT NULL`) — the scheduler (`outreach-sender.md`) can never promote these. RK9-370: a sequence that was never activated (`activated_at IS NULL`) does not count, because creating, drafting and approving before the first activation is the normal setup order. Outside setup it should read 0; a nonzero value means a direct `POST .../messages` call bypassed sequence resolution, a sequence was deleted, or a campaign was paused on purpose — a deliberate pause raises the gauge and the digest warning until the sequence is reactivated or the messages are rejected. |
| `outreach_inbound_unrouted` | gauge | — | RK9-234: inbound mail stored with no `route_key` and no issue — the body is safe, but nobody owns it. Read it in `email_messages`; a nonzero value means an `email_routes` row is missing for that recipient. Note: the gauge counts all inbound mail, not only outreach replies. Before RK9-1203 a forged `To:` header (spam where `To` equals `From`) also produced unrouted rows, because routing ignored the SES envelope recipient; routing now falls back to `envelope_to`. |
| `outreach_inbound_reply_unmatched` | counter | — | RK9-235: replies that could not be threaded back to a message we sent, so they were dropped. Counted from `activity_log` (action `outreach.reply_unmatched`), never from process memory — a restart must not be able to report a clean zero. Metadata only; the body is not kept in phase 1. Deliberately **not** alerted on yet: this is measurement, and the daily digest carries the same number for the day. |
| `outreach_ip_listed` | gauge | `list` | 1 if the configured sending IP is listed on that DNSBL. **Only exported for a list we can currently query** (RK9-225) — a blind list exports nothing here. |
| `outreach_dnsbl_list_ok` | gauge | `list` | 1 if that list passed both canary self-tests (127.0.0.2 listed, 127.0.0.1 not listed) and answered the reputation lookup; 0 = we are blind to it, so its `outreach_ip_listed` is absent by design. |
| `outreach_dnsbl_selftest_ok` | gauge | — | 1 if the daily canary self-tests (127.0.0.2 listed, 127.0.0.1 not listed, RK9-1289) succeeded on **every** configured list; omitted entirely until the first check has run. |

### PromQL examples (AC: "vähintään PromQL-esimerkit runbookissa")

```promql
# Hard bounce rate over the last 7 days, per sender (mirrors the auto-pause rule)
sum(increase(outreach_bounce_total{type="bounce_hard"}[7d])) by (sender)
  / sum(increase(outreach_sent_total[7d])) by (sender)

# Any sender currently paused
outreach_sender_paused == 1

# Any sending IP currently on a DNSBL
outreach_ip_listed == 1

# The DNSBL checker itself has stopped working (canary should always be listed)
outreach_dnsbl_selftest_ok == 0

# We are blind to a specific list (refused query, DNS failure) — unknown, not clean
outreach_dnsbl_list_ok == 0

# Queue backing up (nothing is draining it — sender daemon down, or everything paused)
outreach_queue_depth > 50

# The queue stands still (RK9-1437). Use `for: 1h`: right after a resume an old answer to a prospect still shows.
outreach_queue_oldest_age_seconds > 3 * 3600

# An approved draft the scheduler can never send (RK9-224 — should never fire)
outreach_approved_without_sequence > 0
```

A Grafana panel is one query away from any of the above — no dashboard JSON
is checked into this repo (Grafana provisioning lives outside it); building
one from these queries is an operator follow-up, not blocked on this PR.

## Auto-pause

Rules (`services/outreach/auto-pause-logic.ts`, pure, unit-tested):

1. **≥1 spam complaint** in a rolling 7 days → pause (`spam_complaint`).
2. **≥2 hard bounces AND hard bounce rate >2%** in a rolling 7 days, once
   ≥10 sent → pause (`hard_bounce_rate`). The bounce floor is RK9-1226, see
   below.
3. **SMTP 4xx delivery-error rate >20%** in the last 24h, once ≥10 attempts →
   pause (`delivery_error_rate`).
4. **Three messages with an SMTP 4xx since the last delivered one and the last resume**, in
   the last 24h and without a minimum sample → pause (`delivery_error_rate`, RK9-1440). Our own Postfix
   gives these codes, so it is a fault of ours and not of the recipients.

Checked in that order (a single complaint is a compliance signal
regardless of volume; rules 2 and 3 need a minimum sample so 1/1 or 1/3
doesn't read as "100% bounced"). `OUTREACH_AUTO_PAUSE_MIN_SAMPLE = 10`, well
below the AC's own test scenario (3 hard bounces / 100 sent = 3%).

**Scope note on the spam-complaint rule.** The issue text also describes a
reply-body heuristic ("vastauksessa 'spam'/'älä lähetä'"). That can't be
implemented in this PR: a `reply` event's `payload` is deliberately empty
(PII minimization — see outreach-inbound.md), so no reply body text is ever
persisted for this job to scan, and adding that would mean touching
`inbound.ts`/`inbound-classify.ts` (INBOUND), which RK9-197 is blocked from
doing. The rule instead fires on the `complaint` event type, which is
already first-class (`OUTREACH_EVENT_TYPES`) and already wired to suppress
via `applyEventToProspect` — a future inbound ticket that adds the body
heuristic only needs to call `recordEvent(..., { type: "complaint" })`; this
job needs no change when it does.

**4xx delivery-error rate is an approximation, not an exact per-attempt
log.** `markMessageFailed` doesn't record an event for a transient SMTP 4xx
(it just bumps `outreach_messages.attempts`/`lastError` — see
outreach-sender.md). `auto-pause.ts#countDeliveryErrors` counts messages with
`attempts > 0` and a recent `updatedAt` as a proxy for "took a 4xx in the
window", and the rate's denominator is that count plus messages sent in the
same window. This undercounts a message retried more than once in-window
(counted once, not per-retry) and could theoretically misclassify a message
touched for an unrelated reason within the window — accepted precision loss
given the AC only requires the *pause*, not an exact rate.

**A message delivered on a retry is not an error (RK9-1124).**
`markMessageSent` leaves `attempts` as it was, so a message that took a 4xx
and then arrived used to count on both sides of the rate: 10 messages that
took one 4xx and were all delivered on the retry read as 10 errors of 20
attempts (50 %) and paused the identity. `countDeliveryErrors` now counts
only rows still waiting for a retry (`queued`) or given up after
`MAX_SEND_ATTEMPTS` (`failed`). A `rejected` row does not count either:
`rejectQueuedMessage` bumps `updatedAt` without a send attempt. The number is
therefore the share of messages not delivered after a 4xx, not a
per-transaction 4xx rate. While rows wait for their retry (5 and 30 min) they
count, so a burst can still pause before the retries succeed. The daemon
hands mail to the local Postfix, so the 4xx it reports is the relay's own or
a transport failure; a remote server's greylisting is retried inside Postfix
and never reaches this rule.

**Cadence:** `startOutreachAutoPauseCron`, default every 60s
(`OUTREACH_AUTO_PAUSE_INTERVAL_MS`), same interval as the send scheduler —
comfortably inside the AC's "<5 min" requirement. Runs whenever
`OUTREACH_AUTO_PAUSE_ENABLED` isn't explicitly `"false"` (default **on**,
unlike `OUTREACH_SENDER_ENABLED` which defaults off — a read-mostly safety
check is harmless to run even before sending is turned on).

**Gate — two places, not one.** `runQueueDueMessages` fetches all active
pauses once per tick (`listActivePauses`) and skips any sequence whose
`senderIdentity` is currently paused — before the send-window/cap checks, so
a paused identity never even counts against its own daily cap while paused.
That alone isn't enough: a message can already be `status='queued'` (from a
tick *before* the pause tripped) when the pause lands, and `listSendQueue` —
what `GET /outreach/send-queue` hands the rk9-prod sender daemon — is a
separate query with its own gate, excluding any paused identity's rows in
the `WHERE` clause (not filtered after the `LIMIT`, which would otherwise let
one paused identity's backlog starve every other identity's newer messages
out of the daemon's next poll). A message caught mid-queue by a pause simply
waits there — it's still valid, not rejected — and gets served again once
the identity is resumed.

**Resume is always an explicit human action.** `outreach_sender_pauses` has
no expiry column and nothing in this codebase ever sets `resumedAt` except
`POST /api/companies/:companyId/outreach/senders/:senderIdentity/resume`,
which is `assertBoard`-gated (agent keys cannot call it). This holds for
every auto-pause reason (since RK9-1226 also `dnsbl_listed`), including `delivery_error_rate` — the issue
text's "pause 24h" for that rule is read as "evaluate the rate over a 24h
window" (see `OUTREACH_DELIVERY_ERROR_WINDOW_HOURS`), not "auto-resume after
24h": a later, more specific instruction from the operator confirmed "resume
vaatii ihmisen eksplisiittisen komennon (API/CLI), ei aikakatkaisua" as the
binding reading.

**A resume acknowledges what tripped the pause (RK9-1116).** After a human
resumes a `hard_bounce_rate` pause, the hard-bounce count skips bounces
recorded before that pause started; the same holds for complaints after a
resumed `spam_complaint` pause (`auto-pause.ts#lastResumedAutoPauseStartedAt`).
Before this, resuming a rate pause did nothing: the bounce that tripped it
was still inside the rolling 7 days, so the next 60 s tick paused the
identity again, and the operator had to wait for the bounce to age out (the
21.9.2026 pause was resumed on 1.10.). The scope is narrow on purpose:

- Per reason. A resumed bounce pause does not acknowledge complaints, and a
  resumed complaint pause does not acknowledge bounces: the other count was
  not in that pause's `detail`.
- The bound is `pausedAt`, not `resumedAt`. A bounce or complaint recorded
  while the identity is paused counts after the resume, and a second resume
  acknowledges it. A complaint pauses again at once; since RK9-1226 a bounce
  pauses again only together with a second unacknowledged bounce.
- The comparison uses the event's `created_at`, not `occurredAt`, which a
  board user can backdate through the events route.
- The sent count keeps the full 7 days, so a synchronous 5xx (never a `sent`
  row) is not hidden. After a resume a new bounce is counted without the
  acknowledged ones, against a week of sends. Each resume therefore grants a
  fresh 2 % allowance, and since RK9-1226 one bounce on top of it (the floor
  of two); this is acceptable only because a resume is a human action.
- A resumed `delivery_error_rate` pause acknowledges the 4xx rows whose
  last attempt was before that pause started (RK9-1124; the bound is on
  `updatedAt`, which every retry bumps). Before this the queued rows that
  tripped the pause tripped it again on the next tick. A row that takes
  another 4xx after the resume counts again.
- A 4xx row whose last attempt was DURING a pause that has ended does not count,
  whatever the reason of that pause (RK9-1444). The daemon goes on with the batch
  that it holds when a pause starts, and those errors paused the identity again
  right after the resume. While the pause runs, the rows still count.
- Rule 4 starts its count again at any resume, whatever the reason of the pause
  (RK9-1440).
- Resuming a `manual` pause (the deploy cutover) acknowledges no bounce, no
  complaint and, for rule 3, no 4xx row from before the pause. The
  filter is the pause `reason`; a board user who pauses by hand with an
  automatic reason gets the automatic behaviour on resume.
- Residue: an event committed in the few milliseconds between a tick's
  counts and its pause INSERT is before `pausedAt` without being in `detail`.

**Placeholder addresses (RK9-1116).** `recipient-domain.ts` holds a short
list of template-filler domains (`mysite.com`, `example.com`, ...).
`checkRecipientDomain` returns `unresolvable / placeholder_domain` for them
without a DNS lookup, so drafting skips the prospect and the scheduler
rejects an already approved message; `extractGenericEmail` skips them during
enrichment. Cause: `contact@mysite.com`, a Wix template's default address
scraped from a prospect's unfinished site, has a working MX and bounced with
`550 not a valid user` on 9.12.2026, which paused `rk9@outreach.rk9.fi` at
1 bounce of 10 sent.

**Telegram alerting for pauses goes through Alertmanager, not a new Node
integration.** `outreach_sender_paused`/`outreach_bounce_total` are the
signal; an Alertmanager rule (in `rk9-infra`, a separate repo — not this
one, same as `CIWorkflowFailed`) fires `OutreachSenderPaused`/
`OutreachBounceHigh` into the existing rk9claude → Telegram pipeline.
Reference rule (apply as a follow-up in rk9-infra, not part of this PR):

```yaml
groups:
  - name: outreach
    rules:
      - alert: OutreachSenderPaused
        expr: outreach_sender_paused == 1
        for: 1m
        labels: { severity: warning }
        annotations:
          # RK9-1368: names the bounces behind a bounce pause; adds nothing for other pauses.
          summary: 'Outreach sender {{ $labels.sender }} is auto-paused{{ range $i, $b := query (printf "outreach_sender_pause_bounce{sender=%q}" $labels.sender) }}{{ if $i }};{{ else }}. Palautukset:{{ end }} "{{ $b.Labels.org }}", {{ $b.Labels.reason }}{{ if eq $b.Labels.answered "yes" }} (vastasi palautuksen jälkeen){{ end }}{{ end }}'
      - alert: OutreachBounceHigh
        expr: |
          sum(increase(outreach_bounce_total{type="bounce_hard"}[7d])) by (sender)
            / sum(increase(outreach_sent_total[7d])) by (sender) > 0.02
        for: 5m
        labels: { severity: warning }
        annotations:
          summary: "Outreach hard-bounce rate for {{ $labels.sender }} exceeds 2% (7d)"
      - alert: OutreachIpListed
        expr: outreach_ip_listed == 1
        for: 5m
        labels: { severity: critical }
        annotations:
          summary: "Outreach sending IP is listed on {{ $labels.list }}"
      - alert: OutreachDnsblSelfTestFailing
        expr: outreach_dnsbl_selftest_ok == 0
        for: 1h
        labels: { severity: warning }
        annotations:
          summary: "Outreach DNSBL checker's canary self-test is failing — results below are not trustworthy"
      - alert: OutreachDnsblListBlind
        expr: outreach_dnsbl_list_ok == 0
        for: 6h
        labels: { severity: warning }
        annotations:
          summary: "Outreach DNSBL {{ $labels.list }} cannot be queried — that list's reputation is unknown, not clean"
```

`OutreachIpListed` stays a bare `outreach_ip_listed == 1` because the exporter
already refuses to publish an untrustworthy verdict (see below) — the alert
rule needs no gating expression.

## Side-fix: the scheduler's advisory lock never actually locked

While building the first real-Postgres test this codebase has had for
`queueDueMessages`/`listSendQueue`
(`server/src/__tests__/outreach-scheduler-pause-gate.test.ts`), the pause
gate appeared to work — but so did a fully-unpaused control case, which it
shouldn't have. Root cause, pre-dating this PR (RK9-194):
`tryAcquireSchedulerLock` read `(result as { rows? }).rows?.[0]?.locked`, but
`@paperclipai/db`'s client is `drizzle-orm/postgres-js`, whose `execute()`
returns the row array directly — there is no `.rows` wrapper (that shape is
node-postgres's, a different driver). `rows` was always `undefined`, so the
lock check always returned `false`, and every tick logged "already holds the
lock" and skipped — the scheduler has never promoted a single message to
`queued` in this environment. Fixed as a one-line result-parsing correction
(`server/src/services/outreach/scheduler.ts`, `tryAcquireSchedulerLock`); no
send-decision policy (window/cap/ramp/retry) changed. Flagged prominently
here and in the PR because it means RK9-194's scheduler has been silently
non-functional since it shipped, invisible until now because
`OUTREACH_SENDER_ENABLED` defaults off and no prior test exercised it
against a real database.

**One hard bounce never pauses (RK9-1226).** At ten sends a day the 7-day
window holds at most ~49 sends, so one bounce was always above 2 % (1/40 =
2.5 %). `rk9@outreach.rk9.fi` paused on 9.12.2026 and twice on 14.12.2026,
each time for a single `550 user unknown`, and each pause waited for a human
resume. `OUTREACH_HARD_BOUNCE_MIN_COUNT = 2` now has to be met as well as the
rate, so one dead mailbox is a list-quality signal and two in a week are a
reputation signal. Operator decision 15.12.2026 (the rule lowers a send gate,
valtakirja level 3). The floor stacks with the resume acknowledgement above:
after a resumed `hard_bounce_rate` pause, two NEW bounces are needed. A spam
complaint still pauses at once, and so does a DNSBL listing (next section).
The pause `detail` records `minHardBounceCount`.

**A bounce that the recipient answered does not count (RK9-1368).** On
23.12.2026 a recipient's server accepted a message (`250 OK`), sent a failure
report a second later (`Action: failed`, `Status: 5.0.0`, no
`Diagnostic-Code`), and the company answered the message the same afternoon.
The bounce was the second of the week and paused `rk9@outreach.rk9.fi`. The
address probably forwards to several mailboxes and one of them is missing (not
verified).

`bounces.ts#tallyHardBounces` now leaves out a hard bounce when the same
prospect answered the same message after the bounce was recorded. The
threshold (2 bounces, 7 days) is unchanged, the bounce event and the
suppression entry stay, and nothing resumes on its own: an answer that arrives
while the identity is paused only changes the texts below.

The rule therefore helps only when the answer arrives before the second
counted bounce. It would NOT have prevented the pause of 23.12.2026: the false
bounce was already the second of the week, and the answer came hours
later. In that order the pause stays until a human resumes it, and the texts
below tell the human that the recipient answered.

The rule loosens a send gate, so the answer needs positive evidence.
`inbound-classify.ts#isHumanThreadReply` checks it when the mail arrives, and
the `reply` event then carries `payload.humanThreadReply: true`:

- No automation sign on any raw header line (`hasAutomationSign`; a repeated
  header counts) and not a `multipart/report`.
- The sender is the prospect's exact address. Another address on the same
  domain counts only when the domain is known to be the company's own: the
  stored website (`enrichment.website.url` or `source_url`) is on exactly that
  domain, and the domain is not a known mailbox provider (`welho.com`,
  `gmail.com`, …; `isCompanyOwnDomain`).
- The domain of the prospect's address, or a subdomain of it, signed the mail with DKIM
  (`verifiedDkimDomain`). rk9-prod's Postfix never rejects on SPF or DKIM, and
  an agent key can read every Message-ID and subject, so a bare `From:` proves
  nothing. Only the first result of the topmost `Authentication-Results` header
  counts: OpenDKIM copies the signer's `i=` text into the header without
  quoting, so later text can imitate a pass for any domain. SPF does not count,
  because the relay deletes its own SPF header (see `outreach-inbound.md`). The
  reply of 23.12.2026 that started this rule was signed by the company's domain.
- The prospect still has the address the message went to. An agent key can edit
  the address, so the approval fingerprint (`approved_content_hash`, RK9-475)
  must match with the current one.
- The subject is `Re:`/`VS:`/`SV:`/`AW:` plus our own subject. Autoresponders
  and home-made failure notices use other subjects.

In doubt the bounce counts, and a human still resumes the pause. This applies
to a reply from another domain, from a colleague when the company's website is
not known, with a rewritten subject, or without a DKIM
signature of the company's own domain (for example Microsoft 365 with only the
default `onmicrosoft.com` key). It also applies when another domain signed the
mail first, and to a domain with ä or ö (`header.d` has the `xn--` form). "Same thread" means the same message: `outreach_messages.in_reply_to` is empty on
every row so far, so each message starts its own thread. The events API
refuses the `humanThreadReply` key (400), because an agent key may post
`reply` events and could otherwise switch the pause rule off. Replies recorded
before RK9-1368 have no marker and clear nothing.

**The pause names its bounces (RK9-1368).** `detail.hardBounceEventIds` holds
the event ids (at most 20) and `detail.answeredHardBounceCount` the bounces
left out. `detail` is copied to the activity log of every company that uses the
identity, so it holds no names. `listPauseBounces` looks the names up for the
two key-gated readers: the `outreach_sender_pause_bounce` metric, which the
`OutreachSenderPaused` rule above puts into the Telegram alert, and the daily
digest. The reason comes from a closed Finnish vocabulary plus the SMTP codes
(`describeBounceReason`): the remote server's text can hold a personal
address, and rk9claude feeds the alert text to an LLM. The company name is
cut to one line of letters, digits and name punctuation, without addresses and
links (`displayOrgName`), because agent keys can write it too. The rule
puts the name in quotes, and a name cannot hold a quote: it is data, not an
instruction to the LLM. "palvelin ei kertonut
syytä" is the look of a false bounce. The alert text changes only after the
rule is updated on skynet (`~/.claude/hosts/skynet/outreach-metrics/`); the
digest needs nothing.

**Option 2 of RK9-1226 (a per-address check before drafting) is built but off
(RK9-1288).** The MX check above already rejects dead domains; the three
bounces of 9.–14.12. were live domains with a dead mailbox, which only an
SMTP `RCPT TO` probe can see. It must not run from rk9-prod, the sending IP.
See [outreach-mailbox-probe.md](./outreach-mailbox-probe.md).

## DNSBL check

`services/outreach/dnsbl.ts`. Pure `node:dns/promises` — no dependency.
Queries `<reversed-octets>.<list>` (e.g. `2.0.0.127.zen.spamhaus.org`); an
A-record **inside `127.0.0.0/8` but outside `127.255.255.0/24`** means
"listed" (see "Error codes are not listings" below). Runs daily
(`OUTREACH_DNSBL_ENABLED`, default on) plus once ~60s after boot so the
gauges aren't empty for up to a day after a fresh deploy.

**The AC's "hälyttää testilistauksella (127.0.0.2)" is a self-test, not a
reputation check.** `127.0.0.2` is the industry-standard canary address
every real DNSBL is required to list. The checker queries it daily
regardless of whether a production IP is configured; a `false` result means
the check mechanism itself is broken (DNS egress, wrong query construction),
surfaced as `outreach_dnsbl_selftest_ok`. The real reputation check
(`outreach_ip_listed`) only runs when `OUTREACH_DNSBL_CHECK_IP` (rk9-prod's
outbound address) is configured.

**A listing pauses every sender identity (RK9-1226).** Before this, a
listing only set `outreach_ip_listed` and fired the `OutreachIpListed`
alert; sending went on. Now `startOutreachDnsblCron` gets an `onListed`
handler (`server/src/index.ts`), and a listing on a trustworthy list (canary
ok, lookup not refused) calls `auto-pause.ts#pauseAllSendersForDnsblListing`.
It pauses every identity in `outreach_sequences` with reason `dnsbl_listed`
and `detail = { productionIp, listedOn }`. All identities leave through the
same rk9-prod IP, so the listing hurts each of them. An identity that is
already paused keeps its original pause. Resume is a human action like the
other reasons. A handler failure is logged and does not drop the listing
from the gauge. `dnsbl_listed` is a new value in `OUTREACH_PAUSE_REASONS`;
the column is free text, so there is no migration.

**RK9-1289 follow-ups** (Medium and Low findings of the RK9-1226 verifier):

- **Negative canary.** The check also queries `127.0.0.1`
  (`OUTREACH_DNSBL_NEGATIVE_CANARY_IP`), which RFC 5782 §5 says no list may
  list. A list that answers "listed" there, or whose lookup fails, is not
  trustworthy (`dnsbl.ts#isDnsblListTrustworthy`): it gets
  `outreach_dnsbl_list_ok 0`, no `outreach_ip_listed`, a failed
  `outreach_dnsbl_selftest_ok`, and it never pauses anyone. Before this, a list
  or sinkhole resolver that "lists the whole world" paused every sender every
  day. The digest names it as "listaa myös 127.0.0.1".
- **A listed IP does not send after a resume.** `dnsbl.ts#currentDnsblListing`
  returns the last check's trustworthy listing. The 60 s auto-pause tick
  (`runOutreachAutoPauseCheck`) pauses any running identity with
  `dnsbl_listed` while it is non-null: one resumed from a bounce pause the
  listing found already in place, one resumed from a `dnsbl_listed` pause, and
  one added after the check. The resume route refuses with
  `409 { error: "dnsbl_listed", productionIp, listedOn }` while the listing
  stands. The pause therefore lasts until a check finds the IP delisted: the
  next daily run, or the run ~60 s after a restart (the state is in-process).
  A check writes its whole state in one synchronous step after all lookups,
  so the tick never sees today's canary results mixed with yesterday's
  reputation results.
- **Known gaps** (Low, left as they are): for ~60 s after a restart the
  state is empty, so a resume goes through and a listed IP can send until
  the initial check pauses again; an identity added while the listing stands
  can send until the next 60 s tick; a transient 127.0.0.1 lookup failure
  makes that list untrustworthy for the day. An on-demand recheck from the
  resume route was tried and removed: a recheck with one failed lookup
  replaced the trustworthy listing in the shared state, so the next resume
  went through while the IP was still listed (RK9-1322 tracks a sticky
  listing that only a clean recheck can clear).
- **Activity log.** Every automatic pause (rate rules, DNSBL tick, daily
  DNSBL mass pause) writes `outreach.sender.paused` with `actorType: system`,
  `actorId` `outreach-auto-pause` or `outreach-dnsbl-check`, and
  `details.automatic: true`. A pause has no company, so the row goes to every
  company whose sequences use the identity. A failed write is logged and does
  not undo the pause.
- **Handler timeout.** The check sets `checkedAt` and the results before it
  calls `onListed`, and waits for the handler at most 30 s
  (`OUTREACH_DNSBL_ON_LISTED_TIMEOUT_MS`). A hanging DB call no longer leaves
  the state on the previous day, and the tick pauses the senders from the
  in-process listing either way.

### Error codes are not listings (RK9-225)

A DNSBL answers *query errors* with an A-record too, in the reserved
`127.255.255.0/24` range: `127.255.255.254` = "open resolver",
`127.255.255.255` = rate-limited, `127.255.255.252/.253` = malformed query or
missing DQS key. paperclip-01 resolves through a public resolver, so **every**
Spamhaus query — including the `127.0.0.2` canary — came back
`127.255.255.254`. The original code read any A-record as a listing, so the
daily check fired the critical `OutreachIpListed` alert every day from 14.9. to
16.9.2026 while the authoritative answer was "not listed", and
`outreach_dnsbl_selftest_ok` read `1` because the canary "was listed" too. The
self-test was structurally unable to catch the failure it exists to catch.

Three rules now hold:

1. **Classification.** `127.255.255.x` → `error: "query_refused:<code>"`,
   `listed: false`. Anything outside `127.0.0.0/8` (captive portal, wildcard
   DNS) → `error: "unexpected_answer:<codes>"`. Only a genuine `127.0.0.x`
   answer is a listing.
2. **Authoritative retry.** A refused query is retried once against the list's
   own nameservers (`resolveNs` → `Resolver.setServers`), resolved once per
   process. Spamhaus answers us directly there, so zen works again today
   without a DQS key. If that path is ever blocked too, the documented fix is a
   free Spamhaus DQS key and querying `<key>.zen.dq.spamhaus.net` — the list
   names are already env-configurable (`OUTREACH_DNSBL_LISTS`).
3. **Blind is not clean.** The canary runs against **every** configured list,
   not just the first. A list whose canary failed, or whose reputation lookup
   was refused, exports no `outreach_ip_listed` at all and exports
   `outreach_dnsbl_list_ok 0`. An unanswerable list can therefore never look
   healthy and can never fire a listing alert; it fires `OutreachDnsblListBlind`
   instead.

The daily digest reports listings and blind lists on separate parts of one
`DNSBL …` line, and the line is omitted entirely when everything is clean.

State is **in-process, not persisted** — a server restart means the gauges
read as momentarily stale/unknown until the next tick (≤24h), which is an
acceptable gap for a reputation signal that changes on the order of hours to
days, not the auto-pause path (which does persist, because it gates real
sending).

## Daily digest

`GET /api/outreach/digest` (bearer-gated, same `OUTREACH_METRICS_API_KEY` as
`/metrics`) returns per-sender-identity counts for the current Europe/Helsinki
calendar day (sent/bounce/replies/unsubscribes/effective ramp cap/paused) plus
a ready-to-send Finnish `text` field. RK9-224: also `approvedWithoutSequenceTotal`
(the same count as `outreach_approved_without_sequence`, summed across
companies) — nonzero adds a `⚠️ N hyväksyttyä viestiä ilman aktiivista sekvenssiä` line
to `text`, omitted entirely on a quiet day.
RK9-1023: `openRepliesTotal` counts and `openReplies` lists (oldest 5) the open reply issues that have no answer yet, and
`text` shows them on its second line (see outreach-inbound.md).
RK9-272: `openOptOutReviews` lists the open issues of opt-out requests that a human must apply. `text` shows them before
the open replies, and the line stays until the issues are closed.
RK9-1434: `text` also names the open issues about mails that may or may not have left (see outreach-sender.md).
RK9-842: optional `?date=YYYY-MM-DD` (Europe/Helsinki) returns the sent/bounce/reply/unsubscribe
counts, `replyUnmatchedToday` and the ramp cap for that day, and `text` starts with
`Outreach-digest <date>:`. Pauses, DNSBL, open replies and the other totals are always
the current state. An invalid value returns 400.
The cap is recomputed from the sequence's present `dailyCap`, `rampSchedule` and `activatedAt`, not
read from history: a day before the latest activation shows the full `dailyCap`.

**This repo does not call the Telegram API.** The issue text explicitly names
`rk9_telegram_send`/`bin/rk9-telegram.lib.sh` — a host-level bash helper that
lives in the operator's `~/.claude` config (`rk9-ai/claude-config`), not this
repo, same "ops step, not a repo change" precedent RK9-194/195 set for
deploying the sender daemon / turning on inbound. The follow-up host script
(paperclip-01, per `hosts/paperclip/README.md`'s convention for scheduled
host scripts) is a two-liner:

```bash
#!/usr/bin/env bash
set -euo pipefail
. "$HOME/.claude/bin/rk9-telegram.lib.sh"
text=$(curl -sf -H "Authorization: Bearer ${OUTREACH_METRICS_API_KEY}" \
  http://localhost:3100/api/outreach/digest | jq -r .text)
rk9_telegram_send "$text"
```

...scheduled at 08:00 Europe/Helsinki (systemd timer or cron with `TZ` set).
Writing and installing that script/timer is a follow-up in
`~/.claude/hosts/paperclip/` — out of scope for this repo PR, same as
RK9-194's sender-daemon systemd unit.

## Live verification (operator, after merge)

Scheduler/sender are off in dev (`OUTREACH_SENDER_ENABLED` unset) — simulate
via the existing events API, not real sends:

```bash
# 3 hard bounces against a real message id, from a sequence with a real senderIdentity
for i in 1 2 3; do
  curl -X POST http://localhost:3100/api/companies/$CID/outreach/events \
    -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
    -d '{"prospectId":"'$PID'","messageId":"'$MID'","type":"bounce_hard"}'
done
# then, within ~1 auto-pause tick (≤60s):
curl -H "Authorization: Bearer $METRICS_KEY" http://localhost:3100/metrics | grep outreach_sender_paused
curl -H "Authorization: Bearer $TOKEN" http://localhost:3100/api/companies/$CID/outreach/senders/pauses
```

Note: 3 events against the *same* message id/prospect only produces one
`sent` count in the denominator (a real 3-hard-bounce/100-sent test needs 100
distinct sent messages and 3 distinct hard-bounce events — the AC's number,
not a shortcut this smoke test takes).
