#!/usr/bin/env bash
# upgrade-smoke.sh — RK9-forkin kykyjen savutesti upstream-päivityksen jokaisessa portaassa.
#
# Ajetaan harjoitusinstanssia vasten (ks. doc/UPSTREAM-UPGRADE.md, osio "Harjoitusinstanssi").
# Kaikki HTTP-tarkistukset ovat vain luku -tyyppisiä: pyynnöt ovat allekirjoittamattomia
# tai tuntemattomalla tokenilla, joten ne eivät lähetä postia, eivät reititä viestejä
# eivätkä muuta dataa. Tarkistus todistaa, että reitti on mountattu ja vastaa odotetusti
# (ei 404, ei 5xx).
#
# Käyttö:
#   scripts/upgrade-smoke.sh [--offline] [--fork-tests] [BASE_URL]
#
#   BASE_URL       oletus $PAPERCLIP_SMOKE_URL tai http://127.0.0.1:3100
#   --offline      vain repo-tarkistukset (migraatiojournal, CI-runner-vipu), ei HTTP:tä
#   --fork-tests   aja lisäksi doc/upgrade/fork-tests.txt:n vitest-tiedostot
#
# Valinnaiset ympäristömuuttujat:
#   PAPERCLIP_SMOKE_TOKEN       board-token; ilman sitä risk-reitiltä hyväksytään 401/403
#   PAPERCLIP_SMOKE_COMPANY_ID  yritys-id risk-reitille (oletus: nollauuid)
#   OUTREACH_METRICS_API_KEY    jos asetettu, digest ja /metrics vaaditaan 200:ksi
#   OUTREACH_SENDER_API_KEY     jos asetettu, sender-jonon (GET /api/outreach/send-queue) pitää antaa 200
#
# Poistumiskoodi: 0 = kaikki ok, 1 = vähintään yksi tarkistus epäonnistui, 2 = käyttövirhe.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OFFLINE=0
FORK_TESTS=0
BASE_URL="${PAPERCLIP_SMOKE_URL:-http://127.0.0.1:3100}"

for arg in "$@"; do
  case "$arg" in
    --offline) OFFLINE=1 ;;
    --fork-tests) FORK_TESTS=1 ;;
    -h|--help) sed -n '2,23p' "$0"; exit 0 ;;
    -*) echo "tuntematon valitsin: $arg" >&2; exit 2 ;;
    *) BASE_URL="$arg" ;;
  esac
done
BASE_URL="${BASE_URL%/}"

PASS=0
FAIL=0
ok()   { PASS=$((PASS + 1)); printf 'ok    %s\n' "$1"; }
fail() { FAIL=$((FAIL + 1)); printf 'FAIL  %s\n' "$1"; }

# --- Migraatiojournal: 9001–9010 olemassa, järjestyksessä ja upstreamin rivien jälkeen ---
check_journal() {
  local out
  if out="$(node - "$REPO_ROOT" <<'NODE' 2>&1
const fs = require("node:fs");
const path = require("node:path");
const root = process.argv[2];
const dir = path.join(root, "packages/db/src/migrations");
const journal = JSON.parse(fs.readFileSync(path.join(dir, "meta/_journal.json"), "utf8"));
const tags = journal.entries.map((e) => e.tag);
const errors = [];
const expected = [];
for (let n = 9001; n <= 9010; n++) {
  const tag = tags.find((t) => t.startsWith(`${n}_`));
  if (!tag) { errors.push(`journal: ${n} puuttuu`); continue; }
  if (!fs.existsSync(path.join(dir, `${tag}.sql`))) errors.push(`${tag}.sql puuttuu`);
  expected.push(tag);
}
const custom = tags.filter((t) => /^9\d{3}_/.test(t));
// RK9-317: 9000 (email_messages split) runs before 9001 and 9011 after 9010, so 9001–9010 must keep
// their relative order inside the 9xxx rows but no longer start them.
if (custom.filter((t) => expected.includes(t)).join() !== expected.join()) errors.push(`9xxx-järjestys väärä: ${custom.join(", ")}`);
const firstCustom = tags.findIndex((t) => /^9\d{3}_/.test(t));
const lastUpstream = tags.map((t) => /^0\d{3}_/.test(t)).lastIndexOf(true);
if (firstCustom !== -1 && lastUpstream > firstCustom) errors.push(`upstream-migraatio ${tags[lastUpstream]} on 9xxx-rivien jälkeen`);
// client.ts sorts by idx. Upstream leaves gaps (0126 and 0130 are missing since v2026.707.0),
// so idx must grow, not match the position. v2026.817.0 gives 0177 and 0178 the same idx (178);
// client.ts breaks a tie by file name, so a tie is allowed when the tags grow (RK9-315).
journal.entries.forEach((e, i) => {
  const prev = journal.entries[i - 1];
  if (!Number.isInteger(e.idx)) errors.push(`idx puuttuu: ${e.tag}`);
  else if (prev && (e.idx < prev.idx || (e.idx === prev.idx && e.tag <= prev.tag))) {
    errors.push(`idx ei kasva: ${e.tag} idx=${e.idx}, edellinen ${prev.tag} idx=${prev.idx}`);
  }
});
for (const f of fs.readdirSync(dir).filter((f) => /^9\d{3}_.*\.sql$/.test(f))) {
  if (!tags.includes(f.replace(/\.sql$/, ""))) errors.push(`${f} ei ole journalissa`);
}
if (errors.length) { console.log(errors.join("\n")); process.exit(1); }
console.log(`${custom.length} custom-migraatiota, viimeinen ${custom.at(-1)}`);
NODE
)"; then
    ok "migraatiojournal 9001–9010 ($out)"
  else
    fail "migraatiojournal: $out"
  fi
}

# --- CI-runner-vipu (RK9-350): jokainen jobi valitsee runnerinsa vars.CI_RUNNERista ---
# Upstream-porras tuo `runs-on: ubuntu-latest` -rivit takaisin. Ks. doc/CI-RUNNER.md.
# pull_request-workflowissa vivun pitää sisältää fork-suoja. pull_request_targetia ei sallita,
# eikä workflow_run-workflow saa hakea PR:n koodia tai artefakteja (fork-koodi ajaisi runnerilla).
check_ci_runners() {
  local errors=() f line uses labels
  for f in "$REPO_ROOT"/.github/workflows/*.yml "$REPO_ROOT"/.github/workflows/*.yaml; do
    [[ -f "$f" ]] || continue
    local name="${f#"$REPO_ROOT"/}"
    if grep -q 'pull_request_target' "$f"; then
      errors+=("$name: pull_request_target ei ole sallittu")
    fi
    if grep -qE '^[[:space:]]*(-[[:space:]]*)?workflow_run[[:space:]]*:?[[:space:]]*$|on:.*workflow_run' "$f" \
      && grep -qE 'actions/checkout|actions/download-artifact|gh pr checkout|refs/pull/' "$f"; then
      errors+=("$name: workflow_run-workflow ei saa hakea PR:n koodia eikä artefakteja")
    fi
    local is_pr=0
    grep -qE '^[[:space:]]*(-[[:space:]]*)?pull_request[[:space:]]*:?[[:space:]]*$|on:.*pull_request' "$f" && is_pr=1
    while IFS= read -r line; do
      local trimmed="${line#"${line%%[![:space:]]*}"}"
      # Runner-binäärien alustamatriisi (upstream 1106) valitsee koneen kohdealustan mukaan (macOS, ARM).
      # Ajo on portitettu upstreamin repoon tai workflow_dispatchiin, joten vipu ei koske sitä.
      if [[ "$trimmed" == 'runs-on: ${{ matrix.host }}' && "$name" =~ /release-(verify|smoke)\.yml$ ]]; then
        continue
      fi
      if [[ "$line" != *vars.CI_RUNNER* ]]; then
        errors+=("$name: $trimmed")
      elif [[ "$trimmed" == runs-on:* && "$line" != *"fromJSON("* ]]; then
        errors+=("$name: runs-on ilman fromJSONia: $trimmed")
      elif [[ $is_pr -eq 1 && "$line" != *"head.repo.full_name == github.repository"* ]]; then
        errors+=("$name: fork-suoja puuttuu: $trimmed")
      fi
    done < <(grep -E '^[[:space:]]*(runs-on|runner_label):' "$f" || true)
    # Jobitason reusable workflow (`uses:` 4 välilyönnin sisennyksellä) tarvitsee runner_labelin.
    uses="$(grep -cE '^    uses:' "$f" || true)"
    labels="$(grep -cE '^[[:space:]]*runner_label:' "$f" || true)"
    if (( uses > labels )); then
      errors+=("$name: reusable-workflow-kutsu ilman runner_labelia")
    fi
  done
  if [[ ${#errors[@]} -eq 0 ]]; then
    ok "CI-runner-vipu: kaikki jobit käyttävät vars.CI_RUNNERia, PR-jobit fork-suojalla"
  else
    local joined
    joined="$(printf '%s; ' "${errors[@]}")"
    fail "CI-runner-vipu (doc/CI-RUNNER.md): ${joined%; }"
  fi
}

# --- HTTP-apurit ---
# http METHOD PATH [curl-args...] → tulostaa "STATUS<TAB>BODY(ensimmäiset 300 merkkiä)"
http() {
  local method="$1" path="$2"; shift 2
  local tmp status
  tmp="$(mktemp)"
  status="$(curl -sS -o "$tmp" -w '%{http_code}' --max-time 15 -X "$method" "$@" "$BASE_URL$path" 2>/dev/null)" || status=000
  printf '%s\t%s' "$status" "$(head -c 300 "$tmp" | tr '\n' ' ')"
  rm -f "$tmp"
}

# expect NAME "sallitut koodit" METHOD PATH [grep-regex-bodylle|-] [curl-args...]
expect() {
  local name="$1" codes="$2" method="$3" path="$4" body_re="$5"; shift 5
  local res status body
  res="$(http "$method" "$path" "$@")"
  status="${res%%$'\t'*}"
  body="${res#*$'\t'}"
  if [[ " $codes " != *" $status "* ]]; then
    fail "$name: $method $path → $status (odotettu: $codes) ${body:0:120}"
    return
  fi
  if [[ "$body_re" != "-" ]] && ! grep -qE "$body_re" <<<"$body"; then
    fail "$name: $method $path → $status, mutta runko ei vastaa /$body_re/: ${body:0:120}"
    return
  fi
  ok "$name ($method $path → $status)"
}

check_http() {
  local company="${PAPERCLIP_SMOKE_COMPANY_ID:-00000000-0000-0000-0000-000000000000}"
  local auth=()
  [[ -n "${PAPERCLIP_SMOKE_TOKEN:-}" ]] && auth=(-H "Authorization: Bearer $PAPERCLIP_SMOKE_TOKEN")

  expect "health" "200" GET /api/health -

  # github-webhooks: allekirjoituksetta 401; 503 = GITHUB_WEBHOOK_SECRET puuttuu (mountattu, ei konfiguroitu).
  expect "github-webhooks" "401 503" POST /api/github/webhooks '"error"' \
    -H 'Content-Type: application/json' -H 'X-GitHub-Event: ping' --data '{}'

  # Resend inbound: ilman svix-otsakkeita tenant-resoluutio hylkää → 401.
  expect "resend-inbound" "401" POST /api/webhooks/resend-inbound 'signature_verification_failed' \
    -H 'Content-Type: application/json' --data '{}'

  # SES inbound: SNS-kirjekuori puuttuu → 200 invalid_payload (ei allekirjoitustarkistusta, ei reititystä).
  expect "ses-inbound" "200" POST /api/webhooks/ses 'invalid_payload' \
    -H 'Content-Type: application/json' --data '{}'

  # Outreach digest + Prometheus-metriikat: bearer-avain; ilman avainta 401 (fail closed).
  if [[ -n "${OUTREACH_METRICS_API_KEY:-}" ]]; then
    expect "outreach-digest" "200" GET /api/outreach/digest - -H "Authorization: Bearer $OUTREACH_METRICS_API_KEY"
    expect "outreach-metrics" "200" GET /metrics 'outreach_' -H "Authorization: Bearer $OUTREACH_METRICS_API_KEY"
  else
    expect "outreach-digest" "401" GET /api/outreach/digest -
    # /metrics on /api:n ulkopuolella; 401 erottaa sen UI:n SPA-fallbackista (joka antaisi 200).
    expect "outreach-metrics" "401" GET /metrics -
  fi

  # --- RK9 Custom (RK9-317): sender-avaimen positiivinen polku. 817/831 opetti, että pelkkä 401 ilman
  # avainta ei todista mitään: auth-middleware voi hylätä staattisen avaimen ennen fork-reittiä (#133).
  # limit=1: jonon luku voi tallentaa yhdelle jonossa olevalle viestille unsubscribe-tokenin ja
  # Message-ID:n, jotka sender tallentaisi joka tapauksessa seuraavalla haullaan. Haku myös varaa viestin
  # 5 minuutiksi, joten se lähtee sen verran myöhemmin (RK9-1399). Ei lähetä postia. ---
  if [[ -n "${OUTREACH_SENDER_API_KEY:-}" ]]; then
    expect "outreach-send-queue" "200" GET "/api/outreach/send-queue?limit=1" '"items"' \
      -H "Authorization: Bearer $OUTREACH_SENDER_API_KEY"
  else
    expect "outreach-send-queue" "401" GET "/api/outreach/send-queue?limit=1" -
  fi
  # --- /RK9 Custom ---

  # Unsubscribe: tuntematon token palauttaa aina saman vahvistussivun eikä muuta dataa.
  expect "unsubscribe" "200" GET /u/upgrade-smoke-nonexistent-token 'peruuttanut'

  # Risk management: tokenilla summary 200/403 (yritysrajaus) ja board 200, ilman 200/401/403. 404 = reittiä ei ole mountattu.
  if [[ ${#auth[@]} -gt 0 ]]; then
    expect "risk-summary" "200 403" GET "/api/companies/$company/risks/summary" - "${auth[@]}"
    # Board-reitti (assertBoard): board-tokenilla 403 on auth-regressio, ei yritysrajaus.
    expect "risk-board" "200" GET /api/board/risks - "${auth[@]}"
  else
    expect "risk-summary" "200 401 403" GET "/api/companies/$company/risks/summary" -
    expect "risk-board" "200 401 403" GET /api/board/risks -
  fi
}

check_fork_tests() {
  local list="$REPO_ROOT/doc/upgrade/fork-tests.txt"
  local files=() path
  while IFS= read -r line; do
    [[ -z "$line" || "$line" == \#* ]] && continue
    path="${line%%#*}"
    path="${path%"${path##*[![:space:]]}"}"
    if [[ ! -f "$REPO_ROOT/$path" ]]; then
      fail "fork-testi puuttuu: $path"
      continue
    fi
    # "# ci-only": tiedosto tulkitaan CI:n verify-jobin mukaan (ks. regression-matrix.md).
    if [[ "$line" == *"# ci-only"* && -z "${CI:-}" ]]; then
      echo "skip  $path (ci-only, tulkitaan CI:n mukaan)"
      continue
    fi
    files+=("$path")
  done <"$list"
  if [[ ${#files[@]} -eq 0 ]]; then
    fail "fork-testit: lista on tyhjä"
    return
  fi
  if (cd "$REPO_ROOT" && npx vitest run "${files[@]}"); then
    ok "fork-testit (${#files[@]} tiedostoa)"
  else
    fail "fork-testit: vitest epäonnistui"
  fi
}

echo "upgrade-smoke: repo=$REPO_ROOT"
check_journal
check_ci_runners
if [[ $OFFLINE -eq 0 ]]; then
  echo "upgrade-smoke: BASE_URL=$BASE_URL"
  check_http
fi
[[ $FORK_TESTS -eq 1 ]] && check_fork_tests

echo "upgrade-smoke: $PASS ok, $FAIL epäonnistui"
[[ $FAIL -eq 0 ]]
