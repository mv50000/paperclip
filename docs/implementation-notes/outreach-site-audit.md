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
   auditia. `--retry-failed` ottaa mukaan myös epäonnistuneet auditit, ja
   `--force` auditoi kaikki uudelleen. Komento ajaa `node <script> <url>`
   ilman shelliä, yksi kerrallaan, omassa prosessiryhmässään. Aikakatkaisu
   tappaa koko ryhmän, joten node tai flock ei jää pitämään lukkoa. (Skriptin
   itse irrottama Chrome voi jäädä.) `--lock-file` käärii ajon flock(1):iin,
   joten auditti jakaa saman yksi-Lighthouse-kerrallaan-lukon kuin
   `rk9-suggest.py`. flock odottaa lukkoa enintään `--timeout`, ja ajo saa
   toisen `--timeout` (oletus 600 s). Jos sivu ohjautuu toiseen hostiin
   (esimerkiksi parkkisivu tai Facebook), tulos tallentuu epäonnistuneena,
   koska löydökset koskisivat toista sivua. Palvelimen hylkäämä tallennus
   kirjautuu tulosteeseen (`saveError`), eikä se pysäytä erää.
2. **Tallennus**: `PUT /api/companies/:companyId/outreach/prospects/:prospectId/audit`
   (`saveOutreachProspectAuditSchema`). Skriptin tuloste on ulkoista syötettä,
   joten validaattori rajaa kentät (id snake_case, evidence ≤ 1000 merkkiä,
   ≤ 100 löydöstä, url vain http(s)) ja pudottaa tuntemattomat avaimet.
   Palvelu kirjoittaa tuloksen `enrichment.audit`-avaimeen yhdellä
   jsonb-merge-päivityksellä (`coalesce(enrichment,'{}') || {audit}`), joten
   auditti ei hävitä rinnakkaista kirjoitusta muihin avaimiin. Toiseen
   suuntaan tämä ei päde: enrich.ts kirjoittaa koko lukemansa olion takaisin,
   joten rinnakkainen enrich-ajo voi pudottaa auditin. Silloin tulos on
   `audit_missing`, eli prospekti ohitetaan. Epäonnistunut
   ajo tallentuu `error`-kentällä, eikä se koskaan läpäise karsintaa.
   Aktiviteettiloki: `outreach.prospect.audited` (löydösten määrä, verdict).
3. **Karsinta** (`site-audit.ts` `qualifyAuditFindings`): tyypin B luonnos
   syntyy vain, jos myyntilöydöksiä on vähintään 2 tai vähintään 1 vahva.
   `draftMessageForProspect` laskee verdictin uudelleen tallennetuista
   löydöksistä ennen Claude-kutsua. Tallennettu `qualification` on vain
   näyttöä varten. Ohitettu prospekti ei maksa mitään eikä luo viestiriviä.
   Syy näkyy kahdessa paikassa: `enrichment.audit.qualification.reason` ja
   draft-erän `failed[].reason` (`audit_missing`, `audit_failed`,
   `audit_insufficient_findings`). Tyypit A (ei sivua) ja C (vanha PHP)
   eivät vaadi auditia.
4. **Käyttäjäviesti** (`buildRk9UserMessage`): tyypille B löydöslista, jossa
   on vain myyntilöydökset, omistajan kielen otsikko ja evidence ilman
   URL-osoitteita. Ilman löydöksiä viesti käskee olemaan kirjoittamatta
   havaintoa. Etusivun ote on mukana vain toimialan ymmärtämiseen.
5. **Laatuportti**: rk9-luonnos hylätään syyllä `price_mentioned`, jos siinä
   on euromäärä missä tahansa yleisessä muodossa ("990 eurosta", "1490e",
   "EUR 1490", "39 e/kk"). Syy on `disallowed_link`, jos luonnoksessa on mikä
   tahansa linkki (myös rk9.fi) tai paljas domain ("acme.fi"). rk9:llä
   otsikko tarkistetaan samoin kuin runko. Saatavillan ja muiden pohjien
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
