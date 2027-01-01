# Resend-integraatio — käyttöönotto

> **Huom:** sähköposti kulkee provider-abstraktion läpi ja yritys voi ajaa myös
> Amazon SES:llä (`company_email_config.mail_provider`). Uusille yrityksille
> suositellaan SES:iä (GDPR/EU-region) — ks. [SES-SETUP.md](./SES-SETUP.md).
> Tämä dokumentti kuvaa Resend-polun.

Paperclip-yritykset käyttävät Resendiä outbound- ja inbound-sähköpostiin. Tämä
dokumentti kuvaa per-yritys-käyttöönoton: domain-verifikaatio, secretit,
reititys, smoke-testi.

> **Status:** Outbound, inbound multi-tenant router, suppression, deliverability
> monitorointi ja CEO-eskalaatio ovat koodissa. Provider-smoke vaatii vielä
> per-yritys Resend-secretit ja DNS-verifikaation.

Vaiheet 1–4 tehdään yhdessä. Vaihe 5 ajetaan kun kaikki muu on kunnossa.

## 1. Lisää domain Resendiin (per yritys)

Per yritys, jonka domain ei ole vielä Resendissä:

1. Mene https://resend.com/domains → **Add Domain** → syötä `<yritys>.fi`
2. Resend antaa kolme DNS-tietuetta: DKIM (TXT), SPF (TXT), DMARC (TXT) ja
   yhden MX-tietueen inbound-vastaanotolle (Vaihe 2).
3. Lisää tietueet domainin DNS-zoneen. Verifikaatio kestää 5–60 min.
4. Kun status vihreä → kopioi domainin `id` (esim. `01abcd...`); tallenna se
   `company_email_config.resend_domain_id` -kenttään (alla).

DNS-checklist (lähetä `mail-tester.com` -testi kun verifioitu):
- `dig MX <domain>` → Resendin endpoint
- `dig TXT <kdkim-selector>._domainkey.<domain>` → DKIM-allekirjoitus näkyy
- `dig TXT _dmarc.<domain>` → DMARC-policy `quarantine` tai `reject`
- mail-tester.com → vähintään 9/10
- Lähetä testi Gmailiin, paina "show original" → SPF=PASS, DKIM=PASS, DMARC=PASS

## 2. Tallenna secretit per yritys

Jokaiselle yritykselle tarvitaan kaksi secretia:

```bash
# Resend API-avain — outboundin lähetykseen
curl -X POST $PAPERCLIP_API_URL/api/companies/$COMPANY_ID/secrets \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "resend.api_key",
    "provider": "local_encrypted",
    "value": "re_..."
  }'

# Svix signing secret — inbound-webhookien verifiointiin
curl -X POST $PAPERCLIP_API_URL/api/companies/$COMPANY_ID/secrets \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "resend.signing_secret",
    "provider": "local_encrypted",
    "value": "whsec_..."
  }'
```

> Huom: Ololla:lla on tällä hetkellä Resend Rust-backendissä, NOT Paperclipissä.
> Vaiheessa 5 (Ololla:n migraatio) sama API-avain kopioidaan Paperclipiin
> rinnakkaisajon ajaksi.

## 3. Luo `company_email_config`-rivi

Helpoiten install-skriptillä — se on idempotentti ja ei kosketa olemassa olevia
secretejä.

```bash
cd /home/rk9admin/paperclip
# DATABASE_URL otetaan loadConfig-fallbackista jos ei asetettu; tuotannossa anna se eksplisiittisesti.
DATABASE_URL=postgres://paperclip:paperclip@127.0.0.1:5432/paperclip \
  pnpm tsx scripts/install-resend-skill.ts \
  --company-id $COMPANY_ID \
  --primary-domain ololla.fi \
  --sending-domain ololla.fi \
  --resend-domain-id <Resendin antama id> \
  --default-from-name "Aski"
```

Skripti:
1. Asentaa `resend`-skillin yritykselle (jos ei ole)
2. Luo/päivittää `company_email_config`-rivin (status alkaa `pending`)
3. EI kosketa `company_secrets`:iä (ne tehdään käsin yllä)

Verifikaation jälkeen aja:
```bash
pnpm tsx scripts/install-resend-skill.ts --company-id $COMPANY_ID --verify
```
joka pollaa Resendin domain-statuksen ja flippaa `status='verified'` kun DKIM/
SPF/DMARC ovat kaikki passattuja.

## 4. Konfiguroi reititys (`email_routes`)

Reititystaulua käyttää sekä outbound että inbound. Outboundin `routeKey`
viittaa tämän taulun riveihin (`tuki`, `kaisa`, `noreply` jne.) — `From:`-osoite
rakennetaan `${routeKey}@${sending_domain}`-kaavalla. Inbound hakee ensin
tarkan `local_part`-osuman ja sen jälkeen `*` catch-all-rivin.

Esimerkki Ololla:lle:

```sql
INSERT INTO email_routes (company_id, local_part, domain, route_key, assigned_agent_id, escalate_after_hours)
VALUES
  ($1, 'tuki',    'ololla.fi', 'support',    $aski_id,    24),
  ($1, 'kaisa',   'ololla.fi', 'accounting', $kaisa_id,   48),
  ($1, 'noreply', 'ololla.fi', 'noreply',    NULL,        24),
  ($1, '*',       'ololla.fi', 'catch-all',  $aski_id,    24);
```

(`*`-rivi on inbound-fallback. Outboundin kannalta sitä ei tarvita.)

## 5. Smoke-testi (outbound)

Kun yritys on vihreänä (`company_email_config.status='verified'`),
`resend.api_key` tallennettu, ja `email_routes`-rivit asetettu:

```bash
curl -X POST $PAPERCLIP_API_URL/api/companies/$COMPANY_ID/email/send \
  -H "Authorization: Bearer $AGENT_TOKEN" \
  -H "X-Paperclip-Run-Id: $(uuidgen)" \
  -H "Content-Type: application/json" \
  -d '{
    "routeKey": "noreply",
    "to": ["mv@rk9.fi"],
    "subject": "Resend Vaihe 1 smoke",
    "bodyMarkdown": "Hei,\n\nTämä on smoke-testi Vaiheen 1 jälkeen.\n\nTerveisin\nPaperclip"
  }'
```

Vastaus 202 + `{ messageId, providerMessageId }` ⇒ smoke OK.

Tarkista tietokannasta:
```sql
SELECT direction, status, subject, to_addresses, sent_at
FROM email_messages
WHERE company_id = $1 AND direction = 'outbound'
ORDER BY created_at DESC LIMIT 5;

SELECT status, error_code, suppression_hit, rate_limit_hit
FROM email_outbound_audit
WHERE company_id = $1
ORDER BY created_at DESC LIMIT 5;
```

## Adversarial-testit (suositeltu ennen tuotantoa)

```bash
# Header injection — pitäisi palauttaa 400 + reason: header_injection
curl -X POST .../email/send -d '{
  "routeKey": "noreply",
  "to": ["a@b.fi"],
  "subject": "OK\r\nBcc: leak@evil.com",
  "bodyMarkdown": "..."
}'

# Suppression hit — lisää osoite ensin, sitten yritä
curl -X POST .../email/suppression -d '{"address":"blocked@example.com","reason":"manual"}'
curl -X POST .../email/send -d '{
  "routeKey": "noreply",
  "to": ["blocked@example.com"], ...
}'  # 403 + reason: suppressed

# Rate limit — käy 51 send-kutsua → 51. blokataan
```

### Päiväkiintiöt

Kiintiöt nollautuvat UTC-vuorokauden vaihtuessa. Rajat tulevat taulusta
`company_email_config`. Täysi kiintiö näkyy auditissa: `status = 'blocked_rate_limit'`,
ja `error_code` kertoo, mikä kiintiö täyttyi.

| Kiintiö (`error_code`) | Mitä kuluttaa | Raja | Oletus |
|---|---|---|---|
| `agent` | agentin lähetykset | `max_per_agent_per_day` | 50 |
| `company` | agenttien ja operaattorin lähetykset | `max_per_company_per_day` | 500 |
| `auto_reply` | automaattivastaukset | 20 % yrityksen rajasta | 100 |
| `recipient` | automaattivastaukset yhteen osoitteeseen | 1 | 1 |
| `escalation` | ajastetut eskalaatiot vastaamattomista viesteistä | 10 % yrityksen rajasta | 50 |
| `alert` | toimitettavuushälytys | 10 % yrityksen rajasta | 50 |

- Järjestelmän kiintiöt ovat erillisiä ja tulevat yrityksen rajan päälle. Täysi
  automaattivastausten kiintiö ei siis estä agentin lähetystä eikä hälytystä.
- Agentin tekemä eskalaatio (`POST /email/escalate`) kuluttaa agentin ja yrityksen kiintiötä.
- Raja 0 pysäyttää kaikki taulukon lähetykset, myös järjestelmän viestit. Se ei koske
  outreach-kampanjoiden kylmäviestejä, joilla on omat rajansa.
- Lähetys kuluttaa kiintiötä vasta, kun muut tarkistukset on läpäisty. Jos
  palveluntarjoaja hylkää viestin (4xx), kiintiö palautetaan. Aikakatkaisu ja 5xx
  eivät palauta sitä, koska viesti on voinut lähteä.
- Jos eskalaatioiden kiintiö täyttyy, loput odottavat seuraavaa UTC-vuorokautta. Vanhin
  viesti eskaloidaan ensin.

## Inbound

Resendin inbound-webhook osoittaa endpointtiin:

```text
POST /api/webhooks/resend-inbound
```

Kun MX-tietue ja Svix signing secret ovat oikein, saapuvat sähköpostit
`tuki@<domain>` reititetään `email_routes`-taulun mukaan, luovat tarvittaessa
taskin asianomaiselle agentille, ja agentit lukevat bodyn vain
`<untrusted_email_body>`-tagien sisältä.

Lisätietoa: `skills/resend/references/security.md`.
