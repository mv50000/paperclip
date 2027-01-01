import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sendMail } from "../services/outreach/smtp-client.js";

interface FakeSmtpOptions {
  /** Reply code for RCPT TO (default 250). Use 550 to simulate a hard bounce. */
  rcptCode?: number;
  /** The text after that code. */
  rcptText?: string;
  /** Reply code once the DATA payload has been fully received (default 250). Use 450 for a soft/transient failure. */
  dataCode?: number;
  /** Every line the fake server received after DATA, dot-unstuffed removed (for assertions). */
  onData?: (raw: string) => void;
}

/** A tiny scripted SMTP server good enough to drive the real client dialog end to end. */
function startFakeSmtp(opts: FakeSmtpOptions = {}): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer((socket: Socket) => {
      let buffer = "";
      let inData = false;
      let dataBuffer = "";
      socket.write("220 fake.local ESMTP\r\n");

      socket.on("data", (chunk) => {
        if (inData) {
          dataBuffer += chunk.toString("utf8");
          if (dataBuffer.endsWith("\r\n.\r\n")) {
            inData = false;
            opts.onData?.(dataBuffer.slice(0, -5));
            socket.write(`${opts.dataCode ?? 250} 2.0.0 OK queued\r\n`);
          }
          return;
        }
        buffer += chunk.toString("utf8");
        const lines = buffer.split("\r\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (/^EHLO/i.test(line)) {
            socket.write("250-fake.local greets you\r\n250 PIPELINING\r\n");
          } else if (/^MAIL FROM/i.test(line)) {
            socket.write("250 2.1.0 OK\r\n");
          } else if (/^RCPT TO/i.test(line)) {
            const code = opts.rcptCode ?? 250;
            socket.write(`${code} ${opts.rcptText ?? (code === 250 ? "2.1.5 OK" : "no such user")}\r\n`);
          } else if (/^DATA/i.test(line)) {
            inData = true;
            socket.write("354 Start mail input\r\n");
          } else if (/^QUIT/i.test(line)) {
            socket.write("221 bye\r\n");
            socket.end();
          }
        }
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no port");
      resolve({ server, port: address.port });
    });
  });
}

describe("sendMail (raw SMTP dialog)", () => {
  let server: Server | undefined;

  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  });

  it("completes EHLO/MAIL FROM/RCPT TO/DATA and reports the terminal 2xx code", async () => {
    let received = "";
    const fake = await startFakeSmtp({ onData: (raw) => (received = raw) });
    server = fake.server;

    const result = await sendMail({
      host: "127.0.0.1",
      port: fake.port,
      envelopeFrom: "outreach@example.fi",
      envelopeTo: "prospect@example.fi",
      data: "Subject: hi\r\n\r\nHello there.",
    });

    expect(result.ok).toBe(true);
    expect(result.code).toBe(250);
    expect(received).toContain("Hello there.");
  });

  it("dot-stuffs a leading dot in the body so it doesn't end the DATA early", async () => {
    let received = "";
    const fake = await startFakeSmtp({ onData: (raw) => (received = raw) });
    server = fake.server;

    const result = await sendMail({
      host: "127.0.0.1",
      port: fake.port,
      envelopeFrom: "outreach@example.fi",
      envelopeTo: "prospect@example.fi",
      data: "line one\r\n.line starting with a dot\r\nline three",
    });

    expect(result.ok).toBe(true);
    // The wire form must double the leading dot...
    expect(received).toContain("..line starting with a dot");
    // ...but a client re-parsing the message would unstuff it back.
  });

  it("classifies a 5xx RCPT TO rejection as a failed, non-ok result", async () => {
    const fake = await startFakeSmtp({ rcptCode: 550, rcptText: "5.1.1 no such user" });
    server = fake.server;

    const result = await sendMail({
      host: "127.0.0.1",
      port: fake.port,
      envelopeFrom: "outreach@example.fi",
      envelopeTo: "nobody@example.fi",
      data: "Subject: hi\r\n\r\nHello.",
    });

    expect(result).toMatchObject({ ok: false, code: 550, recipientRefused: true });
  });

  // RK9-1439: Postfix gives its own refusals of the client, the sender and the relay at this step too.
  it.each<[number, string, true | undefined]>([
    [550, "5.1.1 <a@b.fi>: User unknown", true],
    [556, "5.1.10 <a@b.fi>: Domain does not accept mail", true],
    [550, "5.2.1 mailbox disabled", true],
    [554, "5.7.1 <a@b.fi>: Relay access denied", undefined],
    [554, "5.7.1 <unknown[127.0.0.1]>: Client host rejected: Access denied", undefined],
    [550, "5.1.8 <x@y.fi>: Sender address rejected: Domain not found", undefined],
    [550, "5.1.11 something new", undefined],
    [550, "no such user", undefined],
    [450, "4.1.1 <a@b.fi>: unverified address", undefined],
  ])("tells whether %i %s is about the recipient", async (rcptCode, rcptText, expected) => {
    const fake = await startFakeSmtp({ rcptCode, rcptText });
    server = fake.server;
    const result = await sendMail({
      host: "127.0.0.1",
      port: fake.port,
      envelopeFrom: "outreach@example.fi",
      envelopeTo: "a@b.fi",
      data: "Subject: hi\r\n\r\nHello.",
    });
    expect(result).toMatchObject({ ok: false, code: rcptCode });
    expect(result.recipientRefused).toBe(expected);
  });

  it.each(["greeting", "EHLO", "MAIL FROM"])("a 5xx to %s is not about the recipient", async (step) => {
    const refusal = "554 5.1.1 refused\r\n";
    server = createServer((socket: Socket) => {
      socket.on("error", () => {});
      socket.write(step === "greeting" ? refusal : "220 fake.local ESMTP\r\n");
      socket.on("data", (chunk) => socket.write(chunk.toString("utf8").startsWith(step) ? refusal : "250 OK\r\n"));
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const result = await sendMail({
      host: "127.0.0.1",
      port: (server.address() as AddressInfo).port,
      envelopeFrom: "outreach@example.fi",
      envelopeTo: "a@b.fi",
      data: "Subject: hi\r\n\r\nHello.",
    });
    expect(result).toMatchObject({ ok: false, code: 554 });
    expect(result.recipientRefused).toBeUndefined();
  });

  it("classifies a 4xx DATA rejection as a retryable failure", async () => {
    const fake = await startFakeSmtp({ dataCode: 450 });
    server = fake.server;

    const result = await sendMail({
      host: "127.0.0.1",
      port: fake.port,
      envelopeFrom: "outreach@example.fi",
      envelopeTo: "prospect@example.fi",
      data: "Subject: hi\r\n\r\nHello.",
    });

    expect(result.ok).toBe(false);
    expect(result.code).toBe(450);
  });

  it("reports a connection failure as a retryable 421 without throwing", async () => {
    const result = await sendMail({
      host: "127.0.0.1",
      port: 1, // nothing listens on a privileged port 1 in the test sandbox
      envelopeFrom: "outreach@example.fi",
      envelopeTo: "prospect@example.fi",
      data: "Subject: hi\r\n\r\nHello.",
      timeoutMs: 1000,
    });
    expect(result).toMatchObject({ ok: false, code: 421, noService: true });
  });

  // RK9-1440
  describe("tells a server that gives no service from one that refuses something", () => {
    /** `answers`: what the server says at the start and then to each command. Null closes the connection. */
    async function dial(answers: Array<string | null>) {
      server = createServer((socket: Socket) => {
        socket.on("error", () => {});
        const answer = () => {
          const text = answers.shift();
          if (text) socket.write(`${text}\r\n`);
          else if (text === null) socket.destroy();
        };
        answer();
        socket.on("data", answer);
      });
      await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
      return sendMail({
        host: "127.0.0.1",
        port: (server.address() as AddressInfo).port,
        envelopeFrom: "outreach@example.fi",
        envelopeTo: "prospect@example.fi",
        data: "Subject: hi\r\n\r\nHello.",
        timeoutMs: 300,
      });
    }

    it.each<[string, Array<string | null>]>([
      ["it refuses us at once", ["554 5.3.2 no service"]],
      ["it is busy", ["421 4.3.2 too many connections"]],
      ["it says nothing", []],
      ["it closes the connection", [null]],
    ])("no service: %s", async (_name, answers) => {
      expect(await dial(answers)).toMatchObject({ ok: false, noService: true });
    });

    // The mail or its sender can be the reason for these, so they must use up its tries.
    it.each<[string, Array<string | null>]>([
      ["EHLO is refused", ["220 hi", "550 5.7.1 bad name"]],
      ["the sender is refused", ["220 hi", "250 hi", "553 5.1.8 bad sender"]],
      ["the connection closes after the sender", ["220 hi", "250 hi", null]],
      ["the recipient is refused", ["220 hi", "250 hi", "250 ok", "550 5.1.1 unknown"]],
    ])("a failure of this mail: %s", async (_name, answers) => {
      const result = await dial(answers);
      expect(result.ok).toBe(false);
      expect(result.noService).toBeUndefined();
    });
  });

  // RK9-1434: the server may have the mail, so a 421 (a retry) would send it twice.
  describe("after the whole mail is handed over", () => {
    async function send(atEnd: (socket: Socket) => void, atData: (socket: Socket) => void = (s) => s.write("354 Go ahead\r\n")) {
      server = createServer((socket: Socket) => {
        socket.on("error", () => {});
        socket.write("220 fake.local ESMTP\r\n");
        socket.on("data", (chunk) => {
          const text = chunk.toString("utf8");
          if (/^DATA/i.test(text)) atData(socket);
          else if (text.endsWith("\r\n.\r\n")) atEnd(socket);
          else if (!/^QUIT/i.test(text)) socket.write("250 OK\r\n");
        });
      });
      await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
      const beforeHandover = vi.fn();
      const result = await sendMail({
        host: "127.0.0.1",
        port: (server.address() as AddressInfo).port,
        envelopeFrom: "outreach@example.fi",
        envelopeTo: "prospect@example.fi",
        data: "Subject: hi\r\n\r\nHello.",
        timeoutMs: 300,
        beforeHandover,
      });
      return { result, handovers: beforeHandover.mock.calls.length };
    }

    it.each<[string, (socket: Socket) => void]>([
      ["closes the connection", (s) => s.destroy()],
      ["says nothing", () => {}],
      ["sends half a reply", (s) => s.end("25")],
      ["sends a code that is no answer", (s) => s.write("354 Go ahead\r\n")],
    ])("the outcome is unconfirmed when the server %s", async (_name, atEnd) => {
      expect(await send(atEnd)).toMatchObject({ result: { ok: false, unconfirmed: true }, handovers: 1 });
    });

    it("the first reply counts when the server takes the mail and then shuts down", async () => {
      const { result } = await send((s) => s.end("250 2.0.0 queued\r\n421 4.3.2 shutting down\r\n"));
      expect(result).toMatchObject({ ok: true, code: 250, response: "250 2.0.0 queued" });
    });

    it("a refusal of the mail is no unconfirmed outcome", async () => {
      const { result } = await send((s) => s.write("451 4.3.0 try later\r\n"));
      expect(result).toMatchObject({ ok: false, code: 451 });
      expect(result.unconfirmed).toBeUndefined();
    });

    // RK9-1439: a wrong setting of the mail server must not look like a dead address.
    it.each<[string, (socket: Socket) => void, ((socket: Socket) => void)?]>([
      ["the content", (s) => s.write("550 5.7.1 rejected by milter\r\n")],
      ["DATA", () => {}, (s) => s.write("554 no valid recipients\r\n")],
    ])("a 5xx to %s is not about the recipient", async (_name, atEnd, atData) => {
      const { result } = await send(atEnd, atData);
      expect(result.code).toBeGreaterThanOrEqual(550);
      expect(result.recipientRefused).toBeUndefined();
    });

    it("a connection that breaks before the handover is a normal retry", async () => {
      const { result, handovers } = await send(() => {}, (s) => s.destroy());
      expect(result).toMatchObject({ ok: false, code: 421 });
      expect(result.unconfirmed).toBeUndefined();
      expect(handovers).toBe(0);
    });
  });

  it("writes no mail when the caller stops the handover", async () => {
    const onData = vi.fn();
    const fake = await startFakeSmtp({ onData });
    server = fake.server;
    const sending = sendMail({
      host: "127.0.0.1",
      port: fake.port,
      envelopeFrom: "outreach@example.fi",
      envelopeTo: "prospect@example.fi",
      data: "Subject: hi\r\n\r\nHello.",
      beforeHandover: () => {
        throw new Error("disk full");
      },
    });
    await expect(sending).rejects.toThrow("disk full");
    expect(onData).not.toHaveBeenCalled();
  });

  // RK9-1439: the caller may ask its server before the handover.
  describe("while the caller decides about the handover", () => {
    const mail = (port: number, beforeHandover: () => Promise<void>) => ({
      host: "127.0.0.1",
      port,
      envelopeFrom: "outreach@example.fi",
      envelopeTo: "prospect@example.fi",
      data: "Subject: hi\r\n\r\nHello.",
      timeoutMs: 1000,
      beforeHandover,
    });
    const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 50));

    it("writes nothing before the decision, and the mail after it", async () => {
      const onData = vi.fn();
      const fake = await startFakeSmtp({ onData });
      server = fake.server;
      const result = await sendMail(
        mail(fake.port, async () => {
          await pause();
          expect(onData).not.toHaveBeenCalled();
        }),
      );
      expect(result.ok).toBe(true);
      expect(onData).toHaveBeenCalledTimes(1);
    });

    it("writes nothing when the decision is no", async () => {
      const onData = vi.fn();
      const fake = await startFakeSmtp({ onData });
      server = fake.server;
      await expect(sendMail(mail(fake.port, () => pause().then(() => Promise.reject(new Error("stopped")))))).rejects.toThrow("stopped");
      await pause();
      expect(onData).not.toHaveBeenCalled();
    });

    it.each<[string, (socket: Socket) => void]>([
      ["resets the connection", (s) => s.resetAndDestroy()],
      ["says 421 and closes", (s) => s.end("421 4.4.2 timeout exceeded\r\n")],
    ])("it is a normal retry when the server %s", async (_name, close) => {
      const sockets: Socket[] = [];
      const fake = await startFakeSmtp();
      server = fake.server;
      server.on("connection", (socket: Socket) => sockets.push(socket));
      const result = await sendMail(
        mail(fake.port, () => {
          close(sockets[0]);
          return pause();
        }),
      );
      expect(result).toMatchObject({ ok: false, code: 421, localError: "smtp connection closed before the mail" });
      expect(result.unconfirmed).toBeUndefined();
    });
  });

  it("does not crash the process when the socket errors right after the final response", async () => {
    // The server slams the connection shut (RST) the instant it replies, so
    // the client's socket can emit a late 'error' after sendMail() has
    // already resolved — exactly the window a per-call-only error listener
    // would miss.
    const fake = await startFakeSmtp({
      onData: () => {
        /* handled by server socket.destroy() below via the wrapping server */
      },
    });
    server = fake.server;
    server.removeAllListeners("connection");
    server.on("connection", (socket: Socket) => {
      socket.write("220 fake.local ESMTP\r\n");
      socket.on("data", (chunk) => {
        const text = chunk.toString("utf8");
        if (/^EHLO/i.test(text)) socket.write("250 fake.local\r\n");
        else if (/^MAIL FROM/i.test(text)) socket.write("250 OK\r\n");
        else if (/^RCPT TO/i.test(text)) socket.write("250 OK\r\n");
        else if (/^DATA/i.test(text)) socket.write("354 Go ahead\r\n");
        else if (text.endsWith("\r\n.\r\n")) {
          socket.write("250 OK\r\n");
          socket.destroy(); // abrupt reset right after the final reply
        }
      });
    });

    let uncaught: unknown;
    const onUncaught = (err: unknown) => (uncaught = err);
    process.once("uncaughtException", onUncaught);
    try {
      const result = await sendMail({
        host: "127.0.0.1",
        port: fake.port,
        envelopeFrom: "outreach@example.fi",
        envelopeTo: "prospect@example.fi",
        data: "Subject: hi\r\n\r\nHello.",
      });
      expect(result.ok).toBe(true);
      // Give a queued 'error'/'close' event a tick to fire, if it's going to.
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      process.off("uncaughtException", onUncaught);
    }
    expect(uncaught).toBeUndefined();
  });
});
