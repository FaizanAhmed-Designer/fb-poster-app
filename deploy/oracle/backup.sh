#!/usr/bin/env bash
# Nightly database dump, kept on the host and pruned after 7 days.
# Cron: 15 3 * * * /opt/fb-poster/deploy/oracle/backup.sh >> /var/log/fb-poster-backup.log 2>&1
#
# A dump contains Facebook access tokens in plaintext. It is chmod 600 and should be
# copied off the VM (encrypted) if you care about losing the boot volume.
set -euo pipefail
cd "$(dirname "$0")"

set -a
# shellcheck disable=SC1091
. ./.env
set +a

: "${POSTGRES_USER:?POSTGRES_USER missing from .env}"
: "${POSTGRES_DB:?POSTGRES_DB missing from .env}"

dest="${BACKUP_HOST_DIR:-../../backups}"
mkdir -p "$dest"
chmod 700 "$dest"

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
out="$dest/fb_poster-$stamp.sql.gz"

docker compose exec -T -e PGPASSWORD="${POSTGRES_PASSWORD:-}" db \
  pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -F p | gzip -9 > "$out"
gzip -t "$out"
chmod 600 "$out"

find "$dest" -maxdepth 1 -name 'fb_poster-*.sql.gz' -mtime +7 -delete
echo "backup: $out ($(du -h "$out" | cut -f1))"
