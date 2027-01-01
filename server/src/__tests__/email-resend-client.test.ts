// RK9-1433: a network error must come back as a result, so that the send gets an
// audit row. Only an error before the connection proves that no mail left.
import { afterEach, describe, expect, it, vi } from "vitest";
import { sendViaResend } from "../services/email/resend-client.ts";

describe("sendViaResend", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["ENOTFOUND", true],
    ["ECONNREFUSED", true],
    ["ECONNRESET", false],
    ["UND_ERR_HEADERS_TIMEOUT", false],
  ])("returns %s as a failed send with notSent %s", async (code, notSent) => {
    vi.stubGlobal("fetch", async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code } });
    });
    const mail = { from: "tuki@example.com", to: ["a@example.com"], subject: "Hei", html: "Hei", text: "Hei" };
    expect(await sendViaResend("key", mail)).toEqual({
      ok: false,
      status: 502,
      errorCode: code,
      errorMessage: "fetch failed",
      notSent,
    });
  });
});
