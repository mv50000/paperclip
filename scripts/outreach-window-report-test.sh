#!/usr/bin/env bash
# Testi scripts/outreach-window-report.sh:lle (RK9-307). Väliaikainen PostgreSQL, jonka skeeman luovat
# repon oikeat migraatiot (RK9-1411): käsin kirjoitettu minimiskeema ei huomannut skeeman muutosta.
# Ajo kestää noin 10 sekuntia ja vaatii asennetut riippuvuudet (pnpm install). Kattaa: snapshot tulostaa jonon, viimeisimmän lähetyksen ja
# käsittelemättömät vastaukset eikä kirjoita kantaan; normaali päivä (jonosta lähtee viesti, uusi
# luonnos hyväksytään ja lähetetään, uusi vastaus tulee) -> exit 0; jonosta kadonnut queued- tai
# approved-viesti -> HÄVIÖ (approved-häviö oli aiemmin false negative); lähetetty viesti takaisin
# jonoon -> KAKSOIS; kaksoiskappale-message_id -> KAKSOIS; kadonnut vastaus -> INBOUND; lähetys
# pysäytetyssä ikkunassa (--expect-paused) -> PYSÄYTYS; export tallentaa ikkunan rivit 0600-tiedostoihin;
# jonossa oleva vastaus näkyy jonon syvyydessä; jonosta kadonnut vastaus -> HÄVIÖ, jonoon palannut -> KAKSOIS;
# ikkunassa kielloksi vaihtunut bounce_hard ja prospektien lopputilat säilyvät rollbackissa (vienti ja
# runbookin R9-tuonti, RK9-1399 ja RK9-1411).
# Aja: scripts/outreach-window-report-test.sh   (ei roottina)
set -u
[ "$(id -u)" != 0 ] || { echo "älä aja roottina" >&2; exit 2; }
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
SUT="$HERE/outreach-window-report.sh"
PGBIN=$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -n 1)
[ -x "$PGBIN/initdb" ] || { echo "SKIP: initdb puuttuu"; exit 0; }
command -v jq >/dev/null || { echo "SKIP: jq puuttuu"; exit 0; }

TMP=$(mktemp -d /tmp/rk9-307-win.XXXXXX)
SOCK="$TMP/sock"; mkdir -p "$SOCK"
PORT=$((20000 + RANDOM % 20000))
cleanup() { "$PGBIN/pg_ctl" -D "$TMP/data" -m immediate stop >/dev/null 2>&1; rm -rf "$TMP"; }
trap cleanup EXIT
PASS=0; FAIL=0
ok()  { echo "  PASS: $1"; PASS=$((PASS+1)); }
bad() { echo "  FAIL: $1"; FAIL=$((FAIL+1)); }
has() { if printf '%s' "$2" | grep -qF -- "$3"; then ok "$1"; else bad "$1: '$3' puuttuu: $(printf '%s' "$2" | head -c 600)"; fi }

TSX="$HERE/../packages/db/node_modules/.bin/tsx"
[ -x "$TSX" ] || { echo "VIRHE: $TSX puuttuu, aja ensin pnpm install" >&2; exit 2; }
# Socket on vain tämän käyttäjän hakemistossa (0700). TCP vaatii salasanan, jottei koneen muu käyttäjä pääse kantaan.
( umask 077; head -c 24 /dev/urandom | base64 | tr -d '+/=\n' >"$TMP/pw" )
"$PGBIN/initdb" -D "$TMP/data" --auth-local=trust --auth-host=scram-sha-256 --pwfile="$TMP/pw" -U postgres -E UTF8 --no-sync >/dev/null || exit 2
# Migraatioajuri ei tue unix-socketia, joten väliaikainen kanta kuuntelee myös omaa 127.0.0.1-porttia.
"$PGBIN/pg_ctl" -D "$TMP/data" -o "-p $PORT -k $SOCK -c listen_addresses=127.0.0.1 -c fsync=off" -w -l "$TMP/pg.log" start >/dev/null || exit 2
export PATH="$PGBIN:$PATH"
( cd "$HERE/../packages/db" && DATABASE_URL="postgresql://postgres:$(cat "$TMP/pw")@127.0.0.1:$PORT/postgres" "$TSX" src/migrate.ts ) >"$TMP/migrate.log" 2>&1 \
  || { echo "VIRHE: migraatiot eivät menneet läpi" >&2; tail -20 "$TMP/migrate.log" >&2; exit 2; }
export DATABASE_URL="postgresql://postgres:s3cretpw@/postgres?host=$SOCK&port=$PORT"
sql() { psql "$DATABASE_URL" -qAt -v ON_ERROR_STOP=1 -c "$1" >/dev/null || bad "testin oma SQL epäonnistui: $1"; }
# Kiinteät id:t: u 7 on viesti tai prospekti 7.
u() { printf '00000000-0000-4000-8000-%012d' "$1"; }
CO=$(u 900)
message() { # <nro> <tila> [message_id] [sent_at]
  sql "INSERT INTO outreach_messages (id, company_id, prospect_id, subject, body_text, status, message_id, sent_at, updated_at)
       VALUES ('$(u "$1")', '$CO', '$(u 800)', 's', 'b', '$2', nullif('${3:-}', ''), nullif('${4:-}', '')::timestamptz, '2026-10-01')"
}
mail() { # <nro> <suunta> <route_key> <tila>
  sql "INSERT INTO rk9_email_messages (id, company_id, direction, provider_message_id, from_address, to_addresses, route_key, status, created_at)
       VALUES ('$(u "$1")', '$CO', '$2', '<m$1@example.test>', 'a@example.test', '{b@example.test}', nullif('$3', ''), '$4', '2026-10-01')"
}
prospect() { # <nro> <osoite> <tila>
  sql "INSERT INTO outreach_prospects (id, company_id, org_name, email, source, status, updated_at)
       VALUES ('$(u "$1")', '$CO', 'P$1', '$2', 'manual', '$3', '2026-09-01')"
}
suppress() { # <osoite> <syy> [aika]
  sql "INSERT INTO outreach_suppressions (email, reason, created_at) VALUES ('$1', '$2', '${3:-2026-09-01}')"
}
sql "INSERT INTO companies (id, name, issue_prefix, status) VALUES ('$CO', 'A', 'AAA', 'active'), ('$(u 901)', 'B', 'BBB', 'paused')"
sql "INSERT INTO instance_settings (singleton_key, general) VALUES ('default', '{\"systemPause\": {\"reason\": \"x\"}}')
     ON CONFLICT (singleton_key) DO UPDATE SET general = excluded.general"
prospect 800 yleinen@example.test in_sequence
message 1 sent m1 2026-10-01T10:00:00Z
for i in 2 3 4; do message "$i" queued; done
for i in 5 6; do message "$i" approved; done
mail 101 inbound k received; mail 102 inbound "" received
sql "UPDATE rk9_email_messages SET route_key = NULL WHERE id = '$(u 102)'"
# Vain 111 on jonossa oleva vastaus: sähköpostipalvelun oma posti ja lähtenyt vastaus eivät ole.
mail 111 outbound outreach queued; mail 112 outbound tuki queued; mail 113 outbound outreach sent
# Estolista ja prospektit ennen ikkunaa.
suppress old@example.test bounce_hard; suppress turned@example.test bounce_hard; suppress refused@example.test manual
prospect 802 old@example.test bounced
prospect 803 turned@example.test bounced
prospect 804 new@example.test in_sequence
prospect 805 unsub@example.test in_sequence
prospect 806 listed@example.test approved
prospect 807 untouched@example.test in_sequence
prospect 808 replied@example.test in_sequence
ARGV_LOG="$TMP/argv.log"; WRAP="$TMP/wrap"; mkdir -p "$WRAP"
printf '#!/usr/bin/env bash\necho "psql $*" >>"%s"\nexec "%s/psql" "$@"\n' "$ARGV_LOG" "$PGBIN" >"$WRAP/psql"; chmod +x "$WRAP/psql"

B="$TMP/before.json"
OUT=$(PATH="$WRAP:$PATH" "$SUT" snapshot --label before --out "$B" 2>&1); RC=$?
[ "$RC" = 0 ] && ok "snapshot exit 0" || bad "snapshot exit $RC: $OUT"
has "jono 4: kylmät viestit ja vastaus" "$OUT" "jono (queued):              4 (kylmiä 3, vastauksia 1)"
has "viimeisin lähetys" "$OUT" "2026-10-01"
has "unrouted 1" "$OUT" "(unrouted): 1"
has "järjestelmäpysäytys päällä" "$OUT" "SYSTEM_PAUSE): päällä"
[ "$(stat -c %a "$B")" = 600 ] && ok "json 0600" || bad "json-oikeudet"
[ "$(jq '.messages | length' "$B")" = 6 ] && ok "viestit id:llä mukana" || bad "messages-lista puuttuu"
if grep -q s3cretpw "$ARGV_LOG"; then bad "salasana argv:ssä"; else ok "salasana ei näy argv:ssä"; fi
"$SUT" snapshot >/dev/null 2>&1
[ "$(psql "$DATABASE_URL" -qAt -c 'SELECT count(*) FROM outreach_messages')" = 6 ] && ok "snapshot ei kirjoita" || bad "rivimäärä muuttui"
"$SUT" snapshot --out "$TMP/x.json" >/dev/null; sql "CREATE TABLE ro_probe (i int)" && ok "kanta kirjoitettavissa normaalisti (read-only vain skriptille)" || bad "probe"

echo "== normaali päivä: 1 lähetetty jonosta, uusi luonnos hyväksytty ja lähetetty, uusi vastaus"
sql "UPDATE outreach_messages SET status='sent', message_id='m2', sent_at=now(), updated_at=now() WHERE id='$(u 2)'"
message 7 sent m7 2026-10-20T10:00:00Z
mail 103 inbound k received
sql "UPDATE rk9_email_messages SET status='bounced' WHERE id='$(u 113)'"   # lähtenyt vastaus palautui: ei löydös
A="$TMP/after.json"; "$SUT" snapshot --label after --out "$A" >/dev/null
OUT=$("$SUT" compare "$B" "$A" 2>&1); RC=$?
[ "$RC" = 0 ] && ok "normaali päivä -> exit 0" || bad "exit $RC: $OUT"
has "tulos ei löydöksiä" "$OUT" "ei löydöksiä"
has "compare laskee vastaukset jonoon" "$OUT" "jono:        4 -> 3 "

echo "== jonosta katoaa queued-viesti"
sql "DELETE FROM outreach_messages WHERE id='$(u 3)'"
"$SUT" snapshot --out "$A" >/dev/null
OUT=$("$SUT" compare "$B" "$A" 2>&1); RC=$?
[ "$RC" = 1 ] && ok "häviö -> exit 1" || bad "exit $RC"
has "HÄVIÖ" "$OUT" "HÄVIÖ: 1 viestiä"

echo "== approved-viesti katoaa (aiempi false negative)"
message 3 queued   # palauta id 3
sql "DELETE FROM outreach_messages WHERE id='$(u 5)'"
"$SUT" snapshot --out "$A" >/dev/null
OUT=$("$SUT" compare "$B" "$A" 2>&1); has "approved-häviö havaitaan" "$OUT" "HÄVIÖ: 1 viestiä"
message 5 approved

echo "== lähetetty viesti takaisin jonoon"
sql "UPDATE outreach_messages SET status='queued' WHERE id='$(u 1)'"
"$SUT" snapshot --out "$A" >/dev/null
OUT=$("$SUT" compare "$B" "$A" 2>&1); RC=$?
[ "$RC" = 1 ] && has "KAKSOIS (revert)" "$OUT" "KAKSOIS: 1 lähetettyä viestiä" || bad "exit $RC: $OUT"
sql "UPDATE outreach_messages SET status='sent' WHERE id='$(u 1)'"

echo "== viesti, jonka lähtöä ei tiedetä (RK9-1434)"
sql "UPDATE outreach_messages SET status='unknown' WHERE id='$(u 4)'"
U="$TMP/unknown.json"; "$SUT" snapshot --out "$U" >/dev/null
OUT=$("$SUT" compare "$B" "$U" 2>&1); RC=$?
[ "$RC" = 0 ] && has "queued -> unknown on huomautus" "$OUT" "HUOM: 1 viestin lähtöä ei tiedetä" || bad "exit $RC: $OUT"
OUT=$("$SUT" compare "$B" "$U" --expect-paused 2>&1); RC=$?
[ "$RC" = 1 ] && has "pysäytetyssä ikkunassa se on löydös" "$OUT" "PYSÄYTYS: 1 viestiä on ehkä lähtenyt" || bad "exit $RC: $OUT"
sql "UPDATE outreach_messages SET status='queued' WHERE id='$(u 4)'"
"$SUT" snapshot --out "$A" >/dev/null
OUT=$("$SUT" compare "$U" "$A" 2>&1); RC=$?
[ "$RC" = 1 ] && has "unknown palasi jonoon" "$OUT" "KAKSOIS: 1 lähetettyä viestiä" || bad "exit $RC: $OUT"

echo "== kaksoiskappale-message_id"
message 8 sent m1 2026-10-20T10:00:00Z
"$SUT" snapshot --out "$A" >/dev/null
OUT=$("$SUT" compare "$B" "$A" 2>&1); has "KAKSOIS (message_id)" "$OUT" "message_id:tä esiintyy"

echo "== vastaukset prospekteille (RK9-1411)"
replies() { "$SUT" snapshot --out "$A" >/dev/null; OUT=$("$SUT" compare "$B" "$A" "$@" 2>&1); RC=$?; }
sql "UPDATE outreach_messages SET message_id='m8' WHERE id='$(u 8)'"
replies; [ "$RC" = 0 ] && ok "palautunut vastaus ei ole löydös" || bad "exit $RC: $OUT"
sql "DELETE FROM rk9_email_messages WHERE id='$(u 111)'"
replies; [ "$RC" = 1 ] && has "jonossa ollut vastaus katosi" "$OUT" "HÄVIÖ: 1 vastausta prospektille" || bad "exit $RC: $OUT"
mail 111 outbound outreach queued
sql "UPDATE rk9_email_messages SET status='queued' WHERE id='$(u 113)'"
replies; [ "$RC" = 1 ] && has "lähetetty vastaus palasi jonoon" "$OUT" "KAKSOIS: 1 käsiteltyä vastausta" || bad "exit $RC: $OUT"
sql "UPDATE rk9_email_messages SET status='sent' WHERE id='$(u 113)'"
"$SUT" snapshot --out "$B" >/dev/null
sql "UPDATE rk9_email_messages SET status='sent' WHERE id='$(u 111)'"
replies; [ "$RC" = 0 ] && ok "jonosta lähtenyt vastaus ei ole löydös" || bad "exit $RC: $OUT"
replies --expect-paused; [ "$RC" = 1 ] && has "vastaus lähti pysäytetyssä ikkunassa" "$OUT" "PYSÄYTYS: 1 vastausta" || bad "exit $RC: $OUT"
jq -c 'del(.replies)' "$B" >"$TMP/vanha.json"
OUT=$("$SUT" compare "$TMP/vanha.json" "$A" 2>&1); RC=$?
[ "$RC" = 0 ] && has "vanha tiedosto ilman vastauksia" "$OUT" "HUOM: vastauksia prospekteille ei verrattu" || bad "exit $RC: $OUT"

echo "== saapunut vastaus katoaa"
sql "DELETE FROM rk9_email_messages WHERE direction = 'inbound'"
"$SUT" snapshot --out "$A" >/dev/null
OUT=$("$SUT" compare "$B" "$A" 2>&1); has "INBOUND" "$OUT" "INBOUND"

echo "== pysäytetty ikkuna, lähetys tulee silti"
"$SUT" snapshot --out "$B" >/dev/null
sql "UPDATE outreach_messages SET status='sent', message_id='m9', sent_at=now() WHERE id='$(u 4)'"
"$SUT" snapshot --out "$A" >/dev/null
OUT=$("$SUT" compare "$B" "$A" --expect-paused 2>&1); RC=$?
[ "$RC" = 1 ] && has "PYSÄYTYS" "$OUT" "PYSÄYTYS" || bad "exit $RC: $OUT"

echo "== export"
psql "postgresql://postgres@/template1?host=$SOCK&port=$PORT" -qAt -c "CREATE DATABASE restored TEMPLATE postgres" >/dev/null || bad "restored-kanta"   # rollbackin palauttama kanta: tila ennen ikkunaa
suppress new@example.test bounce_hard 2026-10-02
sql "UPDATE outreach_suppressions SET reason = 'unsubscribe', note = 'ikkunassa' WHERE email = 'turned@example.test'"
# Kielto viittaa ikkunassa syntyneeseen viestiin, jota palautettu kanta ei tunne.
mail 120 outbound tuki bounced
sql "INSERT INTO email_suppression_list (company_id, address, reason, source_message_id) VALUES ('$CO', 'bounce@example.test', 'hard_bounce', '$(u 120)')"
# Prospektien tilat, jotka sovellus asetti ikkunassa (recordEvent ja addOutreachSuppression).
suppress unsub@example.test unsubscribe 2026-10-02
sql "UPDATE outreach_prospects SET status = 'bounced', updated_at = now() WHERE id = '$(u 804)'"
sql "UPDATE outreach_prospects SET status = 'suppressed', updated_at = now() WHERE id = '$(u 803)'"
sql "UPDATE outreach_prospects SET status = 'unsubscribed', updated_at = now() WHERE id = '$(u 805)'"
sql "UPDATE outreach_prospects SET status = 'replied', updated_at = now() WHERE id = '$(u 808)'"
# Ikkunan vienti ei sisällä tätä prospektia: tila tulee pelkästä estolistasta.
suppress listed@example.test manual 2026-10-02
EXP="$TMP/export"
OUT=$("$SUT" export --since 2026-09-15T00:00:00Z --out "$EXP" 2>&1); RC=$?
[ "$RC" = 0 ] && ok "export exit 0" || bad "export exit $RC: $OUT"
has "suppressions-rivi mukana" "$(cat "$EXP/outreach_suppressions.csv")" "new@example.test"
has "email_suppression_list viety" "$(cat "$EXP/email_suppression_list.csv")" "bounce@example.test"
case "$(cat "$EXP/outreach_suppressions.csv")" in *old@example.test*) bad "vanha rivi ei kuulu ikkunaan" ;; *) ok "vanha rivi rajautuu pois" ;; esac
[ "$(stat -c %a "$EXP/outreach_suppressions.csv")" = 600 ] && [ "$(stat -c %a "$EXP")" = 700 ] && ok "oikeudet 700/600" || bad "export-oikeudet"
OUT=$("$SUT" export --since "x'; drop table outreach_messages;--" --out "$TMP/e2" 2>&1); RC=$?
[ "$RC" = 2 ] && ok "kelvoton --since hylätään" || bad "injektiotesti exit $RC"

echo "== rollback: runbookin R9-tuonti palautettuun kantaan"
RUNBOOK="$HERE/../doc/upgrade/cutover-runbook.md"
sed -n '/^R9, suppressiot/,/^SQL$/p' "$RUNBOOK" | sed '1,/<<SQL$/d; /^SQL$/d' | sed "s|\$SNAP/window-export|$EXP|" >"$TMP/r9.sql"
RESTORED="postgresql://postgres@/restored?host=$SOCK&port=$PORT"
row() { psql "$RESTORED" -qAt -c "SELECT reason, note FROM outreach_suppressions WHERE email = '$1'"; }
import_r9() { psql "$RESTORED" -v ON_ERROR_STOP=1 --single-transaction -f "$TMP/r9.sql" 2>&1; }
# Palautettu kanta voi tietää kiellon, jonka vienti tuntee vain palautumisena.
psql "$RESTORED" -qAt -c "INSERT INTO outreach_suppressions (email, reason) VALUES ('new@example.test', 'manual')"
OUT=$(import_r9); RC=$?
[ "$RC" = 0 ] && [ -s "$TMP/r9.sql" ] && ok "R9-tuonti exit 0" || bad "R9-tuonti exit $RC: $OUT"
[ "$(row turned@example.test)" = "unsubscribe|ikkunassa" ] && ok "kielloksi vaihtunut bounce_hard säilyy" || bad "kielto katosi: $(row turned@example.test)"
[ "$(row new@example.test)" = "manual|" ] && ok "bounce_hard ei korvaa kieltoa" || bad "kielto heikkeni: $(row new@example.test)"
[ "$(row old@example.test)" = "bounce_hard|" ] && ok "muuttumaton rivi pysyy" || bad "muuttumaton rivi: $(row old@example.test)"
[ "$(psql "$RESTORED" -qAt -c "SELECT count(*) FROM email_suppression_list WHERE address = 'bounce@example.test'")" = 1 ] \
  && ok "kielto tuodaan, vaikka sen viesti puuttuu" || bad "email_suppression_list-rivi puuttuu"
status() { psql "$RESTORED" -qAt -c "SELECT status FROM outreach_prospects WHERE id = '$(u "$1")'"; }
statuses() { for i in 802 803 804 805 806 807 808; do status "$i"; done | paste -sd' '; }
WANT="bounced suppressed bounced unsubscribed suppressed in_sequence replied"
[ "$(statuses)" = "$WANT" ] && ok "prospektien tilat palautuivat" || bad "prospektien tilat: $(statuses), piti olla $WANT"
import_r9 >/dev/null && [ "$(statuses)" = "$WANT" ] && ok "prospektien tilat pysyvät toisessa tuonnissa" || bad "toinen tuonti: $(statuses)"
import_r9 >/dev/null && [ "$(row turned@example.test)" = "unsubscribe|ikkunassa" ] && ok "R9-tuonti on idempotentti" || bad "toinen tuonti"

echo "yhteensä: $PASS ok, $FAIL virhettä"
[ "$FAIL" = 0 ]
