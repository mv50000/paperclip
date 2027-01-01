// RK9-194: minimal raw-SMTP client (node:net only — no nodemailer/SMTP
// library; the repo's pnpm-lock.yaml pre-commit hook blocks new dependencies
// on a feature branch, see CONSTITUTION.md and RK9-196's `draft.ts`). Talks a
// plain, unauthenticated EHLO/MAIL FROM/RCPT TO/DATA dialog to a local
// Postfix relay (`localhost:25` on rk9-prod) — never TLS/auth, since Postfix
// is loopback-only and this is the only client allowed to talk to it.

import { Socket } from "node:net";

export interface SmtpResult {
  ok: boolean;
  /** Final SMTP reply code for the DATA transaction (or the failing step). */
  code: number;
  response: string;
  /**
   * RK9-1434: the whole mail was handed over, but no usable final reply came, so
   * nobody knows whether the server took it. Never send the same mail again.
   */
  unconfirmed?: true;
  /** RK9-1439: the server refused this recipient for good, and not us, the sender or the content. */
  recipientRefused?: true;
  /**
   * RK9-1440: no dialog started, because the server did not answer or sent us away
   * at once. It has seen nothing of the mail, so the mail is not the reason.
   */
  noService?: true;
  /** What went wrong without a reply from the server. Our own text, so it holds no address of a person. */
  localError?: string;
}

export interface SmtpSendOptions {
  host: string;
  port: number;
  /** Bare envelope sender, e.g. "outreach@example.fi" (no display name). */
  envelopeFrom: string;
  /** Bare envelope recipient. */
  envelopeTo: string;
  /** Full raw RFC 5322 message (headers + body), CRLF or LF line endings. */
  data: string;
  /** HELO/EHLO identity. Defaults to the envelope sender's domain. */
  heloDomain?: string;
  timeoutMs?: number;
  /**
   * Runs right before the mail itself is written. From here on the server can
   * have the mail. An error stops the dialog, and `sendMail` throws it: the server
   * drops a mail whose end it has not seen.
   */
  beforeHandover?: () => void | Promise<void>;
}

/**
 * RK9-1439: the codes of RFC 3463 (and 5.1.10 of RFC 7505) for a bad address or a
 * disabled mailbox. The step alone does not tell: Postfix waits until RCPT TO before
 * it refuses the client, the sender or the relay (`smtpd_delay_reject`), and those
 * answers name the recipient too ("554 5.7.1 <a@b.fi>: Relay access denied").
 */
const BAD_RECIPIENT = /^5\d\d[ -]5\.(?:1\.(?:1|2|3|6|10)|2\.1)(?=\s|$)/;

const DEFAULT_TIMEOUT_MS = 15_000;
/**
 * RK9-1411: the wait for the reply to the whole message. The server may already
 * have accepted the mail while it still scans or signs it, and after a timeout
 * here a human must find out whether it left. RFC 5321 asks for a long wait in
 * this step (10 minutes).
 */
const DEFAULT_FINAL_REPLY_TIMEOUT_MS = 60_000;

interface SmtpResponse {
  code: number;
  text: string;
}

/** Buffers `data` events until a full (possibly multi-line) SMTP reply arrives. */
function readResponse(socket: Socket, timeoutMs: number): Promise<SmtpResponse> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("smtp response timeout"));
    }, timeoutMs);

    function onData(chunk: Buffer) {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\r\n").filter((l) => l.length > 0);
      // A final line has a space (not '-') as the 4th character: "250 OK" vs "250-PIPELINING".
      // The first one, not the last: a "421 shutting down" right after "250 queued" does not take the mail back.
      const end = lines.findIndex((line) => /^\d{3} /.test(line));
      if (end !== -1) {
        cleanup();
        resolve({ code: Number(lines[end].slice(0, 3)), text: lines.slice(0, end + 1).join("\n") });
      }
    }
    function onError(err: Error) {
      cleanup();
      reject(err);
    }
    function onClose() {
      cleanup();
      reject(new Error("smtp connection closed before a full response"));
    }
    function cleanup() {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    }
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
  });
}

function write(socket: Socket, line: string): void {
  socket.write(`${line}\r\n`);
}

/** RFC 5321 dot-stuffing: a line starting with '.' gets an extra leading '.'. */
function dotStuff(data: string): string {
  return data
    .split(/\r\n|\n/)
    .map((line) => (line.startsWith(".") ? `.${line}` : line))
    .join("\r\n");
}

/**
 * Dials `host:port`, sends one message, and reports the terminal SMTP code.
 * Never throws for a rejected message (4xx/5xx), nor for a connection-level
 * failure (timeout, refused, reset). Before the mail is handed over, such a failure
 * comes back as a 421 (transient, retryable), since the server cannot have the
 * mail. After that it comes back as `unconfirmed`.
 */
export async function sendMail(opts: SmtpSendOptions): Promise<SmtpResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const heloDomain = opts.heloDomain ?? opts.envelopeFrom.split("@")[1] ?? "localhost";
  const socket = new Socket();
  // A permanent listener for the socket's whole lifetime: readResponse()
  // adds/removes its own per-call 'error' listener, which leaves a window
  // (e.g. between the last readResponse() and finish()'s socket.end()) with
  // zero listeners — an 'error' event with no listener crashes the process.
  // This one is always there, so that never happens; readResponse's own
  // listener still does the real work of rejecting its promise.
  socket.on("error", () => {});
  let phase: "connect" | "dialog" | "before_handover" | "handed_over" = "connect";

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      socket.once("error", onError);
      socket.connect(opts.port, opts.host, () => {
        socket.off("error", onError);
        resolve();
      });
    });

    const greeting = await readResponse(socket, timeoutMs);
    if (greeting.code !== 220) return finish(socket, { ok: false, code: greeting.code, response: greeting.text, noService: true });
    phase = "dialog";

    write(socket, `EHLO ${heloDomain}`);
    const ehlo = await readResponse(socket, timeoutMs);
    if (ehlo.code !== 250) return finish(socket, { ok: false, code: ehlo.code, response: ehlo.text });

    write(socket, `MAIL FROM:<${opts.envelopeFrom}>`);
    const mailFrom = await readResponse(socket, timeoutMs);
    if (mailFrom.code !== 250) return finish(socket, { ok: false, code: mailFrom.code, response: mailFrom.text });

    write(socket, `RCPT TO:<${opts.envelopeTo}>`);
    const rcptTo = await readResponse(socket, timeoutMs);
    if (rcptTo.code !== 250 && rcptTo.code !== 251) {
      const refused = BAD_RECIPIENT.test(rcptTo.text);
      return finish(socket, { ok: false, code: rcptTo.code, response: rcptTo.text, ...(refused ? { recipientRefused: true } : {}) });
    }

    write(socket, "DATA");
    const dataStart = await readResponse(socket, timeoutMs);
    if (dataStart.code !== 354) return finish(socket, { ok: false, code: dataStart.code, response: dataStart.text });

    phase = "before_handover";
    await opts.beforeHandover?.();
    // RK9-1439: nothing read the socket in the meantime, and a mail written to a closed one would look unconfirmed.
    if (socket.readyState !== "open") {
      phase = "dialog";
      throw new Error("smtp connection closed before the mail");
    }
    phase = "handed_over";
    socket.write(`${dotStuff(opts.data)}\r\n.\r\n`);
    const { code, text } = await readResponse(socket, opts.timeoutMs ?? DEFAULT_FINAL_REPLY_TIMEOUT_MS);
    if (code >= 200 && code < 300) return finish(socket, { ok: true, code, response: text });
    // Only a 4xx or a 5xx says that the server did not take the mail.
    const refused = code >= 400 && code <= 599;
    return finish(socket, { ok: false, code, response: text, ...(refused ? {} : { unconfirmed: true }) });
  } catch (err) {
    socket.destroy();
    if (phase === "before_handover") throw err;
    // Connection-level failure: no SMTP code was ever returned. 421 (service
    // unavailable) is the closest standard code and is retryable (4xx).
    const response = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      code: 421,
      response,
      localError: response,
      ...(phase === "handed_over" ? { unconfirmed: true } : {}),
      ...(phase === "connect" ? { noService: true } : {}),
    };
  }
}

function finish(socket: Socket, result: SmtpResult): SmtpResult {
  try {
    write(socket, "QUIT");
  } catch {
    // best-effort
  }
  socket.end();
  socket.destroy();
  return result;
}
