// RK9-1332: enrichment reads the whole front page (footer included) and the
// contact page, not only the main content of the front page. Fixtures are
// small anonymised excerpts of sites from the 18.12.2026 run (RK9-1329).
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const scrapes = new Map<string, string>();
const calls: string[][] = [];
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: (cmd: string, args: string[], _opts: unknown, cb: (e: Error | null, out?: unknown) => void) => {
      if (cmd !== "firecrawl") return (actual.execFile as any)(cmd, args, _opts, cb);
      calls.push(args);
      const body = scrapes.get(args[1]!);
      if (body === "429") cb(Object.assign(new Error("429 Too Many Requests"), { stdout: "x".repeat(50_000) }));
      else if (body === undefined) cb(new Error("404"));
      else cb(null, { stdout: body, stderr: "" });
      return undefined;
    },
  };
});

const { configureFirecrawlPacing, discoverRoleEmail, extractGenericEmail, findContactPageUrls, runFirecrawlRawHtml } = await import(
  "../services/outreach/enrich.ts"
);

const fixture = (name: string) => readFileSync(new URL(`./fixtures/outreach/${name}`, import.meta.url), "utf8");

describe("outreach enrichment reads the whole page (RK9-1332)", () => {
  beforeEach(() => {
    configureFirecrawlPacing({ minIntervalMs: 0, backoffMs: [0, 0], maxExtraPerBatch: 60, extraBudgetMsPerBatch: 240_000, extraBudgetMsPerProspect: 60_000 });
    scrapes.clear();
    calls.length = 0;
  });

  it("asks Firecrawl for the raw HTML without --only-main-content", async () => {
    scrapes.set("https://esimerkki.fi/", "<html></html>");
    await runFirecrawlRawHtml("https://esimerkki.fi/");
    expect(calls[0]).toEqual(["scrape", "https://esimerkki.fi/", "-f", "rawHtml"]);
  });

  it("finds the footer's role address when the main-content markdown has none", async () => {
    scrapes.set("https://esimerkki.fi/", fixture("footer-email-home.html"));
    expect((await discoverRoleEmail("https://esimerkki.fi/", "# Esimerkki Oy\n\nTeemme suunnittelua.")).email).toBe(
      "info@esimerkki.fi",
    );
    // the named person's address in the same footer is never returned
    expect(extractGenericEmail(fixture("footer-email-home.html"))).toBe("info@esimerkki.fi");
  });

  it("follows the same-site contact link and reads obfuscated role addresses there", async () => {
    scrapes.set("https://esimerkki.fi/", fixture("contact-page-link.html"));
    scrapes.set("https://esimerkki.fi/yhteystiedot", fixture("contact-page-obfuscated.html"));
    expect((await discoverRoleEmail("https://esimerkki.fi/", "")).email).toBe("huolto@esimerkki.fi");
    expect(calls.map((c) => c[1])).toEqual(["https://esimerkki.fi/", "https://esimerkki.fi/yhteystiedot"]);
  });

  it("contact links: same host only, no assets, at most two, fallback /yhteystiedot", () => {
    expect(findContactPageUrls(fixture("contact-page-link.html"), "https://www.esimerkki.fi/")).toEqual([
      "https://www.esimerkki.fi/yhteystiedot",
    ]);
    expect(findContactPageUrls("<p>ei linkkejä</p>", "https://esimerkki.fi/")).toEqual(["https://esimerkki.fi/yhteystiedot"]);
    const many = ["a", "b", "c"].map((x) => `<a href="/yhteys-${x}">x</a>`).join("");
    expect(findContactPageUrls(many, "https://esimerkki.fi/")).toHaveLength(2);
  });

  it("raw HTML: ignores an agency credit, keeps looking for the own-domain address, handles huge entities", async () => {
    scrapes.set("https://esimerkki.fi/", '<a href="/yhteys-1">y</a><a href="/yhteys-2">y</a>info@webagency.fi &#99999999999; &#xFFFFFFF;');
    scrapes.set("https://esimerkki.fi/yhteys-1", "myynti@toimittaja.fi");
    scrapes.set("https://esimerkki.fi/yhteys-2", "info@esimerkki.fi");
    expect((await discoverRoleEmail("https://esimerkki.fi/", "")).email).toBe("info@esimerkki.fi");
    // only an off-domain address in the HTML: not taken from the raw HTML
    scrapes.set("https://acme.fi/", "info@webagency.fi");
    scrapes.set("https://acme.fi/yhteystiedot", "");
    expect(await discoverRoleEmail("https://acme.fi/", "")).toEqual({ email: null, lookup: "none" });
  });

  it("a parent or platform domain is not the site's own domain; a subdomain is", async () => {
    scrapes.set("https://acme.wordpress.com/", "info@wordpress.com");
    scrapes.set("https://acme.wordpress.com/yhteystiedot", "");
    expect((await discoverRoleEmail("https://acme.wordpress.com/", "")).email).toBeNull();
    scrapes.set("https://acme.co.uk/", "info@co.uk");
    scrapes.set("https://acme.co.uk/yhteystiedot", "");
    expect((await discoverRoleEmail("https://acme.co.uk/", "")).email).toBeNull();
    scrapes.set("https://acme.fi/", "info@mail.acme.fi");
    expect((await discoverRoleEmail("https://acme.fi/", "")).email).toBe("info@mail.acme.fi");
    // a partner's address does not hide the page's own one (unified comparison)
    expect(extractGenericEmail("myynti@toimittaja.fi info@shop.acme.fi", "shop.acme.fi")).toBe("info@shop.acme.fi");
    expect(findContactPageUrls('<a href="/wp-json/contact-form-7/v1/">x</a><a href="/ota-yhteytta/">y</a>', "https://acme.fi/")).toEqual(["https://acme.fi/ota-yhteytta"]);
  });

  it("markdown keeps any role address as a last resort, but not a parent domain's", async () => {
    scrapes.set("https://facebook.com/acme", "<p>x</p>");
    scrapes.set("https://facebook.com/yhteystiedot", "");
    expect((await discoverRoleEmail("https://facebook.com/acme", "info@acme.fi")).email).toBe("info@acme.fi");
    scrapes.set("https://acme.wordpress.com/", "<p>x</p>");
    scrapes.set("https://acme.wordpress.com/yhteystiedot", "");
    expect((await discoverRoleEmail("https://acme.wordpress.com/", "info@wordpress.com")).email).toBeNull();
  });

  it("on a foreign domain the markdown fallback is no looser than master", async () => {
    scrapes.set("https://acme.fi/", "<p>x</p>");
    scrapes.set("https://acme.fi/yhteystiedot", "");
    const foreign = async (md: string) => (await discoverRoleEmail("https://acme.fi/", md)).email;
    expect(await foreign("Webtoimisto info (at) webtoimisto.fi")).toBeNull();
    expect(await foreign("info[at]toimisto.fi")).toBeNull();
    expect(await foreign("posti@varausjarjestelma.fi")).toBeNull();
    expect(await foreign("korjaamo@autoliike-partner.fi")).toBeNull();
    expect(await foreign("huolto@kiinteistohuolto-x.fi")).toBeNull();
    // what master accepted still comes back
    expect(await foreign("Varaukset: myynti@kumppani.fi")).toBe("myynti@kumppani.fi");
    // the extended list and the decoding still serve the site's own domain
    expect(await foreign("huolto@acme.fi")).toBe("huolto@acme.fi");
    expect(await foreign("info (at) acme.fi")).toBe("info@acme.fi");
  });

  it("an own-domain address in the markdown skips every extra fetch", async () => {
    const r = await discoverRoleEmail("https://esimerkki.fi/", "Ota yhteyttä: info@esimerkki.fi");
    expect(r).toEqual({ email: "info@esimerkki.fi", lookup: "found" });
    expect(calls).toHaveLength(0);
  });

  it("pathological input returns fast", () => {
    const t0 = Date.now();
    extractGenericEmail(" ".repeat(100_000) + "a".repeat(100_000) + "(at)" + "a".repeat(100_000) + "info@acme.fi");
    extractGenericEmail("x".repeat(5_000_000), "acme.fi");
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  it("a 429 is retried after the backoff, then reported as an incomplete lookup, not as 'none'", async () => {
    scrapes.set("https://esimerkki.fi/", "429");
    const r = await discoverRoleEmail("https://esimerkki.fi/", "");
    expect(r).toEqual({ email: null, lookup: "rate_limited" });
    expect(calls.filter((c) => c[1] === "https://esimerkki.fi/")).toHaveLength(3); // first try + 2 retries
  });

  it("a rate-limited guessed contact page is an incomplete lookup, a plain 404 on it is not", async () => {
    scrapes.set("https://esimerkki.fi/", "<p>ei osoitetta</p>");
    scrapes.set("https://esimerkki.fi/yhteystiedot", "429");
    expect((await discoverRoleEmail("https://esimerkki.fi/", "")).lookup).toBe("rate_limited");
    scrapes.delete("https://esimerkki.fi/yhteystiedot");
    expect((await discoverRoleEmail("https://esimerkki.fi/", "")).lookup).toBe("none");
  });

  it("a URL containing 429 in its path is not a rate limit; a hash link is a contact link", async () => {
    scrapes.set("https://esimerkki.fi/", '<a href="/yhteys-429/#form">y</a>');
    const r = await discoverRoleEmail("https://esimerkki.fi/", "");
    expect(r.lookup).toBe("fetch_failed"); // the linked page 404s: a real failure, but not retried
    expect(calls.filter((c) => c[1] === "https://esimerkki.fi/yhteys-429")).toHaveLength(1);
  });

  it("past the deadline a 429 is not retried", async () => {
    configureFirecrawlPacing({ backoffMs: [60_000, 60_000] });
    scrapes.set("https://esimerkki.fi/", "429");
    const t0 = Date.now();
    const r = await discoverRoleEmail("https://esimerkki.fi/", "", { fetchesLeft: 5, deadline: Date.now() + 1_000 });
    expect(r.lookup).toBe("rate_limited");
    expect(Date.now() - t0).toBeLessThan(1_500);
  });

  it("RK9-1333: a 429 that eats the remaining budget is reported as rate_limited, not skipped_budget", async () => {
    scrapes.set("https://esimerkki.fi/", '<a href="/yhteys">y</a><a href="/contact">c</a>');
    scrapes.set("https://esimerkki.fi/yhteys", "429");
    scrapes.set("https://esimerkki.fi/contact", "<p>ei osoitetta</p>");
    const budget = { fetchesLeft: 2, deadline: Date.now() + 60_000 }; // home + first contact page, then the cap
    expect((await discoverRoleEmail("https://esimerkki.fi/", "", budget)).lookup).toBe("rate_limited");
  });

  it("the batch cap skips extra pages and says so", async () => {
    scrapes.set("https://esimerkki.fi/", "info@esimerkki.fi");
    const budget = { fetchesLeft: 0, deadline: Date.now() + 60_000 };
    expect(await discoverRoleEmail("https://esimerkki.fi/", "", budget)).toEqual({ email: null, lookup: "skipped_budget" });
    expect(calls).toHaveLength(0);
    const two = { fetchesLeft: 1, deadline: Date.now() - 1 };
    expect((await discoverRoleEmail("https://esimerkki.fi/", "", two)).lookup).toBe("skipped_budget");
  });

  it("extra fetches are spaced by the pacing interval", async () => {
    configureFirecrawlPacing({ minIntervalMs: 120 });
    scrapes.set("https://a.fi/", "<html></html>");
    const t0 = Date.now();
    await runFirecrawlRawHtml("https://a.fi/");
    await runFirecrawlRawHtml("https://a.fi/");
    await runFirecrawlRawHtml("https://a.fi/");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(220);
  });

  it("prefers the site's own domain over a partner's role address", () => {
    const text = "myynti@toimittaja.fi ja info@esimerkki.fi";
    expect(extractGenericEmail(text)).toBe("myynti@toimittaja.fi");
    expect(extractGenericEmail(text, "esimerkki.fi")).toBe("info@esimerkki.fi");
    expect(extractGenericEmail("vain myynti@toimittaja.fi", "esimerkki.fi")).toBe("myynti@toimittaja.fi");
  });

  it("accepts huolto@, posti@ and korjaamo@, rejects image file names that look like addresses", () => {
    expect(extractGenericEmail("huolto@acme.fi")).toBe("huolto@acme.fi");
    expect(extractGenericEmail("posti@acme.fi")).toBe("posti@acme.fi");
    expect(extractGenericEmail("korjaamo@acme.fi")).toBe("korjaamo@acme.fi");
    expect(extractGenericEmail("logo@2x.png info@2x.png")).toBeNull();
  });

  it("decodes mailto percent-encoding and (at)/[ät] obfuscation, never named addresses", () => {
    expect(extractGenericEmail("mailto:info%40acme.fi")).toBe("info@acme.fi");
    expect(extractGenericEmail("myynti [ät] acme.fi")).toBe("myynti@acme.fi");
    expect(extractGenericEmail("matti.meikalainen (at) acme.fi")).toBeNull();
  });
});
