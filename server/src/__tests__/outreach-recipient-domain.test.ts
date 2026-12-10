// RK9-434: verdict mapping for the recipient-domain (MX) check. Resolvers are
// stubs — no test here makes a real DNS query.
import { describe, expect, it } from "vitest";
import {
  checkRecipientDomain,
  classifyDnsError,
  isNullMx,
  isPlaceholderEmailDomain,
  recipientDomain,
  type RecipientDomainResolver,
} from "../services/outreach/recipient-domain.js";

function dnsError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

function resolverOf(opts: {
  mx?: Array<{ exchange: string; priority: number }> | string;
}): RecipientDomainResolver & { calls: string[] } {
  const calls: string[] = [];
  const pick = <T>(name: string, v: T[] | string | undefined): Promise<T[]> => {
    calls.push(name);
    if (typeof v === "string") return Promise.reject(dnsError(v));
    return Promise.resolve(v ?? []);
  };
  return {
    calls,
    resolveMx: () => pick("mx", opts.mx ?? "ENODATA"),
  };
}

describe("checkRecipientDomain", () => {
  it("NXDOMAIN (ENOTFOUND) on MX is unresolvable — the 8aisi.com case", async () => {
    const resolver = resolverOf({ mx: "ENOTFOUND" });
    const verdict = await checkRecipientDomain("info@8aisi.com", resolver);
    expect(verdict).toEqual({ status: "unresolvable", detail: "nxdomain" });
    expect(resolver.calls).toEqual(["mx"]);
  });

  it("MX records present is ok", async () => {
    const resolver = resolverOf({ mx: [{ exchange: "mx.acme-oy.fi", priority: 10 }] });
    expect(await checkRecipientDomain("a@acme-oy.fi", resolver)).toEqual({ status: "ok" });
    expect(resolver.calls).toEqual(["mx"]);
  });

  it.each(["", "."])("RFC 7505 null MX (exchange %j) is unresolvable", async (exchange) => {
    const resolver = resolverOf({ mx: [{ exchange, priority: 0 }] });
    expect(await checkRecipientDomain("a@acme-oy.fi", resolver)).toEqual({ status: "unresolvable", detail: "null_mx" });
  });

  it("a null-looking MX next to real MX records does not count as null MX", async () => {
    const resolver = resolverOf({
      mx: [
        { exchange: ".", priority: 0 },
        { exchange: "mx.acme-oy.fi", priority: 10 },
      ],
    });
    expect(await checkRecipientDomain("a@acme-oy.fi", resolver)).toEqual({ status: "ok" });
  });

  it("a domain without an MX record is unresolvable, with no implicit-MX fallback — the hrk.in case (RK9-1125)", async () => {
    const resolver = resolverOf({ mx: "ENODATA" });
    expect(await checkRecipientDomain("toimisto@hrk.in", resolver)).toEqual({ status: "unresolvable", detail: "no_mx" });
    expect(resolver.calls).toEqual(["mx"]);
  });

  it("an empty MX answer is unresolvable too (RK9-1125)", async () => {
    const resolver = resolverOf({ mx: [] });
    expect(await checkRecipientDomain("a@acme-oy.fi", resolver)).toEqual({ status: "unresolvable", detail: "no_mx" });
  });

  it.each(["ETIMEOUT", "ESERVFAIL", "ECONNREFUSED", "EWHATEVER"])("%s on MX is transient, not unresolvable", async (code) => {
    const resolver = resolverOf({ mx: code });
    const verdict = await checkRecipientDomain("a@acme-oy.fi", resolver);
    expect(verdict.status).toBe("transient");
  });

  it.each(["no-at-sign", "user@", "user@  ", ""])("malformed address %j is unresolvable without a lookup", async (email) => {
    const resolver = resolverOf({ mx: [{ exchange: "mx.acme-oy.fi", priority: 10 }] });
    expect(await checkRecipientDomain(email, resolver)).toEqual({ status: "unresolvable", detail: "malformed_email" });
    expect(resolver.calls).toEqual([]);
  });
});

describe("helpers", () => {
  it("classifies DNS error codes", () => {
    expect(classifyDnsError("ENOTFOUND")).toBe("nxdomain");
    expect(classifyDnsError("ENODATA")).toBe("nodata");
    expect(classifyDnsError("ETIMEOUT")).toBe("transient");
    expect(classifyDnsError("ESERVFAIL")).toBe("transient");
    expect(classifyDnsError(undefined)).toBe("transient");
  });

  it("extracts a normalized domain", () => {
    expect(recipientDomain("Info@8AISI.com")).toBe("8aisi.com");
    expect(recipientDomain("a@acme-oy.fi.")).toBe("acme-oy.fi");
    expect(recipientDomain("nope")).toBeNull();
  });

  it("detects a null MX only as the sole record", () => {
    expect(isNullMx([{ exchange: ".", priority: 0 }])).toBe(true);
    expect(isNullMx([])).toBe(false);
  });
});

describe("placeholder recipient domains (RK9-1116)", () => {
  it("flags a site template's filler address — the contact@mysite.com bounce of 9.12.2026", () => {
    expect(isPlaceholderEmailDomain("contact@mysite.com")).toBe(true);
    expect(isPlaceholderEmailDomain("Contact@Example.COM")).toBe(true);
    expect(isPlaceholderEmailDomain("abc123@sentry.wixpress.com")).toBe(true);
    expect(isPlaceholderEmailDomain("info@yritys.example")).toBe(true);
  });

  it("does not flag a real domain that merely contains a listed name", () => {
    expect(isPlaceholderEmailDomain("info@notmysite.com")).toBe(false);
    expect(isPlaceholderEmailDomain("info@mysite.com.fi")).toBe(false);
    expect(isPlaceholderEmailDomain("info@acme-oy.fi")).toBe(false);
    expect(isPlaceholderEmailDomain("no-at-sign")).toBe(false);
  });

  it("is unresolvable without a DNS lookup, even though the domain has a working MX", async () => {
    const resolver = resolverOf({ mx: [{ exchange: "mx.dca.untd.com", priority: 10 }] });
    expect(await checkRecipientDomain("contact@mysite.com", resolver)).toEqual({
      status: "unresolvable",
      detail: "placeholder_domain",
    });
    expect(resolver.calls).toEqual([]);
  });
});
