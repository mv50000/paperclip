// RK9-197: daily DNSBL (DNS blocklist) reputation check for the outreach
// sending IP. Pure `node:dns` — no new dependency. A DNSBL is queried by
// reversing the IP's octets and looking it up as a subdomain of the list
// (e.g. `2.0.0.127.zen.spamhaus.org`); an A-record in `127.0.0.0/8` means
// "listed", NXDOMAIN/no-data means "not listed". `127.0.0.2` is the
// industry-standard canary test address that every real DNSBL is required to
// list — querying it daily is the AC's "hälyttää testilistauksella" self-test:
// it doesn't check reputation, it checks that the query mechanism itself still
// works (DNS egress, correct query construction). A `false` self-test result
// means "we can't trust any of the real results below", not "we're not listed".
//
// RK9-225: a DNSBL also answers *query errors* with an A-record, in the
// reserved `127.255.255.0/24` range — Spamhaus returns `127.255.255.254`
// ("open resolver") for every query that arrives through a public resolver,
// which is what paperclip-01's resolver is. Treating any A-record as a listing
// made the daily check alert `OutreachIpListed` every single day while the real
// answer (from the list's own nameservers) was "not listed". So: error codes
// are errors, and a refused lookup is retried once against the list's
// authoritative nameservers, which answer us directly without a DQS key.
import { Resolver, resolve4, resolveNs } from "node:dns/promises";
import { logger } from "../../middleware/logger.js";

export const OUTREACH_DNSBL_DEFAULT_LISTS = [
  "zen.spamhaus.org",
  "bl.spamcop.net",
  "b.barracudacentral.org",
] as const;

/** Every real DNSBL is required to list this address — used only for the self-test, never a real reputation check. */
export const OUTREACH_DNSBL_CANARY_IP = "127.0.0.2";

/**
 * RK9-1289: RFC 5782 §5 negative test — no DNSBL may list this address. A
 * list (or a sinkhole/wildcard resolver in front of it) that answers "listed"
 * here lists the whole world, so its verdict on our sending IP means nothing.
 * Without this check such a list paused every sender identity every day.
 */
export const OUTREACH_DNSBL_NEGATIVE_CANARY_IP = "127.0.0.1";

/** RK9-1289: how long the daily check waits for `onListed` before it stops waiting (the handler keeps running). */
export const OUTREACH_DNSBL_ON_LISTED_TIMEOUT_MS = 30_000;

/** Prefix of the reserved range DNSBLs use for query errors (open resolver, rate limit, missing key, malformed query). */
const DNSBL_ERROR_CODE_PREFIX = "127.255.255.";

/** Error strings starting with this mean "the list refused to answer us", not "not listed". */
export const DNSBL_QUERY_REFUSED = "query_refused";

export interface DnsblLookupResult {
  list: string;
  ip: string;
  listed: boolean;
  /** The raw A-records the list answered with (`127.0.0.2`, `127.255.255.254`, …) — kept for logs and the digest. */
  codes: string[];
  /** Set when the lookup itself failed or was refused (DNS server unreachable, `127.255.255.x` error code) — `listed` is `false` in that case too, but the caller must not treat it as a clean result. */
  error: string | null;
  /** True when this answer came from the list's own nameservers after the default resolver was refused. */
  viaAuthoritative: boolean;
}

function reverseIpOctets(ip: string): string {
  return ip.split(".").reverse().join(".");
}

function isErrorCode(address: string): boolean {
  return address.startsWith(DNSBL_ERROR_CODE_PREFIX);
}

/** A listing is always answered inside `127.0.0.0/8` — anything else is a hijacked/wildcard resolver, not a verdict. */
function isListingCode(address: string): boolean {
  return address.startsWith("127.") && !isErrorCode(address);
}

export function isQueryRefused(result: DnsblLookupResult): boolean {
  return result.error !== null && result.error.startsWith(DNSBL_QUERY_REFUSED);
}

function classifyAnswers(
  list: string,
  ip: string,
  addresses: string[],
  viaAuthoritative: boolean,
): DnsblLookupResult {
  const base = { list, ip, codes: addresses, viaAuthoritative };
  if (addresses.length === 0) {
    return { ...base, listed: false, error: null };
  }
  const refused = addresses.filter(isErrorCode);
  if (refused.length > 0) {
    return { ...base, listed: false, error: `${DNSBL_QUERY_REFUSED}:${refused.join(",")}` };
  }
  if (!addresses.every(isListingCode)) {
    return { ...base, listed: false, error: `unexpected_answer:${addresses.join(",")}` };
  }
  return { ...base, listed: true, error: null };
}

// Resolved once per process: the NS records of a DNSBL zone change about never,
// and the fallback is only reached when the default resolver is refused.
const authoritativeServerCache = new Map<string, string[] | null>();

/** Test seam — the cache would otherwise leak between cases. */
export function resetDnsblAuthoritativeCache(): void {
  authoritativeServerCache.clear();
}

async function authoritativeServers(list: string): Promise<string[] | null> {
  const cached = authoritativeServerCache.get(list);
  if (cached !== undefined) return cached;
  let servers: string[] | null = null;
  try {
    const names = await resolveNs(list);
    const addresses = await Promise.all(
      names.slice(0, 3).map((name) => resolve4(name).catch(() => [] as string[])),
    );
    const flat = addresses.flat();
    servers = flat.length > 0 ? flat : null;
  } catch (err) {
    logger.warn({ list, err }, "could not resolve DNSBL authoritative nameservers");
    servers = null;
  }
  authoritativeServerCache.set(list, servers);
  return servers;
}

async function lookupOnce(list: string, ip: string, servers: string[] | null): Promise<DnsblLookupResult> {
  const query = `${reverseIpOctets(ip)}.${list}`;
  const viaAuthoritative = servers !== null;
  try {
    let addresses: string[];
    if (servers === null) {
      addresses = await resolve4(query);
    } else {
      const resolver = new Resolver();
      resolver.setServers(servers);
      addresses = await resolver.resolve4(query);
    }
    return classifyAnswers(list, ip, addresses, viaAuthoritative);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOTFOUND" || code === "ENODATA") {
      return { list, ip, listed: false, codes: [], error: null, viaAuthoritative };
    }
    return {
      list,
      ip,
      listed: false,
      codes: [],
      error: err instanceof Error ? err.message : String(err),
      viaAuthoritative,
    };
  }
}

export async function checkDnsbl(
  list: string,
  ip: string,
  opts: { authoritativeFallback?: boolean } = {},
): Promise<DnsblLookupResult> {
  const first = await lookupOnce(list, ip, null);
  if (!isQueryRefused(first) || opts.authoritativeFallback === false) return first;

  const servers = await authoritativeServers(list);
  if (servers === null) return first;
  const second = await lookupOnce(list, ip, servers);
  if (second.error === null) return second;
  // Both paths failed — report the authoritative attempt but keep the public
  // resolver's refusal code visible, it is the one that explains the situation.
  return { ...second, error: `${first.error}; authoritative:${second.error}` };
}

async function checkAllDnsbl(lists: readonly string[], ip: string): Promise<DnsblLookupResult[]> {
  return Promise.all(lists.map((list) => checkDnsbl(list, ip)));
}

export interface OutreachDnsblState {
  checkedAt: Date | null;
  /** The configured sending IP as of the last check, or `null` if none was configured (the reputation check is then skipped — only the self-test still runs). */
  productionIp: string | null;
  results: DnsblLookupResult[];
  /** One canary lookup per configured list: a list whose canary isn't reported as listed is blind, and its reputation result means nothing. */
  selfTests: DnsblLookupResult[];
  /** RK9-1289: one negative-canary (127.0.0.1) lookup per configured list: a list that reports it as listed lists everything, and its reputation result means nothing. */
  negativeSelfTests: DnsblLookupResult[];
  selfTest: { checkedAt: Date | null; ok: boolean | null };
}

// Module-level, in-process only (see docs/implementation-notes/outreach-metrics.md
// for why this isn't persisted): a restart just means the gauge is briefly
// unknown/stale until the next tick, and the cron kicks off shortly after
// boot rather than waiting a full day for its first data point.
const state: OutreachDnsblState = {
  checkedAt: null,
  productionIp: null,
  results: [],
  selfTests: [],
  negativeSelfTests: [],
  selfTest: { checkedAt: null, ok: null },
};

export function getOutreachDnsblState(): OutreachDnsblState {
  return state;
}

/**
 * A list is only trustworthy when its canary came back listed, its negative
 * canary came back NOT listed (RK9-1289), and its reputation lookup wasn't
 * refused. A missing or failed negative lookup is not trustworthy either: we
 * could not prove the list doesn't list everything.
 */
export function isDnsblListTrustworthy(dnsbl: OutreachDnsblState, list: string): boolean {
  const canary = dnsbl.selfTests.find((r) => r.list === list);
  if (!canary || !canary.listed || canary.error !== null) return false;
  const negative = dnsbl.negativeSelfTests.find((r) => r.list === list);
  if (!negative || negative.listed || negative.error !== null) return false;
  const result = dnsbl.results.find((r) => r.list === list);
  return result === undefined || result.error === null;
}

/** What `onListed` receives: the checked IP and every trustworthy list that reported it as listed. */
export interface OutreachDnsblListing {
  productionIp: string;
  listedOn: Array<{ list: string; codes: string[] }>;
}

/**
 * RK9-1289: the trustworthy listing of the last check, or `null` when the IP
 * is not listed on any trustworthy list (or no IP was checked). The daily
 * check passes it to `onListed`; the 60 s auto-pause tick and the resume
 * route read it so a resumed identity cannot send from a listed IP.
 */
export function currentDnsblListing(dnsbl: OutreachDnsblState = state): OutreachDnsblListing | null {
  if (!dnsbl.productionIp) return null;
  const listedOn = dnsbl.results
    .filter((r) => r.listed && isDnsblListTrustworthy(dnsbl, r.list))
    .map((r) => ({ list: r.list, codes: r.codes }));
  return listedOn.length > 0 ? { productionIp: dnsbl.productionIp, listedOn } : null;
}

/**
 * RK9-1226: called once per check when the sending IP is listed on at least
 * one trustworthy list (canary ok, lookup not refused). The server wires it to
 * pause every sender identity (`auto-pause.ts#pauseAllSendersForDnsblListing`),
 * so a DNSBL listing stops sending instead of only raising an alert.
 */
export type OutreachDnsblListedHandler = (listing: OutreachDnsblListing) => Promise<unknown>;

export interface RunDnsblCheckOpts {
  onListed?: OutreachDnsblListedHandler;
  lists?: readonly string[];
  /** The outreach sending IP (rk9-prod's outbound address) to check for real reputation listings. `undefined` skips the reputation check but still runs the canary self-test. */
  productionIp: string | undefined;
  /** Test seam; defaults to `OUTREACH_DNSBL_ON_LISTED_TIMEOUT_MS`. */
  onListedTimeoutMs?: number;
}

/** Resolves (never rejects) once `promise` settles or `ms` passes; `true` means it timed out. */
async function settledWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<true>((resolve) => {
    timer = setTimeout(() => resolve(true), ms);
    if (typeof timer.unref === "function") timer.unref();
  });
  try {
    return await Promise.race([promise.then(() => false as const), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function runOutreachDnsblCheck(opts: RunDnsblCheckOpts): Promise<OutreachDnsblState> {
  const lists = opts.lists ?? OUTREACH_DNSBL_DEFAULT_LISTS;
  const now = new Date();

  // RK9-1289: every lookup finishes before `state` changes. The 60 s
  // auto-pause tick and the resume route read `state` at any moment, and a
  // mix of today's canary results with yesterday's reputation results could
  // turn a listing that was untrustworthy yesterday into a pause today.
  const [selfTests, negativeSelfTests, results] = await Promise.all([
    checkAllDnsbl(lists, OUTREACH_DNSBL_CANARY_IP),
    checkAllDnsbl(lists, OUTREACH_DNSBL_NEGATIVE_CANARY_IP),
    opts.productionIp ? checkAllDnsbl(lists, opts.productionIp) : Promise.resolve([] as DnsblLookupResult[]),
  ]);
  const blind = selfTests.filter((r) => !r.listed || r.error !== null);
  // RK9-1289: a list that lists 127.0.0.1 (or whose negative lookup failed) is
  // as useless as a blind one, so the self-test as a whole fails.
  const listsEverything = negativeSelfTests.filter((r) => r.listed || r.error !== null);
  const selfTestOk = selfTests.length > 0 && blind.length === 0 && listsEverything.length === 0;
  if (blind.length > 0) {
    logger.error(
      { blind: blind.map((r) => ({ list: r.list, error: r.error, codes: r.codes })) },
      "outreach DNSBL self-test failed: canary address not reported as listed — these lists are blind, not clean",
    );
  }
  if (listsEverything.length > 0) {
    logger.error(
      { listsEverything: listsEverything.map((r) => ({ list: r.list, error: r.error, codes: r.codes })) },
      "outreach DNSBL self-test failed: negative canary 127.0.0.1 reported as listed or not answered — these lists cannot pause sending",
    );
  }

  const lookupErrors = results.filter((r) => r.error !== null);
  if (opts.productionIp && lookupErrors.length > 0) {
    logger.warn(
      { productionIp: opts.productionIp, lookupErrors: lookupErrors.map((r) => ({ list: r.list, error: r.error })) },
      "outreach DNSBL lookup could not be completed for some lists — their reputation is unknown, not clean",
    );
  }

  // One synchronous block: no reader sees a half-updated state. It is also
  // complete before the handler runs, so a hanging handler cannot leave
  // `checkedAt` (and the gauges) on the previous day.
  state.selfTests = selfTests;
  state.negativeSelfTests = negativeSelfTests;
  state.selfTest = { checkedAt: now, ok: selfTestOk };
  state.results = results;
  state.productionIp = opts.productionIp ?? null;
  state.checkedAt = now;

  const listing = currentDnsblListing(state);
  if (listing) {
    logger.error({ productionIp: listing.productionIp, listedOn: listing.listedOn }, "outreach sending IP is listed on a DNSBL");
    if (opts.onListed) {
      // A failing or hanging handler must not break the check: the gauge and
      // the `OutreachIpListed` alert still see the listing, and the 60 s
      // auto-pause tick pauses from `currentDnsblListing()` on its own.
      const timeoutMs = opts.onListedTimeoutMs ?? OUTREACH_DNSBL_ON_LISTED_TIMEOUT_MS;
      const handled = Promise.resolve()
        .then(() => opts.onListed!(listing))
        .catch((err) => {
          logger.error({ err, productionIp: listing.productionIp }, "outreach DNSBL listing handler failed");
        });
      if (await settledWithin(handled, timeoutMs)) {
        logger.error(
          { productionIp: listing.productionIp, timeoutMs },
          "outreach DNSBL listing handler timed out — the auto-pause tick pauses the senders instead",
        );
      }
    }
  }
  return state;
}

// RK9-1289: the running cron's options, so the resume route can re-run the
// check on demand (`recheckOutreachDnsbl`). `null` while no cron runs.
let cronCheckOpts: RunDnsblCheckOpts | null = null;
let checkInFlight: Promise<OutreachDnsblState> | null = null;

/** One check at a time: the daily tick and a resume recheck share a run, so neither overwrites the other's newer result. */
function runSharedCheck(opts: RunDnsblCheckOpts): Promise<OutreachDnsblState> {
  if (!checkInFlight) {
    checkInFlight = runOutreachDnsblCheck(opts).finally(() => {
      checkInFlight = null;
    });
  }
  return checkInFlight;
}

/** True only when `dnsbl` proves every list of `previous` clean: trustworthy, and the same IP answered "not listed" without error. */
function isListingCleared(dnsbl: OutreachDnsblState, previous: OutreachDnsblListing): boolean {
  if (dnsbl.productionIp !== previous.productionIp) return false;
  return previous.listedOn.every(({ list }) => {
    if (!isDnsblListTrustworthy(dnsbl, list)) return false;
    const result = dnsbl.results.find((r) => r.list === list);
    return result !== undefined && !result.listed && result.error === null;
  });
}

/**
 * RK9-1289: re-runs the DNSBL check now with the cron's options and resolves
 * to the listing that still blocks a resume, or `null` when the recheck
 * proved every list of `previous` clean. Fails closed: a lookup that failed
 * or a list that became untrustworthy keeps `previous`. Returns `null`
 * without a promise when the check is not enabled. The resume route calls it
 * while a listing stands, so an operator can resume as soon as the IP is
 * delisted instead of waiting up to a day for the cron.
 */
export function recheckOutreachDnsbl(previous: OutreachDnsblListing): Promise<OutreachDnsblListing | null> | null {
  if (!cronCheckOpts) return null;
  return runSharedCheck(cronCheckOpts).then((dnsbl) => {
    const listing = currentDnsblListing(dnsbl);
    if (listing) return listing;
    return isListingCleared(dnsbl, previous) ? null : previous;
  });
}

/** Test seam: makes `recheckOutreachDnsbl` use these options (or none). */
export function setOutreachDnsblRecheckOpts(opts: RunDnsblCheckOpts | null): void {
  cronCheckOpts = opts;
}

export interface OutreachDnsblCronHandle {
  stop(): void;
  runNow(): Promise<OutreachDnsblState>;
}

/**
 * Runs once daily plus an initial run shortly after boot (so the gauges
 * aren't empty for up to a day after a fresh deploy). A fixed `setInterval`
 * is good enough here — unlike the digest's exact "08:00 EEST" requirement,
 * the AC only asks for "ajaa päivittäin".
 */
export function startOutreachDnsblCron(opts: {
  lists?: readonly string[];
  productionIp: string | undefined;
  onListed?: OutreachDnsblListedHandler;
  intervalMs?: number;
  initialDelayMs?: number;
}): OutreachDnsblCronHandle {
  const intervalMs = opts.intervalMs ?? 24 * 60 * 60 * 1000;
  const checkOpts: RunDnsblCheckOpts = { lists: opts.lists, productionIp: opts.productionIp, onListed: opts.onListed };
  cronCheckOpts = checkOpts;
  async function tick(): Promise<OutreachDnsblState> {
    return runSharedCheck(checkOpts);
  }
  const initial = setTimeout(() => {
    void tick().catch((err) => logger.error({ err }, "outreach DNSBL initial check failed"));
  }, opts.initialDelayMs ?? 60_000);
  if (typeof initial.unref === "function") initial.unref();
  const interval = setInterval(() => {
    void tick().catch((err) => logger.error({ err }, "outreach DNSBL check failed"));
  }, intervalMs);
  if (typeof interval.unref === "function") interval.unref();
  logger.info({ intervalMs }, "outreach DNSBL checker started");
  return {
    stop: () => {
      clearTimeout(initial);
      clearInterval(interval);
      if (cronCheckOpts === checkOpts) cronCheckOpts = null;
    },
    runNow: tick,
  };
}
