// RK9-1288: reply classification, configuration and the SMTP session. The only
// server these tests connect to is the fake one on loopback.
import { createServer } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifyRefusal,
  mailboxProbeConfig,
  mxGroup,
  probeableAddress,
  probeSmtp,
} from "../services/outreach/mailbox-probe.js";
import { startFakeMx, type FakeMx, type FakeMxScript } from "./helpers/fake-mx.js";

describe("classifyRefusal", () => {
  const at = (code: number, text: string) => classifyRefusal({ code, text }, true).outcome;

  it.each([
    [550, "5.1.1 <info@firma.fi>: Recipient address rejected: User unknown in virtual mailbox table"],
    [550, "5.1.1 The email account that you tried to reach does not exist. Please try\n5.1.1 double-checking the recipient's email address"],
    [550, "5.1.10 RESOLVER.ADR.RecipientNotFound; Recipient not found by SMTP address lookup"],
    [554, "5.1.1 No such mailbox"],
    [550, "No Such User Here"],
    [550, "info@firma.fi is not a valid user"],
    [550, "#5.1.0 unknown user"],
    [550, "The email account that you tried to reach does not exist"],
    // The echoed address must not turn a clear answer into a policy block.
    [550, "5.1.1 <spam@block-policy.fi>: User unknown"],
  ])("%i %s is mailbox_unknown", (code, text) => expect(at(code, text)).toBe("mailbox_unknown"));

  it.each([
    [550, "5.7.1 Service unavailable; Client host [192.0.2.1] blocked using zen.spamhaus.org"],
    [550, "5.7.606 Access denied, banned sending IP"],
    [550, "5.1.1 User unknown\n5.7.1 blocked"],
    [554, "Message rejected due to poor reputation"],
    [550, "5.1.1 rejected by local policy"],
    [550, "5.4.1 Recipient address rejected: Access denied"],
    [550, "5.1.0 Sender address rejected: User unknown"],
    [530, "5.7.0 Must issue a STARTTLS command first"],
    // About our IP, name or sender, in words that also fit a missing user.
    [550, "PTR record for your IP address does not exist"],
    [550, "Reverse DNS record for your IP address does not exist"],
    [550, "5.1.0 reverse lookup for your address does not exist"],
    [550, "MAIL FROM address does not exist"],
    [550, "Return-path address does not exist"],
    [550, "Your address does not exist in DNS"],
    [550, "Callback verification failed: user unknown"],
    [550, "Callout verification failed for <probe@example.fi>: no such user"],
    [550, "user unknown or not authorized to send from your IP"],
    [550, "5.1.1 Recipient rejected: your host is banned"],
    [550, "No such user (192.0.2.1)"],
    // A 5.7.x code that is not at the start of a line.
    [550, "No such user (code 5.7.1)"],
    [550, "[5.7.1] No such user"],
    [550, "Sending user does not exist"],
    [550, "Mail from an account that does not exist"],
  ])("%i %s is policy_rejected", (code, text) => expect(at(code, text)).toBe("policy_rejected"));

  it.each([
    [550, "Requested action not taken: mailbox unavailable"],
    [550, "5.2.1 The account is disabled"],
    [552, "5.2.2 mailbox full"],
    [553, "no such user"],
    [550, "5.1.1 User unknown, try again later"],
    [550, `5.1.1 user unknown ${"x".repeat(3000)}`],
    [550, "5.1.1 user unknown\n5.2.1 disabled"],
    // 5.1.1 alone is not enough: the text must name a missing user and no other reason.
    [554, "5.1.1 mailbox gone"],
    [550, "5.1.1 Service unavailable"],
    [550, "5.1.1 Mailbox full"],
    [550, "5.1.1 Mailbox unavailable, retry later"],
    [550, "5.1.1 Directory harvest attack detected"],
    [550, "5.1.1 Unsolicited mail refused"],
    [550, "5.1.1 User unknown or over quota"],
    [550, ""],
  ])("%i %s is rejected_other", (code, text) => expect(at(code, text)).toBe("rejected_other"));

  it.each([
    [450, "4.1.1 User unknown"],
    [451, "4.7.1 Greylisted"],
    [421, "too many connections"],
    [252, "cannot verify"],
  ])("%i %s is transient", (code, text) => expect(at(code, text)).toBe("transient"));

  it.each(["probe@example.fi", "probe.example.fi"])("reads a reply that names our own %s as policy", (own) => {
    const reply = { code: 550, text: `5.1.1 <${own}>: User unknown` };
    expect(classifyRefusal(reply, true, ["Probe.example.fi", "probe@example.fi"]).outcome).toBe("policy_rejected");
    expect(classifyRefusal(reply, true).outcome).toBe("mailbox_unknown");
  });

  it("never yields mailbox_unknown before RCPT", () => {
    expect(classifyRefusal({ code: 550, text: "5.1.1 User unknown" }, false).outcome).toBe("rejected_other");
  });
});

describe("configuration and input", () => {
  const env = {
    OUTREACH_MAILBOX_PROBE_ENABLED: "true",
    OUTREACH_MAILBOX_PROBE_HELO: "probe.example.fi",
    OUTREACH_MAILBOX_PROBE_FROM: "probe@example.fi",
  };

  it("is off unless switched on with a full identity", () => {
    expect(mailboxProbeConfig({})).toBeNull();
    expect(mailboxProbeConfig({ ...env, OUTREACH_MAILBOX_PROBE_ENABLED: "1" })).toBeNull();
    expect(mailboxProbeConfig({ ...env, OUTREACH_MAILBOX_PROBE_HELO: "" })).toBeNull();
    expect(mailboxProbeConfig({ ...env, OUTREACH_MAILBOX_PROBE_HELO: "a.fi\r\nDATA" })).toBeNull();
    expect(mailboxProbeConfig({ ...env, OUTREACH_MAILBOX_PROBE_FROM: "x" })).toBeNull();
    expect(mailboxProbeConfig(env)).toEqual({
      heloName: "probe.example.fi",
      mailFrom: "probe@example.fi",
      maxPerDay: 30,
      maxPerMxPerDay: 10,
    });
  });

  it("reads limits and stays off on a bad one", () => {
    const limits = (day: string, mx: string) => {
      const config = mailboxProbeConfig({
        ...env,
        OUTREACH_MAILBOX_PROBE_MAX_PER_DAY: day,
        OUTREACH_MAILBOX_PROBE_MAX_PER_MX_PER_DAY: mx,
      });
      return [config?.maxPerDay, config?.maxPerMxPerDay];
    };
    expect(limits("5", "0")).toEqual([5, 0]);
    expect(limits("", "")).toEqual([30, 10]);
    // A typo turns the probe off instead of raising the limit.
    expect(limits("1O", "3")).toEqual([undefined, undefined]);
    expect(limits("10", "-1")).toEqual([undefined, undefined]);
  });

  it("refuses an address that could carry an SMTP command", () => {
    expect(probeableAddress(" Info@Firma.fi ")).toBe("info@firma.fi");
    for (const bad of [
      "a@b.fi>\r\nDATA",
      "a\r\nRSET@b.fi",
      "a b@c.fi",
      '"a b"@c.fi',
      "a@[127.0.0.1]",
      "a@127.0.0.1",
      "a@localhost",
      "@b.fi",
      "ä@b.fi",
    ]) {
      expect(probeableAddress(bad), bad).toBeNull();
    }
  });

  it("groups tenant MX hosts under one operator", () => {
    expect(mxGroup("firma-fi.mail.protection.outlook.com.")).toBe("outlook.com");
    expect(mxGroup("ALT1.ASPMX.L.GOOGLE.COM")).toBe("google.com");
  });
});

describe("probeSmtp", () => {
  let mx: FakeMx | null = null;
  afterEach(async () => {
    await mx?.close();
    mx = null;
  });

  async function probe(script: FakeMxScript, sessionTimeoutMs = 5_000) {
    mx = await startFakeMx(script);
    return probeSmtp({
      address: "127.0.0.1",
      port: mx.port,
      heloName: "probe.example.fi",
      mailFrom: "probe@example.fi",
      rcptTo: "info@firma.fi",
      randomRcpt: "random@firma.fi",
      sessionTimeoutMs,
    });
  }

  it("reports a dead mailbox, sends no DATA and asks for no random address", async () => {
    const result = await probe({ rcpt: () => "550 5.1.1 User unknown" });
    expect(result).toEqual({ outcome: "mailbox_unknown", stage: "rcpt", smtpCode: 550, enhancedCode: "5.1.1" });
    await vi.waitFor(() =>
      expect(mx!.commands).toEqual([
        "EHLO probe.example.fi",
        "MAIL FROM:<probe@example.fi>",
        "RCPT TO:<info@firma.fi>",
        "QUIT",
      ]),
    );
  });

  it("accepts a live mailbox when the random address is refused", async () => {
    const result = await probe({ rcpt: (a) => (a === "info@firma.fi" ? "250 OK" : "550 5.1.1 User unknown") });
    expect(result.outcome).toBe("accepted");
    expect(mx!.connections()).toBe(1);
    expect(mx!.commands).not.toContain("DATA");
  });

  it("detects a catch-all domain in the same session", async () => {
    expect((await probe({ rcpt: () => "250 OK" })).outcome).toBe("catch_all");
    expect(mx!.connections()).toBe(1);
  });

  it("does not read a refusal of the client as a dead mailbox", async () => {
    expect(await probe({ greeting: "554 5.7.1 blocked\r\n" })).toMatchObject({ outcome: "policy_rejected", stage: "greeting" });
    await mx!.close();
    expect(await probe({ mailFrom: "550 5.1.1 User unknown" })).toMatchObject({ outcome: "rejected_other", stage: "mail_from" });
  });

  it("treats greylisting, silence, garbage and a flood as transient", async () => {
    for (const script of [
      { rcpt: () => "450 4.7.1 Greylisted" },
      { rcpt: () => null },
      { greeting: "HTTP/1.1 400 Bad Request\r\n" },
      { greeting: `220-${"x".repeat(20_000)}` },
    ]) {
      expect((await probe(script, 300)).outcome).toBe("transient");
      await mx!.close();
    }
  });

  it("treats a refused connection as transient", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    await new Promise((resolve) => server.close(resolve));
    const result = await probeSmtp({
      address: "127.0.0.1",
      port,
      heloName: "probe.example.fi",
      mailFrom: "probe@example.fi",
      rcptTo: "info@firma.fi",
      randomRcpt: "random@firma.fi",
    });
    expect(result).toEqual({ outcome: "transient", stage: "connect", smtpCode: null, enhancedCode: null });
  });
});
