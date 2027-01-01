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
//   STATE_DIRECTORY           set by systemd (`StateDirectory=` in the unit). The
//                             daemon keeps there which mails it has handed over
//                             (send-journal.ts). Without it a crash can send a
//                             mail twice, and the daemon says so at the start.
//
// Exits 1 on missing required config, when the state directory cannot be
// written, or when somebody has replaced the journal: systemd then starts a new
// process, which reads it. Otherwise runs until killed (SIGINT/SIGTERM).

import { openSendJournal } from "../src/services/outreach/send-journal.js";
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

// systemd separates several directories with a colon.
const STATE_DIR = process.env.STATE_DIRECTORY?.split(":")[0];
if (!STATE_DIR) {
  console.warn("outreach-sender: no STATE_DIRECTORY, so a crash can send a mail twice. Add StateDirectory= to the unit");
}
const journal = STATE_DIR ? openSendJournal(STATE_DIR) : undefined;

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
  journal,
});
console.log("outreach-sender: stopped");
