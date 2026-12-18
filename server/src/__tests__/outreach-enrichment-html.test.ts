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
      if (body === undefined) cb(new Error("404"));
      else cb(null, { stdout: body, stderr: "" });
      return undefined;
    },
  };
});

const { discoverRoleEmail, extractGenericEmail, findContactPageUrls, runFirecrawlRawHtml } = await import(
  "../services/outreach/enrich.ts"
);

const fixture = (name: string) => readFileSync(new URL(`./fixtures/outreach/${name}`, import.meta.url), "utf8");

describe("outreach enrichment reads the whole page (RK9-1332)", () => {
  beforeEach(() => {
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
    expect(await discoverRoleEmail("https://esimerkki.fi/", "# Esimerkki Oy\n\nTeemme suunnittelua.")).toBe(
      "info@esimerkki.fi",
    );
    // the named person's address in the same footer is never returned
    expect(extractGenericEmail(fixture("footer-email-home.html"))).toBe("info@esimerkki.fi");
  });

  it("follows the same-site contact link and reads obfuscated role addresses there", async () => {
    scrapes.set("https://esimerkki.fi/", fixture("contact-page-link.html"));
    scrapes.set("https://esimerkki.fi/yhteystiedot", fixture("contact-page-obfuscated.html"));
    expect(await discoverRoleEmail("https://esimerkki.fi/", "")).toBe("huolto@esimerkki.fi");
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
    expect(await discoverRoleEmail("https://esimerkki.fi/", "")).toBe("info@esimerkki.fi");
    // only an off-domain address in the HTML: not taken from the raw HTML
    scrapes.set("https://acme.fi/", "info@webagency.fi");
    scrapes.set("https://acme.fi/yhteystiedot", "");
    expect(await discoverRoleEmail("https://acme.fi/", "")).toBeNull();
  });

  it("a subdomain site matches its parent domain's address; wp-json routes are no contact page", async () => {
    scrapes.set("https://verkkokauppa.acme.fi/", "info@acme.fi");
    expect(await discoverRoleEmail("https://verkkokauppa.acme.fi/", "")).toBe("info@acme.fi");
    expect(findContactPageUrls('<a href="/wp-json/contact-form-7/v1/">x</a><a href="/ota-yhteytta/">y</a>', "https://acme.fi/")).toEqual(["https://acme.fi/ota-yhteytta"]);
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
