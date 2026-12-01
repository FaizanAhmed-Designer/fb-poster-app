#!/usr/bin/env bash
# Docker restarts a crashed container, not a hung one. This probe restarts the app only
# after three consecutive failed readiness checks (about 15 minutes at */5 cron), so a
# single slow query or deploy does not trigger a restart loop.
#
# Cron: */5 * * * * /opt/fb-poster/deploy/oracle/watchdog.sh >> /var/log/fb-poster-watchdog.log 2>&1
set -uo pipefail
cd "$(dirname "$0")"

envval() { sed -n "s/^$1=//p" .env 2>/dev/null | head -n1 | sed 's/^"//' | sed 's/"$//'; }
DOMAIN="$(envval DOMAIN)"
HEALTHCHECKS_PING_URL="$(envval HEALTHCHECKS_PING_URL)"

state="${WATCHDOG_STATE:-/tmp/fb-poster-watchdog.failures}"
fails=0
[ -f "$state" ] && fails="$(cat "$state" 2>/dev/null || echo 0)"

if curl -fsS --max-time 10 http://127.0.0.1:8081/ready >/dev/null 2>&1; then
  echo 0 > "$state"
else
  fails=$((fails + 1))
  echo "$fails" > "$state"
  echo "$(date -Is) readiness failed ($fails/3)"
  if [ "$fails" -ge 3 ]; then
    echo "$(date -Is) restarting app after $fails failed checks"
    docker compose restart app
    echo 0 > "$state"
  fi
fi

# Caddy is the only public door. A hung proxy looks exactly like a dead app from the
# outside while the app itself is healthy, so it gets its own counter and its own restart.
if [ -n "${DOMAIN:-}" ]; then
  public_state="$state.public"
  public_fails=0
  [ -f "$public_state" ] && public_fails="$(cat "$public_state" 2>/dev/null || echo 0)"
  if curl -fsS --max-time 10 "https://$DOMAIN/health" >/dev/null 2>&1; then
    echo 0 > "$public_state"
  else
    public_fails=$((public_fails + 1))
    echo "$public_fails" > "$public_state"
    echo "$(date -Is) public https://$DOMAIN/health failed ($public_fails/3)"
    if [ "$public_fails" -ge 3 ]; then
      echo "$(date -Is) restarting caddy after $public_fails failed public checks"
      docker compose restart caddy
      echo 0 > "$public_state"
    fi
  fi
fi

free_mb="$(df -Pm / | awk 'NR==2 {print $4}')"
if [ "${free_mb:-99999}" -lt 2048 ]; then
  echo "$(date -Is) WARNING: ${free_mb} MB free on /" >&2
fi

# Optional dead-man's switch: an external service alerts when the pings stop.
if [ -n "${HEALTHCHECKS_PING_URL:-}" ]; then
  curl -fsS -m 10 -o /dev/null "$HEALTHCHECKS_PING_URL" || true
fi
