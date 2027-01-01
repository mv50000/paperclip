# Mailbox probe before drafting (RK9-1288)

`server/src/services/outreach/mailbox-probe.ts` asks the recipient's mail
server whether the mailbox exists, before a draft is made. It is **off by
default**. Turning it on is a separate operator decision; read "Where it may
run" first.

The MX check ([outreach-sender.md](./outreach-sender.md), RK9-434) rejects dead
domains. The bounces that paused the sender in December 2026 (Masa-Team,
Realtyfix, Tehotoiminelikko, LVI-Armek) were live domains with a dead mailbox.

## What it does

`draftMessageForProspect` runs it after the MX check and the site audit
karsinta, and before the Claude call. Suppressed and closed prospects are never
probed. One session goes to the MX with the lowest preference value: `EHLO`,
`MAIL FROM`, `RCPT TO`, `QUIT`. There is no `DATA`, so no message leaves.

| Outcome | Meaning | Draft |
|---|---|---|
| `mailbox_unknown` | a permanent refusal whose text names an unknown user (5.1.1 or 5.1.10, or a 550 with no specific code) | rejected, `recipient_mailbox_unknown` |
| `accepted` | address accepted, random address refused (or not settled) | goes on |
| `catch_all` | a random address in the same session was accepted too | goes on |
| `policy_rejected` | 5.7.x, or any word about us or a block: IP, PTR, DNS, HELO, sender, callout, relay, TLS | goes on |
| `rejected_other` | other permanent refusal, for example "mailbox unavailable" | goes on |
| `transient` | 4xx, timeout, closed connection, DNS failure | goes on |
| `unsafe_target` | the MX is not a public IPv4 host; no connection made | goes on |

- A contradictory reply never rejects: 5.1.1 with policy words is
  `policy_rejected`, 5.1.1 with "try again later" is `rejected_other`.
- 5.1.1 alone never rejects, because the verdict is permanent and servers also
  send that code for other reasons. The text must name a missing user.
- A reply that names our own HELO name or `MAIL FROM` address is about us, so it
  is `policy_rejected`. The `MAIL FROM` mailbox must exist and accept mail.
- The word list for `policy_rejected` is broad on purpose. "PTR record for your
  IP address does not exist" must not reject a live mailbox for good. A false
  hit only lets a draft through.
- The random address is asked only after the real one was accepted. A second
  unknown recipient after a refusal looks like address harvesting.
- Microsoft 365 can answer an unknown user with `5.4.1 Access denied`. That
  code is also a policy block, so it goes on. Such dead mailboxes still bounce.

## Once per address, rate limited

The verdict is stored in `outreach_mailbox_probes` (migration 9018) and the
address is never probed again, whatever the outcome. (If the second MX lookup
fails, no probe starts, so there is no row and the draft goes on.) The table is
global, like `outreach_suppressions`. It holds a SHA-256 of the address, the MX
operator and codes, not the address or the server's text. The hash is
pseudonymous, not anonymous: a guess such as `info@` plus the MX domain can be
checked against it. The rows have no retention job yet. To allow a new probe,
delete the row:

```sql
DELETE FROM outreach_mailbox_probes
WHERE email_hash = encode(sha256(convert_to('info@firma.fi', 'UTF8')), 'hex');
```

The limits cover a rolling 24 hours and count started probes. The MX limit is
per operator (`outlook.com`, `google.com`), because Microsoft 365 gives every
tenant its own MX name. Over the limit the prospect is skipped for this run
with `recipient_mailbox_probe_deferred`, and a later run takes it. It is not
drafted unchecked. **So the limits also cap drafting to new addresses while the
probe is on**, even when every answer is useless. A limit of 0 stops drafting
to unprobed addresses; it does not turn the probe off. The row is written before the connection, under an advisory
lock, so concurrent requests cannot probe twice or pass the limit.

Two known limits: an operator whose customers use vanity MX names
(`mail.firma.fi`) counts as many groups, so only the daily limit covers it. And
a batch probes in sequence inside one HTTP request, up to 30 s per probe.

The limits belong to the probing IP, so all companies share them. One company's
batch can defer another company's new prospects for up to 24 hours.

## Safety

- SSRF: the MX name is resolved once, every answer must be public
  (`isPrivateOrReservedIp`), and the socket dials the checked IP literal. An MX
  that is an IP literal is refused. IPv4 only.
- SMTP injection: only a plain dot-string address and an ASCII hostname reach a
  command. Other addresses are not probed and go on.
- Replies are capped at 8 KB and a session at 30 s.
- Tests use a fake SMTP server on loopback. No test or development run may
  contact a real mail server.

## Settings

| Variable | Default | |
|---|---|---|
| `OUTREACH_MAILBOX_PROBE_ENABLED` | off | only `true` turns it on |
| `OUTREACH_MAILBOX_PROBE_HELO` | none | host name whose PTR and A match the probing IP |
| `OUTREACH_MAILBOX_PROBE_FROM` | none | `MAIL FROM` address; its SPF must allow the probing IP |
| `OUTREACH_MAILBOX_PROBE_MAX_PER_DAY` | 30 | |
| `OUTREACH_MAILBOX_PROBE_MAX_PER_MX_PER_DAY` | 10 | |

With a missing HELO or FROM, or an invalid limit, the probe stays off and logs an
error.

## Where it may run

The probe runs in the process that drafts: the Paperclip server on
paperclip-01. The connection leaves from that machine's public IP.

| Machine | Verdict |
|---|---|
| **rk9-prod (89.167.78.13), the sending IP** | **Do not use.** `RCPT` without `DATA` and hits on unknown users are what address harvesters do. Microsoft 365 and Google score that on the IP, and this is the IP whose reputation the sender pause protects. A 30-a-day probe is small, but the outreach volume is also small, so the bad share would be large. |
| **paperclip-01, its own connection** | Harmless for the sending IP, but probably of little use. An IP without a mail identity (PTR, SPF) tends to get 5.7.x or a timeout, and both let the address through. Whether port 25 is open outbound is **not verified**. |
| **A separate small server with its own IP** | **Right place.** Own PTR, an own probe host name and `MAIL FROM` domain, SPF for that IP, and no shared IP range or domain with `outreach.rk9.fi`. Route outbound port 25 of paperclip-01 through it (for example WireGuard); the code needs no change. |

A block on the separate IP does not touch the sending IP. The answers become
`policy_rejected` or `transient`, which let drafts through, but the limits
still cap drafting. Turn the probe off then. The `MAIL FROM` domain must also be separate, because domain reputation follows the
name and not only the IP.

## Recommendation

Keep it off for now. Turn it on only with a separate IP, which costs money and
is therefore the operator's decision. Then:

1. Set the identity. Check the PTR, A and SPF records before the first probe.
   Start with `MAX_PER_DAY=15` and `MAX_PER_MX_PER_DAY=8`; at 10 sends a day
   that covers new addresses unless many share one mail operator.
2. After a week, count the outcomes:
   `SELECT outcome, count(*) FROM outreach_mailbox_probes GROUP BY 1;`
3. Keep it on if `mailbox_unknown` finds real dead mailboxes. Turn it off if
   most outcomes are `policy_rejected` or `transient`: the IP is not trusted,
   and the probe tells nothing.

The probe does not resume a paused sender and does not touch messages that are
already drafted, approved or queued.

## Why core and not a plugin

Outreach drafting is fork core (the move to a plugin is RK9-520). The check
must stop a core action before its paid model call: plugin limit 1 in
`AGENTS.md` section 12.
