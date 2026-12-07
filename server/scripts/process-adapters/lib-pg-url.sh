# shellcheck shell=bash
# lib-pg-url.sh — psql-kutsu process-adapter-skripteille ilman salasanaa skriptissä (RK9-1055).
#
# Yhteys tulee muuttujasta DATABASE_URL (postgres://user:password@host[:port]/db). Oletusarvoa ei ole:
# Paperclip-kannan vanha salasana kierrettiin 7.12.2026, eikä sitä saa kovakoodata.
# Salasana annetaan psql:lle PGPASSWORD-muuttujana kutsun omassa ympäristössä, ei argv:ssä
# (/proc/<pid>/cmdline näkyy muille käyttäjille).
#
# Käyttö:
#   . "$(dirname "${BASH_SOURCE[0]}")/lib-pg-url.sh"
#   pa_pg_check || exit 2
#   pa_psql -t -A -c "SELECT 1"

PA_PG_URL_RE='^postgres(ql)?://([^:@/]+)(:([^@]*))?@([^:/?]+)(:([0-9]+))?/([^?]+)'

# pa_pg_check: palauttaa 0, jos DATABASE_URL on jäsennettävissä; muuten virhe stderriin ja 2.
pa_pg_check() {
  [[ ${DATABASE_URL:-} =~ $PA_PG_URL_RE ]] && return 0
  echo "process-adapter: DATABASE_URL puuttuu tai ei ole muotoa postgres://user:password@host[:port]/db (RK9-1055)" >&2
  return 2
}

# pa_pct_decode <s>: purkaa URL:n %XX-koodauksen.
pa_pct_decode() { local s="${1//+/ }"; printf '%b' "${s//%/\\x}"; }

# pa_psql [psql-argumentit...]: psql DATABASE_URL:n kantaan.
pa_psql() {
  pa_pg_check || return 2
  local user="${BASH_REMATCH[2]}" pw="${BASH_REMATCH[4]}" host="${BASH_REMATCH[5]}" port="${BASH_REMATCH[7]:-5432}" db="${BASH_REMATCH[8]}"
  PGPASSWORD="$(pa_pct_decode "$pw")" psql -w -X -h "$host" -p "$port" -U "$(pa_pct_decode "$user")" -d "$(pa_pct_decode "$db")" "$@"
}
