import { describe, expect, it } from "vitest";
import {
  allowedLinkHostSuffix,
  containsBareDomain,
  containsEuroAmount,
  containsPlaceholderText,
  countWords,
  emailDomain,
  findLinks,
  hasDisallowedLink,
  isPrivateEmailDomain,
  runQualityGate,
} from "../services/outreach/quality-gate.js";

describe("outreach quality gate (RK9-196)", () => {
  it("rejects a message with no known e-mail address", () => {
    expect(runQualityGate({ email: null, bodyText: "Moikka, tervehdys.", suppressed: false })).toEqual({
      ok: false,
      reason: "missing_email",
    });
  });

  it("detects bracket and template-literal placeholder text, including common leftover-template variants", () => {
    expect(containsPlaceholderText("Hei [yritys], ...")).toBe(true);
    expect(containsPlaceholderText("Hei {{orgName}}, ...")).toBe(true);
    expect(containsPlaceholderText("Hei [COMPANY_NAME], ...")).toBe(true);
    expect(containsPlaceholderText("Hei [client-name], ...")).toBe(true);
    expect(containsPlaceholderText("Hei {company}, ...")).toBe(true);
    expect(containsPlaceholderText("Ref [123], ...")).toBe(true);
    expect(containsPlaceholderText("Hei Acme Oy, ...")).toBe(false);
  });

  // RK9-223: at most one link, and only to saatavilla.fi or a subdomain
  it("allows exactly one saatavilla.fi link (demo tenant) and nothing else", () => {
    expect(hasDisallowedLink("Katso 2 minuutissa: https://hieroja-demo.saatavilla.fi — kiitos.")).toBe(false);
    expect(hasDisallowedLink("Lisää: https://saatavilla.fi.")).toBe(false);
    expect(hasDisallowedLink("Ei linkkejä tässä.")).toBe(false);
    expect(hasDisallowedLink("Katso https://timma.fi/hinnat")).toBe(true);
    expect(hasDisallowedLink("Katso www.esimerkki.fi/demo")).toBe(true);
    expect(hasDisallowedLink("https://evil.example/saatavilla.fi")).toBe(true);
    expect(hasDisallowedLink("https://notsaatavilla.fi")).toBe(true);
    // two links, even if both allowed
    expect(hasDisallowedLink("https://saatavilla.fi ja https://pt-demo.saatavilla.fi")).toBe(true);
    expect(findLinks("Demo: https://pt-demo.saatavilla.fi, kiitos")).toEqual(["https://pt-demo.saatavilla.fi"]);
  });

  it("rejects a draft with a disallowed link, after the placeholder check and before the domain check", () => {
    expect(
      runQualityGate({ email: "info@acme.fi", bodyText: "Katso https://timma.fi/hinnat", suppressed: false }),
    ).toEqual({ ok: false, reason: "disallowed_link" });
    expect(
      runQualityGate({ email: "info@gmail.com", bodyText: "[yritys] https://timma.fi", suppressed: false }),
    ).toEqual({ ok: false, reason: "placeholder_text" });
    expect(
      runQualityGate({ email: "info@gmail.com", bodyText: "Katso https://timma.fi", suppressed: false }),
    ).toEqual({ ok: false, reason: "disallowed_link" });
    expect(
      runQualityGate({ email: "info@acme.fi", bodyText: "Katso https://jooga-demo.saatavilla.fi", suppressed: false }),
    ).toEqual({ ok: true });
  });

  // RK9-349: the allowed link host is per template
  it("picks the allowed link host per template, defaulting to saatavilla.fi", () => {
    // RK9-1181: an rk9 first touch carries no link at all
    expect(allowedLinkHostSuffix("rk9")).toBeNull();
    expect(allowedLinkHostSuffix("saatavilla")).toBe("saatavilla.fi");
    // OLL-2048: an ololla first touch carries no link either
    expect(allowedLinkHostSuffix("ololla")).toBeNull();
    expect(allowedLinkHostSuffix("alli-audit")).toBe("saatavilla.fi");
    expect(allowedLinkHostSuffix(undefined)).toBe("saatavilla.fi");
  });

  it("rk9 (RK9-1181): rejects every link, rk9.fi included", () => {
    const gate = (bodyText: string) => runQualityGate({ email: "info@acme.fi", bodyText, suppressed: false, company: "rk9" });
    expect(gate("Ei linkkejä.")).toEqual({ ok: true });
    expect(gate("Keitä olemme, 30 sekunnissa: https://rk9.fi/selitys.")).toEqual({ ok: false, reason: "disallowed_link" });
    expect(gate("Katso https://saatavilla.fi")).toEqual({ ok: false, reason: "disallowed_link" });
    expect(gate("Sivunne www.acme.fi aukeaa")).toEqual({ ok: false, reason: "disallowed_link" });
    expect(hasDisallowedLink("https://www.rk9.fi/selitys", "rk9.fi")).toBe(false);
    expect(hasDisallowedLink("https://www.rk9.fi/selitys", null)).toBe(true);
    expect(hasDisallowedLink("Ei linkkiä.", null)).toBe(false);
  });

  it("rk9 (RK9-1181): rejects a euro amount in the first touch", () => {
    const gate = (bodyText: string) => runQualityGate({ email: "info@acme.fi", bodyText, suppressed: false, company: "rk9" });
    for (const body of [
      "Valmis sivu maksaa alkaen 1 490 € (alv 0 %).",
      "Ylläpito 39 €/kk.",
      "Hinta €990.",
      "Sivu maksaa 1490 euroa.",
      "Noin 100 eur.",
      "Vain 50e/kk.",
      "Hinta 1 490\u00a0€.",
      // verifier round 1: idiomatic forms the first regex missed
      "Uusi sivu alkaen 990 eurosta.",
      "1500-euroinen sivu.",
      "Sivu alkaen 1490e.",
      "Hinta 2 000e.",
      "Hinta EUR 1490.",
      "Noin 1500 euroissa.",
      "Noin 1,5 k€.",
    ]) {
      expect(gate(body)).toEqual({ ok: false, reason: "price_mentioned" });
    }
    expect(gate("Lähetänkö lyhyen listan siitä, mitä muuttaisin sivussanne? Ei maksa mitään.")).toEqual({ ok: true });
    expect(gate("Sivunne alareunassa lukee yhä © 2019.")).toEqual({ ok: true });
    expect(containsEuroAmount("vuonna 2025 Euroopan unioni")).toBe(false);
    for (const text of ["2 esimerkkiä", "Y-tunnus 3612536-6 · Forssa", "3/12 linkkiä ei toimi", "03 123 4567 näkyy tekstinä"]) {
      expect(containsEuroAmount(text)).toBe(false);
    }
  });

  it("rk9 price check (RK9-1184): no false hit on a bare e after a word, catches ,- and tonni", () => {
    for (const text of ["1 e-lomake riittää", "2 e-kirjettä", "Avoinna ma–pe 9–17, ke 9–19.", "Soita 9–17, ke ja to myös."]) {
      expect(containsEuroAmount(text)).toBe(false);
    }
    for (const text of [
      "Hinta 1490,-",
      "Sivu 990,- alv 0",
      "Parin tonnin sivu.",
      "Tonnilla saa sivun.",
      "39 e/kk",
      "1490e",
      "Hinta 1 490 e.",
      // verifier round 1: forms origin/master caught
      "1490  e",
      "1490-e",
      "1490 -e",
      "1490e-paketti",
      "990 e-hintaan",
      "1490.- e",
    ]) {
      expect(containsEuroAmount(text)).toBe(true);
    }
  });

  it("rk9 bare domain check (RK9-1184): wider TLDs and non-ASCII labels, not a sentence that lost its space", () => {
    for (const text of [
      "Katso acme.ax",
      "acme.de",
      "acme.co.uk",
      "köökki.fi",
      "ACME.FI",
      "info@acme.fi",
      // verifier round 1: forms origin/master caught
      "kävin läpi acme-oy.fi-sivustonne",
      "acme.com-osoite",
      "Acme-Oy.Fi näyttää vanhalta",
      "Acme.Com",
      "acme.Net",
      "acme.Online",
      "ks.fi",
      "ts.fi",
      "ym.fi",
      "kpl.fi",
      "acme.SE",
      // verifier round 2: a domain after a lone hyphen, a multi-label ".Se"
      "-acme.fi:n etusivu",
      "(-acme.fi)",
      "acme.co.Se",
    ]) {
      expect(containsBareDomain(text)).toBe(true);
    }
    for (const text of ["Tervehdys.Se on hyvä.", "Kahvi, tee jne.se riittää", "esim.fi-päätteinen", "PHP 7.4 ja klo 9.00", "© 2019. Teen sivuja."]) {
      expect(containsBareDomain(text)).toBe(false);
    }
  });

  it("rk9 (RK9-1181): a bare domain is a link, and the subject is checked like the body", () => {
    const gate = (bodyText: string, subject?: string) =>
      runQualityGate({ email: "info@acme.fi", bodyText, subject, suppressed: false, company: "rk9" });
    expect(gate("Kävin sivullanne acme.fi.")).toEqual({ ok: false, reason: "disallowed_link" });
    expect(gate("Katso acme.fi/yhteystiedot")).toEqual({ ok: false, reason: "disallowed_link" });
    expect(gate("Ei linkkiä.", "acme.fi ja puhelin")).toEqual({ ok: false, reason: "disallowed_link" });
    expect(gate("Ei hintaa.", "Sivu 990 eurolla")).toEqual({ ok: false, reason: "price_mentioned" });
    expect(gate("Ei linkkiä eikä hintaa.", "Puhelinnumero sivuiltanne")).toEqual({ ok: true });
    expect(gate("RK9 AI Oy · Y-tunnus 3612536-6 · Forssa")).toEqual({ ok: true });
    // saatavilla keeps its old rules: the subject is not checked and bare domains pass
    expect(runQualityGate({ email: "info@acme.fi", bodyText: "Katso saatavilla.fi", subject: "acme.fi", suppressed: false, company: "saatavilla" })).toEqual({ ok: true });
  });

  it("the price check applies to rk9 and ololla only; saatavilla may name its price", () => {
    for (const company of ["saatavilla", "alli-audit", undefined] as const) {
      expect(runQualityGate({ email: "info@acme.fi", bodyText: "Pro 19 €/kk.", suppressed: false, company })).toEqual({ ok: true });
    }
  });

  it("saatavilla gate is unchanged when the template is passed explicitly", () => {
    for (const company of ["saatavilla", "alli-audit"] as const) {
      const gate = (bodyText: string) => runQualityGate({ email: "info@acme.fi", bodyText, suppressed: false, company });
      expect(gate("Katso https://jooga-demo.saatavilla.fi")).toEqual({ ok: true });
      expect(gate("Katso https://rk9.fi/selitys")).toEqual({ ok: false, reason: "disallowed_link" });
    }
  });

  it("ololla (OLL-2048): rejects every link and price, in the subject too", () => {
    const gate = (bodyText: string, subject?: string) =>
      runQualityGate({ email: "info@acme.fi", bodyText, subject, suppressed: false, company: "ololla" });
    for (const body of ["Katso https://ololla.fi", "Katso https://saatavilla.fi", "Katso www.ololla.fi", "Katso ololla.fi", "Sivullanne acme.fi"]) {
      expect(gate(body)).toEqual({ ok: false, reason: "disallowed_link" });
    }
    for (const body of [
      "Kuukausimaksu on 0 €.",
      "Maksatte 0 e/kk.",
      "Vain 2 % varauksesta.",
      "Vain 2% varauksesta.",
      "Kahden prosentin osuus varauksesta.",
      "Pieni komissio varauksesta.",
      "Provisiota ei peritä.",
    ]) {
      expect(gate(body)).toEqual({ ok: false, reason: "price_mentioned" });
    }
    expect(gate("Ei linkkiä.", "ololla.fi ja mökkinne")).toEqual({ ok: false, reason: "disallowed_link" });
    expect(gate("Ei hintaa.", "Mökille 2 % malli")).toEqual({ ok: false, reason: "price_mentioned" });
  });

  it("ololla (OLL-2048): rejects fees, spelled-out amounts and unusual address forms", () => {
    const gate = (bodyText: string, subject?: string) =>
      runQualityGate({ email: "info@acme.fi", bodyText, subject, suppressed: false, company: "ololla" });
    for (const text of [
      "Perimme pienen välityspalkkion varauksesta.",
      "Myyntikomissio on pieni.",
      "Varausprovisio on pieni.",
      "Palvelumaksu on pieni.",
      "Ota 2 pros. varauksesta.",
      "Vain kaksi % varauksesta.",
      "Viiden promillen osuus.",
      "Viisi euroa varaukselta.",
      "Se maksaa kympin kuussa.",
      "Parikymppiä kuussa.",
      "Satasen vuodessa.",
      "Alkaen 10/kk.",
      "20 senttiä yöltä.",
      "Ei kuukausimaksua.",
      "Käyttö on ilmaista.",
      "Se on teille maksuton.",
      "Kuukausi\u00admaksu puuttuu.",
      "Se maksaa 19 kuussa.",
      "Se maksaa satanen vuodessa.",
      "Vain 20 snt.",
      "Vain 2 pct.",
      "Vain $20.",
      "Maksatte vain toteutuneista varauksista.",
      "Se maksaa vain, kun varaus syntyy.",
      "Otamme pienen osuuden varauksesta.",
      "Laskutamme vain varauksista.",
      "Ette maksa mitään.",
      "Ei maksa mitään.",
      "Kokeilu ei maksa.",
      "Ei kustannuksia teille.",
      "Ei aloituskuluja.",
      "Kulumme ovat pienet.",
    ]) {
      expect(gate(text), text).toEqual({ ok: false, reason: "price_mentioned" });
      expect(gate("Ei muuta.", text), text).toEqual({ ok: false, reason: "price_mentioned" });
    }
    for (const text of [
      "Katso ololla.travel",
      "Katso ololla.ai",
      "Katso bit.ly/abc",
      "Katso t.me/ololla",
      "Kirjoita mv@rk9.ai",
      "Katso ftp://ololla.travel",
      "Katso ololla(.)fi",
      "Katso ololla piste fi",
      "Katso ololla.\u200bfi",
      "Varaus tehdään Booking.com-sivulla.",
    ]) {
      expect(gate(text), text).toEqual({ ok: false, reason: "disallowed_link" });
    }
  });

  it("ololla (OLL-2048): ordinary observations pass", () => {
    for (const bodyText of [
      "Mökkinne varataan Bookingin ja Nettimökin kautta.",
      "Saunan ja veneen saa varata puhelimella klo 9.30–16.",
      "Rannassa on kaksi venettä. Vieras varaa ja maksaa verkossa.",
      "Mökit ovat Hintalan kylässä.",
      "Pihapiirin vanhinta mökkiä vuokrataan ympäri vuoden.",
      "Vieras näkisi vapaat päivät ja maksaisi saman tien.",
      "Rantaan on sata metriä.",
    ]) {
      expect(runQualityGate({ email: "info@acme.fi", bodyText, suppressed: false, company: "ololla" }), bodyText).toEqual({ ok: true });
    }
  });

  it("the ololla wordings do not change the other templates", () => {
    for (const company of ["saatavilla", "alli-audit", "rk9", undefined] as const) {
      expect(runQualityGate({ email: "info@acme.fi", bodyText: "Ei kuukausimaksua. Käyttö on ilmaista.", suppressed: false, company })).toEqual({ ok: true });
    }
  });

  it("ololla (OLL-2048): the approved message passes", () => {
    const bodyText = [
      "Hei,",
      "",
      "etusivullanne hirsimökeistä kysytään sähköpostilla tai puhelimella.",
      "",
      "Ololla on uusi suomalainen varauspalvelu mökeille. Vieras hakee saunan, rannan tai veneen perusteella, varaa ja maksaa verkossa. Yksinoikeutta emme vaadi.",
      "",
      "Haemme nyt ensimmäisiä kohteita. Kiinnostaisiko teitä olla mukana?",
      "",
      'Jos ei kiinnosta, vastaa "ei kiitos", niin en kirjoita uudestaan.',
      "",
      "Mikko-Ville Lahti",
      "RK9 AI Oy (Ololla) · Y-tunnus 3612536-6 · Forssa",
    ].join("\n");
    expect(
      runQualityGate({ email: "info@acme.fi", bodyText, subject: "Korvenkehdon hirsimökit", suppressed: false, company: "ololla" }),
    ).toEqual({ ok: true });
  });

  it("the commission check applies to ololla only", () => {
    for (const company of ["saatavilla", "alli-audit", "rk9", undefined] as const) {
      expect(runQualityGate({ email: "info@acme.fi", bodyText: "Noin 30 % sivuista.", suppressed: false, company })).toEqual({ ok: true });
    }
  });

  it("flags private/free e-mail domains from the AC list", () => {
    for (const domain of ["gmail.com", "hotmail.com", "outlook.com", "icloud.com"]) {
      expect(isPrivateEmailDomain(`contact@${domain}`)).toBe(true);
    }
    expect(isPrivateEmailDomain("info@acme.fi")).toBe(false);
    expect(emailDomain("Contact@Example.FI")).toBe("example.fi");
  });

  it("counts words on whitespace", () => {
    expect(countWords("  one   two three  ")).toBe(3);
    expect(countWords("")).toBe(0);
  });

  it("runs the AC checks in order: placeholder -> private domain -> suppressed -> too long", () => {
    const longBody = Array.from({ length: 121 }, (_, i) => `sana${i}`).join(" ");
    expect(
      runQualityGate({ email: "info@acme.fi", bodyText: "Hei [yritys]", suppressed: true }),
    ).toEqual({ ok: false, reason: "placeholder_text" });
    expect(
      runQualityGate({ email: "contact@gmail.com", bodyText: "Hei Acme", suppressed: true }),
    ).toEqual({ ok: false, reason: "private_email_domain" });
    expect(
      runQualityGate({ email: "info@acme.fi", bodyText: "Hei Acme", suppressed: true }),
    ).toEqual({ ok: false, reason: "suppressed" });
    expect(
      runQualityGate({ email: "info@acme.fi", bodyText: longBody, suppressed: false }),
    ).toEqual({ ok: false, reason: "too_long" });
  });

  it("passes a clean, on-brief draft", () => {
    expect(
      runQualityGate({
        email: "info@acme.fi",
        bodyText: "Hei Acme Oy, huomasimme sivunne. Sopisiko lyhyt puhelu?",
        suppressed: false,
      }),
    ).toEqual({ ok: true });
  });
});
