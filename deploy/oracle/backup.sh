#!/usr/bin/env bash
# Nightly database dump: verified, encrypted, and optionally copied off the VM.
# Cron: 15 3 * * * /opt/fb-poster/deploy/oracle/backup.sh >> /var/log/fb-poster-backup.log 2>&1
#
# A dump contains Facebook access tokens. With BACKUP_PASSPHRASE set the file on disk
# is AES-256 encrypted and the plaintext is removed only after the ciphertext decrypts
# back to a valid gzip stream. BACKUP_REMOTE copies the result through rclone; without
# it the backup stays on the same disk, which does not survive losing the instance.
set -euo pipefail
cd "$(dirname "$0")"

[ -f .env ] || { echo "backup: .env is missing in $PWD" >&2; exit 1; }

# Read values instead of sourcing the file: a password containing $ or a backtick must
# stay literal, not be expanded by the shell (or executed).
envval() { sed -n "s/^$1=//p" .env | head -n1 | sed 's/^"//' | sed 's/"$//'; }

POSTGRES_USER="$(envval POSTGRES_USER)"
POSTGRES_DB="$(envval POSTGRES_DB)"
POSTGRES_PASSWORD="$(envval POSTGRES_PASSWORD)"
BACKUP_PASSPHRASE="$(envval BACKUP_PASSPHRASE)"
BACKUP_REMOTE="$(envval BACKUP_REMOTE | sed 's:/*$::')"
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

upload="$out"
if [ -n "$BACKUP_PASSPHRASE" ]; then
  if [ "${#BACKUP_PASSPHRASE}" -lt 16 ]; then
    echo "backup: BACKUP_PASSPHRASE must be at least 16 characters" >&2
    exit 1
  fi
  # -pass env: reads an exported variable, so the secret never appears in argv.
  export BACKUP_PASSPHRASE
  enc="$out.enc"
  openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -in "$out" -out "$enc" -pass env:BACKUP_PASSPHRASE
  chmod 600 "$enc"
  # Prove the ciphertext decrypts to the gzip stream before deleting the plaintext.
  # A truncated write here would otherwise destroy the only good copy.
  if ! openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -in "$enc" -pass env:BACKUP_PASSPHRASE | gzip -t; then
    echo "backup: encrypted dump did not verify - keeping the plaintext" >&2
    rm -f "$enc"
    exit 1
  fi
  unset BACKUP_PASSPHRASE
  rm -f "$out"
  upload="$enc"
fi

if [ -n "$BACKUP_REMOTE" ]; then
  command -v rclone >/dev/null || { echo "backup: BACKUP_REMOTE is set but rclone is not installed (sudo apt-get install -y rclone)" >&2; exit 1; }
  rclone copyto --retries 3 --contimeout 15s "$upload" "$BACKUP_REMOTE/$(basename "$upload")"
  echo "backup: uploaded $BACKUP_REMOTE/$(basename "$upload")"
else
  echo "backup: BACKUP_REMOTE is empty - this copy is on the same VM"
fi

find "$dest" -maxdepth 1 \( -name 'fb_poster-*.sql.gz' -o -name 'fb_poster-*.sql.gz.enc' \) -mtime +7 -delete
echo "backup: $upload ($(du -h "$upload" | cut -f1))"
