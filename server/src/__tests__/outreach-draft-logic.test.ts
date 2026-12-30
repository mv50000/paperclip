import { describe, expect, it } from "vitest";
import {
  buildDraftUserMessage,
  demoUrlForSegment,
  demoFacts,
  ownDemoUrl,
  estimateCostUsd,
  isEndOfLifePhp,
  isKantaHameRegion,
  loadTemplate,
  parseDraftResponse,
  parseProviders,
  RK9_NO_LINK_LINE,
  RK9_NO_PRICE_LINE,
  rk9MessageType,
} from "../services/outreach/draft.js";

describe("outreach AI drafting — pure logic (RK9-196)", () => {
  it("includes the observation when one is known", () => {
    const msg = buildDraftUserMessage({ orgName: "Acme Oy", observation: "Sivulla mainostetaan iltavastaanottoa." });
    expect(msg).toContain("Acme Oy");
    expect(msg).toContain("Sivulla mainostetaan iltavastaanottoa.");
    expect(msg).toContain("SUBJECT:");
  });

  it("tells the model not to invent an observation when none is known", () => {
    const msg = buildDraftUserMessage({ orgName: "Acme Oy", observation: null });
    expect(msg).toMatch(/älä keksi/i);
  });

  // RK9-223: the template branch is decided by the PRH scan's providers field
  it("asks for the SWITCH message and names the detected booking system", () => {
    const msg = buildDraftUserMessage({ orgName: "Acme Oy", observation: null, providers: ["timma"] });
    expect(msg).toContain("Nykyinen ajanvarausjärjestelmä (tunnistettu sivulta): Timma");
    expect(msg).toContain("VAIHTOVIESTI");
    expect(msg).not.toContain("ALOITUSVIESTI");
  });

  it("asks for the START message when no booking system was detected", () => {
    const msg = buildDraftUserMessage({ orgName: "Acme Oy", observation: null, providers: [] });
    expect(msg).toContain("ALOITUSVIESTI");
    expect(msg).not.toContain("VAIHTOVIESTI");
    // legacy callers without the field behave the same
    expect(buildDraftUserMessage({ orgName: "Acme Oy", observation: null })).toContain("ALOITUSVIESTI");
  });

  it("joins multiple providers with readable labels", () => {
    const msg = buildDraftUserMessage({ orgName: "Acme Oy", observation: null, providers: ["nettiaika", "ajas"] });
    expect(msg).toContain("Nettiaika / Ajas");
  });

  it("names exactly one allowed link — the segment demo or the marketing site", () => {
    expect(buildDraftUserMessage({ orgName: "A", observation: null, demoUrl: "https://jooga-demo.saatavilla.fi" })).toContain(
      "Ainoa sallittu linkki viestissä: https://jooga-demo.saatavilla.fi",
    );
    expect(buildDraftUserMessage({ orgName: "A", observation: null })).toContain("Ainoa sallittu linkki viestissä: https://saatavilla.fi");
  });

  it("parses the pipe-joined providers string the PRH scan stores", () => {
    expect(parseProviders("nettiaika|ajas")).toEqual(["nettiaika", "ajas"]);
    expect(parseProviders(" Timma ")).toEqual(["timma"]);
    expect(parseProviders("")).toEqual([]);
    expect(parseProviders(undefined)).toEqual([]);
    expect(parseProviders(["Slotti"])).toEqual(["slotti"]);
  });

  it("maps segments to live demo tenants and falls back to the marketing site", () => {
    expect(demoUrlForSegment("hieroja")).toBe("https://hieroja-demo.saatavilla.fi");
    expect(demoUrlForSegment("kosmetologi")).toBe("https://hieroja-demo.saatavilla.fi");
    expect(demoUrlForSegment("jooga")).toBe("https://jooga-demo.saatavilla.fi");
    expect(demoUrlForSegment("pt")).toBe("https://pt-demo.saatavilla.fi");
    expect(demoUrlForSegment("kampaamo")).toBe("https://saatavilla.fi");
    expect(demoUrlForSegment(null)).toBe("https://saatavilla.fi");
  });

  // SAA-2273: a demo page built for the recipient replaces the segment demo
  it("accepts only an https saatavilla.fi subdomain as the recipient's own demo", () => {
    const url = "https://acme-studio.saatavilla.fi/?utm_source=outreach&utm_medium=email&utm_campaign=kampaamo-2026-12";
    expect(ownDemoUrl(url)).toBe(url);
    for (const bad of [
      undefined,
      null,
      42,
      "",
      "acme-studio.saatavilla.fi",
      "http://acme-studio.saatavilla.fi/",
      "https://saatavilla.fi/",
      "https://www.saatavilla.fi/",
      "https://acme.saatavilla.fi.example.com/",
      "https://evilsaatavilla.fi/",
      "https://a@acme.saatavilla.fi/",
      "https://acme.saatavilla.fi:8443/",
      "https://hieroja-demo.saatavilla.fi/",
      "https://app.saatavilla.fi/",
    ]) {
      expect(ownDemoUrl(bad)).toBeNull();
    }
  });

  it("says that the link is the recipient's own demo only when it is", () => {
    const own = "https://acme-studio.saatavilla.fi/?utm_source=outreach";
    expect(demoFacts({ seg: "pt", demoUrl: own })).toEqual({ demoUrl: own, ownDemo: true });
    expect(demoFacts({ seg: "pt", demoUrl: "https://example.com/" })).toEqual({
      demoUrl: "https://pt-demo.saatavilla.fi",
      ownDemo: false,
    });
    expect(demoFacts(null)).toEqual({ demoUrl: "https://saatavilla.fi", ownDemo: false });

    const msg = buildDraftUserMessage({ orgName: "A", observation: null, ...demoFacts({ demoUrl: own }) });
    expect(msg).toContain(`Ainoa sallittu linkki viestissä: ${own}\n`);
    expect(msg).toContain("OMA DEMO");
    expect(buildDraftUserMessage({ orgName: "A", observation: null, ...demoFacts({ seg: "pt" }) })).not.toContain("OMA DEMO");
  });

  it("saatavilla (SAA-2273): template v3 asks for a short message with one question and no founder offer", () => {
    const template = loadTemplate("saatavilla");
    const prompt = template.slice(template.indexOf("# Rooli"));
    expect(prompt).toContain("## OMA DEMO");
    expect(prompt).toContain("40–75 sanaa");
    expect(prompt).toContain("täsmälleen yksi kysymys");
    expect(prompt).toContain("vastaa tähän 'ei kiitos'");
    expect(prompt).toContain("RK9 AI Oy (Saatavilla) · Y-tunnus 3612536-6 · Forssa");
    // The model reads the whole file, the leading comment included.
    expect(template).not.toMatch(/perustaja|12 kuukau|maksutta/i);
  });

  // RK9-349: the rk9 template sells a website — no booking-system lines, A/B by website
  it("rk9: asks for type B and names the website when one was found", () => {
    const msg = buildDraftUserMessage({
      company: "rk9",
      orgName: "Acme Oy",
      observation: "Sivulla on vain puhelinnumero.",
      providers: ["timma"],
      demoUrl: "https://jooga-demo.saatavilla.fi",
      websiteUrl: "https://www.acme.fi/",
    });
    expect(msg).toContain("Yrityksen nimi: Acme Oy");
    expect(msg).toContain("Verkkosivu löytyi: https://www.acme.fi/. → Kirjoita viestityyppi B (SIVU ON).");
    expect(msg).toContain("Sivulla on vain puhelinnumero.");
    expect(msg).toContain(RK9_NO_LINK_LINE);
    expect(msg).not.toMatch(/Ainoa sallittu linkki|rk9\.fi\/selitys/);
    expect(msg).not.toMatch(/ajanvaraus|VAIHTOVIESTI|ALOITUSVIESTI|Timma|saatavilla/i);
    expect(msg).toContain("SUBJECT:");
  });

  it("rk9: asks for type A when no website was found", () => {
    const msg = buildDraftUserMessage({ company: "rk9", orgName: "Acme Oy", observation: null, websiteUrl: null });
    expect(msg).toContain("Verkkosivua ei löytynyt. → Kirjoita viestityyppi A (EI SIVUA).");
    expect(msg).not.toContain("viestityyppi B");
    expect(msg).toMatch(/älä keksi/i);
    expect(msg).toContain(RK9_NO_LINK_LINE);
    expect(msg).not.toMatch(/Ainoa sallittu linkki|rk9\.fi\/selitys/);
    expect(msg).not.toMatch(/ajanvaraus|saatavilla/i);
    // websiteUrl omitted behaves as "not found"
    expect(buildDraftUserMessage({ company: "rk9", orgName: "Acme Oy", observation: null })).toContain(
      "viestityyppi A (EI SIVUA)",
    );
  });

  it("rk9: asks for type C when the site reports an end-of-life PHP branch", () => {
    const msg = buildDraftUserMessage({
      company: "rk9",
      orgName: "Acme Oy",
      observation: null,
      websiteUrl: "https://www.acme.fi/",
      phpVersion: "7.4.33",
    });
    expect(msg).toContain(
      "Verkkosivu löytyi: https://www.acme.fi/. Sivuston palvelin kertoo käyttävänsä PHP-versiota 7.4.33, jonka tietoturvatuki on päättynyt. → Kirjoita viestityyppi C (VANHA PHP).",
    );
    expect(msg).not.toContain("viestityyppi B");
    expect(msg).toContain(RK9_NO_LINK_LINE);
  });

  it("rk9: a supported or unknown PHP version stays type B, and no website stays type A", () => {
    for (const phpVersion of ["8.2.35", "8.5.12", null, undefined, "unknown"]) {
      const msg = buildDraftUserMessage({ company: "rk9", orgName: "A", observation: null, websiteUrl: "https://a.fi", phpVersion });
      expect(msg).toContain("viestityyppi B (SIVU ON)");
      expect(msg).not.toContain("PHP");
    }
    expect(
      buildDraftUserMessage({ company: "rk9", orgName: "A", observation: null, websiteUrl: null, phpVersion: "5.6.40" }),
    ).toContain("viestityyppi A (EI SIVUA)");
  });

  // RK9-1016: the recipient's region reaches the rk9 prompt; only Kanta-Häme may be called local
  it("rk9: a Kanta-Häme and a Varsinais-Suomi recipient get different location lines", () => {
    const base = { company: "rk9" as const, orgName: "Acme Oy", observation: null, websiteUrl: "https://a.fi" };
    const home = buildDraftUserMessage({ ...base, municipality: "Forssa", region: "Kanta-Häme" });
    const neighbour = buildDraftUserMessage({ ...base, municipality: "Somero", region: "Varsinais-Suomi" });

    expect(home).toContain(
      "Vastaanottajan sijainti: kotikunta Forssa, maakunta Kanta-Häme. → Vastaanottaja on Kanta-Hämeestä: paikallisuuden saa mainita yhdellä sanalla.",
    );
    expect(home).not.toContain("EI ole Kanta-Hämeestä");

    expect(neighbour).toContain("Vastaanottajan sijainti: kotikunta Somero, maakunta Varsinais-Suomi.");
    expect(neighbour).toContain("Vastaanottaja EI ole Kanta-Hämeestä.");
    expect(neighbour).toContain("Älä väitä vastaanottajaa kantahämäläiseksi tai paikalliseksi");
    expect(neighbour).toContain('"Forssasta, naapuriseudulta"');
    expect(neighbour).not.toContain("Vastaanottaja on Kanta-Hämeestä");

    // Everything else in the user turn stays the same.
    const strip = (m: string) => m.split("\n").filter((l) => !l.startsWith("Vastaanottaja")).join("\n");
    expect(strip(home)).toBe(strip(neighbour));
  });

  it("rk9: a neighbour municipality may hear 'naapuriseudulta', a distant or unknown one gets no locality", () => {
    const base = { company: "rk9" as const, orgName: "A", observation: null, websiteUrl: null };
    const pirkanmaa = buildDraftUserMessage({ ...base, municipality: "Akaa", region: "Pirkanmaa" });
    expect(pirkanmaa).toContain("Vastaanottaja EI ole Kanta-Hämeestä.");
    expect(pirkanmaa).toContain("naapuriseudulta");

    // A bordering region is not enough: Forssa is no neighbour of Tampere or Turku.
    for (const [municipality, region] of [["Tampere", "Pirkanmaa"], ["Turku", "Varsinais-Suomi"], [null, "Pirkanmaa"]]) {
      const wide = buildDraftUserMessage({ ...base, municipality, region });
      expect(wide).toContain("Vastaanottaja EI ole Kanta-Hämeestä.");
      expect(wide).toContain("Älä mainitse paikallisuutta.");
      expect(wide).not.toContain("naapuriseudulta");
    }
    expect(buildDraftUserMessage({ ...base, municipality: "Koski Tl", region: "Varsinais-Suomi" })).toContain("naapuriseudulta");

    const far = buildDraftUserMessage({ ...base, municipality: "Rovaniemi", region: "Lappi" });
    expect(far).toContain("kotikunta Rovaniemi, maakunta Lappi");
    expect(far).toContain("Vastaanottaja EI ole Kanta-Hämeestä.");
    expect(far).toContain("Älä mainitse paikallisuutta.");
    expect(far).not.toContain("naapuriseudulta");

    for (const region of [null, undefined, "", "  "]) {
      const unknown = buildDraftUserMessage({ ...base, municipality: null, region });
      expect(unknown).toContain("Vastaanottajan maakuntaa ei tiedetä. →");
      expect(unknown).toContain("Älä mainitse paikallisuutta.");
      expect(unknown).not.toContain("Vastaanottaja on Kanta-Hämeestä");
    }
    expect(buildDraftUserMessage({ ...base, municipality: "Urjala" })).toContain(
      "Vastaanottajan maakuntaa ei tiedetä (kotikunta Urjala).",
    );
  });

  it("rk9: a Kanta-Häme recipient without a municipality is still local", () => {
    const msg = buildDraftUserMessage({ company: "rk9", orgName: "A", observation: null, municipality: null, region: "Kanta-Häme" });
    expect(msg).toContain("Vastaanottajan sijainti: maakunta Kanta-Häme. → Vastaanottaja on Kanta-Hämeestä");
  });

  it("isKantaHameRegion: matches Kanta-Häme spellings only", () => {
    for (const r of ["Kanta-Häme", "KANTA-HÄME", " kanta-häme ", "Kanta-Hame", "Kanta-Ha\u0308me"]) expect(isKantaHameRegion(r)).toBe(true);
    for (const r of ["Varsinais-Suomi", "Pirkanmaa", "Päijät-Häme", "Häme", null, undefined, ""]) expect(isKantaHameRegion(r)).toBe(false);
  });

  it("rk9 template allows locality only for a Kanta-Häme recipient and carries no price (v3)", () => {
    const template = loadTemplate("rk9");
    expect(template).toContain("vain, jos\n  käyttäjäviesti sanoo vastaanottajan olevan Kanta-Hämeestä");
    expect(template).toContain("älä väitä häntä\n  kantahämäläiseksi");
    expect(template).toContain("Älä viittaa skannaukseen");
    // RK9-1181: the template body (after the maintainer comment) names no price
    const body = template.slice(template.indexOf("-->"));
    expect(body).not.toMatch(/€|\d\s*euro/);
    expect(body).toContain("Lähetänkö lyhyen listan siitä, mitä\n   muuttaisin sivussanne? Ei maksa mitään.");
    expect(body).toContain("Teen pienyritysten sivuja ja korjaan tällaisia.");
    expect(body).not.toContain("kolme konkreettista parannusehdotusta");
    expect(body).not.toContain("kun kiire on työmaalla");
  });

  // RK9-1181: type B is grounded on site audit findings, the snippet is context only
  it("rk9 type B lists only the sales findings, as fixed sentences, and the snippet as context", () => {
    const msg = buildDraftUserMessage({
      company: "rk9",
      orgName: "Acme Oy",
      observation: "Rakennuspalvelu Acme, Forssa. Remontit ja saneeraukset.",
      websiteUrl: "https://www.acme.fi/",
      auditFindings: [
        { id: "trust_stale_copyright", evidence: "Sivun alareunassa lukee © 2019, eli sivu näyttää päivittämättömältä (nyt on 2026)." },
        { id: "speed_slow_mobile", evidence: "Puhelimella suorituskykypiste on 23/100; LCP 95 s." },
        { id: "a11y_low_contrast", evidence: "12 tekstiä, joiden kontrasti on heikko." },
        { id: "trust_no_https_redirect", evidence: "Osoite http://acme.fi/ ei ohjaudu https-osoitteeseen (jää osoitteeseen http://acme.fi/)." },
      ],
    });
    expect(msg).toContain("Verkkosivu löytyi: https://www.acme.fi/. → Kirjoita viestityyppi B (SIVU ON).");
    expect(msg).toContain("Sivuauditin todennetut löydökset");
    expect(msg).toContain("© 2019");
    expect(msg).toContain("eikä se ohjaudu https-osoitteeseen");
    expect(msg).not.toContain("http://acme.fi");
    expect(msg).not.toMatch(/suorituskyky|LCP|kontrasti/);
    expect(msg).toContain("VAIN toimialan ymmärtämiseen");
    expect(msg).toContain("Remontit ja saneeraukset.");
    expect(msg).toContain(RK9_NO_PRICE_LINE);
    expect(msg).toContain(RK9_NO_LINK_LINE);
  });

  it("rk9 type B asks for exactly the findings it has: one, both, or 2–3 of many", () => {
    const base = { company: "rk9" as const, orgName: "A", observation: null, websiteUrl: "https://a.fi" };
    const one = buildDraftUserMessage({ ...base, auditFindings: [{ id: "trust_stale_copyright", evidence: "© 2019" }] });
    expect(one).toContain("Kerro havainnoksi tämä yksi löydös");
    expect(one).toContain("Älä keksi toista löydöstä.");
    expect(one).not.toContain("2–3");
    const two = buildDraftUserMessage({
      ...base,
      auditFindings: [
        { id: "contact_no_tel_link", evidence: "numero tekstinä" },
        { id: "find_title_short", evidence: "otsikko lyhyt" },
      ],
    });
    expect(two).toContain("Kerro havainnoksi molemmat löydökset");
    const three = buildDraftUserMessage({
      ...base,
      auditFindings: [
        { id: "contact_no_tel_link", evidence: "a" },
        { id: "find_title_short", evidence: "b" },
        { id: "contact_no_form_cta", evidence: "c" },
      ],
    });
    expect(three).toContain("Valitse havainnoksi 2–3 näistä");
  });

  it("rk9 type B without findings tells the model to make no observation about the site", () => {
    for (const auditFindings of [undefined, [], [{ id: "speed_slow_mobile", evidence: "hidas" }]]) {
      const msg = buildDraftUserMessage({ company: "rk9", orgName: "A", observation: null, websiteUrl: "https://a.fi", auditFindings });
      expect(msg).toContain("Älä kirjoita sivusta mitään havaintoa tai väitettä.");
      expect(msg).not.toContain("Sivuauditin todennetut löydökset");
      expect(msg).not.toContain("hidas");
    }
  });

  it("rk9 types A and C get no audit block, and every rk9 type forbids a price", () => {
    const findings = [{ id: "contact_no_phone", evidence: "Puhelinnumeroa ei löytynyt." }];
    const a = buildDraftUserMessage({ company: "rk9", orgName: "A", observation: "UNIQSNIPPET", websiteUrl: null, auditFindings: findings });
    const c = buildDraftUserMessage({ company: "rk9", orgName: "A", observation: "UNIQSNIPPET", websiteUrl: "https://a.fi", phpVersion: "7.4.33", auditFindings: findings });
    for (const msg of [a, c]) {
      expect(msg).not.toContain("Sivuauditin");
      expect(msg).not.toContain("Puhelinnumeroa ei löytynyt.");
      expect(msg).toContain(RK9_NO_PRICE_LINE);
    }
    expect(a).not.toContain("UNIQSNIPPET");
    expect(c).toContain("viestityyppi C");
  });

  it("rk9MessageType: A without a site, C for end-of-life PHP, else B", () => {
    expect(rk9MessageType(null, null)).toBe("A");
    expect(rk9MessageType(null, "7.4")).toBe("A");
    expect(rk9MessageType("https://a.fi", "7.4.33")).toBe("C");
    expect(rk9MessageType("https://a.fi", "8.3.1")).toBe("B");
    expect(rk9MessageType("https://a.fi", null)).toBe("B");
  });

  it("isEndOfLifePhp: branches below 8.2 are end-of-life", () => {
    for (const v of ["5.2.13", "5.6.40", "7.3.33", "7.4.33", "8.0.30", "8.1.34", "PHP/8.1.34"]) expect(isEndOfLifePhp(v)).toBe(true);
    for (const v of ["8.2.35", "8.3.36", "8.4.27", "8.5.12", "9.0.0"]) expect(isEndOfLifePhp(v)).toBe(false);
    for (const v of [null, undefined, "", "PHP"]) expect(isEndOfLifePhp(v)).toBe(false);
  });

  it("ololla (OLL-2048): forbids links and prices and carries no Saatavilla lines", () => {
    const msg = buildDraftUserMessage({
      company: "ololla",
      orgName: "Korvenkehto Lomamökit Oy",
      observation: "Hirsimökkejä Pieni-Myhin rannalla.",
      providers: ["timma"],
      demoUrl: "https://saatavilla.fi",
    });
    expect(msg).toContain("Yrityksen nimi: Korvenkehto Lomamökit Oy");
    expect(msg).toContain("Hirsimökkejä Pieni-Myhin rannalla.");
    expect(msg).toContain(RK9_NO_LINK_LINE);
    expect(msg).toContain(RK9_NO_PRICE_LINE);
    for (const text of ["saatavilla", "Timma", "ajanvaraus", "VAIHTOVIESTI", "ALOITUSVIESTI"]) expect(msg).not.toContain(text);
    expect(buildDraftUserMessage({ company: "ololla", orgName: "Acme Oy", observation: null })).toContain("jätä havaintovirke pois");
  });

  it("ololla (OLL-2048): the template promises neither price sync nor a price", () => {
    const template = loadTemplate("ololla");
    const prompt = template.slice(template.indexOf("# Rooli"));
    expect(prompt).toContain("RK9 AI Oy (Ololla) · Y-tunnus 3612536-6 · Forssa");
    expect(prompt).toContain('vastaa "ei kiitos"');
    expect(prompt).not.toMatch(/hinnat pysyvät|\d\s*(?:€|%)|https?:/);
  });

  it("saatavilla user message is unchanged by the rk9 branch", () => {
    const facts = { orgName: "Acme Oy", observation: "x", providers: ["timma"], demoUrl: "https://pt-demo.saatavilla.fi" };
    const expected = [
      "Yrityksen nimi: Acme Oy",
      "Nykyinen ajanvarausjärjestelmä (tunnistettu sivulta): Timma. → Kirjoita VAIHTOVIESTI (template, kohta B).",
      'Ote heidän verkkosivultaan (käytä siitä VAIN tarkistettavaa faktaa, älä kerro sivua uudelleen): "x"',
      "Ainoa sallittu linkki viestissä: https://pt-demo.saatavilla.fi",
      "",
      "Vastaa TÄSMÄLLEEN tässä muodossa, ei muuta tekstiä ennen tai jälkeen:",
      "SUBJECT: <otsikko>",
      "BODY:",
      "<viestin runko>",
    ].join("\n");
    expect(buildDraftUserMessage(facts)).toBe(expected);
    expect(buildDraftUserMessage({ ...facts, company: "saatavilla" })).toBe(expected);
    expect(buildDraftUserMessage({ ...facts, company: "saatavilla", websiteUrl: "https://acme.fi" })).toBe(expected);
  });

  it("parses the SUBJECT/BODY format", () => {
    const raw = "SUBJECT: Nopea kysymys\nBODY:\nHei Acme,\n\nHuomasimme sivunne.\n\nTerveisin";
    expect(parseDraftResponse(raw)).toEqual({
      subject: "Nopea kysymys",
      bodyText: "Hei Acme,\n\nHuomasimme sivunne.\n\nTerveisin",
    });
  });

  it("returns null for a response that doesn't follow the format", () => {
    expect(parseDraftResponse("Hei, tässä on viestisi ilman muotoa.")).toBeNull();
    expect(parseDraftResponse("SUBJECT: \nBODY:\n")).toBeNull();
  });

  it("estimates cost from Opus 5.5 per-token pricing", () => {
    // $4/1M input, $20/1M output (cached 2026-09-26).
    expect(estimateCostUsd({ input_tokens: 1_000_000, output_tokens: 0 })).toBeCloseTo(4, 6);
    expect(estimateCostUsd({ input_tokens: 0, output_tokens: 1_000_000 })).toBeCloseTo(20, 6);
    expect(estimateCostUsd({ input_tokens: 500_000, output_tokens: 100_000 })).toBeCloseTo(2 + 2, 6);
  });
});
