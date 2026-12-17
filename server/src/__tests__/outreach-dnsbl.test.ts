import { afterEach, describe, expect, it, vi } from "vitest";

const { resolve4Mock, resolveNsMock, resolverResolve4Mock, setServersMock } = vi.hoisted(() => ({
  resolve4Mock: vi.fn(),
  resolveNsMock: vi.fn(),
  resolverResolve4Mock: vi.fn(),
  setServersMock: vi.fn(),
}));
vi.mock("node:dns/promises", () => ({
  resolve4: resolve4Mock,
  resolveNs: resolveNsMock,
  Resolver: class {
    setServers = setServersMock;
    resolve4 = resolverResolve4Mock;
  },
}));

import {
  checkDnsbl,
  currentDnsblListing,
  getOutreachDnsblState,
  isDnsblListTrustworthy,
  OUTREACH_DNSBL_CANARY_IP,
  recheckOutreachDnsbl,
  resetDnsblAuthoritativeCache,
  runOutreachDnsblCheck,
  setOutreachDnsblRecheckOpts,
} from "../services/outreach/dnsbl.js";

function resetAll(): void {
  resolve4Mock.mockReset();
  resolveNsMock.mockReset();
  resolverResolve4Mock.mockReset();
  setServersMock.mockReset();
  resetDnsblAuthoritativeCache();
}

describe("checkDnsbl", () => {
  afterEach(resetAll);

  it("queries the reversed-octet DNSBL hostname", async () => {
    resolve4Mock.mockResolvedValueOnce(["127.0.0.2"]);
    await checkDnsbl("zen.spamhaus.org", "1.2.3.4");
    expect(resolve4Mock).toHaveBeenCalledWith("4.3.2.1.zen.spamhaus.org");
  });

  it("is listed when the query answers inside 127.0.0.0/8", async () => {
    resolve4Mock.mockResolvedValueOnce(["127.0.0.2"]);
    const result = await checkDnsbl("zen.spamhaus.org", OUTREACH_DNSBL_CANARY_IP);
    expect(result).toEqual({
      list: "zen.spamhaus.org",
      ip: OUTREACH_DNSBL_CANARY_IP,
      listed: true,
      codes: ["127.0.0.2"],
      error: null,
      viaAuthoritative: false,
    });
  });

  it("is not listed on ENOTFOUND (no A record for the query)", async () => {
    resolve4Mock.mockRejectedValueOnce(Object.assign(new Error("not found"), { code: "ENOTFOUND" }));
    const result = await checkDnsbl("zen.spamhaus.org", "9.9.9.9");
    expect(result.listed).toBe(false);
    expect(result.error).toBeNull();
  });

  it("is not listed on ENODATA", async () => {
    resolve4Mock.mockRejectedValueOnce(Object.assign(new Error("no data"), { code: "ENODATA" }));
    const result = await checkDnsbl("zen.spamhaus.org", "9.9.9.9");
    expect(result.listed).toBe(false);
    expect(result.error).toBeNull();
  });

  it("surfaces a non-DNS error instead of silently reporting 'not listed'", async () => {
    resolve4Mock.mockRejectedValueOnce(Object.assign(new Error("timeout"), { code: "ETIMEOUT" }));
    const result = await checkDnsbl("zen.spamhaus.org", "9.9.9.9");
    expect(result.listed).toBe(false);
    expect(result.error).toBe("timeout");
  });

  // RK9-225: this is the false alert that fired daily — Spamhaus answers
  // "open resolver" with an A-record, and it is an error, not a listing.
  it("treats a 127.255.255.x answer as a refused query, not a listing", async () => {
    resolve4Mock.mockResolvedValueOnce(["127.255.255.254"]);
    const result = await checkDnsbl("zen.spamhaus.org", "89.167.78.13", { authoritativeFallback: false });
    expect(result.listed).toBe(false);
    expect(result.error).toBe("query_refused:127.255.255.254");
    expect(result.codes).toEqual(["127.255.255.254"]);
  });

  it("treats an answer outside 127.0.0.0/8 as an error (captive/wildcard DNS)", async () => {
    resolve4Mock.mockResolvedValueOnce(["93.184.216.34"]);
    const result = await checkDnsbl("zen.spamhaus.org", "89.167.78.13");
    expect(result.listed).toBe(false);
    expect(result.error).toBe("unexpected_answer:93.184.216.34");
  });

  it("retries a refused query against the list's authoritative nameservers", async () => {
    resolve4Mock.mockImplementation(async (name: string) => {
      if (name.endsWith(".zen.spamhaus.org")) return ["127.255.255.254"]; // public resolver: refused
      return ["192.0.2.10"]; // NS hostname -> address
    });
    resolveNsMock.mockResolvedValue(["b.gns.spamhaus.org"]);
    resolverResolve4Mock.mockRejectedValue(Object.assign(new Error("not found"), { code: "ENOTFOUND" }));

    const result = await checkDnsbl("zen.spamhaus.org", "89.167.78.13");
    expect(setServersMock).toHaveBeenCalledWith(["192.0.2.10"]);
    expect(result).toMatchObject({ listed: false, error: null, viaAuthoritative: true });
  });

  it("reports a real listing found via the authoritative fallback", async () => {
    resolve4Mock.mockImplementation(async (name: string) => {
      if (name.endsWith(".zen.spamhaus.org")) return ["127.255.255.254"];
      return ["192.0.2.10"];
    });
    resolveNsMock.mockResolvedValue(["b.gns.spamhaus.org"]);
    resolverResolve4Mock.mockResolvedValue(["127.0.0.4"]);

    const result = await checkDnsbl("zen.spamhaus.org", "89.167.78.13");
    expect(result).toMatchObject({ listed: true, error: null, viaAuthoritative: true, codes: ["127.0.0.4"] });
  });

  it("keeps the refusal visible when the authoritative retry also fails", async () => {
    resolve4Mock.mockImplementation(async (name: string) => {
      if (name.endsWith(".zen.spamhaus.org")) return ["127.255.255.254"];
      return ["192.0.2.10"];
    });
    resolveNsMock.mockResolvedValue(["b.gns.spamhaus.org"]);
    resolverResolve4Mock.mockRejectedValue(Object.assign(new Error("timeout"), { code: "ETIMEOUT" }));

    const result = await checkDnsbl("zen.spamhaus.org", "89.167.78.13");
    expect(result.listed).toBe(false);
    expect(result.error).toBe("query_refused:127.255.255.254; authoritative:timeout");
  });
});

function notFound(): Error {
  return Object.assign(new Error("not found"), { code: "ENOTFOUND" });
}

describe("runOutreachDnsblCheck", () => {
  afterEach(resetAll);

  // RK9-1289: RFC 5782 negative test. A list (or a sinkhole resolver) that
  // answers "listed" for every query must not pause sending.
  it("does not trust or act on a list that also lists 127.0.0.1", async () => {
    resolve4Mock.mockResolvedValue(["127.0.0.2"]); // every query "listed"
    const onListed = vi.fn(async () => undefined);
    const state = await runOutreachDnsblCheck({ lists: ["zen.spamhaus.org"], productionIp: "203.0.113.5", onListed });
    expect(state.selfTest.ok).toBe(false);
    expect(state.negativeSelfTests[0]).toMatchObject({ list: "zen.spamhaus.org", listed: true });
    expect(isDnsblListTrustworthy(state, "zen.spamhaus.org")).toBe(false);
    expect(currentDnsblListing(state)).toBeNull();
    expect(onListed).not.toHaveBeenCalled();
  });

  it("does not trust a list whose negative lookup failed", async () => {
    resolve4Mock.mockImplementation(async (query: string) => {
      if (query.startsWith("2.0.0.127")) return ["127.0.0.2"];
      if (query.startsWith("1.0.0.127")) throw Object.assign(new Error("timeout"), { code: "ETIMEOUT" });
      return ["127.0.0.4"];
    });
    const onListed = vi.fn(async () => undefined);
    const state = await runOutreachDnsblCheck({ lists: ["zen.spamhaus.org"], productionIp: "203.0.113.5", onListed });
    expect(state.selfTest.ok).toBe(false);
    expect(isDnsblListTrustworthy(state, "zen.spamhaus.org")).toBe(false);
    expect(onListed).not.toHaveBeenCalled();
  });

  it("exposes the trustworthy listing for the auto-pause tick and the resume route", async () => {
    resolve4Mock.mockImplementation(async (query: string) => {
      if (query.startsWith("2.0.0.127")) return ["127.0.0.2"];
      if (query.includes("zen.spamhaus.org") && !query.startsWith("1.0.0.127")) return ["127.0.0.4"];
      throw notFound();
    });
    await runOutreachDnsblCheck({ lists: ["zen.spamhaus.org", "bl.spamcop.net"], productionIp: "203.0.113.5" });
    expect(currentDnsblListing()).toEqual({
      productionIp: "203.0.113.5",
      listedOn: [{ list: "zen.spamhaus.org", codes: ["127.0.0.4"] }],
    });
  });

  // RK9-1289 (verifier M1): a reader during a check sees the old state whole,
  // never today's canaries mixed with yesterday's reputation results.
  it("does not expose a half-updated state while a check is in progress", async () => {
    resolve4Mock.mockResolvedValue(["127.0.0.2"]); // day N: the list lists everything
    await runOutreachDnsblCheck({ lists: ["zen.spamhaus.org"], productionIp: "203.0.113.5" });
    expect(currentDnsblListing()).toBeNull();

    let release!: () => void;
    const productionLookup = new Promise<never>((_, reject) => {
      release = () => reject(notFound());
    });
    resolve4Mock.mockReset();
    resolve4Mock.mockImplementation(async (query: string) => {
      if (query.startsWith("2.0.0.127")) return ["127.0.0.2"];
      if (query.startsWith("1.0.0.127")) throw notFound();
      return productionLookup; // day N+1: fixed, the IP is not listed
    });
    const running = runOutreachDnsblCheck({ lists: ["zen.spamhaus.org"], productionIp: "203.0.113.5" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(currentDnsblListing()).toBeNull();
    release();
    await running;
    expect(currentDnsblListing()).toBeNull();
  });

  const PREVIOUS = { productionIp: "203.0.113.5", listedOn: [{ list: "zen.spamhaus.org", codes: ["127.0.0.2"] }] };

  it("recheckOutreachDnsbl is off without a cron, shares one run between callers, and clears a delisted IP", async () => {
    setOutreachDnsblRecheckOpts(null);
    expect(recheckOutreachDnsbl(PREVIOUS)).toBeNull();

    resolve4Mock.mockImplementation(async (query: string) => {
      if (query.startsWith("2.0.0.127")) return ["127.0.0.2"];
      throw notFound();
    });
    setOutreachDnsblRecheckOpts({ lists: ["zen.spamhaus.org"], productionIp: "203.0.113.5" });
    try {
      const [first, second] = await Promise.all([recheckOutreachDnsbl(PREVIOUS), recheckOutreachDnsbl(PREVIOUS)]);
      expect(first).toBeNull();
      expect(second).toBeNull();
      expect(resolve4Mock).toHaveBeenCalledTimes(3); // canary, negative canary, production IP: one shared run
      // The shared run is over: the next call starts a new one.
      await recheckOutreachDnsbl(PREVIOUS);
      expect(resolve4Mock).toHaveBeenCalledTimes(6);
    } finally {
      setOutreachDnsblRecheckOpts(null);
    }
  });

  // RK9-1289 (verifier round 2): a recheck that cannot prove the IP clean keeps the listing.
  it("recheckOutreachDnsbl fails closed when the recheck lookup fails or the list turns untrustworthy", async () => {
    setOutreachDnsblRecheckOpts({ lists: ["zen.spamhaus.org"], productionIp: "203.0.113.5" });
    try {
      resolve4Mock.mockImplementation(async (query: string) => {
        if (query.startsWith("2.0.0.127")) return ["127.0.0.2"];
        if (query.startsWith("1.0.0.127")) throw notFound();
        throw Object.assign(new Error("timeout"), { code: "ETIMEOUT" }); // production lookup fails
      });
      expect(await recheckOutreachDnsbl(PREVIOUS)).toEqual(PREVIOUS);

      resolve4Mock.mockReset();
      resolve4Mock.mockImplementation(async () => {
        throw notFound(); // canary not listed: the list is blind
      });
      expect(await recheckOutreachDnsbl(PREVIOUS)).toEqual(PREVIOUS);
    } finally {
      setOutreachDnsblRecheckOpts(null);
    }
  });

  // RK9-1289: a hanging DB call in the handler must not stall the check.
  it("stops waiting for a hanging onListed handler and keeps the fresh state", async () => {
    resolve4Mock.mockImplementation(async (query: string) => {
      if (query.startsWith("2.0.0.127")) return ["127.0.0.2"];
      if (query.startsWith("1.0.0.127")) throw notFound();
      return ["127.0.0.4"];
    });
    const onListed = vi.fn(() => new Promise<never>(() => {}));
    const before = Date.now();
    const state = await runOutreachDnsblCheck({
      lists: ["zen.spamhaus.org"],
      productionIp: "203.0.113.5",
      onListed,
      onListedTimeoutMs: 20,
    });
    expect(onListed).toHaveBeenCalledTimes(1);
    expect(state.checkedAt?.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(state.results[0]).toMatchObject({ listed: true });
  });

  it("runs the canary self-test and reports ok when the canary is listed", async () => {
    resolve4Mock.mockImplementation(async (query: string) => {
      if (query.startsWith("2.0.0.127")) return ["127.0.0.2"];
      throw notFound();
    });
    const state = await runOutreachDnsblCheck({ productionIp: undefined });
    expect(state.selfTest.ok).toBe(true);
    expect(state.selfTests).toHaveLength(3); // one canary lookup per default list
    expect(state.negativeSelfTests).toHaveLength(3); // one 127.0.0.1 lookup per default list
    expect(state.results).toEqual([]);
    expect(state.productionIp).toBeNull();
  });

  it("reports the self-test as failed when the canary is NOT listed (the checker itself is broken)", async () => {
    resolve4Mock.mockRejectedValue(Object.assign(new Error("not found"), { code: "ENOTFOUND" }));
    const state = await runOutreachDnsblCheck({ productionIp: undefined });
    expect(state.selfTest.ok).toBe(false);
  });

  it("checks every configured list against the production IP when one is set", async () => {
    resolve4Mock.mockImplementation(async (query: string) => {
      if (query.startsWith("2.0.0.127")) return ["127.0.0.2"]; // canary always listed
      if (query.startsWith("1.0.0.127")) throw notFound(); // negative canary never listed
      if (query.includes("zen.spamhaus.org")) return ["127.0.0.2"]; // production IP listed on this one
      throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
    });
    const state = await runOutreachDnsblCheck({
      lists: ["zen.spamhaus.org", "bl.spamcop.net"],
      productionIp: "203.0.113.5",
    });
    expect(state.productionIp).toBe("203.0.113.5");
    expect(state.results.map((r) => ({ list: r.list, listed: r.listed, error: r.error }))).toEqual([
      { list: "zen.spamhaus.org", listed: true, error: null },
      { list: "bl.spamcop.net", listed: false, error: null },
    ]);
    expect(isDnsblListTrustworthy(state, "zen.spamhaus.org")).toBe(true);
    expect(getOutreachDnsblState()).toBe(state);
  });

  // RK9-1226: a trustworthy listing calls `onListed` (the server pauses every
  // sender identity there); no listing, or a listing on a blind list, does not.
  it("calls onListed with the trustworthy listings only", async () => {
    resolve4Mock.mockImplementation(async (query: string) => {
      if (query.startsWith("2.0.0.127")) return ["127.0.0.2"];
      if (query.startsWith("1.0.0.127")) throw notFound();
      if (query.includes("zen.spamhaus.org")) return ["127.0.0.4"];
      throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
    });
    const onListed = vi.fn(async () => undefined);
    await runOutreachDnsblCheck({ lists: ["zen.spamhaus.org", "bl.spamcop.net"], productionIp: "203.0.113.5", onListed });
    expect(onListed).toHaveBeenCalledTimes(1);
    expect(onListed).toHaveBeenCalledWith({
      productionIp: "203.0.113.5",
      listedOn: [{ list: "zen.spamhaus.org", codes: ["127.0.0.4"] }],
    });
  });

  it("does not call onListed when the IP is not listed", async () => {
    resolve4Mock.mockImplementation(async (query: string) => {
      if (query.startsWith("2.0.0.127")) return ["127.0.0.2"];
      throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
    });
    const onListed = vi.fn(async () => undefined);
    await runOutreachDnsblCheck({ lists: ["zen.spamhaus.org"], productionIp: "203.0.113.5", onListed });
    expect(onListed).not.toHaveBeenCalled();
  });

  it("does not call onListed for a listing on a list whose canary failed", async () => {
    resolve4Mock.mockImplementation(async (query: string) => {
      if (query.startsWith("2.0.0.127")) throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
      return ["127.0.0.4"];
    });
    const onListed = vi.fn(async () => undefined);
    await runOutreachDnsblCheck({ lists: ["zen.spamhaus.org"], productionIp: "203.0.113.5", onListed });
    expect(onListed).not.toHaveBeenCalled();
  });

  it("still records the listing when onListed throws", async () => {
    resolve4Mock.mockImplementation(async (query: string) => {
      if (query.startsWith("2.0.0.127")) return ["127.0.0.2"];
      if (query.startsWith("1.0.0.127")) throw notFound();
      return ["127.0.0.4"];
    });
    const onListed = vi.fn(async () => {
      throw new Error("db down");
    });
    const state = await runOutreachDnsblCheck({ lists: ["zen.spamhaus.org"], productionIp: "203.0.113.5", onListed });
    expect(onListed).toHaveBeenCalledTimes(1);
    expect(state.results[0]).toMatchObject({ list: "zen.spamhaus.org", listed: true });
    expect(state.checkedAt).not.toBeNull();
  });

  // The production situation on 16.9.2026: zen refuses us through the public
  // resolver while the other two lists answer normally.
  it("marks only the refusing list as untrustworthy, leaving the others usable", async () => {
    resolve4Mock.mockImplementation(async (query: string) => {
      if (query.includes("zen.spamhaus.org")) return ["127.255.255.254"];
      if (query.startsWith("2.0.0.127")) return ["127.0.0.2"];
      throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
    });
    resolveNsMock.mockRejectedValue(new Error("no NS")); // authoritative fallback unavailable

    const state = await runOutreachDnsblCheck({
      lists: ["zen.spamhaus.org", "bl.spamcop.net"],
      productionIp: "203.0.113.5",
    });
    expect(state.selfTest.ok).toBe(false);
    expect(isDnsblListTrustworthy(state, "zen.spamhaus.org")).toBe(false);
    expect(isDnsblListTrustworthy(state, "bl.spamcop.net")).toBe(true);
    expect(state.results.find((r) => r.list === "zen.spamhaus.org")?.listed).toBe(false);
  });
});
