#!/usr/bin/env bash
# Post-deploy checks that can fail: config, containers, schema, storage, TLS and auth.
# Run from deploy/oracle: bash verify.sh
set -uo pipefail
cd "$(dirname "$0")"

[ -f .env ] || { echo "verify: .env is missing in $PWD" >&2; exit 1; }

# Read values instead of sourcing the file: a password containing $ must stay literal.
envval() { sed -n "s/^$1=//p" .env | head -n1 | sed 's/^"//' | sed 's/"$//'; }
DOMAIN="$(envval DOMAIN)"
PUBLIC_USER="$(envval PUBLIC_USER)"
PUBLIC_PASSWORD="$(envval PUBLIC_PASSWORD)"
POSTGRES_USER="$(envval POSTGRES_USER)"
POSTGRES_DB="$(envval POSTGRES_DB)"
BACKUP_PASSPHRASE="$(envval BACKUP_PASSPHRASE)"
BACKUP_REMOTE="$(envval BACKUP_REMOTE)"

fails=0
pass() { printf '  ok   %s\n' "$1"; }
fail() { printf '  FAIL %s\n' "$1"; fails=$((fails + 1)); }
say() { printf '\n== %s ==\n' "$1"; }

say "configuration"
[ -n "${DOMAIN:-}" ] && pass "DOMAIN=$DOMAIN" || fail "DOMAIN is empty"
mode="$(stat -c '%a' .env 2>/dev/null || echo '?')"
case "$mode" in 600|400) pass ".env is mode $mode" ;; *) fail ".env is mode $mode (want 600)" ;; esac
[ -n "${PUBLIC_PASSWORD:-}" ] && pass "PUBLIC_PASSWORD is set" || fail "PUBLIC_PASSWORD is empty (the app will exit 4)"
if [ -d inbox ]; then pass "inbox directory exists"; else fail "inbox directory missing"; fi
if [ -n "${BACKUP_PASSPHRASE:-}" ]; then
  if [ "${#BACKUP_PASSPHRASE}" -ge 16 ]; then pass "backup encryption is on"; else fail "BACKUP_PASSPHRASE is shorter than 16 characters"; fi
else
  fail "BACKUP_PASSPHRASE is empty (dumps would be plaintext)"
fi
if [ -n "${BACKUP_REMOTE:-}" ]; then
  if ! command -v rclone >/dev/null 2>&1; then
    fail "BACKUP_REMOTE is set but rclone is not installed"
  elif timeout 20 rclone lsd "$BACKUP_REMOTE" >/dev/null 2>&1; then
    pass "off-box target $BACKUP_REMOTE is reachable"
  else
    fail "cannot list $BACKUP_REMOTE (run rclone config, then rclone lsd $BACKUP_REMOTE)"
  fi
else
  fail "BACKUP_REMOTE is empty (a backup on the same disk dies with the VM)"
fi

say "containers"
for svc in db app caddy; do
  if docker compose ps --services --filter status=running | grep -qx "$svc"; then
    pass "$svc is running"
  else
    fail "$svc is not running"
  fi
done

say "database"
if docker compose exec -T db pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB" >/dev/null 2>&1; then
  pass "PostgreSQL accepts connections"
else
  fail "PostgreSQL is not ready"
fi
version="$(docker compose exec -T db psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc 'select coalesce(max(version),0) from schema_version' 2>/dev/null | tr -d '[:space:]')"
if [ "${version:-0}" -ge 12 ] 2>/dev/null; then pass "schema is v$version"; else fail "schema version read as '${version:-none}'"; fi

say "storage"
if docker compose exec -T app sh -c 'test -w /data/uploads && touch /data/uploads/.verify && rm /data/uploads/.verify'; then
  pass "/data/uploads is writable"
else
  fail "/data/uploads is not writable"
fi
free_mb="$(df -Pm / | awk 'NR==2 {print $4}')"
if [ "${free_mb:-0}" -gt 1024 ]; then pass "${free_mb} MB free on /"; else fail "${free_mb} MB free on / (under 1 GB)"; fi

say "http"
code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "https://$DOMAIN/health" || true)"
[ "$code" = 200 ] && pass "/health is 200" || fail "/health returned ${code:-nothing}"
code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "https://$DOMAIN/api/queue" || true)"
[ "$code" = 401 ] && pass "/api/queue refuses anonymous access" || fail "/api/queue returned ${code:-nothing} without auth (want 401)"
code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 -u "$PUBLIC_USER:$PUBLIC_PASSWORD" "https://$DOMAIN/api/queue" || true)"
[ "$code" = 200 ] && pass "authenticated /api/queue is 200" || fail "authenticated /api/queue returned ${code:-nothing}"
ready="$(curl -fsS --max-time 10 "https://$DOMAIN/ready" 2>/dev/null || true)"
case "$ready" in *'"ok":true'*) pass "/ready says the database is reachable" ;; *) fail "/ready: ${ready:-no answer}" ;; esac

printf '\n'
if [ "$fails" -eq 0 ]; then
  echo "verify: all checks passed"
else
  echo "verify: $fails check(s) failed" >&2
  exit 1
fi
