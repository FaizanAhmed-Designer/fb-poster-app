#!/usr/bin/env bash
# Back up, pull, rebuild, restart, and refuse to call it done until /ready answers.
# Run from the clone on the VM: bash deploy/oracle/update.sh
set -euo pipefail
cd "$(dirname "$0")"

# A clone made from a git bundle has its origin set to the bundle file. The fetch would
# then find nothing and the server would silently stay on old code, so refuse up front.
origin="$(git -C ../.. remote get-url origin 2>/dev/null || true)"
case "$origin" in
  https://*|http://*|ssh://*|git@*|*@*:*) ;;
  *) echo "[update] origin is '$origin', which is not a network remote. Run: git remote set-url origin <repo-url>" >&2; exit 1 ;;
esac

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
