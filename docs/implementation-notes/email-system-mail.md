# System mail: alerts, escalations and quotas (RK9-1410, RK9-1433)

The code is in `server/src/services/email/`. Outreach answers are in
[outreach-inbound.md](outreach-inbound.md), "Answering a reply".

## Sending without a route

`sendEmail` refuses a `routeKey` that has no `email_routes` row on the company's
sending domain (`unknown_route_key`, logged as an error). Mail to our own management
sets `routeOptional` and then leaves from `noreply@<sending domain>`. Three
senders use it: the deliverability alert, the escalation cron, and
`POST …/email/escalate` when the caller names no route.

Set `routeOptional` and `quota` in server code only. A route carries the
approval gate, so a request must not be able to skip it.

## Deliverability alert

The alert had two faults:

1. It used the route `noreply`, which no company had. No alert could leave.
2. The monitor ran only on a 24-hour timer. Production restarts at about 05:00
   UTC, and in December 2026 9 of 22 gaps between restarts were 24 hours within a
   minute. Such a restart can stop the timer just before it is due.

The monitor now also runs one minute after each start. An alert that left in the
last 20 hours (`email_outbound_audit`, `agent_id` null) stops a second one.

## Escalation

- One mail per company and hourly tick, with all overdue messages of at most 500
  senders, the oldest first. One line per sender, so a sender of hundreds of
  messages does not hide the others. Before, each message had its own mail. A flood then
  used the daily quota of 50, and a real message waited for days.
- `escalated_at` is set after the send. A failed send leaves it empty, so the next
  tick tries again: one attempt per tick, also when the provider always refuses.
  A restart between the send and the marker repeats one mail.
- `route_key` is not unique in a company. The shortest `escalate_after_hours` of
  the key decides, and a message gives one row.
- The escalation quota is 10 % of `max_per_company_per_day`. When that limit is
  under 240, the quota is less than one mail per hour. A flood that lasts all
  day can then still delay a message to the next day.

## When the quota comes back

Only when it is certain that no mail left.

- A 4xx means that, except when the AWS SDK had already tried before
  (`$metadata.attempts` over 1). The earlier try may have delivered the mail.
- A Resend error before the connection (`ENOTFOUND`, `EAI_AGAIN`,
  `ECONNREFUSED`) gives the quota back. The same error from SES does not: the SDK
  tries again and shows only the last error.

## Who pays

An approved `email_send` is charged to `approvals.requested_by_agent_id`. The
server ignores `payload.agentId` there. An agent cannot create or resubmit an
approval that names another agent (403, `approval_requester_mismatch`).

## Counters

`email_rate_limits` rows older than 7 days are deleted with the first send of a
day. The recipient key stays a plain hash, not an HMAC: `rk9_email_messages` and
`email_outbound_audit` hold the same addresses as plain text in the same
database, so a secret key would protect nothing.
