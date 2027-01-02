# Sequence engine: scheduler, warm-up ramp, SMTP send, unsubscribe (RK9-194)

Builds on [outreach-data-model.md](./outreach-data-model.md) (RK9-193) and
[outreach-enrichment.md](./outreach-enrichment.md) (RK9-196). This ticket adds
the piece those two explicitly left out: **dispatch**. An `approved` message
now actually leaves the building.

## Why two processes, not one

Paperclip's server runs on paperclip-01. Postfix (RK9-192) runs on rk9-prod
and is **loopback-only** — it never accepts a relay connection from another
host, on purpose (no path from a compromised paperclip-01 to the real MTA
except through code we control). So sending splits into two pieces:

1. **Scheduler** (`server/src/services/outreach/scheduler.ts`, in the main
   Paperclip process, gated by `OUTREACH_SENDER_ENABLED`) — the "when and how
   many" decision. Once a minute it promotes `approved` → `queued` for every
   active sequence whose send window is open, up to the sender identity's
   ramp-adjusted daily cap. It has the DB, so it also composes the full raw
   RFC 5322 message (`message-format.ts`) and does the
   suppression/contactability re-check when the daemon fetches a message, and
   again right before the daemon sends it (RK9-1437 below) — "tarkistus
   lähetyshetkellä, ei vain importissa" per the AC.
2. **`outreach-sender` daemon** (`server/scripts/outreach-sender.ts`, runs on
   rk9-prod) — the "how" of actually talking to Postfix. No DB access at all:
   it polls `GET /api/outreach/send-queue` (bearer `OUTREACH_SENDER_API_KEY`),
   dials `localhost:25` with a hand-rolled SMTP client
   (`services/outreach/smtp-client.ts`, `node:net` only), sleeps a random
   30–180s jitter between messages, and reports the outcome to
   `POST /api/outreach/messages/:id/report`.

Deploying the daemon itself (systemd unit, env file, the
`OUTREACH_SENDER_API_KEY` secret) is an rk9-prod host operation, not a repo
change — document those steps in `~/.claude/hosts/rk9-prod/` per the
CLAUDE.md convention, not here.

## Why no nodemailer

CONSTITUTION.md: a pre-commit hook blocks any `pnpm-lock.yaml` change on a
feature branch (verified: RK9-196's Claude-drafting commit added zero
dependencies and used raw `fetch` for the same reason — see `draft.ts`). The
SMTP dialog needed here is small (EHLO/MAIL FROM/RCPT TO/DATA/QUIT, no
auth, no TLS — Postfix is loopback-only) so `smtp-client.ts` implements it
directly over `node:net`.

## Daily cap is per sender identity, not per sequence

`outreach_sequences.sender_identity` is free text (e.g. `outreach@saatavilla.fi`);
nothing stops two sequences — same or different company — from sharing one.
The scheduler counts the messages sent today and the `queued` ones **joined across
all sequences with that identity** (`countUsedCapacity` and `countReservedCapacity`
in `scheduler.ts`; the queue checks the cap again, see the RK9-1444 addendum),
so the cap is enforced against the identity, matching the AC ("päiväkatto per
lähettäjäidentiteetti"), not against whichever sequence happens to ask first.
A tick sees the messages that it has just queued for another sequence, because it
is one transaction. So two active sequences sharing an identity can't jointly blow
past the cap within one tick.

"Today" is computed in the **sequence's own send-window timezone**
(`zonedDayRange` in `scheduler-logic.ts`), not the server's local day —
otherwise a send near local midnight could double- or under-count depending
on where paperclip-01 happens to live.

## Warm-up ramp epoch

`outreach_sequences.activated_at` (migration `9008`) is set the moment
`active` flips `false → true` (`updateSequence` in `sequences.ts`, guarded in
the same SQL statement so it's race-free) and is **reset**, not preserved, on
every reactivation — pausing a sequence and resuming it later restarts the
ramp from week 1 rather than continuing where it left off. `effectiveDailyCap`
picks the ramp step with the largest `fromDay` that has already elapsed,
falling back to the sequence's own `dailyCap` once the ramp is exhausted (or
if there is no ramp / the sequence was never activated).

## Message state machine — no changes needed

RK9-193's `approved → queued → sent/failed`, `failed → queued` transitions
(`logic.ts#MESSAGE_TRANSITIONS`) already cover everything this ticket needs.
A transient SMTP 4xx does **not** move a message out of `queued` at all — it
just bumps `attempts`/`next_retry_at` (`markMessageFailed` in `scheduler.ts`)
so the send-queue query skips it until the backoff elapses. Only a genuine
5xx (`bounce_hard` event, global suppression via the existing `recordEvent`
path) or exhausting `MAX_SEND_ATTEMPTS` (3) makes it terminal `failed`.

## One-click unsubscribe

`unsubscribe_token` (migration `9008`, nullable + partial unique index) is
assigned lazily — at queue time if missing, so messages drafted before this
ticket shipped still get one the first time they're queued. `GET/POST
/u/:token` (`routes/unsubscribe.ts`) is mounted directly on `app`, not under
`/api`, and never calls `assertCompanyAccess`/`assertBoard` — same pattern as
`resend-inbound.ts`/`ses-inbound.ts`. An unknown or already-used token still
returns the same 200 confirmation page (no token-guessing oracle), and a DB
failure is logged, never surfaced to the prospect. `List-Unsubscribe` /
`List-Unsubscribe-Post: List-Unsubscribe=One-Click` (RFC 8058) are always set
(`message-format.ts#buildUnsubscribeHeaders`) so a compliant mail client can
unsubscribe without ever visiting the link.

The opt-out is about the address that the mail went to. The prospect's present address
goes on the list too (RK9-1444 addendum).

The HTTPS link is the only target in `List-Unsubscribe` since RK9-272. Before
that, the header also had `mailto:unsub@<domain>`, which depends on the sender's
mail authentication: see "Mail to `unsub@`" in
[outreach-inbound.md](outreach-inbound.md). The recipient has three working
channels: the header link, the link in the footer, and a reply to the message.

## What's out of scope here

- Actually installing the daemon + Postfix relay on rk9-prod (ops step, not
  code — see the host doc pointer above).
- `outreach@<domain>` inbound processing — a reply/bounce arriving at that
  mailbox is [RK9-195](../../RK9/issues/RK9-195)'s stop-on-reply work, not
  this ticket's.
- Metrics/auto-pause dashboards — [RK9-197](../../RK9/issues/RK9-197).

## Tests

- `server/src/__tests__/outreach-scheduler-logic.test.ts` — send window
  (weekday/hour, tz-aware), warm-up ramp lookup, SMTP code classification,
  retry backoff, jitter bounds, and the local-midnight day-range math. Pure,
  no DB.
- `server/src/__tests__/outreach-message-format.test.ts` — Message-ID/token
  generation, List-Unsubscribe header shape, References threading, and the
  raw RFC 5322 builder (plain vs. multipart/alternative, CRLF-injection
  stripping, no tracking pixels). Pure.
- `server/src/__tests__/outreach-smtp-client.test.ts` — drives the real
  client against a small scripted fake SMTP server (`node:net`) covering the
  full EHLO…QUIT dialog, dot-stuffing, a 5xx RCPT rejection, a 4xx DATA
  rejection, and a refused connection. No real Postfix in CI (CONSTITUTION.md:
  no CI builds on paperclip-01, and there is no Postfix on the CI builders
  either) — the fake server is a faithful enough stand-in for the wire
  protocol; the AC's "3 messages through the real Postfix" is meant to be
  verified live by the operator after merge, using only the operator's own
  test addresses (Postfix isn't warmed up yet).
- `server/src/__tests__/outreach-unsubscribe-route.test.ts`,
  `outreach-sender-routes.test.ts` — routes with the service layer mocked,
  same convention as `outreach-routes.test.ts`.

No test exercises a live Postfix, a live rk9-prod daemon, or sends a real
e-mail.

## RK9-205 addendum: constant-time key check + rk9-prod deployment

`requireSenderKey` originally compared the bearer header with plain `!==`,
a non-constant-time string comparison. Fixed to use `node:crypto`'s
`timingSafeEqual` (length-checked first, since it throws on mismatched
buffer lengths) — see `routes/outreach-sender.ts`. Same fail-closed behavior
when `OUTREACH_SENDER_API_KEY` is unset.

The daemon is now actually deployed on rk9-prod: bundled with esbuild
(`--bundle --platform=node --format=esm --target=node22`) into one dependency-free
`.mjs` file — no new dependency was added here since `esbuild` is already a
root devDependency and the daemon's own dependency chain (`smtp-client.ts`,
`scheduler-logic.ts`) has no native modules or dynamic `require`. Deployment
scripts, the systemd unit, and the env-file convention live in
`~/.claude/hosts/rk9-prod/outreach-sender/` per the pointer above.

## RK9-198 addendum: compliance footer at compose time

Every queued message now gets a footer appended to `bodyText` (and to
`bodyHtml` before `</body>` when there is one) in `listSendQueue`:
the per-message one-click URL (`/u/<token>` — same target as the
`List-Unsubscribe` header, via `buildUnsubscribeUrl`), the "vastaa 'ei kiitos'"
reply opt-out, and a link to the privacy notice (`OUTREACH_PRIVACY_URL`,
default `https://rk9.fi/tietosuoja#outreach`). Done here rather than in the
drafting template because the template forbids links and the token does not
exist before queueing. The sender's identity block (name, company, business
id, town — SVPL 200 §) stays in the template as reviewed prose. Pure helpers
`buildComplianceFooter` / `appendComplianceFooter` in `message-format.ts`, tests
in `outreach-message-format.test.ts`.

## RK9-224 addendum: a message without a sequence never reaches this scheduler

`runQueueDueMessages` (above) and `listSendQueue` both start from
`outreach_sequences` and join `outreach_messages` onto it — neither ever
queries "all approved messages" directly. Before this ticket,
`POST .../messages/draft` (`outreach-enrichment.md`'s Draft step) created
every AI draft with `sequence_id = null`, since `createDraftMessage` accepted
but never required one. A `null`-sequence message could be approved by the
review tool or the Telegram card and would then sit in `approved` forever —
invisible to both functions above, since there is no sequence row to join it
through. This is exactly what happened on 2026-09-14: 7 Telegram-approved
messages needed a manual `UPDATE outreach_messages SET sequence_id = ...`.

The fix is entirely on the write side (`server/src/services/outreach/draft.ts#resolveDraftSequence`,
detailed in `outreach-enrichment.md`) — this scheduler file is unchanged.
`outreach_approved_without_sequence` (`outreach-metrics.md`) is the safety
net: it should read 0 now that drafting always resolves a sequence, and a
nonzero value means some other write path (a direct `POST .../messages` call)
created an orphan.

Multiple `active` sequences per company remain allowed and unenforced (no DB
constraint, see `packages/db/src/migrations/9006_rk9_outreach.sql`) — this is
exactly why `resolveDraftSequence` 422s `sequence_required` instead of
picking one when a company's active sequences for a template aren't unique;
guessing which one an approver meant would be worse than asking.

## RK9-434 addendum: recipients whose domain cannot receive mail

On 1.10. a message to `info@8aisi.com` hard-bounced with `5.4.4 Host or domain
name not found`. Hard bounces feed the auto-pause rule (>2 % over 7 d, min
sample 10), so one dead address per ~50 sends paused the sender identity
(RK9-1226 later added a floor of two bounces, see `outreach-metrics.md`).
`server/src/services/outreach/recipient-domain.ts#checkRecipientDomain` now
asks DNS before a send is promised: MX present is `ok` (an RFC 7505 null MX is
not); NXDOMAIN, a null MX, no MX record at all (RK9-1125, below), or a
malformed address is `unresolvable`; a timeout, SERVFAIL or any other resolver error is `transient`
(5 s per lookup, one try).

**RK9-1125: no implicit-MX fallback.** A domain with no MX record is now
`unresolvable / no_mx`, whatever its A or AAAA record says. The address of a
small company's domain is usually its web host or a CDN proxy with port 25
closed: `toimisto@hrk.in` (9.12.2026) resolved to Cloudflare, so the message
would have sat deferred in Postfix and come back as a hard bounce. On
10.12.2026 none of the 184 recipient domains in the prospect base relied on
an implicit MX. A TCP probe of port 25 was rejected as the fix: the check
runs on paperclip-01 and the mail leaves from rk9-prod, so the probe would
test the wrong host's reach. The reject is final for that message: a domain
whose MX is missing only for a while (a DNS migration) needs a new draft.

`runQueueDueMessages` runs it after the contactable/suppressed check and before
`approved -> queued`. `unresolvable` rejects the message like a no-longer-
contactable prospect, with `reject_reason = recipient_domain_unresolvable` and
`rejected_by = system:scheduler`, and counts in `rejected`. `transient` leaves
the message `approved` for the next tick and counts nowhere. Verdicts are
cached per domain for one tick only. `draftMessageForProspect` runs the same
check before the Claude call: `unresolvable` and `transient` both return
`ok: false` (`recipient_domain_unresolvable` / `recipient_domain_transient`)
with no Claude call and no message row; the batch lists them under `failed`.

Neither outcome writes an `outreach_events` row. This is deliberate: a
pre-send rejection is not a bounce and must not move the auto-pause rate. Tests
inject a resolver (`server/src/__tests__/helpers/recipient-domain-resolver.ts`);
no test makes a real DNS query, and any test calling `queueDueMessages` must
pass one. Coverage: `outreach-recipient-domain.test.ts` (pure verdicts) and
`outreach-recipient-domain-db.test.ts` (scheduler + drafting, embedded PG).

## RK9-475 addendum: the send queue checks the approved content

The edit route only accepts a `draft` (RK9-453), so the API keeps an approved
message fixed. A direct DB change, or a future route, could still change the
text after approval, and the sender daemon would send it. `approveMessage` now
stores a fingerprint of what the reviewer approved in
`outreach_messages.approved_content_hash` (migration 9013).
`listSendQueue` recomputes it for every row, right before it composes the raw
message for the daemon.

Canonical form (`server/src/services/outreach/approved-content.ts`):
`sha256-v1:` + hex SHA-256 of the JSON array
`["sha256-v1", subject, bodyText, bodyHtml | null, inReplyTo | null, recipient | null]`.
The recipient is the prospect's address, trimmed and lower-cased. A JSON array
is used instead of `subject + "\n" + bodyText`, because a newline in the
subject would make that concatenation ambiguous. The hash leaves out two
things on purpose. The sender identity is sequence configuration, not message
content. The compliance footer is added at compose time.

`approveMessage` re-checks the hashed fields in its `UPDATE ... WHERE`, so an
edit that lands between its read and its write fails the approve (409
`invalid_transition`). It does not store a hash of text nobody approved.

On a mismatch, `listSendQueue` leaves the message out of the batch. It moves
the message `queued -> rejected` with `reject_reason = approved_content_changed`
and `rejected_by = system:scheduler`. It also writes one `activity_log` row:
`action = outreach.message.send_blocked`, `actor = system/outreach-scheduler`,
with both hashes in `details`. `rejected` is terminal. `failed` would not do,
because `failed -> queued` is the retry path. Fix the content in a new draft
and approve that. No `outreach_events` row is written, so the auto-pause rate
does not move. A changed recipient address blocks the message too.

A message approved before RK9-475 has `approved_content_hash = NULL` and sends
as before; there is no retroactive block. A hash in an unknown format fails
the check. Coverage: `outreach-approved-content.test.ts` (canonical form) and
`outreach-approved-content-db.test.ts` (approve, tamper, legacy, normal path;
embedded PG).

## RK9-1399 addendum: a fetched message is reserved

The server counts a send attempt only when the daemon's report arrives. A report
can be rejected (the SMTP code is not 400-599, or the response is longer than
2000 characters) or lost. Before this, the message was still due, the daemon
polled again at once, and the same mail went out in a loop.

`listSendQueue` now reserves each message that it returns: `next_retry_at` for a
cold message, `x-retry-at` in `headers` for an answer. The lease is 5 minutes
per item of the requested batch (`handoutLeaseMs`), 25 minutes for the daemon's
default of 5, because the daemon polls again only after the whole batch and
pauses up to 3 minutes between messages. The `UPDATE` checks the due condition
again, so two polls at the same time cannot both take a message.

- A report overrides the lease, also after the lease has ended.
- `GET /outreach/send-queue` is therefore not a plain read. A manual call delays
  the messages that it returns.
- The lease does not bump `updated_at` and does not touch `attempts`. The
  auto-pause reads both as a failed attempt.
- When the daemon stops in the middle of a batch, or the response is lost, the
  rest of the batch waits for the lease to end.

Known limit: the lease slows the loop down but does not end it. RK9-1411
below ends it in the daemon.
A queued message cannot be rejected in the API. To stop it, pause the sender
identity, or put the recipient on the suppression list if they refused.

## RK9-1411 addendum: the daemon never sends an accepted mail twice

The loop moved from `server/scripts/outreach-sender.ts` to
`server/src/services/outreach/sender-daemon.ts`, so that it can be tested. The
script only reads the environment.

- **The report is always valid.** `toSendReport` cuts `response` to 2000
  characters and turns a code outside 400-599 into 451, which is a retry and
  not a bounce. The original code stays in the text. It also removes NUL
  characters and half an emoji at the cut, because Postgres rejects both.
- **A report is repeated.** After a network error, a 5xx, a 408 or a 429 the
  daemon tries 3 more times within about 40 seconds. After that it tries once
  before each poll. Before this, a network error in the report ended the process,
  and systemd started a new one that knew nothing of the mail.
- **A 404 or a 409 settles a report.** The message is no longer queued, usually
  because the answer to an earlier try was lost.
- **A known message is not sent.** The daemon remembers every mail that Postfix
  accepted and every outcome that the server does not know yet. When such a
  message is in the queue again, the daemon repeats the report instead.
- **An undelivered report stops the sending.** The daemon sends nothing and
  does not fetch the queue while a report is open after a network error or a 5xx.
  Otherwise each new mail would be one more that a restart sends again. A refused
  report (another 4xx) stops the sending only when 3 are open, so that one bad
  message does not block the queue. The log says `sending is on hold`. The
  daemon tries the open reports before each poll and continues by itself.
- **An item is not sent after its lease.** The server can hand it out again then.
- **The final SMTP reply has 60 seconds**, not 15. Postfix may have accepted the
  mail while it still signs it.

Coverage: `outreach-sender-daemon.test.ts` (stubbed API, and the real routes on
embedded PG). RK9-1434 below closes the limits that this step left open.

## RK9-1434 addendum: repeated, late and lost reports

The rule stays the same: when nobody knows whether a mail left, it is not sent
again. The server and the daemon are installed separately, so each understands the
reports and the queue of an older version of the other. This is no promise about a
rollback: an older daemon does not read the journal, so put it back only with the
steps in "Roll back the daemon" below.

**Report fields.** All of them are optional.

| Field | Meaning | An older server |
|---|---|---|
| `attempt` (failure) | The number that the queue item had, `attempts + 1` | ignores it and counts each report |
| `sentAt` (sent) | When Postfix answered, by the daemon's clock | stores it, but sets `updated_at` to the same time |
| `confirmed: false` (sent) | The whole mail was handed over, and no usable final reply came | stores `sent`, so it never repeats the mail |

"Unknown" is a kind of `sent` and not an outcome of its own for the last reason:
an older server refuses an outcome that it does not know, and then hands the
mail out again.

**What the server does with a report**

- **One transaction.** A report changes everything or nothing
  (`inReportTransaction`). For a hard failure this is the state, the
  `bounce_hard` event and the suppression. For an answer it is the state, the
  audit row, the issue comment and the returned quota. After an error the
  message is still `queued`, and the daemon's next try does all of it. Code in
  that transaction must not catch a database error, because Postgres has already
  aborted the transaction.
- **A repeated 4xx counts once.** A failure whose `attempt` is not above the
  stored `attempts` is answered with 200 and changes nothing. A 5xx is never
  skipped.
- **`unknown` is a state.** `confirmed: false` moves a cold message or an answer to
  `unknown`. It uses the daily cap, keeps its quota and never returns to the
  queue. An answer gets a comment on its issue, and the issue stays on the
  digest. A cold message, or an answer whose issue is closed or missing, gets an issue (`origin_kind =
  outreach_send_unconfirmed`), one open issue per company, and the digest names it.
- **A late `sent` wins over the queue.** When the lease ends without a report and
  the prospect is no longer contactable, the queue marks the message `rejected`
  (an answer `failed`). A later report that the mail left still changes the
  state to `sent`. This needs proof that the daemon had the mail: `message_id`
  for a cold message, `x-unreported` for an answer. A rejection by a person stays.
- **`sent_at` is the time of the delivery**, and `updated_at` the time of the
  change, because the cutover export selects by `updated_at`. `sent_at` is kept
  between the queue time and now, in case the daemon's clock is wrong.

**What the daemon does**

- **Journal.** `send-journal.ts` writes the message id to
  `$STATE_DIRECTORY/send-journal.jsonl` before the mail is handed over, and the
  outcome after it. A new process reads the file, reports what is open and never
  sends a mail that may have left. An id without an outcome means a crash during the
  handover, so it is reported with `confirmed: false`. Settled ids of such mails stay
  for 90 days: a restored database can put an old mail back in the queue.
- **No journal, no mail.** When the line cannot be written, or another process has
  replaced the file, the mail is not handed over. When the directory cannot be used, the process does not start. Without
  `STATE_DIRECTORY` the daemon runs as before RK9-1434 and logs a warning.
- **A pause after an unknown outcome**, 30 minutes. A Postfix that hangs does the
  same to every mail, and none of them is sent again.
- **No personal data in the log.** A line has the message id, the recipient's
  domain and the SMTP codes. The server stores the full reply in `last_error`.

Known limits:

- A single message whose report always gets a 5xx blocks the whole queue. This is
  on purpose: the queue waits for a person, and nobody gets the same mail twice.
  `outreach_queue_oldest_age_seconds` and the digest show it (RK9-1437).
- A daemon from before RK9-1434 still counts one failure many times and reports a
  lost final reply as a retry. Install the server first and the daemon right after.

Coverage: `outreach-send-report-db.test.ts`, `outreach-reply-send.test.ts`,
`outreach-sender-daemon.test.ts` and `outreach-smtp-client.test.ts`.
`outreach-window-report-script.test.ts` runs the cutover script's own test in CI.

## RK9-1437 addendum: the clearance right before each mail

The queue checks the suppression list when the daemon fetches a batch. The daemon
then pauses 30–180 seconds between the mails, so the last mail of a batch of five
left up to about 8 minutes after that check. A refusal in between did not stop it.

- **One question per mail.** Right before it hands the mail over (RK9-1439: inside the
  SMTP dialog, after the answer to `DATA`) the daemon posts `{"envelopeTo": "<address>"}` to `POST /api/outreach/messages/:id/clearance`. The
  server answers `{"send": true}` or `{"send": false, "reason": "..."}`.
- **What the server checks** (`clearMessage`, `clearReply`): the message is still
  `queued`, the sender is not paused, the recipient is the one in the daemon's copy,
  the address is not on the suppression list, and the prospect is still contactable.
  An answer has the same checks as in the queue.

| Reason | What happens to the message |
|---|---|
| `not_contactable` | The queue rejects it at once (an answer becomes `failed`, with a comment and its quota back) |
| `sender_paused`, `recipient_changed`, `outside_window` (RK9-1444) | It stays `queued`. The next handout after the lease decides again |
| `not_queued` | Nothing: something else has already ended it |

- **No clear yes means no.** After an error, a timeout (10 s) or another answer the
  daemon does not send that mail. It continues with the next one, so that one broken
  message does not hold its batch. The lease ends, and the queue gives the mail out again.
- **Versions.** The answer of `GET /outreach/send-queue` has `clearance: true`. A
  daemon that does not see it sends as before and logs `the server is older` once. An
  older daemon ignores the field. So the install order is free, but the check works
  only when both are new.

The same ticket closed these gaps:

- **A late 5xx for a rejected message** now records the bounce and the suppression, and
  the message becomes `failed`. Two exceptions still get a 409: a message that the
  daemon never had or a person rejected, and a message that no longer matches its
  approved content (RK9-475) or has no hash of it. Without the address in the report,
  nobody can then tell whom the refusal is about, and the entries of the list are
  permanent. RK9-1439 below adds the address.
- **Two polls at the same time.** A poll no longer rejects a message that another poll
  has just reserved.
- **A rejection and its activity row** are one transaction.
- **A correction** (`sent` after `unknown`) also goes to the shared issue that named the mail.
- **A 5xx stays in the journal** like a delivered mail. When a restored database has lost
  the suppression, the daemon repeats the refusal instead of sending.
- **A replaced or removed journal ends the process** with exit 1, and systemd starts a
  new one that reads the right file. Before this it kept fetching and sent nothing.
  First the old process writes what it knows into the file, because a mail whose report
  the server refused is known nowhere else. When it cannot write that, it stays, sends
  nothing and keeps trying the open reports.
- **A lost journal is loud.** A missing, empty or damaged file gives a line with `WARNING`.
  At the very first start it is normal. At any other start, check the open ids first
  ("Install the daemon", steps 3–5). The first start after this update can also warn
  about an empty file, when the old process had sent nothing.
- **The HTTP log of the sender's routes** keeps neither the body nor the error text. Both
  can name the recipient. The log has the id and the Postgres code instead (`outreach
  report failed`, `outreach clearance failed`, `outreach send-queue failed`).
- **An answer that a pause held at the clearance** keeps its right to get the quota back.
  After a clearance that failed (an error or a timeout) it loses that right, because the
  server does not know that the daemon did not send.

Not changed, on purpose:

- **No lock on the state directory.** Two processes can still start within the same
  millisecond. One systemd unit runs the daemon, and a second process is found at the next
  handover. Node has no file lock that the system releases after a crash, and a stale
  lock would stop all sending.
- **`unknown` does not count as sent** in the metrics and the auto-pause, see
  [outreach-metrics.md](outreach-metrics.md).

## RK9-1439 addendum: a cleared journal, and whom a 5xx is about

**Journal**

- **The daemon reads its own file** before each poll, before each handover and at the
  end (`verify`, `handToNextProcess`). It writes back every open report and every mail
  that must not go out again, when the file lacks it or has it in another state. Before
  this it compared only the inode, which `> file`, `truncate` and `cp backup file` keep.
  A restart then sent a mail with an open report again.
- **A file that names a mail that the daemon does not know** ends the process, like a
  replaced file. This happens when somebody restores a backup over a lost journal. The
  new process reads it.
- **A failed write before the handover** means that the mail is not handed over. The line
  can be in the file all the same, so the next check corrects it.
- **A file that cannot be read or written** stops the sending: `sending is on hold until
  the journal works again`.
- **What is left:** the file is cleared, and the process dies suddenly (SIGKILL, out of
  memory, a power cut) before the next check. The check runs every 30 seconds when the
  queue is empty, when the sending is on hold, and in the 30 minutes after an unknown
  outcome. Inside a batch the gap is a few minutes: the pause between two mails, or the
  first tries of a report. Only a mail whose report is open at that moment can go out again.

**Whom a 5xx is about**

- **Only a 5xx that says so is about the recipient:** the answer to `RCPT TO` with the code
  5.1.1, 5.1.2, 5.1.3, 5.1.6, 5.1.10 or 5.2.1. The step alone is not enough, because Postfix
  gives also `Relay access denied` and a refused sender there. Any other 5xx, and one
  without such a code, goes to the server as 451 with the original code in the text: a
  retry, and `failed` after three tries. Before this, one wrong setting of Postfix
  put each recipient on the permanent list. A bounce from the recipient's own server comes
  later as its own mail and is not affected.
- **Do not pause Postfix with a plain `error:` transport.** It answers 5.1.1 for every
  recipient, so each one would go on the list. Stop the daemon, or use `defer_transports`.
- **The report of a 5xx has `envelopeTo`**, the address that the mail server refused. An
  older server ignores it.
- **The server takes the address** when it is the prospect's present one, or the one that
  the approval was for (the hash of RK9-475 proves it). So an edited text no longer hides
  a dead address. After an edited recipient the old address goes on the list and the
  bounce counts for the auto-pause, but the prospect keeps its status: the new address
  may work.
- **Any other address** changes nothing on the list. The message becomes `failed`, and
  the log has `a bounce of a message whose recipient may have changed`. This is so when both
  the text and the recipient were edited, and after an edited recipient of a message from
  before RK9-475.
- **The journal keeps no address.** After a restart the report has no `envelopeTo`, and
  the rules of RK9-1437 apply.
- **The address is read once.** The address that was checked is the one that goes on the
  list, so an edit at the same moment cannot put the new address there.
- **Two mails to one address.** While the server has not taken the report of a 5xx, the
  daemon sends nothing more to that address. The server does not know of the refusal, so
  the clearance alone would let the next mail go. A restart forgets this, for the same
  reason as above.

**What the clearance promises**

The clearance is the last thing before the mail is written, so a slow SMTP dialog leaves no
gap after it. What is left is the time of the answer itself (at most 10 seconds), and this:

- Postfix answers 250 when the mail is in its own queue. When the recipient's server does
  not take it at once, Postfix keeps it and tries again, by default for up to 5 days. A
  refusal in that time does not stop it. So **a person who has opted out can still get a mail
  that Postfix had taken before that**. To stop such a mail, remove it from the queue on
  rk9-prod by hand (`postqueue -p`, `postsuper -d <queue id>`).
- A mail that is stopped leaves `lost connection after DATA` in the Postfix log. It is no error.

**Log.** An error of the sender's routes now has `frames`, the lines of the stack
without the message. Before this an error that was not from the database had only its name.

## RK9-1440 addendum: a mail server with a fault, and whom a late bounce is about

**A mail server that takes nothing** used to cost each mail of a small queue its three
tries, because the auto-pause needs ten messages. Now three different cold messages in a
row that our Postfix did not take pause the sender identity (`OUTREACH_DELIVERY_ERRORS_IN_A_ROW`,
see [outreach-metrics.md](outreach-metrics.md)). The check runs once a minute, and the third
try of a message comes at the earliest 35 minutes after its first. So no message is lost
when three of one identity fail within that time, as they do in a full queue. The pause
raises the normal alert.

- **Repair Postfix before the resume.** Each resume without a repair costs the waiting
  messages a try. The count of failures in a row starts again at the resume, and since
  RK9-1444 the 20 % rule skips the messages that failed during the pause.
- A short outage needs a person too: three failures take some minutes, and the identity
  then stays paused until somebody resumes it.
- The daemon does not pause by itself. An earlier version of this change did, and it tried
  so few messages that the auto-pause came hours later and messages were lost meanwhile.
- Not covered: a fault that hits only one or two waiting messages of an identity or that
  lets some messages through, and our answers to prospects, which the auto-pause does not
  count. These end `failed` after three tries. A failed answer gets a comment on its issue.

**Journal**

- **A new process keeps the pause after an unknown outcome.** It reads the time from the
  journal (`unconfirmedAt`). A mail that was in the handover when the process died counts
  too.
- **A handover that did not take place is taken back at once.** When the write of the line
  fails, the daemon writes the correction immediately, and again at the next check when
  the disk did not take it. Only a process that dies when both writes have failed leaves
  an unsent mail that the next process reports as `unknown`.

**Whom a bounce mail (DSN) is about.** A DSN can come days after the mail, and somebody can
have edited the prospect's address since. Before this the present address went on the
permanent list. `dsnAddress` in `bounced-address.ts` now decides:

1. The address that the hash of the approval proves: the present one, or one that the DSN
   names (`To` of the returned mail, `Original-Recipient`, `Final-Recipient`).
2. For a message without a hash (from before RK9-475): the present one, when the DSN names it.
3. Otherwise nobody. The bounce is stored and counts for the auto-pause, but it changes no
   address and no status. The log has `a bounce of a message whose recipient may have changed`.

Anybody can write a DSN, so an address in it is never used without rule 1 or 2. When the
old address goes on the list, the prospect keeps its status, as with a 5xx.

**The comment about an answer that failed** names the code of the mail server, for example
554, and not the 451 that the daemon reports for it (`mailServerCode`).

## RK9-1444 addendum: whom an opt-out is about, and the cap and the window of a held queue

**Whom an opt-out is about.** A link names the message, not the address. Somebody can edit
the prospect's address after the mail has left. Before this, the click put the new address
on the permanent list, and the person who refused was not on it.

- The queue stores the address of each handout in `outreach_messages.recipient_email`
  (migration `9019`). An opt-out of that message goes to this address (`recordOptOut`).
- For a mail from before `9019`, the hash of the approval can prove the present address
  (`dsnAddress`, RK9-1440).
- When nothing proves the address, the present one goes on the list, and a human gets a
  review issue with the steps to find the old one. One message gets one issue, also when
  the link is opened again after the issue was closed.
- **The prospect's present address goes on the list too.** Otherwise somebody could delete
  the prospect, import it again with that address and mail it. The cost: when the edit
  was a change to another person, that person cannot be mailed either.
- The prospect becomes `unsubscribed` in every case. A new address does not make a person
  who refused contactable again.
- **The other mails to the prospect count too** (RK9-1449). Somebody can have edited the
  address more than once, so the address of each handout goes on the list
  (`listMailedAddresses`).
- **The order of the writes:** the address of the mail, the present address, the addresses
  of the other mails, those of our answers, the event. Each write runs also when an earlier
  one failed (RK9-1449), so one database error does not leave the prospect in its sequence.
  The caller gets the error at the end.
- **After a delete of the prospect** the link still works for a limited time (RK9-1450), see
  "Delete of a prospect" in [outreach-data-model.md](outreach-data-model.md).
- **Our answers have the same link.** We wrote to info@, a colleague answered, and we
  answered the colleague. Nobody can tell which of the mails was clicked, so the address
  of each answer in the thread goes on the list too (`listAnsweredAddresses`).
- The issue opens also when the event could not be stored in full. The log of a failed
  click has the id of the message.
- The same holds for a threaded mail to `unsub@` and for an `unsubscribe` or `complaint`
  event that the board records for a message.
- When the sender of that mail to `unsub@` is not on the list after this, a human gets a
  review issue (`reviewThreadSender`), see [outreach-inbound.md](outreach-inbound.md).

**The cap and the window of a held queue.** Before this, only the promotion to `queued`
checked them. Messages that a pause or a retry held over midnight then left on top of the
next day's cap, and at any hour.

- `listSendQueue` gives out a message only inside the send window of its sequence, and only
  while the identity has cap left today. A message that the daemon holds or that waits
  for a retry keeps its place in the cap.
- The promotion counts the `queued` messages from earlier days too, but only those that can
  still leave today under the window and the cap of their own sequence
  (`countReservedCapacity`). So a sequence that is stopped with cap 0, or closed today,
  does not keep the other sequences of the identity from sending.
- A sequence with an invalid time zone sends nothing and gives a line on the error level.
  The other sequences go on. The API refuses such a zone since this change, but an old row
  can have one.
- The clearance right before each mail has a new reason, `outside_window`. The message
  stays `queued` and leaves in the next opening.
- Our answers to prospects have no cap and no window, as before.
- `outreach_queue_oldest_age_seconds` counts only the time when a message could leave, see
  [outreach-metrics.md](outreach-metrics.md).

**Versions.** An old daemon works with the new server and the reverse: the daemon takes any
answer without `send: true` as no, and only logs the reason. Install the server first. The
daemon bundle has no change of its own in this ticket.

**Roll back.** Install the previous server. It ignores `recipient_email`, so leave the
column in place. Mails that leave meanwhile have no stored address. After the new server is
back, an opt-out of them follows the rule for mails from before `9019`.

Coverage: `outreach-opt-out-address-db.test.ts`, `outreach-queue-cap-db.test.ts` and
`outreach-scheduler-pause-gate.test.ts`.

## Install and roll back the daemon

**Install the daemon** on rk9-prod after the server. The unit needs
`StateDirectory=outreach-sender`, because `ProtectSystem=strict` blocks every
other path. A new process does not know the open reports of a process without a
journal. Stop the old process first, and check after that: a report that fails
between a check and the stop would be missed. While the daemon is stopped, nothing
leaves the queue. After the start, a mail that is still `queued` goes out as soon
as its lease ends (at most 25 minutes after it was fetched).

1. Build the bundle and copy it to rk9-prod, as in
   `~/.claude/hosts/rk9-prod/outreach-sender/README.md`. Do not run `install.sh` yet.
2. `sudo systemctl stop outreach-sender.service`. Wait until it returns: the daemon
   finishes its mail and tries the open reports once more.
3. List the ids that the daemon has fetched and that are still open, from the database:

   ```sql
   select id from outreach_messages where status = 'queued' and next_retry_at is not null
   union all
   select id from rk9_email_messages
   where direction = 'outbound' and route_key = 'outreach' and status = 'queued' and headers ? 'x-retry-at';
   ```

4. Look for each id in the log:
   `sudo journalctl -u outreach-sender.service --since "-2 days" | grep -F <id>`.
   - `sent <id>`: the mail has left. Report `{"outcome":"sent","sentAt":"<time of the line>"}`.
   - `send failed <id> (421)` with `smtp response timeout` or `closed before a full
     response`: the mail may have left. Report
     `{"outcome":"sent","confirmed":false,"sentAt":"<time of the line>"}`.
   - No line: systemd can have killed the process during the mail. Look for the
     Message-ID in the Postfix log, and report the mail as `sent` if it is there.
5. Send these reports by hand, see below.
6. Run `sudo ./install.sh`. It starts the service.
7. The log must not have the line `no STATE_DIRECTORY`, and
   `/var/lib/outreach-sender/send-journal.jsonl` must exist.

**Roll back the daemon.** The old bundle does not read the journal. A mail that
Postfix took and whose report did not arrive is still `queued`, so the old bundle
sends it again after the lease.

1. `sudo systemctl stop outreach-sender.service`.
2. List the ids that are not settled, each with the report that the server lacks:

   ```sh
   sudo cat /var/lib/outreach-sender/send-journal.jsonl | jq -cR 'fromjson? // empty' | jq -rs '
     group_by(.id)[] | last | select(.event != "settled")
     | (if .event == "handover" then {outcome: "sent", confirmed: false, sentAt: .at}
        elif .report.outcome == "failed" then .report + {response: "(lost)"}
        else .report end) as $report
     | "\(.id) \($report | tojson)"'
   ```

   For a 5xx, add `"envelopeTo": "<address>"` when the Postfix log names the recipient.

   No output means that every id is settled.
3. Send each report by hand, see below.
4. Install the old bundle. Keep the journal file: the next new bundle needs it.

**Send a report by hand.** The server then does all that belongs to it: the state, the
suppression, the comment and the issue. Do not edit the rows with SQL. On rk9-prod:

```sh
sudo bash -c '. /etc/outreach-sender.env
  curl -sS -w " %{http_code}\n" -H @<(echo "Authorization: Bearer $OUTREACH_SENDER_API_KEY") \
    -H "content-type: application/json" -d "$2" "$PAPERCLIP_API_URL/api/outreach/messages/$1/report"' _ '<id>' '<report>'
```

200 means stored. 404 and 409 mean that the message no longer waits for this report.
After any other answer, do not start a daemon before the report is stored.
