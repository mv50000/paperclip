#!/usr/bin/env bash
# Process-adapter: alert if any company has too many unattended todo issues.
# Queries Paperclip DB directly.
#
# Env:
#   QUEUE_THRESHOLD     Per-company todo issue count that triggers alert (default 20)
#   SLACK_WEBHOOK_URL   Optional Slack webhook for alerts
#   DATABASE_URL        Required: postgres://user:password@host[:port]/db (RK9-1055: no default password)

set -euo pipefail

# shellcheck source=lib-pg-url.sh
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/lib-pg-url.sh"
pa_pg_check || exit 2

THRESHOLD="${QUEUE_THRESHOLD:-20}"

readarray -t rows < <(pa_psql -t -A -F'|' -c "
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
