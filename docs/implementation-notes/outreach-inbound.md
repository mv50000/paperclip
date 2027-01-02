# Inbound outreach mail: replies, DSN bounces, `unsub@` (RK9-195)

Builds on [outreach-data-model.md](./outreach-data-model.md) (RK9-193) and
[outreach-sender.md](./outreach-sender.md) (RK9-194), which explicitly left
this out: *"`outreach@<domain>` inbound processing — a reply/bounce arriving
at that mailbox is RK9-195's stop-on-reply work."*

## Scope: this ticket is Paperclip-side only

The issue text blocks both MTA and DB work for this ticket. Concretely:

- **No migration.** `outreach_events`/`outreach_suppressions`/
  `outreach_prospects.status` (9006) already model reply/bounce/unsubscribe;
  `outreach_messages.message_id` (9006, indexed) already stores the RFC 5322
  `Message-ID` assigned at send time. This ticket adds one lookup function
  (`getMessageByRfc822Id`) and calls the existing `recordEvent` orchestration
  (`events.ts`) — the same function `unsubscribe.ts` already calls.
- **No rk9-prod changes are made by this PR.** Postfix on rk9-prod
  (`~/.claude/hosts/rk9-prod/outreach-mta/`, RK9-192) is currently an
  outbound-only, loopback-only relay. Turning on inbound is an ops step for a
  follow-up ticket — see "rk9-prod side (not done here)" below.

## What the code does

`server/src/routes/outreach-inbound.ts` — `POST /api/outreach/inbound`,
mounted under `/api` next to `outreach-sender.ts`. Raw MIME body (any
content-type, `express.raw` with a 5 MB cap that returns 413), HMAC-signed
with a single shared secret (`OUTREACH_INBOUND_HMAC_SECRET`) — unlike
`resend-inbound.ts`'s per-tenant Svix secrets, this relay speaks for the whole
outreach domain, not one company, so there's no tenant to pick a secret by.
Signature scheme (`inbound-verify.ts`) mirrors `svix-verify.ts`:
`HMAC-SHA256("${timestamp}.${rawBody}")`, hex, header
`X-Outreach-Signature: sha256=<hex>` + `X-Outreach-Timestamp`, 5-minute replay
window, timing-safe compare. Fails closed (401) when the secret is unset,
same as `outreach-sender.ts`'s bearer key. Never lets a parse/processing
failure retry-loop the relay — 200 on everything except a bad signature or an
oversized body, same rule as `ses-inbound.ts`/`resend-inbound.ts`.

`server/src/services/outreach/`:

- `inbound-mime.ts` — parses raw MIME with `mailparser`'s `simpleParser`
  (same tool as `ses-inbound-adapter.ts`; a hand-rolled parser is a footgun),
  extracting the same allowlisted headers (never the full header set — size +
  PII) plus the DSN-relevant bits: the top-level `Content-Type` value/params,
  and the raw content of the first `message/rfc822` attachment, if any.
- `inbound-classify.ts` — pure classification, no DB, no network (same shape
  as `logic.ts`). Order matters:
  1. **DSN** (`Content-Type: multipart/report; report-type=delivery-status`)
     — checked *first*. A real bounce is `From: mailer-daemon@<our domain>`
     `To: <our own sender identity>@<our domain>` by construction (Postfix
     bounces to the envelope sender, an address on our own domain) — checking
     self-loop before DSN would misclassify every real bounce as a loop. This
     was caught by `outreach-inbound-classify.test.ts`'s DSN fixture during
     development, not assumed.
  2. **Self-loop** — sender domain is one of `OUTREACH_INBOUND_OWN_DOMAINS`
     on a *non-DSN* message (see "Adversarial verification" below for why
     this checks the sender's domain directly rather than any recipient
     header — an earlier version that compared against `To`+`Cc` broke on a
     prospect CCing a colleague at their own, unrelated company). Anything
     genuinely from our own domain here is a misconfiguration or a genuine
     loop (the [Ololla mail-loop incident](../../RK9/issues/RK9-190),
     2026-05-12: `info@ololla.fi` → itself → auto-reply → new inbound → ∞,
     22k+ loop messages before the 24h escalation flood). Dropped and logged,
     nothing written to the DB.
  3. **Unsubscribe** — a `To`/`Cc` local-part is `unsub` **and** its domain is
     in `OUTREACH_INBOUND_OWN_DOMAINS` (matches the `mailto:unsub@${domain}`
     address that outgoing mail advertised before RK9-272). Fails closed: an
     unconfigured/empty allowlist means this branch never fires — see
     "Adversarial verification" below for why the domain check exists at all.
  4. **Auto-reply/OOO** — reuses `classifyInbound` from
     `../email/junk-guard.ts` verbatim (RFC 3834 `Auto-Submitted`,
     `Precedence`, `List-*`) rather than inventing a second heuristic.
  5. Otherwise: **reply**.

  Also home to the DSN field parser: `mailparser` doesn't recognize
  `message/delivery-status` as an attachment — it folds straight into the
  parsed `text` alongside the human-readable explanation (verified
  empirically, not assumed) — so `parseDeliveryStatusFields` just regexes
  `Action`/`Status`/`Diagnostic-Code` back out of `text`, and
  `classifyDsnSeverity` maps `5.x.x`/`failed` → `bounce_hard`, `4.x.x`/
  `delayed` → `bounce_soft`, everything else (`delivered`/`relayed`) → not a
  bounce at all. `extractOriginalMessageId` prefers the embedded
  `message/rfc822` attachment's `Message-ID` over the DSN's own `References`
  (MTAs generally don't thread the bounce notification itself onto the
  original message). `bouncedRecipients` gives the addresses that a DSN names.
  Which of them goes on the suppression list is decided in
  `bounced-address.ts` (RK9-1440, see [outreach-sender.md](outreach-sender.md)).
- `inbound-verify.ts` — the HMAC scheme above, pure.
- `inbound.ts` — DB orchestration. Resolves the specific prospect/message via
  `extractReferencedMessageIds` (reused from `../email/inbound-router.ts` —
  same `In-Reply-To`/`References` parsing the CS-desk pipeline already uses),
  capped to the first 20 candidates, against a single batched
  `getMessagesByRfc822Ids` lookup (`messages.ts`, `inArray`) — see
  "Adversarial verification" for why this isn't one query per candidate. Then
  calls `recordEvent` — exactly what `unsubscribe.ts` already does, and what
  actually stops the sequence: `recordEvent`'s `applyEventToProspect` flips
  the prospect to `replied`/`bounced`/`unsubscribed` (terminal or sticky per
  `logic.ts`), and every future scheduler tick skips a prospect that's no
  longer `approved`/`in_sequence` (`isProspectContactable`) — there is no
  separate "stop the sequence" call to make.
  - A **reply** with no resolvable thread is dropped (`reply_unmatched`) —
    there is no cross-company fallback-by-email lookup; the tested path is a
    threaded reply, and guessing a prospect from an unthreaded sender address
    risks misrouting across companies.

    **RK9-235: the drop is now counted.** That reasoning is about routing, and
    it holds. It does not extend to visibility, and for a while the two were
    confused: `reply_unmatched` was returned in the HTTP response body and
    logged nowhere, so Postfix saw a successful delivery, the receiver exited 0
    and Paperclip answered 200. Zero occurrences in the log meant "we cannot
    see it", not "it never happens" — the same mistake as RK9-226 and RK9-227.

    Phase 1 (this): a `warn` line plus one `activity_log` row per drop, with
    action `outreach.reply_unmatched`. Threading answers *which prospect*; the
    recipient still answers *which company* (`saatavilla@outreach.rk9.fi` is
    SAA's local part and nobody else's), so the row is attributed by an
    `email_routes` lookup — the same recipient-based question all other inbound
    mail asks, not a guess from the sender. Metadata only: sender, recipient,
    subject, message-id. The body is **not** kept. The count surfaces as the
    `outreach_inbound_reply_unmatched` counter and as a digest line for the
    day; it lives in the database rather than a module variable so a restart
    cannot report a confident zero.

    Bookkeeping never changes delivery: if the lookup or the insert fails, it
    is logged and swallowed, and the mail's outcome is unchanged.

    Phase 2 (separate, only if the number turns out to be non-zero): whether to
    keep the body. Storing unthreaded mail from unknown senders means ingesting
    spam, which is a filtering and retention question this ticket deliberately
    does not answer.
  - **Unsubscribe** tries threading first (precise: a specific
    prospect/company + an event row for audit), and falls back to a direct
    global `addOutreachSuppression(email)` when there's no threading header
    at all — the typical shape for a bare `mailto:unsub@` send from a mail
    client's one-click UI, which usually carries no `In-Reply-To`. The global
    suppression table needs no company/prospect resolution by design (see
    outreach-data-model.md's "why a separate, global suppression table").
  - A genuine **reply** is handed to the existing CS-desk pipeline
    (`createInboundRouter(db).handleEvent(companyId, event, { tenantResolvedBy: "thread" })`
    from `../email/inbound-router.ts`), which is what durably stores the body.
    The `outreach_events` row records only THAT a reply arrived — its payload
    is `{}`, or since RK9-1368 `{"humanThreadReply": true}` when the reply is
    verifiably the prospect's own answer. That marker takes an earlier hard
    bounce of the same message out of the auto-pause rate (see
    "A bounce that the recipient answered" in outreach-metrics.md).

    > **Correction (RK9-234, 17.9.2026).** This section used to call the
    > handoff "intentionally a no-op" and claim the reply was "fully recorded
    > via `recordEvent` regardless of whether the handoff finds a route". Both
    > halves were wrong, and together they cost us the RK9-198 pilot's first
    > prospect reply. `recordEvent` records the event, not the message: the
    > sender's actual words had no home. And the handoff was not a no-op
    > waiting on data — it could never have succeeded, because
    > `handleReceived` re-checked the recipient domain against the company's
    > own `primary_domain` and outreach replies always arrive at the shared
    > `outreach.rk9.fi`. The reply was classified, counted and discarded, and
    > the digest reported it as `vastauksia 1`.

    Two things changed:

    1. **The tenant is proven by threading, not by domain.**
       `tenantResolvedBy: "thread"` tells the router that `companyId` came
       from matching the reply's `In-Reply-To` to an outreach message we sent,
       which carries its own `company_id` — a stronger binding than a domain
       comparison. The SES/Resend callers keep the default
       (`recipient_domain`), where the check is genuine tenant defence.
    2. **Storage no longer depends on configuration.** `handleReceived`
       persists the `email_messages` row first and routes second. A missing
       route now costs the issue, the assignee and the auto-reply — never the
       body. The result is `stored_unrouted`, counted by
       `outreach_inbound_unrouted` in `/metrics` and called out in the daily
       digest, so an unowned reply is visible instead of silent.

    Migration `9010_rk9_outreach_inbound_routes.sql` seeds one `email_routes`
    row per outreach sender identity, with a NULL agent and a NULL auto-reply
    template on purpose: a warm reply to a cold outreach mail is the one thing
    a human must answer, so no robot ever answers it and no agent run is
    burned. The routes carry `escalate_after_hours` 24, but that value does
    nothing while the issue sits in `backlog`: see "Who wakes the operator".

    9010 only covered the identities that existed when it ran.
    `rk9@outreach.rk9.fi` was created on 26.9.2026 and had no route until
    8.10., so its replies stayed `stored_unrouted`. `createSequence` and a
    sender change in `updateSequence` now create the route with the same
    values (`ensureSenderReplyRoute` in `sequences.ts`), and migration
    `9012_rk9_outreach_sender_reply_routes_backfill.sql` backfills the
    identities that already exist. An existing route is never changed.

    Still wrapped in try/catch so a handoff failure never loses the
    `recordEvent` write.

## Mail to `unsub@` (RK9-272)

New outreach mail does not advertise `mailto:unsub@<domain>`. Recipients still
hold about 225 older messages that do, so the address must keep working.

A live test on 20.9.2026 showed that a bare opt-out mail was accepted with 250
and then dropped. The gate needed `spf=pass` and `dkim=pass`, but the
`header_checks` rule on rk9-prod deletes the result of our own SPF service
(audit I-24). The gate also did not compare either result with the `From:`
domain, so a working SPF header would have let anybody suppress any address by
signing with a domain of their own (audit I-26).

The rule now:

| Mail | Result |
|---|---|
| Has a threading header that matches a sent message | `unsubscribe` event for that prospect. The address that the message went to and the prospect's present address go on the list (RK9-1444). A review issue opens when nothing proves the first address, and when the sender is not on the list after this |
| The same, but the prospect is deleted (RK9-1450) | All addresses that the delete kept go on the list, for 180 days after the last mail ([outreach-data-model.md](outreach-data-model.md), "Delete of a prospect"). The sender goes on the list too with an aligned DKIM pass. The same review issues. After 180 days, the rows below apply |
| Names a live prospect and a deleted one | The most recent live thread. When its writes fail, the log has an error with the message id, the addresses of the deleted one go on the list, and the request fails (`ok: false`). The relay does not try again, so record the opt-out by hand. It does not fail when somebody deleted the live prospect during the writes: then its key does the work |
| DKIM pass, and the signing domain aligns with the `From:` domain | The address goes to the suppression list |
| As above, but no prospect has that address | The same, and a review issue: we probably wrote to another address of the same company |
| Anything else (no signature, another domain, a second `From:`, no sender) | No suppression. A review issue |

- **Alignment** (`isAuthenticatedSender`): `d=` equals the `From:` domain, or
  one is a subdomain of the other. `d=` comes from `verifiedDkimDomain`, which
  reads the topmost `Authentication-Results` header only. SPF is not read.
- **One plain `From:`** (`soleFromAddress`): DKIM signs the lowest `From:`
  header. A second one above it would show a victim's address under a valid
  signature of the same mailbox provider.
- **Header name.** `verifiedDkimDomain` accepts only the exact spelling
  `Authentication-Results:`. The rule on rk9-prod is
  `/^Authentication-Results:/i`, and in a Postfix pcre table the `i` flag turns
  case-insensitivity **off**. A forged `authentication-results:` therefore
  reaches Paperclip. On unsigned mail it is the topmost result, because
  OpenDKIM adds a header only when there is a signature. Keep the check in the
  code strict after the relay rule is repaired, too.
- **Review issue** (`opt-out-review.ts`): origin kind
  `outreach_opt_out_review`, status `todo`, priority `high`, no assignee. Each
  company that has a prospect with the address, on its mail domain, on a parent
  of that domain or on a subdomain of it gets one. If no prospect matches, the issue goes to the
  company of the `unsub` row in `email_routes`, and without such a row to the
  company with the oldest route on our domain.
- **Review issue about an address** (RK9-1444, `openOptOutAddressReview`): the same origin
  kind, with the message id as `originId`. It opens when an opt-out names one of our
  messages and nothing proves where that message went. One message gets one issue, also
  after a human has closed it. The rules below are about the other review issues.
- **Review issue about a sender in a thread** (RK9-1444, `reviewThreadSender`): the mail
  has our message id, but its sender is not on the list after the opt-out. We did not write
  to that address, and it is not the prospect's present one. The code does not list it,
  because anybody can write a `From:`. One prospect has one open issue of this kind, and
  another sender becomes a comment.
- **No issue** (RK9-1391) opens in two cases only: the sender is a prospect and
  is on the suppression list, or the sender was on it before this mail and every
  prospect that the lookup finds is on it. An entry with the reason
  `bounce_hard` does not count as on the list here (RK9-1399): the person has not
  refused, and an answer to a colleague could still leave. The server log has a line for each
  skip. When every prospect found is on the list, the issue marks them `jo
  estolistalla`. The lookup does not find a sibling domain (`posti.yritys.fi`
  and `myynti.yritys.fi`), so the human must search for one.
- **One issue per prospect.** A company has at most two open issues for one
  prospect address or one prospect mail domain: one for authenticated requests
  and one for the others, so a forged request never covers an authenticated one. The key
  comes from our prospect, not from the sender's text (`prospectFingerprint`),
  because a sender can invent addresses and subdomains without end. If every
  prospect is on a subdomain of the sender's domain, the key is the sender's
  domain, which is a parent of a prospect's domain. Another sender, subject or
  set of prospects becomes a comment (at most 200). A plain repeat adds nothing.
  The text names 5 prospects, so it also has a hash of the whole set
  (`Prospektiluettelon tunniste`) for this comparison.
- **An issue that a human closes at the same moment** gets no comment: the code
  locks the issue, checks the status again and opens a new issue (RK9-1391).
- **Flood limit.** A forged sender costs nothing. After 20 open issues of
  unknown senders, the next ones share one issue as comments. That limit does
  not apply to a sender that matches a prospect, and the daily digest lists
  those issues first.

Known limits:

- A replay passes. Somebody who holds a DKIM-signed mail of the victim can send
  it again with an extra `Cc: unsub@…`. DMARC has the same limit. The harm is
  that we stop writing to that address.
- Senders whose provider signs with its own domain (a Microsoft 365 tenant
  without DKIM signs as `*.onmicrosoft.com`) always go to a human.
- If the issue cannot be written, the request is only in the server log, on the
  error level. After 200 comments on one issue, it is there on the warn level.
- A public suffix as the sender's domain (`x@co.uk`) matches the prospects of
  unrelated companies under it. The result is one open issue per company.
- On a domain where every prospect is listed, a forged mail from an unlisted
  address opens a new issue after each close.

## Who wakes the operator (RK9-1347)

**The 24 h escalation e-mail does not fire for outreach replies.** This note
and the comment in migration 9010 used to say that it does. A route with a
NULL agent opens its issue in `backlog`, and
`server/src/services/email/escalation.ts` skips `backlog` on purpose:
`backlog` is also the queue for catch-all and automated mail (RK9-81), and it
must page nobody. `escalated_at` was empty on all 9 RK9 replies when RK9-1340
measured it. The e-mail fires only if somebody moves the issue out of
`backlog`, for example to `todo`, and leaves it open past the threshold.

`rk9-reply-watch` wakes the operator instead. It is a systemd timer on
paperclip-01 (`~/.claude/hosts/paperclip/rk9-site-suggest/`). It covers every
company that sends outreach (RK9-1340), and it is faster than the e-mail:

1. Every 15 minutes it reads new `outreach_events` rows with `type = 'reply'`.
2. It classifies each reply and sends the operator a Telegram message. A
   refusal also goes to the suppression list, which closes its issue.
3. A positive or unclear reply also gets a line in the vault note
   `rk9/areas/operator_todo.md`.
4. The morning digest reminds the operator when such a reply has no answer
   after 2 working days.

A second path in `escalation.ts` would only repeat that message, so there is
none. The watcher depends on the `reply` event, not on the issue, so every
reply that opens an issue must also have a `reply` event.
`outreach-inbound-reply-persistence.test.ts` guards both halves: the event
exists, and an overdue `backlog` reply sends no escalation e-mail. If you
retire the watcher, give outreach replies their own escalation first.

## The reply issue: identifier, prospect link and closing (RK9-1023)

- **Identifier (RK9-998).** The router used to insert the issue past the issue
  service, so every `email_inbound` issue had no number. Both now call
  `allocateIssueIdentifier` (`server/src/services/issue-number.ts`) in their
  own transaction. The company row lock keeps concurrent inserts apart.
- **Link.** The issue's `origin_id` is the prospect id, and the description
  links to the prospect. The id comes from the thread match, never from the
  sender address. A reply joins an existing issue only if that issue belongs to
  the same prospect. Otherwise it opens its own. The router looks the issue up
  in the transaction that stores the message and locks it (RK9-1367), so a
  reply never joins an issue that was closed at the same moment.
- **Refusal.** `POST /companies/:companyId/outreach/suppressions` with a
  refusal marks the prospect's open reply issues in that company `done`
  (`outreach/reply-issues.ts`). The close and its comment are both in the
  activity log. A failure here is logged and never fails the opt-out.
- **What is a refusal (RK9-1367).** The suppression itself never depends on
  this: the address is on the list in every case.

  | Request | Reply issues |
  |---|---|
  | `prospectRefused: true` | close |
  | `prospectRefused: false` | stay open |
  | unset or `null`, reason `unsubscribe` or `complaint` | close |
  | unset, reason `manual`, note ends with `(rk9-reply-watch)` | close |
  | unset, any other `manual`, `bounce_hard` or `legal_request` | stay open |

  The note row exists because `rk9-reply-watch` posts every refusal as
  `manual`. When it sends `prospectRefused: true` (RK9-1365), remove the row.
- **Everything else stays open** and is on one line of the outreach digest
  (`📨 Vastausta odottaa 2: RK9-1401 (3 pv), …`), which the morning digest
  includes. The line drops an issue when it is closed, or when an answer went
  to the prospect after their latest message. An e-mail is an answer only if it
  is in the issue's own thread: `in_reply_to_id` points at a message of the
  issue (RK9-1367). A bounced e-mail and an auto-reply do not count. A new
  outreach message to the prospect also counts. This is a line in an existing
  message, not a second alert path: the watcher still does the waking.

Known limits:

- The close covers every open reply issue of the prospect at the time of the
  call. A new reply that lands between the refusal and the watcher's next run
  (15 min, longer while the POST is being retried) is closed with it. The
  watcher still sends its Telegram message about that reply.
- `rk9-reply-watch` skips the POST when the address is already listed, so a
  second refusal from the same address leaves its issue open (RK9-1365).
- An answer that is sent as a new e-mail, not as a reply, does not drop the
  issue from the digest. Close the issue by hand. The same holds for an answer
  from a mail client outside Paperclip.

## Answering a reply (RK9-1396)

`POST …/email/reply` on an outreach reply sends from the outreach address that
the prospect wrote to. Before this, it looked for the route on the company's own
sending domain and answered `unknown_route_key`. A company without a
`company_email_config` row (RK9, Alli-Audit) would have got
`domain_not_verified`.

- **What counts as an outreach reply** (`resolveOutreachReply` in
  `outreach/reply-send.ts`): the route key is `outreach` or empty, and the mail's
  threading headers lead to an `outreach_messages` row of the same company.
- **Sender.** The address in the reply's `To` or `Cc` that has an `outreach`
  route in `email_routes`. RK9 has two such routes, so the key alone is not enough. If
  the route is gone, the answer is `unknown_route_key`; no other address is
  tried.
- **Transport.** The outreach send queue and Postfix on rk9-prod, not the
  company's SES account. Outreach stays off SES, which carries the transactional
  mail (shared reputation). The daemon needs no change: the item has the same shape,
  and its report finds the answer by id. Answers come before cold messages. The
  send window and the daily cap do not apply to them, but a paused sender
  identity holds them.
- **Queue.** The outbound `rk9_email_messages` row itself: `queued`, then `sent`,
  `failed`, `bounced` or `unknown`. Only `sent` drops the issue from the digest. On
  `failed`, `bounced` and `unknown` the issue gets a comment. When that issue is closed,
  hidden or missing, nobody would read the comment, so a shared issue opens instead
  (RK9-1437, `outreach_reply_undelivered` or `outreach_send_unconfirmed`, one open
  issue per company) and the digest names it. `outreach_queue_depth` counts the queued answers too.
- **Retry.** Same as a cold message: three attempts, 5 and 30 minutes apart. The
  state is in the row's `headers` (`x-send-attempts`, `x-retry-at`). The delay is
  necessary: the daemon polls again at once after a non-empty queue. When the
  connection breaks after the handover, Postfix can have the mail already: the
  answer becomes `unknown` and is not sent again (RK9-1434). A fetched answer is reserved with the same `x-retry-at`, see
  "RK9-1399 addendum" in [outreach-sender.md](outreach-sender.md).
- **Daily quota.** Taken when the answer is queued. The row's `headers` keep the
  day (`x-quota-day`), and a final failure gives the quota back to that day
  (RK9-1433). SMTP 421 and 451 remove the key when the report has no `attempt`: a
  daemon older than RK9-1434 reports them also for a broken connection, and then
  the mail may have left. The same applies to an
  answer that the daemon fetched and never reported (`x-unreported`).
- **Approval.** The route's `approval_required` decides, as on other routes.
- **Opt-out.** Both lists are checked when the answer is queued and again when
  the daemon fetches it: `email_suppression_list` of the company, and the global
  `outreach_suppressions`. On the global list, the recipient blocks with any
  reason. The prospect's own address blocks too, except with `bounce_hard`: we
  often write to info@ and a person answers from another address. A refusal
  replaces the reason `bounce_hard` on the list (`addOutreachSuppression`), so it
  holds when the address bounced first. The prospect's status and its
  `unsubscribe` and `complaint` events are read too, so it also holds after
  somebody edits the prospect's address.
  `…/email/send` with `inReplyToMessageId` checks the same list in an outreach
  thread.
- **`List-Unsubscribe`** is the one-click link of the original message. The
  body gets no footer: the approver sees exactly the text that is sent.
- **Next reply.** `References` starts with the outreach message, so the next
  mail threads as before. If a client names only our answer, `inbound.ts` finds
  the prospect through it.

Known limits:

- `…/email/send` without `inReplyToMessageId` does not read the global list. It
  is for transactional mail, and a customer who refused marketing must still get
  a booking confirmation.
- `rk9-reply-watch` does not POST a written refusal when the address is already
  on the list. If that address is there only because it bounced, the server does
  not know about the refusal, and only the approver can stop the answer
  (RK9-1365).
- A hard bounce of an answer marks the row and comments on the issue. It adds
  the address to no list and does not count toward the auto-pause.
- An answer from a paused sender identity waits without a comment. The issue
  stays on the digest.
- A reply that has our address only in `Cc` can be answered, but it still opens
  no issue: the router reads `To`.
- A person who refused and then asks something, for example what data we hold,
  gets no answer from here. A human answers from their own mailbox.
- `reply-followup.py` of `rk9-reply-watch` counts an outbound row as an answer
  without reading its status, so it does not remind about a `failed` one. The
  digest and the comment do.

## Config

| Env var | Purpose | Unset behavior |
|---|---|---|
| `OUTREACH_INBOUND_HMAC_SECRET` | Shared HMAC secret for the rk9-prod relay | Route 401s every request (fail closed) |
| `OUTREACH_INBOUND_OWN_DOMAINS` | Comma-separated, lower-cased domains treated as "ours" — drives BOTH the `unsub@` classifier and the mail-loop guard (e.g. `outreach.rk9.fi`) | `hasUnsubscribeRecipient` never matches (fail closed); `isSelfLoop` falls back to a weaker `To`-only proxy (fail open on an unlisted domain) |

Plain server env vars, same as `OUTREACH_SENDER_API_KEY` — **not** a
Paperclip `company_secrets` row (there's no per-company secret model here;
one secret speaks for the whole outreach domain), so the DB-level
`encrypt-secret` helper (`feedback_encrypt_secret_helper` in the operator's
vault) doesn't apply. Generate the HMAC secret with `openssl rand -base64 32`
and set it identically in Paperclip's server env (paperclip-01) and the
rk9-prod receiver script's env — same two-host deployment shape as
`OUTREACH_SENDER_API_KEY`. `OUTREACH_INBOUND_OWN_DOMAINS` only needs to exist
on paperclip-01 (it's not part of the signed request). **Operational
requirement**: list every domain and subdomain outreach mail can legitimately
be sent from (not just the primary one) — an unlisted own domain makes the
mail-loop guard fall back to a weaker `To`-only heuristic for messages
claiming that domain (see "Adversarial verification" below).

## rk9-prod side (RK9-206, done)

RK9-206 turned on inbound for `outreach.rk9.fi` on rk9-prod. Summary (full
detail in `~/.claude/hosts/rk9-prod/outreach-mta/README.md`):

1. **Hetzner Cloud Firewall `rk9-prod-edge`**: `25/tcp` inbound allowed.
2. **Postfix**: `inet_interfaces = all`, `mydestination` widened to include
   `outreach.rk9.fi`, `transport_maps` routes that domain to a `pipe`
   transport invoking `outreach-inbound-receiver.sh`, which reads the piped
   raw MIME from stdin and does:
   ```
   POST http://paperclip-01.rk9.fi:3100/api/outreach/inbound
   Content-Type: message/rfc822
   X-Outreach-Timestamp: <unix seconds>
   X-Outreach-Signature: sha256=<hex hmac-sha256("$timestamp.$rawBody", secret)>

   <raw MIME bytes>
   ```
   (`paperclip-01.rk9.fi`, not `paperclip.rk9.fi` or a bare tailnet IP — see
   `outreach-sender/README.md`'s routing note, same host, same constraint.)
   `smtpd_relay_restrictions = permit_mynetworks, reject_unauth_destination`
   stays in place unchanged — it blocks open-relay abuse, not inbound delivery
   to `mydestination`, so accepting inbound for `outreach.rk9.fi` doesn't
   reopen the relay.
3. The shared secret (`OUTREACH_INBOUND_HMAC_SECRET`) exists in both places:
   the receiver script's environment on rk9-prod, and Paperclip's server env
   on paperclip-01.
4. **SPF + DKIM verification**: OpenDKIM runs in `Mode sv` (sign outbound,
   verify inbound) and `postfix-policyd-spf-python` runs as an
   `smtpd_recipient_restrictions` policy service — each prepends its own
   `Authentication-Results:` header. A `smtpd_header_checks` rule strips any
   `Authentication-Results:` header already present on an incoming message
   *before* those two run, so only our own trusted rk9-prod filters can ever
   write one — an attacker can't forge a pre-baked `spf=pass dkim=pass` header
   into the raw MIME to fake authentication. This closes H1 below.
   **Known gap (audit I-24, listed as open on 9.11.2026):** the same rule deletes
   the header of `postfix-policyd-spf-python`, so only the OpenDKIM header
   reaches Paperclip. RK9-1368 and RK9-272 therefore read DKIM alone, from the
   topmost header: a fix of I-24 must keep the OpenDKIM header on top, or a reply
   stops clearing its bounce and a mail opt-out goes to a human.

## Adversarial verification (RK9-195, sensitive-diff gate)

This route accepts raw, unauthenticated (from the mail sender's point of
view) internet content and can trigger a *global, permanent, cross-tenant*
side effect (`outreach_suppressions` has no DELETE by design), so it was
pre-classified sensitive and run through an independent adversarial verifier
before merge. Findings and disposition:

- **H1 (fixed)** — the HMAC only authenticates the Postfix-relay hop, not the
  mail's claimed sender; nothing checked DKIM/DMARC/SPF/`Authentication-Results`
  (none of that plumbing existed on the loopback-only rk9-prod Postfix at the
  time — MTA-side, blocked for RK9-195). The verifier also found
  `hasUnsubscribeRecipient` matched `unsub@` on **any** domain, not just our
  own, letting a forged `To:` header suppress an arbitrary address regardless
  of what Postfix actually accepted. **Fixed (RK9-195)**:
  `hasUnsubscribeRecipient` now takes an `ownDomains` allowlist
  (`OUTREACH_INBOUND_OWN_DOMAINS`) and fails closed when unconfigured.
  **Fixed (RK9-206)**: the other half — a forged `From:` on a message
  addressed to a real `unsub@outreach.rk9.fi` could still trigger a
  suppression-by-email for whatever address it claims — is now closed by
  `hasVerifiedAuthentication` (`inbound-classify.ts`), which requires both
  `spf=pass` and `dkim=pass` in the `Authentication-Results` header rk9-prod's
  Postfix now adds (see "rk9-prod side" above), gating the address-based
  (no-threading) `unsub@` fallback in `inbound.ts` and failing closed
  (`unsubscribe_skipped_unauthenticated`) when the header is missing or either
  check fails. The threaded `unsub@` path isn't gated the same way — it never
  derives its suppression target from the forgeable `From:` header, it
  requires guessing a real Message-ID already sent to that specific prospect.
  **Replaced (RK9-272)**: `isAuthenticatedSender` needs an aligned DKIM pass
  instead, see "Mail to `unsub@`".
- **H2 (fixed)** — an attacker-controlled `References` header with tens of
  thousands of ids drove `extractReferencedMessageIds`'s O(n²) dedup, then one
  sequential DB query per id — measured at 14.6s of event-loop blocking and
  60,000 queries for a 769KB body, under the 5MB cap, with the route
  otherwise unrate-limited. Fixed with two independent caps plus a batch:
  the raw `References` header is truncated to 2000 chars before it ever
  reaches `extractReferencedMessageIds` (`inbound-mime.ts`), the resulting
  candidate list is capped to 20 (`inbound.ts`), and the lookup is one
  batched `inArray` query (`getMessagesByRfc822Ids`) instead of N sequential
  ones.
- **M2 (fixed)** — the self-loop and unsub guards only inspected `To`,
  missing a `Cc`-only bypass. The unsub guard now checks `To`+`Cc`.
- **H3 (new — introduced by the first M2 fix attempt, caught on
  re-verification, now fixed)** — the first attempt at M2 also extended the
  *self-loop* guard to `To`+`Cc`, which broke on a prospect who reply-alls
  and CCs a colleague at their own company: the sender and that Cc share a
  domain unrelated to us, but the old recipient-domain-matching proxy
  matched anyway and silently dropped the reply (and, worse, a genuine
  `unsub@` opt-out CC'd the same way). Fixed by giving `isSelfLoop` direct
  access to `ownDomains` and checking the sender's domain against it
  directly — no recipient header involved at all — with the pre-M2
  `to`-only proxy kept as a fallback for when `ownDomains` is unconfigured.
- **L1 (fixed)** — `recordEvent`'s `{ok:false}` result was discarded at all
  3 call sites, silently masking a dropped write. Now logged via
  `logIfEventNotRecorded`.
- **L2 (fixed)** — the 401 response body echoed the specific rejection
  reason to an unauthenticated caller. Now a generic `{error:"unauthorized"}`;
  the reason is logged server-side only.
- **Third-round Medium (documented, not fixed)** — with `ownDomains`
  configured but incomplete, the loop guard's fallback proxy is gone for
  listed domains, so a genuine loop between two addresses on an own domain
  that ISN'T listed slips through as a normal reply. Not fixable by
  restoring the old `To`-domain-matching proxy alongside the `ownDomains`
  check (that reintroduces H3 on listed domains) — the correct fix is
  operational: `OUTREACH_INBOUND_OWN_DOMAINS` must enumerate every domain and
  subdomain outreach mail can be sent from. Documented above and in
  `config.ts`'s JSDoc.
- **M1** (forged-sender DSNs honored as real bounces if the attacker already
  knows a real Message-ID), **M3** (a DSN whose original message is quoted
  only in `text/plain`, with no `message/rfc822` attachment, is dropped as
  unmatched rather than extracted), **L3** (the rk9-prod receiver script
  built in RK9-206 treats any non-2xx response, including a 413, as
  `EX_TEMPFAIL` and lets Postfix's own queue retry/backoff handle it — this
  wasn't re-verified against a live Postfix queue), and **L4** (no
  replay/idempotency window beyond the 5-minute HMAC check) are **not** fixed.
  Each is a genuine defense-in-depth nice-to-have with no immediate exploit
  path once H1/H2 are closed — tracked as follow-up work, not blocking.

## Tests

- `outreach-inbound-classify.test.ts` — classification order (including the
  DSN-vs-self-loop fixture above), the `ownDomains`-scoped/fail-closed
  `hasUnsubscribeRecipient` (H1), `Cc`-only self-loop/unsub matches (M2), the
  `References`-header truncation (H2), DSN field parsing/severity,
  original-Message-ID extraction, `isAuthenticatedSender`'s alignment and
  `soleFromAddress` cases (RK9-272), and
  `parseInboundMime`'s `Authentication-Results` extraction (RK9-206). Real
  MIME fed through `mailparser`, not mocked.
- `outreach-inbound-verify.test.ts` — HMAC accept/reject paths, fail-closed
  on missing secret, replay-window rejection.
- `outreach-inbound-logic.test.ts` — DB orchestration with `messages.ts`/
  `events.ts`/`suppressions.ts`/`inbound-router.ts` mocked at the module
  boundary (same convention as `outreach-sender-routes.test.ts`): every
  classification branch, the CS-desk handoff failing without losing the
  primary write, the mail-loop guard never touching the DB, the threading
  candidate cap collapsing to one batched query (H2), unsub@ on a
  foreign/unconfigured domain never reaching `addOutreachSuppression` (H1),
  a discarded `recordEvent` failure getting logged (L1), and the
  address-based unsub@ fallback skipping `addOutreachSuppression` when
  the sender has no aligned DKIM pass (RK9-272).
- `outreach-inbound-route.test.ts` — HTTP layer: 401 on bad signature (before
  any parsing) with a generic body (L2), 413 over 5 MB, 200 that echoes the
  classifier outcome, 200 (never a retry-triggering 5xx) when processing
  throws.

No test exercises a live Postfix or a live rk9-prod relay — same limitation
`outreach-sender.md` documents for the outbound side, for the same reason
(CONSTITUTION.md: no CI builds on paperclip-01, no Postfix on the CI
builders). The AC's "vastaus testiviestiin päätyy Paperclipiin oikean
prospektin alle <2 min" end-to-end check is for the operator to verify live,
after the rk9-prod side above is actually installed.
