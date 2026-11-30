# Agentin kysymykset Telegram-korttina (RK9-997)

## Mitä tapahtuu

`server/scripts/approval-telegram-listener.mjs` lähettää Telegram-kortin jokaisesta odottavasta
`ask_user_questions`-interaktiosta. Kortti tulee, kun issue on tilassa `in_review`, `blocked` tai
`in_progress`. Skannaus ajetaan enintään 60 sekunnin välein, joten kortti tulee noin 1,5 minuutissa.

Korttia ei tule näistä:

- kysymys, jolla on `addresseeAgentId` (kysymys toiselle agentille)
- Agent Chat -keskustelu (`conversationAgentId`), koska siihen vastataan chatissa
- issue muussa tilassa (esim. `todo`, `backlog`)

## Vastaaminen

1. Paina kortin ✍️ Vastaa, tai vastaa suoraan korttiin (vastaa silloin kysymykseen 1).
2. Listener lähettää ForceReply-kehotteen kysymys kerrallaan.
3. Vastaa numerolla (monivalinta: `1,3`), tekstillä, jos kysymys sallii sen, tai sanalla
   `ohita`, jos kysymys ei ole pakollinen.
4. Viimeisen vastauksen jälkeen listener kutsuu `POST /api/issues/:id/interactions/:iid/respond`.
   Palvelin validoi vastaukset ja herättää agentin interaktion `continuationPolicy`n mukaan.

Kortti sulkeutuu, kun kysymykseen vastataan tai se perutaan muualla (Paperclip-UI).

## Kuka saa vastata

Vain operaattori. Yksityisessä chatissa (`TG_CHAT_ID`) chatin oma käyttäjä saa vastata. Ryhmächatissa
vastaajan Telegram-id:n on oltava listalla `QUESTION_TG_ANSWERER_IDS`. Muiden napautukset ja vastaukset
hylätään. Palvelimella vastaus kirjautuu board-tokenin käyttäjälle.

## Miksi listenerissä eikä pluginissa

Plugin-first-sääntö (AGENTS.md §12). Kortti kuuluu tähän listeneriin, koska yksi bot-token tukee vain
yhtä `getUpdates`-kuluttajaa. Operaattorin hyväksyntäbotin päivitykset lukee jo tämä listener. Plugin
tarvitsisi oman botin ja oman chatin, jolloin operaattorin kortit hajoaisivat kahteen paikkaan.
Muutos ei koske ydinkoodia.

## Asetukset

- `QUESTION_TG_ENABLED` (oletus 1): `0` poistaa lähteen käytöstä.
- `QUESTION_TG_ANSWERER_IDS` (oletus tyhjä): ryhmächatin sallitut vastaajat.
- `PAPERCLIP_UI_URL` (oletus `https://paperclip.rk9.fi`): kortin issue-linkin pohja.

## Käyttöönotto

Listener ajaa juuren omistamasta kopiosta. Jokainen muutos vaatii uuden kopion ja uudelleenkäynnistyksen:

```sh
install -o root -g root -m 0644 server/scripts/approval-telegram-listener.mjs /opt/pcp-approve/
systemctl restart paperclip-approval-telegram
```

## Turvallisuus

Kysymysteksti on agentin kirjoittamaa ja voi toistaa epäluotettavaa sähköpostia. Teksti neutraloidaan
(näkymättömät merkit ja bidi-ohjaimet poistetaan, Telegramin automaattiset linkit `/cmd`, `@nimi`
katkaistaan), ja jokainen rivi alkaa merkillä `│ `. Jos issue syntyi sähköpostista, kortissa on varoitus.
Kysymys, jota ei voi näyttää kokonaan yhdessä viestissä, ei saa vastausnappia: kortti ohjaa Paperclipiin.
