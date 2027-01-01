// RK9-194: the outreach-sender daemon. Runs on rk9-prod (NOT paperclip-01) —
// Postfix there is loopback-only (see docs/implementation-notes/outreach-mta.md
// in ~/.claude/hosts/rk9-prod/), so this is the one process allowed to dial
// it. It has no database access: it polls the Paperclip server's machine API
// for fully-composed messages, dials `localhost:25` with the raw SMTP client
// (no nodemailer — see smtp-client.ts's header comment for why), and reports
// the outcome back so the scheduler can apply retry/bounce/suppression logic.
// The loop itself is in ../src/services/outreach/sender-daemon.ts (RK9-1411).
//
// Usage:
//   PAPERCLIP_API_URL=https://paperclip.rk9.fi \
//   OUTREACH_SENDER_API_KEY=... \
//   pnpm tsx scripts/outreach-sender.ts
//
// Environment:
//   PAPERCLIP_API_URL         required, e.g. https://paperclip.rk9.fi
//   OUTREACH_SENDER_API_KEY   required, shared secret (see config.ts)
//   SMTP_HOST                 default: 127.0.0.1
//   SMTP_PORT                 default: 25
//   OUTREACH_SENDER_POLL_MS   default: 30000 (queue-empty poll interval)
//   OUTREACH_SENDER_BATCH     default: 5 (messages fetched per poll)
//
// Exits 1 on missing required config. Runs until killed (SIGINT/SIGTERM).

import { runOutreachSender } from "../src/services/outreach/sender-daemon.js";

const API_URL = process.env.PAPERCLIP_API_URL?.replace(/\/+$/, "");
const API_KEY = process.env.OUTREACH_SENDER_API_KEY;
const SMTP_HOST = process.env.SMTP_HOST ?? "127.0.0.1";
const SMTP_PORT = Number(process.env.SMTP_PORT ?? 25);
const POLL_MS = Number(process.env.OUTREACH_SENDER_POLL_MS ?? 30_000);
const BATCH_SIZE = Number(process.env.OUTREACH_SENDER_BATCH ?? 5);

if (!API_URL || !API_KEY) {
  console.error("outreach-sender: PAPERCLIP_API_URL and OUTREACH_SENDER_API_KEY are required");
  process.exit(1);
}

const stop = new AbortController();
process.on("SIGINT", () => stop.abort());
process.on("SIGTERM", () => stop.abort());

console.log(`outreach-sender: polling ${API_URL} every ${POLL_MS}ms, SMTP relay ${SMTP_HOST}:${SMTP_PORT}`);
await runOutreachSender({
  apiUrl: API_URL,
  apiKey: API_KEY,
  smtpHost: SMTP_HOST,
  smtpPort: SMTP_PORT,
  pollMs: POLL_MS,
  batchSize: BATCH_SIZE,
  signal: stop.signal,
});
console.log("outreach-sender: stopped");
