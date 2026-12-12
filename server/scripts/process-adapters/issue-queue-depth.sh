#!/usr/bin/env bash
# Process-adapter: alert if any company has too many unattended todo issues.
# Queries Paperclip DB directly.
#
# Env:
#   QUEUE_THRESHOLD     Per-company todo issue count that triggers alert (default 20)
#   SLACK_WEBHOOK_URL   Optional Slack webhook for alerts
#   DATABASE_URL        Required: postgres://user:password@host[:port]/db (RK9-1055: no default password)

set -euo pipefail

# Connection from DATABASE_URL via the repo's scripts/lib-pg-url.sh: the password reaches psql through
# the environment, not argv (RK9-307). Without a valid DATABASE_URL the script exits 2.
# shellcheck source=../../../scripts/lib-pg-url.sh
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/../../../scripts/lib-pg-url.sh"
[ -n "${DATABASE_URL:-}" ] || { echo "issue-queue-depth: DATABASE_URL missing (RK9-1055: no default password)" >&2; exit 2; }
pg_url_env "$DATABASE_URL" >/dev/null || exit 2

THRESHOLD="${QUEUE_THRESHOLD:-20}"

readarray -t rows < <(pg_with "$DATABASE_URL" psql -w -X -t -A -F'|' -c "
SELECT c.name, COUNT(i.id)
FROM companies c
LEFT JOIN issues i ON i.company_id = c.id AND i.status = 'todo'
WHERE c.status NOT IN ('archived', 'paused')
GROUP BY c.name
HAVING COUNT(i.id) >= $THRESHOLD
ORDER BY COUNT(i.id) DESC;
" 2>/dev/null)

if [ ${#rows[@]} -eq 0 ] || [ -z "${rows[0]}" ]; then
  echo "OK: no company over $THRESHOLD unattended todo issues"
  exit 0
fi

echo "Companies over threshold ($THRESHOLD):"
for row in "${rows[@]}"; do
  echo "  $row"
done

if [ -n "${SLACK_WEBHOOK_URL:-}" ]; then
  msg=":bar_chart: Issue queue depth alert (threshold $THRESHOLD):\n"
  for row in "${rows[@]}"; do
    company=$(echo "$row" | cut -d'|' -f1)
    count=$(echo "$row" | cut -d'|' -f2)
    msg+="- *$company*: $count todo issues\n"
  done
  curl -sS -X POST -H "Content-type: application/json" \
    --data "$(printf '{"text":"%s"}' "$msg")" \
    "$SLACK_WEBHOOK_URL" >/dev/null
fi

exit 1
