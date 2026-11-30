// approval-telegram-listener.mjs — Telegram approval gate for Paperclip
// email_send approvals (RK9-85), outreach drafts (RK9-222), voice_action
// approvals (RK9-481) and Aava send requests (RK9-894), plus a plain info card
// per inbound customer email (RK9-667). Mirrors the
// sunspot-ig-listen pattern: pending items are posted to the operator's
// Telegram chat with inline buttons, and a tap approves/rejects within ~1s
// via a getUpdates long-poll.
//
// email_send approvals (callback prefix `pa:`):
//   ✅ Hyväksy   → POST /api/approvals/:id/approve, outcome edited into the msg
//   ❌ Hylkää    → ForceReply prompt; the reply text becomes decisionNote
//   ✏️ Revisio   → ForceReply prompt; the reply text becomes decisionNote
//
// outreach drafts (RK9-222, callback prefix `po:`, `outreach_messages.status = draft`):
//   ✅ Hyväksy   → POST /api/companies/:cid/outreach/messages/:id/approve; a 409
//                  prospect_not_contactable promotes the prospect new→approved
//                  first and retries (same rule as `paperclipai outreach review`)
//   ❌ Hylkää    → ForceReply prompt; the reply text becomes reject_reason
//   (no ✏️ — editing a body on a phone is clumsy; use the CLI review for that)
//   At most OUTREACH_TG_MAX_OPEN (default 5) draft cards are open at a time so a
//   20-draft batch does not flood the chat; the next card is posted once one is
//   decided. Set OUTREACH_TG_ENABLED=0 to turn the outreach source off.
//
// voice_action approvals (RK9-481, same `pa:` prefix and endpoints as email_send):
//   A Grok proposal for one issue: a comment with its exact text, or a new status.
//   ✅ Hyväksy   → POST /api/approvals/:id/approve; the server applies the action
//   ❌ Hylkää    → ForceReply prompt; the reply text becomes decisionNote
//   (no ✏️ — a voice proposal is not revised, Grok makes a new one)
//   When the issue has an assignee agent, the card names it ("🔔 herättää"),
//   because an approved action wakes that agent (operator decision, RK9-490).
//
// Aava send requests (RK9-894, same `pa:` prefix and endpoints as email_send):
//   A `request_board_approval` whose payload.kind is "aava_send", created by
//   aava-gate-relay (RK9-903) for a mail the Aava send gate holds. Only the RK9
//   company's approvals get a card (AAVA_TG_COMPANY_PREFIX); every other
//   request_board_approval is ignored, and a tap on one is refused.
//   ✅ Lähetä    → POST /api/approvals/:id/approve. The server sends nothing; the
//                  relay reads the decision and hands it to the gate, which sends
//                  only the stored message whose sha256 matches.
//                  RK9-922 (contract v2): the listener signs the decision with an
//                  Ed25519 key and puts the signature in decisionNote:
//                    "Hyväksytty Telegramista · aava-sig:v2:<base64>"
//                  The signed message is exactly these six lines (UTF-8, "\n",
//                  no trailing newline), built from the card's posting-time
//                  fingerprint:
//                    aava-send-v2 / <approvalId> / <gateId> / <sha256> /
//                    <cardDigest> / approve
//                  cardDigest is the SHA-256 of op, from, the recipients, subject,
//                  body and the hold reasons as the card showed them (the
//                  aava-sig block below, header aava-card-v2).
//                  The gate (RK9-920) checks it with the public key, so an
//                  `approved` status alone no longer sends mail. Without a usable
//                  key (missing, unreadable, readable by group/others, not
//                  Ed25519) an Aava ✅ approves nothing: the card says why and
//                  offers ❌ only. Only a private chat with the operator, or a
//                  tapper listed in AAVA_TG_APPROVER_IDS, can sign. The key, the
//                  signed message and the signature are never logged or sent to
//                  Telegram. A ❌-only card has no other path to send.
//   ❌ Hylkää    → ForceReply prompt; the reply text becomes decisionNote (not signed)
//   (no ✏️ — the gate holds one fixed message, a revision has nothing to revise)
//   From, To, subject and body are untrusted text: line breaks, bidi controls
//   and Telegram auto-links (/command, @mention, #tag) are neutralised, and
//   every body line carries a "│ " prefix.
//
// inbound customer email (RK9-667, info card only: no buttons, no callback prefix):
//   A card for every new human inbound message at any company's support inbox, so
//   the operator learns a customer wrote even when the agent closes the ticket
//   without a reply. Automated mail and outreach replies (own watcher) are skipped.
//   The first scan of a company only records a high-water mark; old mail is not
//   posted. If Telegram refuses a card the mark stays put and the next scan retries.
//
// agent questions (RK9-997, callback prefix `pq:`):
//   A card for every pending `ask_user_questions` issue-thread interaction on an
//   issue in in_review, blocked or in_progress, so an agent's escalation (e.g. a
//   support agent asking whether to delete an account) reaches the operator.
//   Questions addressed to an agent and Agent Chat conversations get no card.
//   ✍️ Vastaa   → ForceReply prompt per question, showing the full question
//                  (the card is a summary); the reply is an option number
//                  (multi-select: "1,3"), free text, or "ohita" for an optional
//                  question. A direct reply to the card starts the same way.
//   ✅ Lähetä   → after the last question a confirmation shows the answers; only
//                  this tap posts them to POST /api/issues/:id/interactions/:iid/respond.
//                  The server validates them and wakes the assignee by the
//                  interaction's continuationPolicy.
//   ❌ Peru     → nothing is sent; ✍️ Vastaa starts over.
//   Only the operator answers: a private chat's own user, or a sender listed in
//   QUESTION_TG_ANSWERER_IDS when TG_CHAT_ID is a group. The question text is
//   agent-written and may echo an untrusted email: it is neutralised (blank
//   glyphs and whitespace runs collapsed, domains not auto-linked) and every
//   line carries a "│ " prefix. Answered or withdrawn elsewhere → card closed.
//   Scanned at most every QUESTION_SCAN_INTERVAL_MS (60 s), so a card arrives
//   within about 1.5 minutes.
//
// An approve that times out, loses its connection or gets a 5xx (RK9-502) is never sent
// again. The listener reads the approval instead and puts its real state on
// the card: the outcome comment once approved, a fresh card if still pending.
//
// Deliberately a standalone .mjs with ZERO repo imports (plain `node` — the
// tsx/import path under /opt is known to hang, see vault
// paperclip_fork_git_gotchas / project_ai_support_desk_2026_07). Talks only to
// the Paperclip HTTP API (board token) and the Telegram Bot API.
//
// This bot needs its OWN token: one bot token supports exactly one getUpdates
// consumer, and the sunspot bot's is taken by sunspot-ig-listen.
//
// Env (systemd EnvironmentFile=/etc/paperclip/approval-telegram.env):
//   PAPERCLIP_API_URL   e.g. http://localhost:3100
//   PAPERCLIP_TOKEN     board token (pcp_board_…)
//   TG_BOT_TOKEN        BotFather token for the dedicated approvals bot
//   TG_CHAT_ID          operator's chat id (only this chat may tap buttons)
//   STATE_DIR           default /var/lib/paperclip/approval-telegram
//   OUTREACH_TG_ENABLED default 1; "0" disables the outreach draft source
//   INBOUND_TG_ENABLED  default 1; "0" disables the inbound customer email source
//   OUTREACH_TG_MAX_OPEN default 5; open outreach draft cards at a time (≥ 1; use
//                       OUTREACH_TG_ENABLED=0 to turn the source off, not 0 here)
//   AAVA_TG_COMPANY_PREFIX default RK9; the company whose aava_send approvals get
//                       a card ("" turns the Aava source off)
//   AAVA_TG_SIGN_KEY_FILE default /etc/paperclip/aava-approve-ed25519.key; the
//                       Ed25519 private key (PKCS8 PEM, owned by the listener's
//                       own user, mode 0400) that signs Aava ✅ decisions
//                       (RK9-922). Read once at start-up; a fixed key needs a
//                       listener restart. The listener runs as its own system
//                       user (pcp-approve), not as the agents' user, and
//                       STATE_DIR is 0700 (paperclip-approval-telegram.service).
//   AAVA_TG_APPROVER_IDS default ""; comma-separated Telegram user ids that may
//                       sign an Aava ✅ in a group chat. In a private chat the
//                       chat's own user may sign without the list.
//   QUESTION_TG_ENABLED default 1; "0" disables the agent question source (RK9-997)
//   QUESTION_TG_ANSWERER_IDS default ""; comma-separated Telegram user ids that
//                       may answer an agent question in a group chat. In a
//                       private chat the chat's own user may answer without it.
//   PAPERCLIP_UI_URL    default https://paperclip.rk9.fi; base of the issue link
//                       on a question card
//
//   node approval-telegram-listener.mjs            # long-poll listener (systemd)
//   node approval-telegram-listener.mjs --once     # one scan+drain, then exit (smoke)

import { readFileSync, writeFileSync, mkdirSync, renameSync, openSync, fstatSync, closeSync, constants as fsConstants } from "node:fs";
import { join } from "node:path";
import { createHash, createHmac, createPrivateKey, sign as cryptoSign, timingSafeEqual } from "node:crypto";

const API_URL = (process.env.PAPERCLIP_API_URL ?? "http://localhost:3100").replace(/\/$/, "");
const PCP_TOKEN = process.env.PAPERCLIP_TOKEN ?? "";
const TG_TOKEN = process.env.TG_BOT_TOKEN ?? "";
const TG_CHAT = String(process.env.TG_CHAT_ID ?? "");
const STATE_DIR = process.env.STATE_DIR ?? "/var/lib/paperclip/approval-telegram";
const SCAN_MIN_INTERVAL_MS = 20_000;
const NOTE_PROMPT_TTL_MS = 30 * 60_000;
// RK9-502: how long a timed-out approve waits for the server's outcome comment.
const APPROVE_OUTCOME_WAIT_MS = 30 * 60_000;
// RK9-502: a timed-out approve may still be queued on the server; a pending
// approval counts as "not recorded" only after this long.
const APPROVE_PENDING_GRACE_MS = 60_000;
const OUTREACH_ENABLED = (process.env.OUTREACH_TG_ENABLED ?? "1") !== "0";
const INBOUND_ENABLED = (process.env.INBOUND_TG_ENABLED ?? "1") !== "0";
const OUTREACH_MAX_OPEN = Math.max(1, Number.parseInt(process.env.OUTREACH_TG_MAX_OPEN ?? "5", 10) || 5);
const AAVA_COMPANY_PREFIX = (process.env.AAVA_TG_COMPANY_PREFIX ?? "RK9").trim();
const telegramIdSet = (raw) =>
  new Set(
    String(raw ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter((id) => /^[0-9]{1,20}$/.test(id)),
  );
const AAVA_APPROVER_IDS = telegramIdSet(process.env.AAVA_TG_APPROVER_IDS);
const QUESTION_ENABLED = (process.env.QUESTION_TG_ENABLED ?? "1") !== "0";
const QUESTION_ANSWERER_IDS = telegramIdSet(process.env.QUESTION_TG_ANSWERER_IDS);
const QUESTION_SCAN_INTERVAL_MS = 60_000;
const UI_URL = (process.env.PAPERCLIP_UI_URL || "https://paperclip.rk9.fi").replace(/\/$/, "");

if (!PCP_TOKEN || !TG_TOKEN || !TG_CHAT) {
  console.error("Missing PAPERCLIP_TOKEN / TG_BOT_TOKEN / TG_CHAT_ID");
  process.exit(1);
}

// ── RK9-922: Ed25519 key that signs Aava ✅ decisions ─────────────────────────
// Read once at start-up. On any problem the listener keeps running: other
// cards work as before, and an Aava card offers ❌ only and says why. The
// reason is plain Finnish and never holds key material; the log line names
// the file path but not its content.
const AAVA_SIGN_KEY_FILE = process.env.AAVA_TG_SIGN_KEY_FILE || "/etc/paperclip/aava-approve-ed25519.key";
function loadAavaSignKey(path) {
  let fd;
  try {
    // O_NONBLOCK: a FIFO must not hang start-up; O_NOFOLLOW: no symlinked key.
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | fsConstants.O_NOFOLLOW);
  } catch (e) {
    return { key: null, reason: e.code === "ENOENT" ? "avaintiedostoa ei ole" : "avaintiedostoa ei voi avata", log: e.code ?? "open failed" };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { key: null, reason: "avaintiedosto ei ole tavallinen tiedosto", log: "not a regular file" };
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      return { key: null, reason: "avaintiedoston omistaja ei ole kuuntelijan käyttäjä", log: `owner uid ${st.uid}, want ${process.getuid()}` };
    }
    if ((st.mode & 0o077) !== 0) {
      return {
        key: null,
        reason: "avaintiedoston oikeudet sallivat ryhmän tai muiden käytön",
        log: `mode ${(st.mode & 0o777).toString(8)} allows group/others (want 0400)`,
      };
    }
    let key;
    try {
      key = createPrivateKey({ key: readFileSync(fd), format: "pem" });
    } catch {
      return { key: null, reason: "avaintiedosto ei ole kelvollinen PEM-avain", log: "not a valid PEM private key" };
    }
    if (key.asymmetricKeyType !== "ed25519") {
      return { key: null, reason: "avain ei ole Ed25519-avain", log: `key type ${key.asymmetricKeyType ?? "?"}, want ed25519` };
    }
    return { key, reason: null, log: null };
  } catch (e) {
    return { key: null, reason: "avaintiedostoa ei voi lukea", log: e.code ?? "read failed" };
  } finally {
    closeSync(fd);
  }
}
const AAVA_SIGN = AAVA_COMPANY_PREFIX
  ? loadAavaSignKey(AAVA_SIGN_KEY_FILE)
  : { key: null, reason: "Aava-lähde on pois päältä", log: "Aava source off" };
if (AAVA_COMPANY_PREFIX && !AAVA_SIGN.key) {
  console.error(`aava signing key ${AAVA_SIGN_KEY_FILE} unusable: ${AAVA_SIGN.log} — Aava ✅ disabled, cards offer ❌ only`);
}

// RK9-922: state.json may be tampered with. An Aava row's posting-time
// fingerprint (`sig`) decides what ✅ signs, so the row carries an HMAC over
// approval id, Telegram message id, fingerprint, type, kind and label. The
// HMAC key is derived
// from the signing key (domain-separated, never stored), so whoever can write
// the state file but not read the key cannot make the listener sign content
// that no card showed. A row without a valid MAC never signs; the next scan
// re-posts its card.
const AAVA_CARD_MAC_KEY = AAVA_SIGN.key
  ? createHash("sha256")
      .update("aava-row-mac-key-v1\n")
      .update(AAVA_SIGN.key.export({ format: "der", type: "pkcs8" }))
      .digest()
  : null;
const aavaRowMac = (approvalId, row) =>
  createHmac("sha256", AAVA_CARD_MAC_KEY)
    .update(JSON.stringify(["aava-row-v2", approvalId, row.messageId, row.sig, row.type, row.kind, row.label]))
    .digest();
function aavaCardMacOk(approvalId, entry) {
  if (!AAVA_CARD_MAC_KEY || typeof entry?.mac !== "string" || typeof entry.sig !== "string") return false;
  if (!Number.isSafeInteger(entry.messageId) || typeof entry.type !== "string" || typeof entry.kind !== "string") return false;
  if (typeof entry.label !== "string") return false;
  const given = Buffer.from(entry.mac, "base64");
  const want = aavaRowMac(approvalId, entry);
  return given.length === want.length && timingSafeEqual(given, want);
}

// TG_API_BASE is only overridden by the test harness (points both APIs at a mock server).
const TG_API = `${(process.env.TG_API_BASE ?? "https://api.telegram.org").replace(/\/$/, "")}/bot${TG_TOKEN}`;
const STATE_PATH = join(STATE_DIR, "state.json");

// ── state: posted approvals + tg offset + open ForceReply note prompts ────────
function loadState() {
  let state;
  try {
    state = JSON.parse(readFileSync(STATE_PATH, "utf8"));
  } catch {
    state = { offset: 0, posted: {}, notePrompts: {} };
  }
  // RK9-222: outreach draft cards live in their own map, keyed by
  // outreach_messages.id; a pre-RK9-222 state.json simply lacks the key.
  state.postedOutreach ??= {};
  // RK9-667: per-company ISO high-water mark of the inbound email already handled.
  state.inboundSince ??= {};
  // RK9-997: open agent question cards, keyed by issue_thread_interactions.id.
  state.postedQuestions ??= {};
  return state;
}
function saveState(state) {
  mkdirSync(STATE_DIR, { recursive: true });
  const tmp = STATE_PATH + ".tmp";
  writeFileSync(tmp, JSON.stringify(state) + "\n");
  renameSync(tmp, STATE_PATH);
}
const state = loadState();

// ── tiny clients ──────────────────────────────────────────────────────────────
async function tg(method, params, timeoutMs = 15_000) {
  const res = await fetch(`${TG_API}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return res.json();
}

async function pcp(method, path, body) {
  const res = await fetch(`${API_URL}/api${path}`, {
    method,
    headers: {
      authorization: `Bearer ${PCP_TOKEN}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* non-JSON error body */
  }
  return { ok: res.ok, status: res.status, json };
}

// ── message rendering ─────────────────────────────────────────────────────────
function renderApproval(companyName, approval) {
  const p = approval.payload ?? {};
  const to = Array.isArray(p.to) ? p.to.join(", ") : "?";
  let body = typeof p.bodyMarkdown === "string" ? p.bodyMarkdown : "(ei runkoa)";
  if (body.length > 3000) body = body.slice(0, 2997) + "…";
  const lines = [
    `📧 Hyväksyntä — ${companyName}`,
    `Vastaanottaja: ${to}`,
    `Aihe: ${p.subject ?? "?"}`,
  ];
  // RK9-319: the requesting run received untrusted content (e.g. the inbound
  // email this answers). Read the draft for injected instructions.
  const taintLine = renderTaintLine(p.taint);
  if (taintLine) lines.push(taintLine);
  lines.push("──────────", body);
  return lines.join("\n");
}

const TAINT_KIND_LABELS = {
  email_inbound_wake: "saapuva sähköposti",
  email_issue_context: "sähköpostitiketti",
  email_body_read: "luettu sähköpostin runko",
  propagated_wake: "tainted-ajon herätys",
  resumed_session: "tainted-sessio",
};

function renderTaintLine(taint) {
  if (!taint || typeof taint !== "object") return null;
  const kinds = Array.isArray(taint.sources)
    ? [...new Set(taint.sources.map((s) => TAINT_KIND_LABELS[s?.kind] ?? String(s?.kind ?? "?")))]
    : [];
  return `⚠️ Ajo luki epäluotettavaa sisältöä (lähde: ${kinds.length > 0 ? kinds.join(", ") : "tuntematon"})`;
}

const EMAIL_SEND = "email_send";
const VOICE_ACTION = "voice_action";
// RK9-894: Aava send requests ride on the generic board approval type, because
// approving an email_send would make the server send the mail itself.
const BOARD_APPROVAL = "request_board_approval";
const AAVA_SEND = "aava_send";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Every character a Telegram client may draw as a line break.
const LINE_BREAK_RE = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/;

// What a voice card shows. A board actor can request a revision and resubmit
// a new payload between two scans; the approval is then pending again, so a
// changed signature is the only sign that the open card is stale.
const voiceSignature = (payload) => {
  const p = payload ?? {};
  return JSON.stringify([p.action, p.issueId, p.identifier, p.body, p.status]);
};

// `rejectOnly`: an Aava card whose content is masked offers ❌ only (RK9-894).
const buildMarkup = (approvalId, type, rejectOnly = false) => ({
  inline_keyboard: [
    [
      ...(rejectOnly
        ? []
        : [{ text: type === BOARD_APPROVAL ? "✅ Lähetä" : "✅ Hyväksy", callback_data: `pa:a:${approvalId}` }]),
      { text: "❌ Hylkää", callback_data: `pa:r:${approvalId}` },
      ...(type === EMAIL_SEND ? [{ text: "✏️ Revisio", callback_data: `pa:v:${approvalId}` }] : []),
    ],
  ],
});

// One line, at most `max` chars: titles and names must not break the card layout.
const oneLine = (value, max) => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  // never leave half of a surrogate pair at the cut: Telegram refuses it
  return text.slice(0, max - 1).replace(/[\ud800-\udbff]$/, "") + "…";
};

// ── RK9-894: Aava send requests ───────────────────────────────────────────────
// The relay (RK9-903) writes this exact payload. A payload that breaks the
// contract gets no card: it never reaches the operator half-rendered.
const AAVA_GATE_ID_RE = /^g-[0-9a-f]{16}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const EMAIL_RE = /^[^\s@<>"]{1,200}@[^\s@<>"]{1,200}$/;
const isEmail = (v) => typeof v === "string" && EMAIL_RE.test(v);
// The approvals API masks credential-looking values before it answers
// (redactEventPayload, server/src/redaction.ts REDACTED_EVENT_VALUE and
// adapter-utils REDACTED_COMMAND_TEXT_VALUE: both this exact string).
const REDACTED_MARK = "***REDACTED***";

// null: no card. { masked: true }: the card cannot show the message the gate
// would send (a masked value, or no valid sha256), so it offers ❌ only.
function aavaShape(p) {
  if (
    !p ||
    typeof p !== "object" ||
    p.kind !== AAVA_SEND ||
    p.version !== 1 ||
    typeof p.gateId !== "string" ||
    !AAVA_GATE_ID_RE.test(p.gateId) ||
    (p.op !== "reply" && p.op !== "new") ||
    typeof p.from !== "string" ||
    !Array.isArray(p.to) ||
    p.to.length === 0 ||
    !p.to.every((a) => typeof a === "string") ||
    typeof p.subject !== "string" ||
    typeof p.body !== "string" ||
    !Array.isArray(p.reasons) ||
    !p.reasons.every((r) => typeof r === "string")
  ) {
    return null;
  }
  const masked =
    [p.from, ...p.to, p.subject, p.body].some((v) => v.includes(REDACTED_MARK)) ||
    typeof p.sha256 !== "string" ||
    !SHA256_RE.test(p.sha256);
  if (!masked && !(isEmail(p.from) && p.to.every(isEmail))) return null;
  return { masked };
}

// Only an unmasked, contract-true payload may be approved.
const isAavaSendPayload = (p) => aavaShape(p)?.masked === false;

// What an Aava card shows, plus the hash the gate checks. A changed signature
// closes the open card and posts a fresh one (same rule as voiceSignature).
const aavaSignature = (payload) => {
  const p = payload ?? {};
  return JSON.stringify([p.gateId, p.op, p.from, p.to, p.subject, p.body, p.reasons, p.sha256]);
};

// Bidi overrides/isolates can reorder an address on screen; C0 controls have no
// business in a card.
// Zero-width and other invisible format characters can hide inside an address.
const UNSAFE_CHARS_RE =
  /[\u0000-\u0008\u000e-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
// Telegram turns /cmd, @name, #tag and $TAG in plain text into tappable
// entities. A WORD JOINER after the sigil keeps the look and breaks the entity.
const AUTOLINK_SIGIL_RE = /([/@#$])(?=[\p{L}\p{N}_])/gu;
// Characters a Telegram client draws as nothing (format characters, Unicode
// default-ignorables, tag characters, variation selectors, Hangul fillers, C0
// controls other than the line breaks). The card strips them, so a message
// that holds any cannot be shown in full (RK9-894 verifier round 2).
const INVISIBLE_RE =
  /[\p{Cf}\u0000-\u0008\u000e-\u001f\u007f\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2060-\u206f\u3164\ufe00-\ufe0f\uffa0\ufff0-\ufff8\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d17a}\u{e0000}-\u{e0fff}]/gu;
const neutralize = (text) => String(text ?? "").replace(UNSAFE_CHARS_RE, "").replace(INVISIBLE_RE, "").replace(/\p{Cs}/gu, "").replace(AUTOLINK_SIGIL_RE, "$1\u2060");
// A header value: one line, neutralised, at most `max` chars.
const headerText = (value, max) => oneLine(neutralize(String(value ?? "").split(LINE_BREAK_RE).join(" ")), max);

// <aava-charset>
// RK9-894 (orchestrator, binding after verifier round 4): ✅ is offered only
// when from, to, subject and body consist of a closed list of characters the
// operator can read off the card. Unicode classes are not used on purpose: a
// class such as So holds blanks (U+2800) and line breaks were missed. Emoji
// and other scripts stay ❌-only; the gate normalises outgoing text to the
// same list in a separate ticket. This block is self-contained: the test
// evaluates it on its own and walks U+0000–U+10FFFF through it.
const AAVA_EXTRA_CODE_POINTS = new Set([
  0x2013, 0x2014, 0x2018, 0x2019, 0x201c, 0x201d, 0x201e, 0x2022, 0x2026, 0x20ac,
]);
function isAavaTextCodePoint(cp) {
  return (cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa1 && cp <= 0x17f && cp !== 0xad) || AAVA_EXTRA_CODE_POINTS.has(cp);
}

// Reason codes as hosts/aava/aava-gate.py emits them (RK9-903, exact strings).
// Maps, not object literals: "constructor" must not resolve to a function.
const AAVA_REASON_LABELS = new Map([
  ["new-recipient", "uusi vastaanottaja"],
  ["added-recipient", "lisätty vastaanottaja"],
  ["own-address", "vastaanottaja on oma osoite"],
  ["brand-address", "vastaanottaja on brändiosoite"],
  ["not-own-address", "osoite ei ole Aavan oma"],
  ["reply-to-mismatch", "Reply-To eroaa lähettäjästä"],
  ["reply-to-bad", "virheellinen Reply-To"],
  ["no-message-id", "emoviestiltä puuttuu Message-ID"],
  ["auto", "emoviesti on automaattiposti"],
  ["caller-hold", "Aava pyysi hyväksyntää"],
  ["free-replies-off", "kaikki posti hyväksytetään"],
]);
const AAVA_DMARC_LABELS = new Map([
  ["no-received", "ei Received-otsaketta"],
  ["no-auth-results", "ei Authentication-Results-otsaketta"],
  ["authserv", "väärä tarkistuspalvelin"],
  ["no-dmarc", "ei DMARC-tulosta"],
  ["ambiguous", "monitulkintainen tulos"],
  ["header-from", "From-otsake ei täsmää"],
]);
const AAVA_REASON_TOKEN_RE = /^[a-z0-9_-]{1,40}$/;
const AAVA_REASONS_MAX = 10;
// A flood of lines pushes the buttons far from the headers (round 5, M1).
const AAVA_BODY_LINES_MAX = 120;
const AAVA_BLANK_LINES_MAX = 2;
// The contract fields plus the relay's four web-UI fields (RK9-903). Any other
// key (cc, bcc, attachments, …) might change what is sent: ✅ is blocked.
const AAVA_PAYLOAD_KEYS = new Set([
  "kind", "version", "gateId", "op", "from", "to", "subject", "body", "reasons", "sha256", "createdAt",
  "title", "summary", "recommendedAction", "proposedComment",
]);

// The plain-language label of a gate reason code, or null for an unknown code.
function aavaReasonLabel(code) {
  if (typeof code !== "string") return null;
  if (AAVA_REASON_LABELS.has(code)) return AAVA_REASON_LABELS.get(code);
  if (code.startsWith("screen:")) {
    const hit = code.slice("screen:".length);
    return AAVA_REASON_TOKEN_RE.test(hit) ? `seula: ${hit}` : null;
  }
  if (code.startsWith("dmarc:")) {
    const why = code.slice("dmarc:".length);
    if (AAVA_DMARC_LABELS.has(why)) return `DMARC ei läpäissyt (${AAVA_DMARC_LABELS.get(why)})`;
    const result = why.startsWith("dmarc-") ? why.slice("dmarc-".length) : "";
    return AAVA_REASON_TOKEN_RE.test(result) ? `DMARC ei läpäissyt (tulos ${result})` : null;
  }
  return null;
}

// Each rule returns { field, rule, codePoint? } for the first thing that blocks ✅.
function aavaTextBlocker(field, value, multiline) {
  // RK9-922: no CRLF normalisation. A "\r" is outside the list in every
  // field, so the bytes the digest covers are the lines the card shows.
  const text = value;
  // only line breaks and spaces count as empty too (round 5, L1)
  if (/^[\n ]*$/.test(text)) return { field, rule: "empty" };
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (multiline && cp === 0x0a) continue;
    if (!isAavaTextCodePoint(cp)) return { field, rule: "char", codePoint: cp };
  }
  if (!multiline && (text.startsWith(" ") || text.endsWith(" "))) return { field, rule: "edge-space" };
  const lines = multiline ? text.split("\n") : [text];
  if (lines.length > AAVA_BODY_LINES_MAX) return { field, rule: "too-many-lines" };
  let blankRun = 0;
  for (const line of lines) {
    if (line.includes("  ")) return { field, rule: "space-run" };
    // the plain-text signature delimiter "-- " is the one line that may end in a space
    if (multiline && line !== "-- " && line.endsWith(" ")) return { field, rule: "trailing-space" };
    blankRun = line === "" ? blankRun + 1 : 0;
    if (blankRun > AAVA_BLANK_LINES_MAX) return { field, rule: "blank-run" };
  }
  return null;
}

function aavaAddressBlocker(field, value) {
  for (const ch of value) {
    const cp = ch.codePointAt(0);
    if (cp < 0x21 || cp > 0x7e) return { field, rule: "char", codePoint: cp };
  }
  return /^[^@<>"]{1,200}@[^@<>"]{1,200}$/.test(value) ? null : { field, rule: "address" };
}

function aavaReasonsBlocker(reasons) {
  if (reasons.length > AAVA_REASONS_MAX) return { field: "reasons", rule: "too-many" };
  for (const r of reasons) if (aavaReasonLabel(r) === null) return { field: "reasons", rule: "unknown-reason" };
  return null;
}

// null: the character and spacing rules allow ✅. Expects a payload that
// passed aavaShape (strings and arrays of strings).
function aavaApprovalBlocker(p) {
  const unknownKey = Object.keys(p).find((k) => !AAVA_PAYLOAD_KEYS.has(k));
  if (unknownKey !== undefined) return { field: "payload", rule: "unknown-field", key: unknownKey };
  return (
    aavaAddressBlocker("from", p.from) ??
    p.to.reduce((found, a) => found ?? aavaAddressBlocker("to", a), null) ??
    aavaTextBlocker("subject", p.subject, false) ??
    aavaTextBlocker("body", p.body, true) ??
    aavaReasonsBlocker(p.reasons)
  );
}
// </aava-charset>

const AAVA_FIELD_LABELS = { payload: "Payload", from: "From", to: "To", subject: "Aihe", body: "Runko", reasons: "Syyt" };
const AAVA_RULE_TEXTS = {
  empty: "tyhjä",
  "edge-space": "välilyönti alussa tai lopussa",
  "space-run": "useampi välilyönti peräkkäin",
  "trailing-space": "välilyönti rivin lopussa",
  address: "virheellinen osoite",
  "too-many": `yli ${AAVA_REASONS_MAX} syytä`,
  "unknown-reason": "tuntematon syykoodi",
  "too-many-lines": `yli ${AAVA_BODY_LINES_MAX} riviä`,
  "blank-run": `yli ${AAVA_BLANK_LINES_MAX} tyhjää riviä peräkkäin`,
};
const aavaBlockerLine = (b) =>
  `⛔ ✅ estetty — ${AAVA_FIELD_LABELS[b.field]}: ${
    b.rule === "char"
      ? `kielletty merkki U+${b.codePoint.toString(16).toUpperCase().padStart(4, "0")}`
      : b.rule === "unknown-field"
        ? `tuntematon kenttä "${headerText(b.key, 40)}"`
        : AAVA_RULE_TEXTS[b.rule]
  }. Tätä viestiä ei voi hyväksyä.`;

// Display only: an unknown code (which blocks ✅) is shown neutralised.
const aavaReason = (code) => aavaReasonLabel(code) ?? headerText(code, 60);
// Placeholders use ⟨ ⟩, which are outside the list: a card that offers ✅
// can never show text that looks like a placeholder.
const AAVA_EMPTY_SUBJECT = "⟨tyhjä aihe⟩";
const AAVA_EMPTY_BODY = "⟨tyhjä runko⟩";

// Telegram's cap is 4096 chars; String#length counts UTF-16 units, which is
// never less than the char count, so this budget leaves room for the footer.
const AAVA_CARD_MAX = 3900;
const AAVA_RECIPIENTS_SHOWN = 20;
const AAVA_ADDRESS_MAX = 200;
const AAVA_TO_LINE_MAX = 1200;
const AAVA_SUBJECT_MAX = 300;
const AAVA_REASONS_SHOWN = 10;
const AAVA_INCOMPLETE_LINE = "✂️ Kortti ei näytä koko viestiä, joten sitä ei voi hyväksyä.";

function aavaRecipients(to) {
  const shown = to.slice(0, AAVA_RECIPIENTS_SHOWN).map((a) => headerText(a, AAVA_ADDRESS_MAX));
  const more = to.length - shown.length;
  return `${shown.join(", ")}${more > 0 ? ` (+${more} muuta)` : ""}`;
}

// Shown after the decision, so a decided card still says what it was about.
const aavaLabel = (p) => `To: ${headerText(aavaRecipients(p.to), 300)}\nAihe: ${headerText(p.subject, 200) || AAVA_EMPTY_SUBJECT}`;

// Every header is bounded, so the head stays near 3000 chars and the body
// always has room. `complete` is false when the card cannot show the whole
// message (masked content, a cut header, hidden recipients, a cut body): the
// operator must not approve what they did not see, so such a card offers ❌
// only and ✅ is refused (orchestrator decision, RK9-894).
// `keyReason` (RK9-922): the signing key is unusable; the card says why. The
// caller offers ❌ only. The tap-time check (aavaApprovable) never passes it.
function renderAavaSend(companyName, approval, masked, keyReason = null) {
  const p = approval.payload;
  let complete = !masked;
  const hdr = (value, max) => {
    if (headerText(value, Infinity).length > max) complete = false;
    return headerText(value, max);
  };

  const recipients = p.to.slice(0, AAVA_RECIPIENTS_SHOWN).map((a) => hdr(a, AAVA_ADDRESS_MAX));
  if (p.to.length > AAVA_RECIPIENTS_SHOWN) complete = false;
  const more = p.to.length > recipients.length ? ` (+${p.to.length - recipients.length} muuta)` : "";
  let toLine = recipients.join(", ");
  if (toLine.length + more.length > AAVA_TO_LINE_MAX) {
    complete = false;
    toLine = oneLine(toLine, AAVA_TO_LINE_MAX - more.length);
  }
  toLine += more;
  const reasons = p.reasons.slice(0, AAVA_REASONS_SHOWN).map(aavaReason);
  if (p.reasons.length > reasons.length) reasons.push(`+${p.reasons.length - reasons.length} muuta`);

  const head = [
    `📨 Aava: lähetys odottaa — ${headerText(companyName, 100)}`,
    `From: ${hdr(p.from, AAVA_ADDRESS_MAX)}`,
    `To${p.to.length > 1 ? ` (${p.to.length})` : ""}: ${toLine}`,
    `Aihe: ${hdr(p.subject, AAVA_SUBJECT_MAX) || AAVA_EMPTY_SUBJECT}`,
    `Tyyppi: ${p.op === "reply" ? "vastaus ketjuun" : "uusi viesti"}`,
    `Syyt: ${reasons.length ? reasons.join(", ") : "⟨ei syitä⟩"}`,
  ];
  if (masked) head.push("⚠️ Sisältöä on peitetty, viesti ei vastaa lähtevää. Tätä ei voi hyväksyä.");
  if (keyReason) head.push(aavaKeyLine(keyReason));
  const blocker = aavaApprovalBlocker(p);
  if (blocker) {
    complete = false;
    head.push(aavaBlockerLine(blocker));
  }
  const tail = [
    `Tunniste: ${p.gateId} · sha256 ${
      typeof p.sha256 === "string" && SHA256_RE.test(p.sha256) ? `${p.sha256.slice(0, 12)}…` : "puuttuu tai virheellinen"
    }`,
    "──────────",
  ];

  // The incomplete line is decided after the body, so its room is reserved
  // now. The title is counted at its longest (company name cut at 100), so
  // `complete` does not depend on the company name: the tap-time check in
  // aavaApprovable renders without it and must reach the same answer.
  const headLength = [`${head[0].split(" — ")[0]} — ${"x".repeat(100)}`, ...head.slice(1), AAVA_INCOMPLETE_LINE, ...tail].join("\n").length;
  const footer = (shown) => `\n──────────\n✂️ Runko katkaistu: näytetty ${shown} / ${p.body.length} merkkiä.`;
  const budget = AAVA_CARD_MAX - headLength - footer(p.body.length).length;
  const bodyLines = p.body.length ? p.body.split(LINE_BREAK_RE) : [AAVA_EMPTY_BODY];
  let body = "";
  let shownChars = 0;
  let truncated = false;
  for (const raw of bodyLines) {
    const line = `\n│ ${neutralize(raw)}`;
    if (body.length + line.length <= budget) {
      body += line;
      shownChars += raw.length + 1;
      continue;
    }
    let part = line.slice(0, Math.max(0, budget - body.length - 1));
    // never leave half of a surrogate pair at the cut
    if (/[\ud800-\udbff]$/.test(part)) part = part.slice(0, -1);
    if (part.length > 3) {
      body += part + "…";
      shownChars += Math.max(0, part.length - 3);
    }
    truncated = true;
    break;
  }
  if (truncated) {
    complete = false;
    body += footer(Math.min(shownChars, p.body.length));
  }
  if (!complete && !masked && !blocker) head.push(AAVA_INCOMPLETE_LINE);
  return { text: [...head, ...tail].join("\n") + body, complete };
}

// RK9-894: the relay creates its approvals with a board key. An agent-created
// approval always carries requestedByAgentId (the route fills in the caller),
// so an aava_send from an agent is a forgery attempt and gets no card.
const isBoardCreated = (approval) => !approval?.requestedByAgentId;

// ✅ is allowed only on a board-created, unmasked, contract-true payload that
// the card can show in full.
const aavaApprovable = (approval) =>
  isBoardCreated(approval) && isAavaSendPayload(approval.payload) && renderAavaSend("", approval, false).complete;

// ── RK9-922: signed Aava approval ─────────────────────────────────────────────
// Binding contract v2 shared with the gate (RK9-920): six lines, UTF-8, "\n",
// no trailing newline; plain Ed25519 (no pre-hash), standard padded base64.
const APPROVE_NOTE = "Hyväksytty Telegramista";

// <aava-sig>
// RK9-922 contract v2 (binding, the same in the gate, RK9-920). This block is
// self-contained: the test evaluates it on its own against the shared vector.
const AAVA_SIG_TAG = "aava-sig:v2:";
// One field: its UTF-8 byte length in decimal ASCII, ":", the bytes, "\n".
function aavaDigestField(value) {
  const bytes = Buffer.from(value, "utf8");
  return Buffer.concat([Buffer.from(`${bytes.length}:`, "ascii"), bytes, Buffer.from("\n", "ascii")]);
}
// SHA-256 (lowercase hex) of "aava-card-v2\n" and the fields op, from, the
// recipient count, each recipient, subject, body, the reason count and each
// hold reason in payload order (contract clarification 17.11.2026). No
// normalisation, no trim. null when a value is not a well-formed string (a
// lone surrogate does not survive UTF-8, so the gate could never compute the
// same digest).
function aavaCardDigest(op, from, to, subject, body, reasons) {
  if (!Array.isArray(to) || !Array.isArray(reasons)) return null;
  const fields = [op, from, String(to.length), ...to, subject, body, String(reasons.length), ...reasons];
  if (!fields.every((v) => typeof v === "string" && v.isWellFormed())) return null;
  return createHash("sha256")
    .update(Buffer.concat([Buffer.from("aava-card-v2\n", "ascii"), ...fields.map(aavaDigestField)]))
    .digest("hex");
}
const aavaSignedMessage = (approvalId, gateId, sha256, cardDigest) =>
  ["aava-send-v2", approvalId, gateId, sha256, cardDigest, "approve"].join("\n");
// A decisionNote for display: everything from "aava-sig:" on is cut off.
function stripAavaSig(note) {
  const at = String(note).indexOf("aava-sig:");
  return at < 0 ? String(note) : String(note).slice(0, at).replace(/[\s·]+$/u, "");
}
// </aava-sig>

// Plain-language line for a card that cannot offer ✅ because the key is unusable.
const aavaKeyLine = (reason) =>
  `🔑 ✅ ei käytössä: hyväksynnän allekirjoitusavain ei toimi (${reason}). Ylläpito korjaa avaimen ja käynnistää kuuntelijan uudelleen, ja kortti tulee silloin uudelleen.`;

// Signs the ✅ of the card as it was posted: gateId, sha256 and the cardDigest
// fields (reasons included) come from the posting-time fingerprint (the state row's `sig`, see
// aavaSignature, protected by the row MAC), never from a later read. Returns
// { note } or { refusal } (text for the operator).
// The message and the signature are never logged.
function aavaSignedNote(approvalId, postedSig) {
  if (!AAVA_SIGN.key) return { refusal: `Allekirjoitusavain ei toimi (${AAVA_SIGN.reason}) — tätä ei voi hyväksyä.` };
  let fingerprint = null;
  try {
    fingerprint = JSON.parse(postedSig ?? "");
  } catch {
    /* no fingerprint: refused below */
  }
  const id = String(approvalId ?? "").toLowerCase();
  // aavaSignature: [gateId, op, from, to, subject, body, reasons, sha256]
  const fp = Array.isArray(fingerprint) && fingerprint.length === 8 ? fingerprint : [];
  const [gateId, op, from, to, subject, body, reasons, sha256] = fp;
  const cardDigest = fp.length ? aavaCardDigest(op, from, to, subject, body, reasons) : null;
  if (
    cardDigest === null ||
    !UUID_RE.test(id) ||
    typeof gateId !== "string" ||
    !AAVA_GATE_ID_RE.test(gateId) ||
    typeof sha256 !== "string" ||
    !SHA256_RE.test(sha256)
  ) {
    return { refusal: "Kortin tunnisteet eivät kelpaa allekirjoitukseen — käytä uusinta korttia." };
  }
  let signature;
  try {
    signature = cryptoSign(null, Buffer.from(aavaSignedMessage(id, gateId, sha256, cardDigest), "utf8"), AAVA_SIGN.key);
  } catch (e) {
    console.error(`aava approval ${id}: signing failed (${e.code ?? e.name ?? "error"})`);
    signature = null;
  }
  if (!signature || signature.length !== 64) return { refusal: "Allekirjoitus epäonnistui — tätä ei hyväksytty." };
  return { note: `${APPROVE_NOTE} · ${AAVA_SIG_TAG}${signature.toString("base64")}` };
}

// RK9-481: one voice_action card. The issue and its assignee are read live so
// the card shows the issue as it is now; a lookup that answers with an error
// still renders the card from the payload, and says that the wake target is
// unknown. A lookup that throws skips the card until the next scan.
async function renderVoiceAction(companyName, approval) {
  const p = approval.payload ?? {};
  const issueRes = UUID_RE.test(p.issueId ?? "") ? await pcp("GET", `/issues/${p.issueId}`) : null;
  const issue = issueRes?.ok ? issueRes.json : null;
  const lines = [`🚗 Grok-ehdotus — ${companyName}`];
  if (issue) {
    lines.push(`Tiketti: ${issue.identifier ?? p.identifier ?? "?"} — ${oneLine(issue.title, 200)}`.trimEnd());
  } else {
    lines.push(`Tiketti: ${p.identifier ?? "?"} (tikettiä ei voitu lukea)`);
  }
  if (p.action === "issue_comment") {
    // Never truncated: the operator approves this exact text (≤ 1000 chars by
    // schema). Every line carries a "│ " prefix, so the text cannot pose as a
    // card line (a forged "🔔 herättää" or "Toimi:").
    const body = typeof p.body === "string" ? p.body : "(ei tekstiä)";
    lines.push("Toimi: kommentti", ...body.split(LINE_BREAK_RE).map((line) => `│ ${line}`));
  } else if (p.action === "issue_status") {
    lines.push(`Toimi: tilamuutos ${issue?.status ?? "?"} → ${p.status ?? "?"}`);
  } else {
    lines.push(`Toimi: tuntematon (${String(p.action ?? "?")})`);
  }
  const wake = await renderWakeLine(issue);
  if (wake) lines.push(wake);
  return lines.join("\n");
}

async function renderWakeLine(issue) {
  if (!issue) return "🔔 herättää: ei tiedossa (tikettiä ei voitu lukea)";
  if (!UUID_RE.test(issue.assigneeAgentId ?? "")) return null;
  const agentRes = await pcp("GET", `/agents/${issue.assigneeAgentId}`);
  const name = agentRes.ok && typeof agentRes.json?.name === "string" ? agentRes.json.name : null;
  return `🔔 herättää: ${name ? oneLine(name, 100) : "tiketin assignee-agentti"}`;
}

// RK9-222: one outreach draft card. `prospect` may be null when the lookup
// failed — the card still renders so the operator can act on the message.
function renderOutreachDraft(companyName, message, prospect, waiting) {
  const who = prospect ? `${prospect.orgName ?? "?"} <${prospect.email ?? "?"}>` : "(prospekti ei saatavilla)";
  let body = typeof message.bodyText === "string" ? message.bodyText : "(ei runkoa)";
  if (body.length > 3000) body = body.slice(0, 2997) + "…";
  const lines = [
    `✉️ Outreach-luonnos — ${companyName}`,
    `Prospekti: ${who}`,
    `Sekvenssi: ${message.sequenceName ?? "⚠️ ei sekvenssiä"}`,
    `Aihe: ${message.subject ?? "?"}`,
    "──────────",
    body,
  ];
  if (waiting > 0) lines.push("──────────", `Jonossa vielä ${waiting} luonnosta.`);
  return lines.join("\n");
}

const buildOutreachMarkup = (messageId) => ({
  inline_keyboard: [
    [
      { text: "✅ Hyväksy", callback_data: `po:a:${messageId}` },
      { text: "❌ Hylkää", callback_data: `po:r:${messageId}` },
    ],
  ],
});

async function editDone(messageId, text) {
  await tg("editMessageText", {
    chat_id: TG_CHAT,
    message_id: messageId,
    text,
    reply_markup: { inline_keyboard: [] },
  }).catch(() => {});
}

// ── scan: post new pending email_send / voice_action approvals, clean up decided ones
let companiesCache = { at: 0, list: [] };
async function listCompanies() {
  if (Date.now() - companiesCache.at < 10 * 60_000) return companiesCache.list;
  const res = await pcp("GET", "/companies");
  if (res.ok && Array.isArray(res.json)) {
    companiesCache = {
      at: Date.now(),
      list: res.json.map((c) => ({ id: c.id, name: c.name, issuePrefix: c.issuePrefix })),
    };
  }
  return companiesCache.list;
}

// Which pending approvals get a card. An aava_send that breaks the payload
// contract is logged once per process and skipped.
const badAavaLogged = new Set();
function cardKind(company, approval) {
  if (approval.type === EMAIL_SEND || approval.type === VOICE_ACTION) return approval.type;
  if (approval.type !== BOARD_APPROVAL || approval.payload?.kind !== AAVA_SEND) return null;
  if (!AAVA_COMPANY_PREFIX || company.issuePrefix !== AAVA_COMPANY_PREFIX) return null;
  if (aavaShape(approval.payload) && isBoardCreated(approval)) return AAVA_SEND;
  if (!badAavaLogged.has(approval.id)) {
    badAavaLogged.add(approval.id);
    console.error(
      `aava_send approval ${approval.id}: ${
        isBoardCreated(approval) ? "payload breaks the RK9-894 contract" : "created by an agent, not the relay"
      } — no card`,
    );
  }
  return null;
}

const signatureFor = (kind, payload) =>
  kind === VOICE_ACTION ? voiceSignature(payload) : kind === AAVA_SEND ? aavaSignature(payload) : null;

async function scan() {
  const companies = await listCompanies();
  const pendingIds = new Set();

  for (const company of companies) {
    const res = await pcp("GET", `/companies/${company.id}/approvals?status=pending`);
    if (!res.ok || !Array.isArray(res.json)) continue;
    for (const approval of res.json) {
      const kind = cardKind(company, approval);
      if (!kind) continue;
      pendingIds.add(approval.id);
      const posted = state.posted[approval.id];
      if (posted?.awaitingSince) {
        // RK9-502: a timed-out approve whose approval is still pending: once
        // settled, the old card is closed and a fresh one is posted now, so a
        // queued tap on the old card meets the stale-card check.
        if ((await settleApprove(approval.id, posted)) !== "pending") continue;
      } else if (posted && posted.sig && !posted.handling && posted.sig !== signatureFor(kind, approval.payload)) {
        await editDone(
          posted.messageId,
          kind === AAVA_SEND
            ? "♻️ Lähetyspyyntö muuttui — uusi kortti alla. Tämä kortti ei enää päde."
            : "♻️ Ehdotus muuttui — uusi kortti alla. Tämä kortti ei enää päde.",
        );
        delete state.posted[approval.id];
        saveState(state);
      } else if (posted && kind === AAVA_SEND && !posted.handling && !!posted.noKey !== !AAVA_SIGN.key) {
        // RK9-922: the listener restarted and the signing key's state changed
        // since this card was posted: re-post so the card shows the right
        // buttons (✅ only with a working key) and says why.
        await editDone(
          posted.messageId,
          AAVA_SIGN.key
            ? "🔑 Allekirjoitusavain toimii nyt — uusi kortti alla. Tämä kortti ei enää päde."
            : "🔑 Allekirjoitusavain ei toimi — uusi kortti alla. Tämä kortti ei enää päde.",
        );
        delete state.posted[approval.id];
        saveState(state);
      } else if (posted && kind === AAVA_SEND && AAVA_SIGN.key && !posted.handling && !aavaCardMacOk(approval.id, posted)) {
        // RK9-922: the row fails its integrity check (posted before RK9-922,
        // or state.json was edited). Its ✅ never signs; post a fresh card.
        await editDone(posted.messageId, "♻️ Kortti päivitettiin — uusi kortti alla. Tämä kortti ei enää päde.");
        delete state.posted[approval.id];
        saveState(state);
      } else if (posted) {
        continue;
      }
      let text;
      let rejectOnly = false;
      try {
        if (kind === AAVA_SEND) {
          const card = renderAavaSend(company.name, approval, aavaShape(approval.payload).masked, AAVA_SIGN.reason);
          text = card.text;
          rejectOnly = !card.complete || !AAVA_SIGN.key;
        } else {
          text =
            kind === VOICE_ACTION ? await renderVoiceAction(company.name, approval) : renderApproval(company.name, approval);
        }
      } catch (e) {
        console.error(`render approval ${approval.id}:`, e.message);
        continue; // retried next scan; the other cards and the cleanup still run
      }
      const msg = await tg("sendMessage", {
        chat_id: TG_CHAT,
        text,
        reply_markup: buildMarkup(approval.id, approval.type, rejectOnly),
        // a URL in an untrusted body must not unfurl a preview into the card
        ...(kind === AAVA_SEND ? { link_preview_options: { is_disabled: true } } : {}),
      });
      if (msg?.ok) {
        const sig = signatureFor(kind, approval.payload);
        const row = {
          messageId: msg.result.message_id,
          at: Date.now(),
          type: approval.type,
          ...(sig ? { sig } : {}),
          ...(kind === AAVA_SEND ? { kind: AAVA_SEND, label: aavaLabel(approval.payload) } : {}),
          ...(kind === AAVA_SEND && !AAVA_SIGN.key ? { noKey: true } : {}),
        };
        if (kind === AAVA_SEND && sig && AAVA_SIGN.key) row.mac = aavaRowMac(approval.id, row).toString("base64");
        state.posted[approval.id] = row;
        saveState(state);
        console.log(`posted approval ${approval.id} (${company.name})`);
      } else {
        console.error("sendMessage failed:", msg?.description);
      }
    }
  }

  // decided elsewhere (Paperclip UI / CLI) → close the Telegram card too
  for (const [approvalId, entry] of Object.entries(state.posted)) {
    if (pendingIds.has(approvalId) || entry.handling) continue;
    if (entry.awaitingSince) {
      await settleApprove(approvalId, entry);
      continue;
    }
    const res = await pcp("GET", `/approvals/${approvalId}`);
    const status = res.json?.status;
    if (res.status === 404 || (status && status !== "pending")) {
      // RK9-903: the relay rejects an expired or gate-rejected request with a
      // decisionNote ("Vanhentunut (72 h), relay sulki."); show it on Aava cards.
      // RK9-922: a note signed by this listener shows without its signature.
      const note =
        entry.kind === AAVA_SEND && typeof res.json?.decisionNote === "string" ? stripAavaSig(res.json.decisionNote) : "";
      await editDone(
        entry.messageId,
        note
          ? `☑️ Käsitelty muualla (${status}): ${headerText(note, 300)}\n${entry.label ?? ""}`.trimEnd()
          : `☑️ Käsitelty muualla (${status ?? "poistettu"}).`,
      );
      delete state.posted[approvalId];
      saveState(state);
    }
  }

  if (OUTREACH_ENABLED) {
    try {
      await scanOutreach(companies);
    } catch (e) {
      console.error("scanOutreach:", e.message);
    }
  }

  if (INBOUND_ENABLED) {
    try {
      await scanInbound(companies);
    } catch (e) {
      console.error("scanInbound:", e.message);
    }
  }

  if (QUESTION_ENABLED && Date.now() - lastQuestionScan >= QUESTION_SCAN_INTERVAL_MS) {
    lastQuestionScan = Date.now();
    try {
      await scanQuestions(companies);
    } catch (e) {
      console.error("scanQuestions:", e.message);
    }
  }
}

// ── RK9-667: inbound customer email — one info card per new human message ────
const INBOUND_SNIPPET_MAX = 400;
const INBOUND_REPLY_HEADER = /^(on\s.+\swrote:|.+\skirjoitti:?)\s*$/i;

// The /body route returns the text wrapped in <untrusted_email_body ...> tags; show only the text.
// Quoted lines and everything from the first reply header on are the customer's earlier thread.
function inboundSnippet(wrapped) {
  const lines = String(wrapped ?? "").split(/\r?\n/);
  if (lines.length && /^<untrusted_email_body\b/.test(lines[0].trim())) lines.shift();
  if (lines.length && lines[lines.length - 1].trim() === "</untrusted_email_body>") lines.pop();
  const kept = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    // Gmail wraps long "On <date>, <name> <address> wrote:" headers over two lines.
    const joined = /^\s*on\s/i.test(line) && i + 1 < lines.length ? `${line.trim()} ${lines[i + 1].trim()}` : line;
    if (INBOUND_REPLY_HEADER.test(line.trim()) || INBOUND_REPLY_HEADER.test(joined.trim())) break;
    if (line.trimStart().startsWith(">")) continue;
    kept.push(line.trimEnd());
  }
  let text = kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (text.length > INBOUND_SNIPPET_MAX) text = text.slice(0, INBOUND_SNIPPET_MAX - 1).trimEnd() + "…";
  return text;
}

function renderInboundCard(companyName, message, snippet, issue) {
  const to = Array.isArray(message.toAddresses) && message.toAddresses.length ? message.toAddresses.join(", ") : "?";
  const lines = [
    `📧 ${companyName} · uusi asiakasviesti`,
    `Lähettäjä: ${message.fromAddress ?? "?"}`,
    `Vastaanottaja: ${to}`,
    `Aihe: ${message.subject || "(ei aihetta)"}`,
  ];
  if (snippet) lines.push("", snippet);
  lines.push("");
  if (issue?.identifier) lines.push(`Tiketti ${issue.identifier} (${issue.status ?? "?"})`);
  lines.push(
    "ℹ️ Agentti käsittelee viestin. Jos se vastaa, luonnos tulee erillisenä hyväksyntäkorttina. Jos se kysyy sinulta, kysymys tulee omana korttinaan.",
  );
  const text = lines.join("\n");
  return text.length > 4000 ? text.slice(0, 3999) + "…" : text;
}

async function scanInbound(companies) {
  for (const company of companies) {
    const mark = state.inboundSince[company.id];
    if (!mark) {
      // first run for this company: never flood old mail
      state.inboundSince[company.id] = new Date().toISOString();
      saveState(state);
      continue;
    }
    const res = await pcp(
      "GET",
      `/companies/${company.id}/email/messages?direction=inbound&since=${encodeURIComponent(mark)}&limit=50`,
    );
    if (!res.ok || !Array.isArray(res.json)) continue;

    for (const message of res.json) {
      // createdAt (insert time) is the paging key of the list route; receivedAt can lag behind it.
      const stamp = message.createdAt;
      const advance = () => {
        const t = Date.parse(stamp ?? "");
        if (!Number.isNaN(t) && t > Date.parse(state.inboundSince[company.id])) state.inboundSince[company.id] = stamp;
        saveState(state);
      };
      if (message.classification === "automated" || message.routeKey === "outreach") {
        advance();
        continue;
      }

      let snippet = "";
      try {
        const body = await pcp("GET", `/companies/${company.id}/email/messages/${message.id}/body`);
        if (body.ok && typeof body.json?.wrapped === "string") snippet = inboundSnippet(body.json.wrapped);
      } catch (e) {
        console.error(`inbound body ${message.id}:`, e.message);
      }
      let issue = null;
      if (message.issueId) {
        try {
          const r = await pcp("GET", `/issues/${message.issueId}`);
          if (r.ok) issue = r.json;
        } catch (e) {
          console.error(`inbound issue ${message.issueId}:`, e.message);
        }
      }

      const msg = await tg("sendMessage", {
        chat_id: TG_CHAT,
        text: renderInboundCard(company.name, message, snippet, issue),
      });
      if (!msg?.ok) {
        console.error("sendMessage (inbound) failed:", msg?.description);
        return; // Telegram unhappy — retry from this message next scan
      }
      advance();
      console.log(`posted inbound ${message.id} (${company.name})`);
    }
  }
}

// ── RK9-997: agent questions (ask_user_questions) — one card per pending question
const ASK_USER_QUESTIONS = "ask_user_questions";
const QUESTION_ISSUE_STATUSES = "in_review,blocked,in_progress";
// A question the operator cannot see in full in one Telegram message is not
// answered from Telegram: the card links to Paperclip instead.
const QUESTION_MAX_COUNT = 20;
const QUESTION_PROMPT_MAX = 3900;
const QUESTION_CARD_MAX = 4000;
// First deploy or a burst: at most this many new cards per scan (Telegram 429).
const QUESTION_MAX_NEW_PER_SCAN = 10;
// A `handling` mark older than this is a crash leftover, not a live respond.
const QUESTION_HANDLING_TTL_MS = 5 * 60_000;
const QUESTION_SKIP_WORDS = new Set(["ohita", "skip"]);
// Bounded, linear: separators are mandatory between numbers (verifier M3).
const QUESTION_NUMBERS_RE = /^\d{1,3}[.)]?(?:[\s,]+\d{1,3}[.)]?)*$/;
let lastQuestionScan = 0;

// Agent-written text, possibly echoing an untrusted email. Blank-glyph
// characters (U+2800) go and whitespace runs collapse, so padding cannot push
// forged text to the start of a wrapped line (verifier M2). A dot or colon
// between letters gets a WORD JOINER, so a domain or URL is not auto-linked
// (L3). Our own lines (the issue link) never pass through this.
const questionText = (value) =>
  neutralize(String(value ?? "").replace(/⠀/g, ""))
    .replace(/[^\S\n]+/g, " ")
    .replace(/([.:])(?=[\p{L}\p{N}])/gu, "$1⁠");
const qHeader = (value, max) => oneLine(questionText(String(value ?? "").split(LINE_BREAK_RE).join(" ")), max);
// Every line prefixed with "│ " so it cannot pose as a card line; capped at `max`.
function quotedLines(text, max) {
  let value = String(text ?? "");
  if (value.length > max) value = value.slice(0, max - 1).replace(/[\ud800-\udbff]$/, "") + "…";
  return value.split(LINE_BREAK_RE).map((line) => `│ ${questionText(line).trim()}`);
}

const choiceOptions = (question) => question.options.filter((o) => !o.freeText);
const freeTextOption = (question) => question.options.find((o) => o.freeText) ?? null;
// Free text only where the form offers it: a freeText option (text questions
// and custom answers) or an explicit allowOther.
const acceptsText = (question) => !!freeTextOption(question) || question.options.length === 0 || question.allowOther === true;

// The legacy `questions` array is always present (a questionSet form is
// projected into it, a text question as a single freeText option).
function questionsOf(interaction) {
  const qs = interaction?.payload?.questions;
  if (!Array.isArray(qs) || qs.length === 0) return null;
  for (const q of qs) {
    if (!q || typeof q.id !== "string" || typeof q.prompt !== "string" || !Array.isArray(q.options)) return null;
    if (!q.options.every((o) => o && typeof o.id === "string" && typeof o.label === "string")) return null;
  }
  return qs;
}

function issueLink(company, issue) {
  const ref = issue?.identifier || issue?.id;
  if (!ref || !company?.issuePrefix) return null;
  return `${UI_URL}/${encodeURIComponent(company.issuePrefix)}/issues/${encodeURIComponent(ref)}`;
}

const issueLabel = (issue) => (issue?.identifier ? qHeader(issue.identifier, 40) : "tiketti ilman tunnistetta");

// The full prompt for one question: everything the Paperclip UI shows for it
// (verifier M1). null: too long to show in full, so not answered here.
function renderQuestionPrompt(issue, interaction, questions, step, error = null) {
  const q = questions[step];
  const lines = [];
  if (error) lines.push(`⚠️ ${error}`, "");
  lines.push(`✍️ ${issueLabel(issue)} · kysymys ${step + 1}/${questions.length}`);
  if (step === 0) {
    for (const extra of [interaction.payload?.title, interaction.title, interaction.summary]) {
      if (typeof extra === "string" && extra.trim()) lines.push(...quotedLines(extra, 20_000));
    }
  }
  lines.push(...quotedLines(q.prompt, 20_000));
  if (q.helpText) lines.push(...quotedLines(q.helpText, 20_000));
  const choices = choiceOptions(q);
  if (choices.length) {
    lines.push(q.selectionMode === "multi" ? "Vaihtoehdot (voit valita useita):" : "Vaihtoehdot:");
    choices.forEach((o, i) => {
      lines.push(`${i + 1}) ${qHeader(o.label, 1000)}`);
      if (typeof o.description === "string" && o.description.trim()) {
        lines.push(...quotedLines(o.description, 20_000).map((l) => `   ${l}`));
      }
    });
  }
  const free = freeTextOption(q);
  if (free && typeof free.description === "string" && free.description.trim()) {
    lines.push(`Oma vastaus: ${qHeader(free.description, 1000)}`);
  }
  const how = [];
  if (choices.length) how.push(q.selectionMode === "multi" ? "numeroilla (esim. 1,3)" : "numerolla");
  if (acceptsText(q)) how.push(choices.length ? "omalla tekstillä" : "tekstillä");
  let footer = `Vastaa TÄHÄN viestiin ${how.join(" tai ")}.`;
  if (q.required === false) footer += ` "ohita" jättää kysymyksen vastaamatta.`;
  lines.push("", footer);
  const text = lines.join("\n");
  return text.length > QUESTION_PROMPT_MAX ? null : text;
}

const questionAnswerable = (issue, interaction, questions) =>
  questions.length <= QUESTION_MAX_COUNT &&
  questions.every((_, i) => renderQuestionPrompt(issue, interaction, questions, i, "x".repeat(200)) !== null);

// The card is a summary; the answer is always given to the full prompt.
async function renderQuestionCard(company, issue, interaction, questions, answerable) {
  const lines = [`❓ Agentin kysymys — ${qHeader(company.name, 100)}`];
  lines.push(`Tiketti: ${issueLabel(issue)} — ${qHeader(issue.title, 200)}`.trimEnd());
  if (UUID_RE.test(interaction.createdByAgentId ?? "")) {
    const agentRes = await pcp("GET", `/agents/${interaction.createdByAgentId}`);
    if (agentRes.ok && typeof agentRes.json?.name === "string") lines.push(`Kysyjä: ${qHeader(agentRes.json.name, 100)}`);
  }
  if (typeof issue.originKind === "string" && issue.originKind.startsWith("email")) {
    lines.push("⚠️ Tiketti syntyi saapuvasta sähköpostista: kysymys voi toistaa asiakkaan tekstiä.");
  }
  if (interaction.title) lines.push(...quotedLines(interaction.title, 240));
  questions.forEach((q, i) => {
    lines.push("", `${i + 1}/${questions.length}`, ...quotedLines(q.prompt, 600));
    const choices = choiceOptions(q);
    choices.slice(0, 10).forEach((o, j) => lines.push(`   ${j + 1}) ${qHeader(o.label, 120)}`));
    if (choices.length > 10) lines.push(`   … ja ${choices.length - 10} muuta`);
  });
  lines.push("");
  if (interaction.continuationPolicy === "none") {
    lines.push("ℹ️ Vastaus ei herätä agenttia.");
  } else {
    const wake = await renderWakeLine(issue);
    if (wake) lines.push(wake);
  }
  const link = issueLink(company, issue);
  if (link) lines.push(link);
  lines.push(
    answerable
      ? "Paina ✍️ Vastaa: saat kysymykset kokonaisina, ja vastaus lähtee vasta vahvistuksen jälkeen."
      : "Kysymys ei mahdu Telegramiin — vastaa Paperclipissä.",
  );
  let text = lines.join("\n");
  if (text.length > QUESTION_CARD_MAX) text = text.slice(0, QUESTION_CARD_MAX - 1).replace(/[\ud800-\udbff]$/, "") + "…";
  return text;
}

const buildQuestionMarkup = (interactionId) => ({
  inline_keyboard: [[{ text: "✍️ Vastaa", callback_data: `pq:s:${interactionId}` }]],
});
const buildConfirmMarkup = (interactionId) => ({
  inline_keyboard: [
    [
      { text: "✅ Lähetä", callback_data: `pq:c:${interactionId}` },
      { text: "❌ Peru", callback_data: `pq:x:${interactionId}` },
    ],
  ],
});

// One reply → one answer, or an error the operator sees. The server validates
// the final answers again (required, options, selection mode, patterns).
function parseQuestionReply(question, raw) {
  const value = String(raw ?? "").trim();
  if (QUESTION_SKIP_WORDS.has(value.toLowerCase())) {
    if (question.required === false) return { answer: { questionId: question.id, optionIds: [] } };
    return { error: "Tähän kysymykseen on pakko vastata." };
  }
  if (!value) return { error: "Tyhjä vastaus." };
  const choices = choiceOptions(question);
  if (choices.length && value.length <= 200 && QUESTION_NUMBERS_RE.test(value)) {
    const numbers = value.split(/[\s,]+/).map((n) => Number(n.replace(/[.)]$/, "")));
    if (new Set(numbers).size !== numbers.length || numbers.some((n) => !Number.isInteger(n) || n < 1 || n > choices.length)) {
      return { error: `Valitse numero väliltä 1–${choices.length}, ei toistoja.` };
    }
    if (question.selectionMode !== "multi" && numbers.length !== 1) return { error: "Valitse yksi vaihtoehto." };
    return { answer: { questionId: question.id, optionIds: numbers.map((n) => choices[n - 1].id) } };
  }
  if (!acceptsText(question)) return { error: "Vastaa vaihtoehdon numerolla." };
  const free = freeTextOption(question);
  return { answer: { questionId: question.id, optionIds: free ? [free.id] : [], otherText: value } };
}

function answerSummary(questions, answers) {
  return questions
    .map((q, i) => {
      const a = answers.find((x) => x.questionId === q.id);
      let shown = "(ohitettu)";
      if (a?.otherText) shown = a.otherText;
      else if (a?.optionIds?.length) {
        shown = a.optionIds.map((id) => q.options.find((o) => o.id === id)?.label ?? id).join(", ");
      }
      return `${i + 1}. ${qHeader(shown, 300)}`;
    })
    .join("\n");
}

// RK9-997: only the operator answers. A private chat's own user, or a sender
// listed in QUESTION_TG_ANSWERER_IDS (a group chat).
function questionAnswererOk(chat, from) {
  const sender = String(from?.id ?? "");
  if (!sender || String(chat?.id ?? "") !== TG_CHAT) return false;
  if (chat.type === "private" && sender === String(chat.id)) return true;
  return QUESTION_ANSWERER_IDS.has(sender);
}

const questionBusy = (entry) => typeof entry?.handling === "number" && Date.now() - entry.handling < QUESTION_HANDLING_TTL_MS;

// The live interaction. { interaction } when the read worked (null: not on the
// issue any more), { error } when it did not.
async function fetchInteraction(issueId, interactionId) {
  try {
    const res = await pcp("GET", `/issues/${issueId}/interactions`);
    if (res.status === 404) return { interaction: null };
    if (!res.ok || !Array.isArray(res.json)) return { error: `HTTP ${res.status}` };
    return { interaction: res.json.find((x) => x?.id === interactionId) ?? null };
  } catch (e) {
    return { error: e.message };
  }
}

// Only the newest prompt of an interaction is valid: a parallel or older chain
// cannot carry stale answers into a submit (verifier L2).
function dropQuestionPrompts(interactionId) {
  for (const [key, p] of Object.entries(state.notePrompts)) {
    if (p.kind === "question" && p.interactionId === interactionId) delete state.notePrompts[key];
  }
}

async function dropConfirm(entry, text) {
  if (!entry.confirm) return;
  const { messageId } = entry.confirm;
  delete entry.confirm;
  saveState(state);
  await editDone(messageId, text);
}

async function closeQuestion(interactionId, text) {
  const entry = state.postedQuestions[interactionId];
  if (!entry) return;
  delete state.postedQuestions[interactionId];
  dropQuestionPrompts(interactionId);
  saveState(state);
  if (entry.confirm) await editDone(entry.confirm.messageId, "Vahvistus ei enää päde.");
  await editDone(entry.messageId, `${text}\n${entry.label ?? ""}`.trimEnd());
}

async function postQuestionCard(company, issue, interaction) {
  const questions = questionsOf(interaction);
  if (!questions) {
    console.error(`question ${interaction.id}: unreadable payload — no card`);
    return false;
  }
  const answerable = questionAnswerable(issue, interaction, questions);
  const text = await renderQuestionCard(company, issue, interaction, questions, answerable);
  const msg = await tg("sendMessage", {
    chat_id: TG_CHAT,
    text,
    ...(answerable ? { reply_markup: buildQuestionMarkup(interaction.id) } : {}),
    link_preview_options: { is_disabled: true },
  });
  if (!msg?.ok) {
    console.error("sendMessage (question) failed:", msg?.description);
    return false;
  }
  state.postedQuestions[interaction.id] = {
    messageId: msg.result.message_id,
    issueId: issue.id,
    companyId: company.id,
    answerable,
    label: `Tiketti: ${issueLabel(issue)}`,
    at: Date.now(),
  };
  saveState(state);
  console.log(`posted question ${interaction.id} (${company.name})`);
  return true;
}

async function scanQuestions(companies) {
  const seen = new Set();
  const scannedCompanies = new Set();
  let newCards = 0;
  for (const company of companies) {
    let complete = true;
    try {
      const list = await pcp("GET", `/companies/${company.id}/issues?status=${QUESTION_ISSUE_STATUSES}&limit=500`);
      if (!list.ok || !Array.isArray(list.json)) continue;
      for (const issue of list.json) {
        if (!issue?.id || issue.conversationAgentId) continue; // Agent Chat: answered in the chat
        try {
          const res = await pcp("GET", `/issues/${issue.id}/interactions`);
          if (!res.ok || !Array.isArray(res.json)) {
            complete = false;
            continue;
          }
          for (const interaction of res.json) {
            if (interaction?.kind !== ASK_USER_QUESTIONS || interaction.status !== "pending") continue;
            if (interaction.addresseeAgentId) continue; // asked of an agent, not of a person
            if (!UUID_RE.test(interaction.id ?? "")) continue;
            seen.add(interaction.id);
            if (state.postedQuestions[interaction.id] || newCards >= QUESTION_MAX_NEW_PER_SCAN) continue;
            if (await postQuestionCard(company, issue, interaction)) newCards += 1;
          }
        } catch (e) {
          complete = false;
          console.error(`scan questions of issue ${issue.id}:`, e.message);
        }
      }
    } catch (e) {
      console.error(`scan questions of ${company.name}:`, e.message);
      continue;
    }
    if (complete) scannedCompanies.add(company.id);
  }

  // answered, withdrawn or expired elsewhere → close the Telegram card too
  for (const [interactionId, entry] of Object.entries(state.postedQuestions)) {
    if (seen.has(interactionId) || questionBusy(entry) || !scannedCompanies.has(entry.companyId)) continue;
    const live = await fetchInteraction(entry.issueId, interactionId);
    if (live.error) continue;
    if (live.interaction?.status === "pending") continue; // issue left the scanned statuses; keep the card
    await closeQuestion(interactionId, `☑️ Käsitelty muualla (${live.interaction?.status ?? "poistettu"}).`);
  }
}

async function sendQuestionPrompt(interactionId, issue, interaction, questions, step, answers, error = null) {
  const text = renderQuestionPrompt(issue, interaction, questions, step, error);
  if (!text) {
    await tg("sendMessage", { chat_id: TG_CHAT, text: "Kysymys ei mahdu Telegramiin — vastaa Paperclipissä." });
    return;
  }
  dropQuestionPrompts(interactionId);
  const prompt = await tg("sendMessage", {
    chat_id: TG_CHAT,
    text,
    reply_markup: { force_reply: true },
    link_preview_options: { is_disabled: true },
  });
  if (prompt?.ok) {
    state.notePrompts[String(prompt.result.message_id)] = {
      kind: "question",
      interactionId,
      step,
      answers,
      at: Date.now(),
    };
  }
  saveState(state);
}

// The live, still pending interaction and its issue, or null after the card
// was closed or the operator was told why not.
async function liveQuestion(interactionId, entry) {
  const live = await fetchInteraction(entry.issueId, interactionId);
  if (live.error) {
    await tg("sendMessage", { chat_id: TG_CHAT, text: "Kysymystä ei voitu lukea — paina ✍️ Vastaa hetken päästä uudelleen." });
    return null;
  }
  if (live.interaction?.status !== "pending") {
    await closeQuestion(interactionId, `☑️ Käsitelty muualla (${live.interaction?.status ?? "poistettu"}).`);
    await tg("sendMessage", { chat_id: TG_CHAT, text: "Kysymys on jo käsitelty — vastausta ei tallennettu." });
    return null;
  }
  const questions = questionsOf(live.interaction);
  const issueRes = await pcp("GET", `/issues/${entry.issueId}`);
  const issue = issueRes.ok ? issueRes.json : { id: entry.issueId };
  if (!questions || !questionAnswerable(issue, live.interaction, questions)) {
    await tg("sendMessage", { chat_id: TG_CHAT, text: "Kysymys ei mahdu Telegramiin — vastaa Paperclipissä." });
    return null;
  }
  return { interaction: live.interaction, issue, questions };
}

// ✍️ Vastaa, or a direct reply to the card: always start over with the full
// prompt of question 1. A reply to the card is never parsed as an answer,
// because the card shows a summary only (verifier H1).
async function startQuestionChain(interactionId, entry) {
  const live = await liveQuestion(interactionId, entry);
  if (!live) return;
  await dropConfirm(entry, "Peruttu — uusi vastaus aloitettiin.");
  await sendQuestionPrompt(interactionId, live.issue, live.interaction, live.questions, 0, []);
}

async function handleQuestionCallback(cq, action, interactionId) {
  if (!questionAnswererOk(cq.message?.chat, cq.from)) {
    console.error(`question ${interactionId}: tap refused, sender ${String(cq.from?.id ?? "?")} is not an answerer`);
    await tg("answerCallbackQuery", { callback_query_id: cq.id, text: "Vain operaattori voi vastata." });
    return;
  }
  const entry = state.postedQuestions[interactionId];
  const fromCard = entry && cq.message?.message_id === entry.messageId;
  const fromConfirm = entry?.confirm && cq.message?.message_id === entry.confirm.messageId;
  if (action === "s" ? !fromCard || !entry.answerable : !fromConfirm) {
    await tg("answerCallbackQuery", { callback_query_id: cq.id, text: "Kortti on vanhentunut — käytä uusinta korttia tai Paperclipiä." });
    if (!entry && cq.message?.reply_markup?.inline_keyboard?.length) await editDone(cq.message.message_id, "Ei enää voimassa.");
    return;
  }
  if (questionBusy(entry)) {
    await tg("answerCallbackQuery", { callback_query_id: cq.id, text: "Vastausta tallennetaan — odota hetki." });
    return;
  }
  if (action === "s") {
    await tg("answerCallbackQuery", { callback_query_id: cq.id, text: "Kirjoita vastaus vastauksena." });
    await startQuestionChain(interactionId, entry);
    return;
  }
  if (action === "x") {
    await tg("answerCallbackQuery", { callback_query_id: cq.id, text: "Peruttu." });
    await dropConfirm(entry, "❌ Peruttu — vastausta ei lähetetty. Paina kortin ✍️ Vastaa aloittaaksesi alusta.");
    return;
  }
  await tg("answerCallbackQuery", { callback_query_id: cq.id, text: "Lähetetään…" });
  await submitQuestionAnswers(interactionId, entry);
}

async function handleQuestionReply(msg, prompt) {
  const entry = state.postedQuestions[prompt.interactionId];
  if (!entry) {
    await tg("sendMessage", { chat_id: TG_CHAT, text: "Kysymys on jo käsitelty — vastausta ei tallennettu." });
    return;
  }
  if (questionBusy(entry)) {
    await tg("sendMessage", { chat_id: TG_CHAT, text: "Vastausta tallennetaan jo — odota hetki." });
    return;
  }
  const live = await liveQuestion(prompt.interactionId, entry);
  if (!live) return;
  const { issue, interaction, questions } = live;
  const step = Number.isSafeInteger(prompt.step) && prompt.step >= 0 && prompt.step < questions.length ? prompt.step : 0;
  const answers = Array.isArray(prompt.answers) ? prompt.answers.filter((a) => a.questionId !== questions[step].id) : [];
  const parsed = parseQuestionReply(questions[step], msg.text);
  if (parsed.error) {
    await sendQuestionPrompt(prompt.interactionId, issue, interaction, questions, step, answers, parsed.error);
    return;
  }
  answers.push(parsed.answer);
  if (step + 1 < questions.length) {
    await sendQuestionPrompt(prompt.interactionId, issue, interaction, questions, step + 1, answers);
    return;
  }

  // Every question answered: show what will be sent and wait for ✅ (H1, M5).
  const ordered = questions.map((q) => answers.find((a) => a.questionId === q.id)).filter(Boolean);
  await dropConfirm(entry, "Korvattu uudemmalla vahvistuksella.");
  const wakes = interaction.continuationPolicy === "none" ? "" : "\n🔔 Lähetys herättää agentin.";
  const confirm = await tg("sendMessage", {
    chat_id: TG_CHAT,
    text: `Lähetetäänkö vastaus — ${issueLabel(issue)}?\n${answerSummary(questions, ordered)}${wakes}`,
    reply_markup: buildConfirmMarkup(prompt.interactionId),
    link_preview_options: { is_disabled: true },
  });
  if (!confirm?.ok) {
    console.error("sendMessage (question confirm) failed:", confirm?.description);
    await tg("sendMessage", { chat_id: TG_CHAT, text: "Vahvistusta ei voitu näyttää — paina kortin ✍️ Vastaa ja yritä uudelleen." });
    return;
  }
  entry.confirm = { messageId: confirm.result.message_id, answers: ordered, at: Date.now() };
  saveState(state);
}

async function submitQuestionAnswers(interactionId, entry) {
  const confirm = entry.confirm;
  const live = await liveQuestion(interactionId, entry);
  if (!live) return;
  // The answers were parsed against this same payload; a pending payload does
  // not change, and the server validates them again.
  const ids = new Set(live.questions.map((q) => q.id));
  if (!confirm.answers.every((a) => ids.has(a.questionId))) {
    await dropConfirm(entry, "⚠️ Kysymys muuttui — paina kortin ✍️ Vastaa ja vastaa uudelleen.");
    return;
  }
  entry.handling = Date.now();
  saveState(state);
  let res;
  try {
    res = await pcp("POST", `/issues/${entry.issueId}/interactions/${interactionId}/respond`, { answers: confirm.answers });
  } catch (e) {
    // The answer may or may not be saved; the next scan closes the card if it is.
    console.error(`question ${interactionId}: respond failed:`, e.message);
    delete entry.handling;
    await dropConfirm(entry, "⚠️ Yhteys katkesi — tila ei ole varma. Kortti sulkeutuu, jos vastaus tallentui; muuten vastaa uudelleen.");
    saveState(state);
    return;
  }
  delete entry.handling;
  if (res.ok) {
    await editDone(confirm.messageId, "✅ Lähetetty.");
    delete entry.confirm;
    await closeQuestion(interactionId, `✅ Vastattu Telegramista\n${answerSummary(live.questions, confirm.answers)}`);
    console.log(`answered question ${interactionId}`);
    return;
  }
  const reason = qHeader(res.json?.error ?? `HTTP ${res.status}`, 300);
  console.error(`question ${interactionId}: respond HTTP ${res.status}: ${reason}`);
  await dropConfirm(entry, `⚠️ Vastausta ei tallennettu: ${reason}\nPaina kortin ✍️ Vastaa ja yritä uudelleen, tai vastaa Paperclipissä.`);
  saveState(state);
}

// ── RK9-222: outreach drafts — post up to OUTREACH_MAX_OPEN cards, close decided ones
// Parked cards (a failed decision, already shown as ⚠️) stay in the map so the
// draft is not re-posted every scan, but they do not hold an open slot.
const openOutreachCount = () => Object.values(state.postedOutreach).filter((e) => !e.parked).length;

async function scanOutreach(companies) {
  const draftIds = new Set();
  const backlog = []; // { company, message } oldest first, not yet posted

  for (const company of companies) {
    const res = await pcp("GET", `/companies/${company.id}/outreach/messages?status=draft&limit=200`);
    if (!res.ok || !Array.isArray(res.json)) continue;
    // API returns newest first; review oldest first so a batch keeps its order.
    for (const message of [...res.json].reverse()) {
      draftIds.add(message.id);
      if (!state.postedOutreach[message.id]) backlog.push({ company, message });
    }
  }

  // decided elsewhere (CLI review / UI) → close the Telegram card too. A card
  // stuck in `handling` longer than a note prompt may live is treated as free.
  const handlingCutoff = Date.now() - NOTE_PROMPT_TTL_MS;
  for (const [messageId, entry] of Object.entries(state.postedOutreach)) {
    if (entry.handling && (entry.at ?? 0) < handlingCutoff) delete entry.handling;
    if (draftIds.has(messageId) || entry.handling) continue;
    const res = await pcp("GET", `/companies/${entry.companyId}/outreach/messages/${messageId}`);
    const status = res.json?.status;
    if (res.status === 404 || (status && status !== "draft")) {
      await editDone(entry.messageId, `☑️ Käsitelty muualla (${status ?? "poistettu"}).`);
      delete state.postedOutreach[messageId];
      saveState(state);
    }
  }

  let remaining = backlog.length;
  for (const { company, message } of backlog) {
    if (openOutreachCount() >= OUTREACH_MAX_OPEN) break;
    remaining -= 1;
    const prospectRes = await pcp("GET", `/companies/${company.id}/outreach/prospects/${message.prospectId}`);
    const prospect = prospectRes.ok ? prospectRes.json : null;
    const msg = await tg("sendMessage", {
      chat_id: TG_CHAT,
      text: renderOutreachDraft(company.name, message, prospect, remaining),
      reply_markup: buildOutreachMarkup(message.id),
    });
    if (msg?.ok) {
      state.postedOutreach[message.id] = {
        messageId: msg.result.message_id,
        companyId: company.id,
        prospectId: message.prospectId,
        label: prospect ? `${prospect.orgName ?? "?"} <${prospect.email ?? "?"}>` : message.prospectId,
        at: Date.now(),
      };
      saveState(state);
      console.log(`posted outreach draft ${message.id} (${company.name})`);
    } else {
      console.error("sendMessage (outreach) failed:", msg?.description);
      break; // Telegram unhappy — retry next scan rather than hammer it
    }
  }
}

async function doOutreachApprove(messageId, entry) {
  const base = `/companies/${entry.companyId}/outreach`;
  let res = await pcp("POST", `${base}/messages/${messageId}/approve`, {});
  if (res.status === 409 && res.json?.error === "prospect_not_contactable") {
    // A prospect still `new` cannot receive an approved message; approving this
    // draft IS the human decision that the prospect is worth contacting.
    const promoted = await pcp("PATCH", `${base}/prospects/${entry.prospectId}`, { status: "approved" });
    if (promoted.ok) res = await pcp("POST", `${base}/messages/${messageId}/approve`, {});
  }
  if (!res.ok) {
    const why = res.json?.error ? ` — ${res.json.error}` : "";
    await editDone(
      entry.messageId,
      `⚠️ Hyväksyntä epäonnistui (HTTP ${res.status}${why}). Käsittele CLI:llä: paperclipai outreach review\n${entry.label ?? ""}`,
    );
    parkOutreach(messageId, entry);
    return;
  }
  await editDone(entry.messageId, `✅ Hyväksytty — lähtee lähetysikkunassa rampin mukaan.\n${entry.label ?? ""}`);
  delete state.postedOutreach[messageId];
  saveState(state);
}

// A decision that throws (API restart, timeout) must not leave the card in
// `handling` forever — that would hold a cap slot and skip cleanup for good.
async function guardOutreachDecision(messageId, entry, run) {
  try {
    await run();
  } catch (e) {
    console.error("outreach decision:", e.message);
    await editDone(
      entry.messageId,
      `⚠️ Yhteysvirhe (${e.message}). Päätöstä ei kirjattu — käsittele CLI:llä: paperclipai outreach review\n${entry.label ?? ""}`,
    );
    parkOutreach(messageId, entry);
  }
}

function parkOutreach(messageId, entry) {
  delete entry.handling;
  entry.parked = true;
  state.postedOutreach[messageId] = entry;
  saveState(state);
}

async function doOutreachReject(messageId, entry, reason) {
  const res = await pcp("POST", `/companies/${entry.companyId}/outreach/messages/${messageId}/reject`, { reason });
  if (!res.ok) {
    const why = res.json?.error ? ` — ${res.json.error}` : "";
    await editDone(
      entry.messageId,
      `⚠️ Hylkäys epäonnistui (HTTP ${res.status}${why}). Käsittele CLI:llä: paperclipai outreach review\n${entry.label ?? ""}`,
    );
    parkOutreach(messageId, entry);
    return;
  }
  await editDone(entry.messageId, `❌ Hylätty. Perustelu tallennettu (reject_reason):\n${reason}\n${entry.label ?? ""}`);
  delete state.postedOutreach[messageId];
  saveState(state);
}

// ── decisions ─────────────────────────────────────────────────────────────────
// The server writes the outcome as the deciding user after the decision. An
// agent may comment on the approval too (RK9-502), so its ✅/⚠️ text and any
// comment from before this decision are not the outcome.
async function latestOutcomeComment(approvalId, approval) {
  const res = await pcp("GET", `/approvals/${approvalId}/comments`);
  if (!res.ok || !Array.isArray(res.json)) return null;
  const decidedAt = Date.parse(approval?.decidedAt ?? "");
  const outcome = [...res.json]
    .reverse()
    .find(
      (c) =>
        /^(✅|⚠️)/.test(c.body ?? "") &&
        !c.authorAgentId &&
        // 60 s slack: decidedAt is the app clock, createdAt the database clock.
        !(Date.parse(c.createdAt ?? "") < decidedAt - 60_000),
    );
  return outcome?.body ?? null;
}

// `decisionNote` carries the RK9-922 signature on an Aava card; every other
// card keeps the plain note.
async function doApprove(approvalId, entry, decisionNote = APPROVE_NOTE) {
  let res;
  try {
    res = await pcp("POST", `/approvals/${approvalId}/approve`, { decisionNote });
  } catch (e) {
    console.error(`approve ${approvalId}:`, e.message);
    entry.why = e.name === "TimeoutError" ? "aikakatkaisu" : "yhteysvirhe";
    await settleApprove(approvalId, entry);
    return;
  }
  if (res.status >= 500) {
    // The route sets `approved` before its follow-up steps, and one of those
    // may fail: a 5xx leaves the result unknown, like a timeout.
    entry.why = `HTTP ${res.status}`;
    await settleApprove(approvalId, entry);
    return;
  }
  if (!res.ok) {
    await editDone(
      entry.messageId,
      entry.kind === AAVA_SEND
        ? `⚠️ Hyväksyntä epäonnistui (HTTP ${res.status}). Viestiä ei lähetetä.\n${entry.label ?? ""}`.trimEnd()
        : `⚠️ Hyväksyntä epäonnistui (HTTP ${res.status}). Käsittele Paperclip-UI:ssa.`,
    );
  } else if (entry.kind === AAVA_SEND) {
    // The server sends nothing for this type: the approval is the outcome,
    // but only a stored note equal to the signed one reaches the gate.
    await editDone(
      entry.messageId,
      res.json?.decisionNote === decisionNote ? aavaApprovedText(entry) : aavaNoteMismatchText(entry),
    );
  } else {
    const outcome = (await latestOutcomeComment(approvalId, res.json).catch(() => null)) ?? "✅ Hyväksytty.";
    await editDone(entry.messageId, outcome);
  }
  delete state.posted[approvalId];
  saveState(state);
}

// RK9-922: the approval is recorded, but its decisionNote is not the signed
// text, so the gate will not send. The card must not say that it will.
const aavaNoteMismatchText = (entry) =>
  `⚠️ Hyväksyntä kirjautui, mutta allekirjoitettu päätös ei tallentunut sellaisenaan. Portti ei lähetä viestiä. Ilmoita ylläpidolle.\n${entry.label ?? ""}`.trimEnd();
const noteDigest = (note) => createHash("sha256").update(String(note), "utf8").digest("hex");

const aavaApprovedText = (entry) =>
  `✅ Hyväksytty. Relay vie päätöksen Aavan portille, ja portti lähettää tallennetun viestin.\n${entry.label ?? ""}`.trimEnd();

// RK9-502: the approve request threw (timeout, connection lost), so its result
// is unknown. svc.approve sets `approved` before it runs the action, and the
// action can outlast the request. Read the approval and show its real state;
// never approve again. Called again by each scan until the card is settled.
// Returns the status it settled on, or null while the row stays open.
async function settleApprove(approvalId, entry) {
  entry.awaitingSince ??= Date.now();
  delete entry.handling;
  state.posted[approvalId] = entry;
  let res = null;
  try {
    res = await pcp("GET", `/approvals/${approvalId}`);
  } catch {
    /* still unreachable — the next scan asks again */
  }
  const status = res?.status === 404 ? "poistettu" : res?.ok ? res.json?.status : null;
  const age = Date.now() - entry.awaitingSince;
  const why = entry.why ?? "virhe";
  let text;
  let settled = true;
  if (!status && age > APPROVE_OUTCOME_WAIT_MS) {
    text = `⚠️ Hyväksynnän tila ei selvinnyt (${why}). Tarkista se Paperclip-UI:sta.`;
  } else if (!status) {
    text = `⚠️ Palvelin ei vastannut (${why}). Hyväksynnän tila ei selvinnyt — kortti päivittyy, kun palvelin vastaa.`;
    settled = false;
  } else if (status === "approved" && entry.kind === AAVA_SEND) {
    // RK9-922: entry.noteSha is the SHA-256 of the signed note (the note itself is not stored).
    const stored = typeof res.json?.decisionNote === "string" ? noteDigest(res.json.decisionNote) : null;
    text = stored && stored === entry.noteSha ? aavaApprovedText(entry) : aavaNoteMismatchText(entry);
  } else if (status === "approved") {
    const outcome = await latestOutcomeComment(approvalId, res.json).catch(() => null);
    if (outcome) {
      text = outcome;
    } else if (age > APPROVE_OUTCOME_WAIT_MS) {
      text = "✅ Hyväksytty. Toteutuksen tulos ei näkynyt — tarkista tiketti Paperclip-UI:sta.";
    } else {
      text = "⏳ Hyväksytty — palvelin toteuttaa vielä. Kortti päivittyy, kun tulos on valmis.";
      settled = false;
    }
  } else if (status === "pending" && age <= APPROVE_PENDING_GRACE_MS) {
    text = `⏳ Hyväksynnän tulos ei selvinnyt (${why}). Tarkistetaan, kirjautuiko hyväksyntä…`;
    settled = false;
  } else if (status === "pending") {
    // The scan posts a fresh card (the full proposal again) right after this.
    text = `⚠️ Hyväksyntä ei kirjautunut (${why}). Se odottaa yhä — uusi kortti tulee tähän chattiin.`;
  } else {
    text = `☑️ Käsitelty muualla (${status}).`;
  }
  if (entry.shown !== text) {
    await editDone(entry.messageId, text);
    entry.shown = text;
  }
  if (settled) delete state.posted[approvalId];
  saveState(state);
  return settled ? status : null;
}

async function doDecline(action, approvalId, entry, note) {
  const path = action === "r" ? "reject" : "request-revision";
  const res = await pcp("POST", `/approvals/${approvalId}/${path}`, { decisionNote: note });
  if (!res.ok) {
    await editDone(entry.messageId, `⚠️ ${path} epäonnistui (HTTP ${res.status}). Käsittele Paperclip-UI:ssa.`);
    delete state.posted[approvalId];
  } else if (action === "r" && entry.type === VOICE_ACTION) {
    await editDone(entry.messageId, `❌ Hylätty. Tikettiin ei tehty muutosta.\n${note}`);
    delete state.posted[approvalId];
  } else if (action === "r" && entry.kind === AAVA_SEND) {
    await editDone(entry.messageId, `❌ Hylätty. Viestiä ei lähetetä.\n${entry.label ? `${entry.label}\n` : ""}${note}`);
    delete state.posted[approvalId];
  } else if (action === "r") {
    await editDone(entry.messageId, `❌ Hylätty. Perustelu välitetty agentille:\n${note}`);
    delete state.posted[approvalId];
  } else {
    await editDone(
      entry.messageId,
      `✏️ Revisio pyydetty. Agentti laatii uuden version — se ilmestyy tähän chattiin uutena korttina.\n${note}`,
    );
    // resubmit flips the approval back to pending → allow a fresh card
    delete state.posted[approvalId];
  }
  saveState(state);
}

// ── update handling ───────────────────────────────────────────────────────────
// A tap on a card whose state row has no type (posted before RK9-481) or is
// gone: the type picks the texts and whether ✏️ is allowed. The approval is
// null when the lookup fails.
async function fetchApproval(approvalId) {
  try {
    const res = await pcp("GET", `/approvals/${approvalId}`);
    return res.ok && typeof res.json?.type === "string" ? res.json : null;
  } catch {
    return null;
  }
}

// RK9-922: who may sign an Aava ✅.
function aavaApproverOk(cq) {
  const chat = cq.message?.chat ?? {};
  const from = String(cq.from?.id ?? "");
  if (!from) return false;
  if (chat.type === "private" && from === String(chat.id ?? "")) return true;
  return AAVA_APPROVER_IDS.has(from);
}

async function handleCallback(cq) {
  const chatId = String(cq.message?.chat?.id ?? "");
  if (chatId !== TG_CHAT) {
    await tg("answerCallbackQuery", { callback_query_id: cq.id, text: "Ei oikeutta." });
    return;
  }
  const mq = /^pq:([scx]):([0-9a-f-]{36})$/.exec(cq.data ?? "");
  if (mq) {
    await handleQuestionCallback(cq, mq[1], mq[2]);
    return;
  }
  const mo = /^po:([ar]):([0-9a-f-]{36})$/.exec(cq.data ?? "");
  if (mo) {
    await handleOutreachCallback(cq, mo[1], mo[2]);
    return;
  }
  const m = /^pa:([arv]):([0-9a-f-]{36})$/.exec(cq.data ?? "");
  if (!m) {
    await tg("answerCallbackQuery", { callback_query_id: cq.id });
    return;
  }
  const [, action, approvalId] = m;
  // RK9-502: an approve already timed out on this card and its state is still
  // being read; any tap (a queued double tap) waits instead of deciding again.
  if (state.posted[approvalId]?.awaitingSince) {
    await tg("answerCallbackQuery", { callback_query_id: cq.id, text: "Odotetaan palvelimen vastausta — kortti päivittyy." });
    return;
  }
  const entry = state.posted[approvalId] ?? { messageId: cq.message.message_id };
  // Rows posted before RK9-481 and rows lost from state.json carry no type.
  if (!entry.type) {
    const approval = await fetchApproval(approvalId);
    entry.type = approval?.type ?? null;
    if (approval?.type === BOARD_APPROVAL && approval.payload?.kind === AAVA_SEND) entry.kind = AAVA_SEND;
  }
  // RK9-922: the row's type and kind decide whether ✅ is signed, and a
  // tampered row could claim another type. Every ✅ reads the live approval
  // first; an Aava approval is handled as one whatever the row says (its row
  // MAC then fails and the tap is refused). A failed read refuses the tap
  // (fail closed): the row alone cannot tell whether a signature is needed.
  if (action === "a") {
    const live = await fetchApproval(approvalId);
    if (!live) {
      console.error(`approval ${approvalId}: ✅ refused, the live approval could not be read`);
      await tg("answerCallbackQuery", {
        callback_query_id: cq.id,
        text: "Hyväksynnän tilaa ei voitu lukea — mitään ei hyväksytty. Yritä hetken päästä uudelleen.",
      });
      return;
    }
    if (live.type === BOARD_APPROVAL && live.payload?.kind === AAVA_SEND) entry.kind = AAVA_SEND;
  }
  const isVoice = entry.type === VOICE_ACTION;
  const isAava = entry.kind === AAVA_SEND;

  // A ✅ whose approval type is unknown (state row lost and the lookup failed)
  // cannot pass the per-type checks below: refused.
  if (action === "a" && !entry.type) {
    await tg("answerCallbackQuery", { callback_query_id: cq.id, text: "Hyväksynnän tyyppi ei selvinnyt — käsittele Paperclip-UI:ssa." });
    return;
  }

  // RK9-894: this listener only ever posts Aava cards of the generic board
  // type. Any other request_board_approval (e.g. a tool-gateway formal
  // approval) is never decided from Telegram.
  if (entry.type === BOARD_APPROVAL && !isAava) {
    await tg("answerCallbackQuery", { callback_query_id: cq.id, text: "Tätä hyväksyntää ei käsitellä Telegramissa — käytä Paperclip-UI:ta." });
    return;
  }

  // Only the email_send card has a ✏️ button; a forged `pa:v` must not reach
  // request-revision. An unknown type (state lost, lookup failed) is refused too.
  if (action === "v" && entry.type !== EMAIL_SEND) {
    await tg("answerCallbackQuery", {
      callback_query_id: cq.id,
      text: isVoice
        ? "Grok-ehdotukselle ei pyydetä revisiota."
        : isAava
          ? "Aavan lähetykselle ei pyydetä revisiota."
          : "Hyväksynnän tyyppi ei selvinnyt — käsittele Paperclip-UI:ssa.",
    });
    return;
  }

  // A ✅ must come from the card the listener last posted for this approval: an
  // older card (re-posted after a payload change, or an edit that failed)
  // may show text that no longer applies.
  if (action === "a" && state.posted[approvalId] && cq.message?.message_id !== entry.messageId) {
    await tg("answerCallbackQuery", { callback_query_id: cq.id, text: "Kortti on vanhentunut — käytä uusinta korttia." });
    await editDone(cq.message.message_id, "⚠️ Kortti on vanhentunut. Käytä uusinta korttia.");
    return;
  }

  // RK9-894: ✅ sends mail, so the card must still show what is pending now.
  // A row lost from state.json has no signature to compare: refused, the next
  // scan posts a fresh card.
  // RK9-922: without a usable signing key an Aava ✅ approves nothing; the gate
  // would refuse an unsigned approval anyway.
  if (action === "a" && isAava && !AAVA_SIGN.key) {
    console.error(`aava approval ${approvalId}: ✅ refused, signing key unusable (${AAVA_SIGN.log})`);
    await tg("answerCallbackQuery", {
      callback_query_id: cq.id,
      text: `Allekirjoitusavain ei toimi (${AAVA_SIGN.reason}) — tätä ei voi hyväksyä.`,
    });
    return;
  }

  // RK9-922: only the operator signs. In a private chat the chat's own user
  // taps; in a group chat the tapper must be listed in AAVA_TG_APPROVER_IDS.
  if (action === "a" && isAava && !aavaApproverOk(cq)) {
    console.error(
      `aava approval ${approvalId}: ✅ refused, tapper ${String(cq.from?.id ?? "?")} in a ${String(cq.message?.chat?.type ?? "?")} chat is not an approver`,
    );
    await tg("answerCallbackQuery", {
      callback_query_id: cq.id,
      text: "Et voi hyväksyä tätä: Aavan lähetyksen hyväksyy vain operaattori yksityisessä chatissa tai hyväksyjälistan käyttäjä.",
    });
    return;
  }

  // RK9-922: the state row decides what ✅ signs, so it must pass its
  // integrity check and belong to the tapped message. A lost row has no
  // fingerprint and is refused by the freshness check below.
  if (
    action === "a" &&
    isAava &&
    state.posted[approvalId] &&
    (!aavaCardMacOk(approvalId, entry) || cq.message?.message_id !== entry.messageId)
  ) {
    console.error(`aava approval ${approvalId}: ✅ refused, state row fails its integrity check`);
    await tg("answerCallbackQuery", {
      callback_query_id: cq.id,
      text: "Kortin tila ei täsmää — tätä ei hyväksytty. Uusi kortti tulee seuraavassa skannauksessa.",
    });
    return;
  }

  let aavaNote = null;
  if (action === "a" && isAava) {
    const current = await fetchApproval(approvalId);
    const pending = current?.status === "pending" && current.type === BOARD_APPROVAL;
    const fresh = pending && aavaApprovable(current) && !!entry.sig && aavaSignature(current.payload) === entry.sig;
    if (!fresh) {
      const shape = pending ? aavaShape(current.payload) : null;
      await tg("answerCallbackQuery", {
        callback_query_id: cq.id,
        text: shape?.masked
          ? "Sisältöä on peitetty — tätä ei voi hyväksyä."
          : shape && isBoardCreated(current) && aavaSignature(current.payload) === entry.sig
            ? "Kortti ei näytä koko viestiä — tätä ei voi hyväksyä."
            : "Lähetyspyyntö on muuttunut tai jo käsitelty — käytä uusinta korttia.",
      });
      return;
    }
    // The payload now matches the card's posting-time fingerprint; sign that,
    // and only from a row that passes its integrity check (RK9-922).
    const signed = aavaCardMacOk(approvalId, entry)
      ? aavaSignedNote(approvalId, entry.sig)
      : { refusal: "Kortin tila ei täsmää — tätä ei hyväksytty. Uusi kortti tulee seuraavassa skannauksessa." };
    if (!signed.note) {
      console.error(`aava approval ${approvalId}: ✅ refused, not signed`);
      await tg("answerCallbackQuery", { callback_query_id: cq.id, text: signed.refusal });
      return;
    }
    aavaNote = signed.note;
    entry.noteSha = noteDigest(aavaNote);
  }

  if (action === "a") {
    entry.handling = true;
    await tg("answerCallbackQuery", {
      callback_query_id: cq.id,
      text: isVoice || isAava ? "Hyväksytään…" : "Hyväksytään ja lähetetään…",
    });
    await editDone(
      entry.messageId,
      isVoice ? "⏳ Hyväksytään — palvelin toteuttaa…" : isAava ? "⏳ Hyväksytään…" : "⏳ Hyväksytään — palvelin lähettää…",
    );
    await doApprove(approvalId, entry, aavaNote ?? APPROVE_NOTE);
    return;
  }

  // reject / revision → ask for the note via ForceReply
  await tg("answerCallbackQuery", { callback_query_id: cq.id, text: "Kirjoita perustelu vastauksena." });
  const prompt = await tg("sendMessage", {
    chat_id: TG_CHAT,
    text:
      action === "r" && isVoice
        ? `❌ Hylkäys — vastaa TÄHÄN viestiin perustelulla (tallentuu decisionNoteksi, tikettiin ei tehdä muutosta).`
        : action === "r" && isAava
          ? `❌ Hylkäys — vastaa TÄHÄN viestiin perustelulla (tallentuu decisionNoteksi, viestiä ei lähetetä).`
          : action === "r"
            ? `❌ Hylkäys — vastaa TÄHÄN viestiin perustelulla (menee agentille decisionNotena).`
            : `✏️ Revisio — vastaa TÄHÄN viestiin ohjeella agentille.`,
    reply_markup: { force_reply: true },
  });
  if (prompt?.ok) {
    state.notePrompts[String(prompt.result.message_id)] = {
      action,
      approvalId,
      origMessageId: state.posted[approvalId]?.messageId ?? cq.message.message_id,
      approvalType: entry.type,
      ...(isAava ? { approvalKind: AAVA_SEND, label: entry.label } : {}),
      at: Date.now(),
    };
    if (state.posted[approvalId]) state.posted[approvalId].handling = true;
    saveState(state);
  }
}

// RK9-222: outreach card taps. The card's companyId/prospectId live only in
// state.json (callback_data is capped at 64 bytes), so a card whose state was
// lost cannot be acted on from Telegram — say so instead of guessing.
async function handleOutreachCallback(cq, action, messageId) {
  const entry = state.postedOutreach[messageId];
  if (!entry) {
    await tg("answerCallbackQuery", { callback_query_id: cq.id, text: "Kortti vanhentunut — käytä CLI:tä." });
    // Only rewrite the card if it still shows buttons; a double tap on an
    // already-decided card must not overwrite its "✅ Hyväksytty" outcome.
    if (cq.message?.reply_markup?.inline_keyboard?.length) {
      await editDone(cq.message.message_id, "⚠️ Kortti vanhentunut (tila hävinnyt). Käsittele CLI:llä: paperclipai outreach review");
    }
    return;
  }
  if (action === "a") {
    entry.handling = true;
    await tg("answerCallbackQuery", { callback_query_id: cq.id, text: "Hyväksytään…" });
    await editDone(entry.messageId, "⏳ Hyväksytään…");
    await guardOutreachDecision(messageId, entry, () => doOutreachApprove(messageId, entry));
    return;
  }
  await tg("answerCallbackQuery", { callback_query_id: cq.id, text: "Kirjoita hylkäyssyy vastauksena." });
  const prompt = await tg("sendMessage", {
    chat_id: TG_CHAT,
    text: `❌ Hylkäys — vastaa TÄHÄN viestiin syyllä (tallentuu reject_reason-sarakkeeseen, ohjaa promptin parannusta).`,
    reply_markup: { force_reply: true },
  });
  if (prompt?.ok) {
    state.notePrompts[String(prompt.result.message_id)] = {
      kind: "outreach",
      action: "r",
      outreachMessageId: messageId,
      at: Date.now(),
    };
    entry.handling = true;
    saveState(state);
  }
}

async function handleMessage(msg) {
  if (String(msg.chat?.id ?? "") !== TG_CHAT) return;
  const repliedTo = msg.reply_to_message?.message_id;
  if (!repliedTo) return;
  const prompt = state.notePrompts[String(repliedTo)];
  if (!prompt) {
    // RK9-997: a direct reply to a question card starts the answer like
    // ✍️ Vastaa. It is not an answer: the card shows a summary only.
    const card = Object.entries(state.postedQuestions).find(([, e]) => e.messageId === repliedTo && e.answerable);
    if (card && questionAnswererOk(msg.chat, msg.from) && !questionBusy(card[1])) await startQuestionChain(card[0], card[1]);
    return;
  }
  if (prompt.kind === "question") {
    // Kept until answered: a reply refused for its sender must not burn the prompt.
    if (!questionAnswererOk(msg.chat, msg.from)) return;
    delete state.notePrompts[String(repliedTo)];
    saveState(state);
    await handleQuestionReply(msg, prompt);
    return;
  }
  const note = (msg.text ?? "").trim() || "(ei perustelua)";
  delete state.notePrompts[String(repliedTo)];
  if (prompt.kind === "outreach") {
    const entry = state.postedOutreach[prompt.outreachMessageId];
    if (!entry) {
      saveState(state);
      return; // card closed meanwhile (decided elsewhere) — nothing to reject
    }
    // The server caps reject reason at 2000 chars (zod); a longer Telegram
    // reply must not turn into a 400 that discards the operator's text.
    await guardOutreachDecision(prompt.outreachMessageId, entry, () =>
      doOutreachReject(prompt.outreachMessageId, entry, note.slice(0, 2000)),
    );
    return;
  }
  const entry = state.posted[prompt.approvalId] ?? {
    messageId: prompt.origMessageId,
    type: prompt.approvalType,
    ...(prompt.approvalKind ? { kind: prompt.approvalKind, label: prompt.label } : {}),
  };
  await doDecline(prompt.action, prompt.approvalId, entry, note);
}

function pruneNotePrompts() {
  const cutoff = Date.now() - NOTE_PROMPT_TTL_MS;
  for (const [key, p] of Object.entries(state.notePrompts)) {
    if (p.at < cutoff) {
      delete state.notePrompts[key];
      if (p.kind === "question") {
        // nothing to release: the card's ✍️ Vastaa starts over
      } else if (p.kind === "outreach") {
        if (state.postedOutreach[p.outreachMessageId]) delete state.postedOutreach[p.outreachMessageId].handling;
      } else if (state.posted[p.approvalId]) {
        delete state.posted[p.approvalId].handling;
      }
    }
  }
}

// ── main loop: getUpdates long-poll paces the approval scans ─────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const once = process.argv.includes("--once");
  console.log(`▶ approval-telegram listening (${API_URL}, chat ${TG_CHAT})…`);
  let lastScan = 0;
  for (;;) {
    if (Date.now() - lastScan >= SCAN_MIN_INTERVAL_MS) {
      try {
        await scan();
      } catch (e) {
        console.error("scan:", e.message);
      }
      lastScan = Date.now();
      pruneNotePrompts();
    }
    let upd;
    try {
      upd = await tg(
        "getUpdates",
        { offset: state.offset, timeout: once ? 0 : 25, allowed_updates: ["callback_query", "message"] },
        35_000,
      );
    } catch {
      if (once) break;
      await sleep(3000);
      continue;
    }
    if (upd?.ok) {
      for (const u of upd.result) {
        state.offset = u.update_id + 1;
        try {
          if (u.callback_query) await handleCallback(u.callback_query);
          else if (u.message) await handleMessage(u.message);
        } catch (e) {
          console.error("handle:", e.message);
        }
      }
      if (upd.result.length) saveState(state);
    } else if (!once) {
      console.error("getUpdates:", upd?.description);
      await sleep(3000);
    }
    if (once) {
      console.log("✓ once done");
      break;
    }
  }
}

await main();
