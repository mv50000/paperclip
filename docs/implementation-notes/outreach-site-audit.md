# Outreach: sivuauditti rk9-viestin pohjana (RK9-1181)

12.12.2026 operaattori ei hyväksynyt 45 RK9-outreach-luonnosta. Tulos siihen
asti oli 98 lähetettyä viestiä, 7 vastausta ja 1 kyllä. Malli sai havainnoksi
vain etusivun 600 ensimmäistä merkkiä (`enrichment.website.snippet`) ja keksi
sen päälle yleisen huolen. Nyt tyypin B viesti perustuu sivuauditin
todennettuihin löydöksiin, ja hinta on poistettu ensiviestistä.

## Kulku

1. **Auditti** ajetaan paperclip-01:llä eräajona, ei palvelinprosessissa.
   Skripti on claude-config-repossa
   (`~/.claude/hosts/paperclip/rk9-site-suggest/site-audit.mjs`), ja se
   tulostaa JSONin stdoutiin. Tähän repoon ei kopioida skriptiä eikä
   Lighthousea.

   ```sh
   npx paperclipai outreach audit --company-id <RK9-company-id> \
     --audit-script ~/.claude/hosts/paperclip/rk9-site-suggest/site-audit.mjs \
     --lock-file ~/.local/state/rk9-site-suggest/audit.lock \
     --limit 50
   ```

   Komento valitsee prospektit, joilla on osoite ja verkkosivu mutta ei vielä
   käyttökelpoista auditia. Yli 60 päivää vanha auditti ja auditti, joka on
   tehty toiselle hostille kuin nykyinen sivu, lasketaan puuttuvaksi
   (RK9-1184). `--retry-failed` ottaa mukaan myös epäonnistuneet auditit,
   paitsi uudelleenohjauksen toiseen hostiin, koska se toistuisi samana.
   `--force` auditoi kaikki uudelleen.

   Komento vaatii board-tunnuksen (RK9-1184). Jos `PAPERCLIP_API_KEY`
   (agenttiavain) on asetettu, CLI käyttää sitä ja tallennus saa 403:n. Aja
   komento ilman sitä (`env -u PAPERCLIP_API_KEY npx paperclipai outreach
   audit …`), jolloin CLI käyttää tallennettua board-kirjautumista. Komento ajaa `node <script> <url>`
   ilman shelliä, yksi kerrallaan, omassa prosessiryhmässään. Aikakatkaisu
   tappaa koko ryhmän, joten node tai flock ei jää pitämään lukkoa. (Skriptin
   itse irrottama Chrome voi jäädä.) `--lock-file` käärii ajon flock(1):iin,
   joten auditti jakaa saman yksi-Lighthouse-kerrallaan-lukon kuin
   `rk9-suggest.py`. flock odottaa lukkoa enintään `--timeout`, ja ajo saa
   toisen `--timeout` (oletus 600 s). Ctrl-C tai SIGTERM tappaa ryhmän
   ennen kuin komento poistuu, koska irrotettu ryhmä ei saa päätteen
   signaalia. Jos sivu ohjautuu toiseen hostiin
   (esimerkiksi parkkisivu tai Facebook), tulos tallentuu epäonnistuneena,
   koska löydökset koskisivat toista sivua. Palvelimen hylkäämä tallennus
   kirjautuu tulosteeseen (`saveError`), eikä se pysäytä erää.
2. **Tallennus**: `PUT /api/companies/:companyId/outreach/prospects/:prospectId/audit`
   (`saveOutreachProspectAuditSchema`), vain board (RK9-1184). Skriptin
   tuloste on ulkoista syötettä,
   joten validaattori rajaa kentät (id snake_case, evidence ≤ 1000 merkkiä,
   ≤ 100 löydöstä, url vain http(s)) ja pudottaa tuntemattomat avaimet.
   Palvelu kirjoittaa tuloksen `enrichment.audit`-avaimeen yhdellä
   jsonb-merge-päivityksellä (`coalesce(enrichment,'{}') || {audit}`), joten
   auditti ei hävitä rinnakkaista kirjoitusta muihin avaimiin. RK9-1184:
   myös toiseen suuntaan. enrich.ts kirjoittaa vain `website`-avaimen
   jsonb-mergellä (`mergeProspectEnrichment`). Prospektin PATCH korvaa
   `enrichment`-olion mutta säilyttää tallennetun auditin, ja PATCH tai
   import ei voi kirjoittaa `audit`-avainta lainkaan. Agenttiavain ei siis
   voi väärentää löydöksiä. Epäonnistunut
   ajo tallentuu `error`-kentällä, eikä se koskaan läpäise karsintaa.
   Aktiviteettiloki: `outreach.prospect.audited` (löydösten määrä, verdict).
3. **Karsinta** (`site-audit.ts` `qualifyAuditFindings`): tyypin B luonnos
   syntyy vain, jos myyntilöydöksiä on vähintään 2 tai vähintään 1 vahva.
   RK9-1184: severity `low` -löydös ei laske eikä näy mallille (skripti
   antaa sen vuosiluvulle © edellisvuotta edeltävä ja 13–24 kk vanhalle
   uutiselle). Auditti ei kelpaa, jos se on yli 60 päivää vanha
   (`audit_stale`) tai sen `url` on eri host kuin sivu, jonka luonnos
   nimeää (`audit_site_mismatch`, `www.` ei erota).
   `draftMessageForProspect` laskee verdictin uudelleen tallennetuista
   löydöksistä ennen Claude-kutsua. Tallennettu `qualification` on vain
   näyttöä varten. Ohitettu prospekti ei maksa mitään eikä luo viestiriviä.
   Syy näkyy kahdessa paikassa: `enrichment.audit.qualification.reason` ja
   draft-erän `failed[].reason` (`audit_missing`, `audit_failed`,
   `audit_stale`, `audit_site_mismatch`, `audit_insufficient_findings`). Tyypit A (ei sivua) ja C (vanha PHP)
   eivät vaadi auditia.
4. **Käyttäjäviesti** (`buildRk9UserMessage`): tyypille B löydöslista, jossa
   on vain myyntilöydökset. RK9-1184: rivi on kiinteä omistajan kielen lause
   ja sen perässä vain evidencestä kapeilla regexeillä poimitut arvot
   (vuosiluku, päivämäärä, linkkien määrä, lyhyt pelkistä sanoista koostuva
   sivun otsikko, `findingDetail`). Evidence-tekstiä itseään malli ei näe,
   koska se lainaa prospektin omaa sivua (otsikko, linkkipolut,
   uudelleenohjauksen kohde). Ilman löydöksiä viesti käskee olemaan kirjoittamatta
   havaintoa. Etusivun ote on mukana vain toimialan ymmärtämiseen.
5. **Laatuportti**: rk9-luonnos hylätään syyllä `price_mentioned`, jos siinä
   on euromäärä missä tahansa yleisessä muodossa ("990 eurosta", "1490e",
   "EUR 1490", "39 e/kk"). Syy on `disallowed_link`, jos luonnoksessa on mikä
   tahansa linkki (myös rk9.fi) tai paljas domain ("acme.fi"). rk9:llä
   otsikko tarkistetaan samoin kuin runko. RK9-1184: paljas "e" lasketaan
   euroksi vain heti numeron jälkeen ("1 e-lomake" ja "9–17, ke" eivät ole
   hintoja), "1490,-" ja "tonni" lasketaan. Domain-tunnistus kattaa myös
   .ax, .de, .co.uk ja ei-ASCII-nimet, mutta ei "Tervehdys.Se"- eikä
   "jne.se"-tyyppisiä välilyönnin unohduksia. Saatavillan ja muiden pohjien
   portti ei muuttunut.

`trust_https_broken`, joka johtui pelkästä aikakatkaisusta, ei lasketa eikä
näytetä mallille, koska se ei kerro varmenteesta mitään.

## Löydökset

Myyntilöydökset (`RK9_SALES_FINDING_IDS`): `trust_no_https_redirect`,
`trust_https_broken`, `trust_stale_copyright`, `trust_stale_news`,
`contact_no_phone`, `contact_no_phone_on_home`, `contact_no_tel_link`,
`contact_no_form_cta`, `find_title_short`, `find_meta_description_missing`,
`trust_broken_links`, `contact_phone_not_above_fold`.

Vahvat (`RK9_STRONG_FINDING_IDS`): `trust_no_https_redirect`,
`trust_https_broken`, `contact_no_phone`, `trust_stale_copyright`,
`trust_stale_news`.

Ei lasketa eikä näytetä mallille: `speed_*` (laukesi 25/45, yksi mittaus
antoi LCP 95 s), `a11y_*` (yrittäjä ei tunnista), `find_h1_missing`,
`find_title_duplicate`, `trust_mixed_content`, `trust_cert_expiring`
(Let's Encrypt uusii itse). Kokeessa 21/45 läpäisi rajan.

Uusi löydöstyyppi skriptissä ei vaikuta mihinkään, ennen kuin se lisätään
listaan ja sille kirjoitetaan otsikko (`SALES_FINDING_LABELS`).

## Pohja v3

`docs/outreach/templates/rk9.md`: tyyppi B kertoo 2–3 löydöstä, yhden
seurauksen asiakkaan näkökulmasta, virkkeen "Teen pienyritysten sivuja ja
korjaan tällaisia." ja päättyy kysymykseen "Lähetänkö lyhyen listan siitä,
mitä muuttaisin sivussanne? Ei maksa mitään." Hinta, linkki ja ylläpitopuhe
on poistettu kaikista tyypeistä (tyypin C tarjous saa yhä kertoa, että
päivityksistä huolehditaan).

## Plugin-sääntö

Outreach on jo corea (`server/src/services/outreach/`), joten muutos tehtiin
sinne. Plugin-siirto on erillinen suunnitelma (vault
`outreach_plugin_migration_plan_2026_10`).

## RK9-1332: väärät löydökset ja rikastus (RK9-1329-havainnot)

18.12.2026 ajo (205 prospektia) paljasti kaksi vikaa.

**Rikastus (`enrich.ts`).** Se luki vain etusivun `--only-main-content`-markdownin, joka pudottaa footerin, eikä löytänyt yhtään osoitetta. Nyt `discoverRoleEmail` kokeilee järjestyksessä: markdown, etusivun koko HTML (`firecrawl scrape -f rawHtml`), enintään kaksi saman sivuston yhteystietosivua (linkki `yhteys|contact|kontakt|ota-yhte`, muuten `/yhteystiedot`). Oman verkkotunnuksen rooliosoite voittaa kumppanin osoitteen. Osoitteet puretaan muodoista `&#64;`, `%40`, `(at)`, `[ät]`. Rooliosoitelista sai `huolto`, `posti`, `korjaamo`; henkilöosoitteita ei hyväksytä edelleenkään (GDPR).

**Sivuauditti (`site-audit.mjs`).** Skripti asuu `rk9-ai/claude-config`-repossa (`hosts/paperclip/rk9-site-suggest/`), ei tässä repossa. Puhtaat osat on siirretty tiedostoon `audit-lib.mjs`, ja regressiotestit ajetaan `node --test test/audit-lib.test.mjs`. Neljä korjattua väärää löydöstä:

| Löydös | Syy | Korjaus |
| --- | --- | --- |
| `trust_stale_news` | JSON-LD `dateModified` ja tapahtumapäivä otsikossa luettiin julkaisupäiväksi | `publicationDates`: vain `<time datetime>`, `datePublished`, `article:published_time`, pelkkä päivämääräelementti ja "Julkaistu"-vihje. Ei päivää, ei löydöstä |
| puhelinregex | `(03) 7811 555` ei täsmännyt | sulut suuntanumeron ympärillä sallittu |
| puhelinregex | Y-tunnus `0956554-2` luettiin numeroksi | `BUSINESS_ID_RE_SRC` ohitetaan sekä sivulla että noden puolella |
| `trust_broken_links` | piilotettu bottisuojan linkki `/imunify-bot-check` | piilotetut ankkurit (`aria-hidden`, `hidden`, `tabindex=-1`, `display:none`) ja `isBotTrapPath` suodatetaan pois |

Palvelimen puolella ei muutu mikään: `site-audit.ts` lukee edelleen tallennetut löydökset. Vanhat tallennetut auditit (`enrichment.audit`) pitää ajaa uudelleen, jotta väärät löydökset katoavat.

### Firecrawl-kiintiö ja omistajaosoite (RK9-1332, katselmuksen jälkeen)

Keyless Firecrawl sallii noin 10 pyyntöä minuutissa. Lisähaut (koko HTML, yhteystietosivut) kulkevat prosessin yhteisen tahdistimen läpi (`configureFirecrawlPacing`: 6,5 s väli). Rate limit (429) uusitaan 15 s ja 30 s viiveellä. Erällä on katto (60 lisähakua ja 240 s), prospektilla oma 60 s budjetti. Ylitys ei kaada erää: haku jatkuu ilman lisähakuja. Tulos kertoo `emailLookup`-kentällä, miksi osoitetta ei löytynyt: `none` on puhdas ohitus ja `fetch_failed` vajaa haku (lisäksi warn-loki). `skipped_budget` ei palaudu kentässä: jos erän katto tai aika katkaisee haun eikä osoitetta löytynyt, rivi palaa tilassa `reason: "deferred"` eikä mitään kirjata. RK9-1333: rate limitin katkaisema haku palaa samoin `deferred`-tilassa, kunnes katto täyttyy (ks. alla), ja vasta sitten kentässä näkyy `rate_limited`. Raaka HTML hyväksyy vain osoitteen, jonka verkkotunnus on sivun host tai sen alidomain, ei yläverkkotunnusta (`info@wordpress.com`, `info@co.uk`). Skannattava teksti rajataan alkuun ja loppuun, ja regexien ajot on rajattu.

### Erän aikabudjetti (RK9-1332, kolmas kierros)

`enrichProspects` ajaa yhtä erää kerrallaan prosessissa (toinen kutsu saa `409`). Erän budjetti on 240 s. Kun se kuluu, erä lopettaa uusien prospektien aloittamisen ja palauttaa loput tilassa `deferred` (`reason: "deferred"`, vastauksessa myös `deferred`-määrä). Mitään ei kirjata, joten seuraava ajo poimii ne; CLI kehottaa ajamaan komennon uudelleen. Kaikki Firecrawl-kutsut, myös päähaku, ovat tahdistettuja eikä yksikään kutsu odota deadlinen yli. Päähaun 429 ei ole `scrape_failed` vaan `deferred`. Jos osoitetta ei löydy ja haku jäi kesken (erän budjetti tai rate limit), rivi palautetaan `deferred`-tilassa eikä sitä merkitä rikastetuksi. Markdownista kelpaa viimeisenä keinona mikä tahansa rooliosoite, mutta ei sivuston yläverkkotunnuksen osoite (`acme.wordpress.com` + `info@wordpress.com`). Erälukko on prosessikohtainen eikä yrityskohtainen: se suojaa yhteistä 10 pyyntöä/min -rajaa.

### Deferred-laskuri, uusintahaku ja Firecrawl-kiintiö (RK9-1333)

**Deferred-laskuri.** Jos 429 katkaisee rivin haun, rivi palaa `deferred`-tilassa ja sen laskuri kasvaa (`enrichment.websiteDeferrals = { count, lastAt }`, oma avain jsonb-mergellä). `website`-avainta ei kirjoiteta, joten `unenriched`-suodatin poimii rivin yhä. Kolmannella 429-ajolla (`MAX_RATE_LIMIT_DEFERRALS`) päähaun rivi kirjataan epäonnistuneeksi (`website.error = "rate_limited"`, tulos `reason: "rate_limited"`), ja `--retry-failed` poimii sen myöhemmin. Jos päähaku onnistui ja vain osoitehaku jäi 429:ään, ote tallennetaan ja `emailLookup` on `rate_limited`. Valmiiksi rikastettu rivi nollaa laskurin (`websiteDeferrals: null`), samoin pysäköinti, joten `--retry-failed` alkaa puhtaalta pöydältä ja laskuri mittaa peräkkäisiä 429-ajoja. Jos osoitehaku sai 429:n, tulos on `rate_limited`, vaikka uusinnat olisivat kuluttaneet budjetin loppuun. Erän aika, erän katto tai pyyntökatto eivät kasvata laskuria, ja niiden lykkäämä rivi jää täysin koskemattomaksi (todennettu oikeaa kantaa vasten: `outreach-enrich-deferred-db.test.ts`). Kun kaksi peräkkäistä riviä saa 429:n, raja on Firecrawlin oma eikä yhden sivuston: erä lopettaa uusien rivien aloittamisen, eikä loppujen laskuri kasva.

**Uusintahaku (`--recheck-no-email`).** 18.12. vanha enrich.ts rikasti kaikki 205 prospektia ennen koko sivun ja yhteystietosivujen hakua. Riveillä on ote mutta ei osoitetta eikä `error`-kenttää, joten `unenriched` ja `--retry-failed` eivät poimi niitä. Valmis haku tallentuu nyt kenttään `enrichment.website.emailLookup` (`found`, `none`, `fetch_failed`, `rate_limited`). Listauksen `recheckNoEmail=true` poimii rivit, joilla on `sourceUrl` ja ote mutta ei osoitetta eikä `emailLookup`-kenttää. Enrich-kutsu `recheckEmail: true` ajaa näille vain osoitehaun (etusivun raaka HTML ja enintään kaksi yhteystietosivua). Ote säilyy, ja `website` saa kentät `emailLookup` ja `emailCheckedAt`. Muu rivi rikastetaan tavalliseen tapaan.

**Uusintahaun rajaus ja uusintavalinta (RK9-1338).** Listaus `recheckNoEmail=true` ei valinnut 144 vaan 381 RK9-riviä (prod 19.12.: 144 haettu 18.12., 116 20.11., 111 26.9.). Rajaa siksi `scrapedSince=<ISO-päivä>` (CLI: `--scraped-since 2026-12-18`), joka vertaa `website.scrapedAt`-kenttää. Rivit, joilla on jo viesti (myös hylätty luonnos), jäävät pois. Keskeytynyt haku (`emailLookup` = `fetch_failed` tai `rate_limited`, ei osoitetta) ei sulje riviä pysyvästi: `recheckNoEmail` poimii sen uudelleen tunnin (`EMAIL_RECHECK_RETRY_AFTER_MS`) kuluttua kentästä `emailCheckedAt`, jonka myös päähaun polku nyt kirjaa. Tunnin viive estää `--repeat`-silmukkaa ja aina kaatuvaa sivustoa valitsemasta riviä heti uudelleen. Viisi riviä peräkkäin kovaan virheeseen (ei 429; `scrape_failed` tai `fetch_failed`) pysäyttää erän: Firecrawl on alhaalla tai krediitit ovat loppu, ja loput palaavat `deferred`-tilassa koskemattomina. Laskuri ei erota kohdesivun 429:ää Firecrawlin omasta rajasta (keyless-CLI:n 429 on käytännössä Firecrawlin jaettu raja), joten kaksi 429:ää peräkkäin pysäyttää erän kummassakin tapauksessa. Rivin pyyntöraja on 3 vain, kun 429-uusintoja ei tule: tyhjä rawHtml ja uusinnat voivat nostaa sen yli.

**Kiintiö.** Yksi Firecrawl-pyyntö maksaa yhden krediitin, ja ilmaisen avaimen kiintiö on 500 (vault `firecrawl_keyless_web_scrape`). Päähaku pyytää nyt markdownin ja raa'an HTML:n samalla pyynnöllä (`-f markdown,rawHtml --only-main-content`, JSON-tuloste), joten etusivun HTML ei maksa toista krediittiä. Rivi maksaa 1–3 pyyntöä ja uusintahaun rivi 1–3. Oletuskatto on 100 pyyntöä erää kohti (`DEFAULT_MAX_REQUESTS`) ja CLI:n `--max-requests` on oletuksena 100 koko komennolle, joten `--repeat 10` ei tyhjennä jaettua krediittipoolia. Erän vastaus ja aktiviteettiloki kertovat `firecrawlRequests`-määrän (uusinnat mukaan lukien). `maxRequests` (vähintään 3) rajaa erän pyynnöt: rivi aloitetaan vain, jos jäljellä on vähintään 3 pyyntöä (`MAX_REQUESTS_PER_PROSPECT`), joten katto ei maksa päähakua, jonka osoitehaun se sitten katkaisisi. 429-uusinnat voivat ylittää katon parilla pyynnöllä. CLI:n `--max-requests N` rajaa koko komennon pyynnöt, ja `--repeat N` ajaa enintään N erää peräkkäin, kunnes rivit loppuvat tai erä ei saa yhtään riviä valmiiksi. Samaa riviä ei lähetetä kahdesti yhden komennon aikana.

```sh
# 18.12. haetut vanhat rivit, enintään 200 krediittiä tällä ajolla
env -u PAPERCLIP_API_KEY npx paperclipai outreach enrich --company-id <RK9-company-id> \
  --recheck-no-email --scraped-since 2026-12-18 --repeat 10 --max-requests 200
```

**Erälukko** on tarkoituksella prosessikohtainen eikä yrityskohtainen. Firecrawlin rajat (10 pyyntöä/min, krediitit) kuuluvat palvelimen avaimelle ja IP:lle, ja kaikki yritykset jakavat ne. Yrityskohtainen lukko antaisi kahden erän jakaa saman rajan, ja molemmat saisivat 429:n.
