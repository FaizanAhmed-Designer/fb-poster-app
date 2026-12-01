#!/usr/bin/env bash
# Back up, pull, rebuild, restart, and refuse to call it done until /ready answers.
# Run from the clone on the VM: bash deploy/oracle/update.sh
set -euo pipefail
cd "$(dirname "$0")"

./backup.sh

cd ../..
git pull --ff-only
cd deploy/oracle

docker compose build app
docker compose up -d

for _ in $(seq 1 45); do
  if curl -fsS -m 3 http://127.0.0.1:8081/ready >/dev/null 2>&1; then
    echo "[update] app is ready"
    exit 0
  fi
  sleep 2
done

echo "[update] app did not become ready; recent logs:" >&2
docker compose logs --tail=80 app >&2
echo "[update] the previous image is still on disk; investigate before retrying" >&2
exit 1
