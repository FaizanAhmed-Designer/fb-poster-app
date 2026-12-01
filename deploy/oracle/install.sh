#!/usr/bin/env bash
# One-time host preparation for an Ubuntu 24.04 Oracle Always Free VM.
# Run as root from the repository root after cloning: sudo bash deploy/oracle/install.sh
#
# Oracle's Ubuntu images ship iptables rules that REJECT everything except SSH. Opening
# the ports in the OCI Security List is not enough on its own; the rules here are the
# guest half, and netfilter-persistent is what makes them survive a reboot.
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "run with sudo: sudo bash $0" >&2
  exit 1
fi

apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y \
  docker.io docker-compose-v2 iptables-persistent curl ca-certificates openssl rclone

systemctl enable --now docker

# Insert before the image's REJECT rule instead of appending after it.
for port in 80 443; do
  if iptables -C INPUT -p tcp --dport "$port" -m conntrack --ctstate NEW -j ACCEPT 2>/dev/null; then
    echo "[install] port $port already open"
  else
    iptables -I INPUT 4 -p tcp --dport "$port" -m conntrack --ctstate NEW -j ACCEPT
    echo "[install] opened port $port"
  fi
done
netfilter-persistent save

if [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != "root" ]; then
  usermod -aG docker "$SUDO_USER"
  echo "[install] $SUDO_USER added to the docker group (log out and back in to use it)"
fi

mkdir -p "$(dirname "$0")/inbox"
chown 1000:1000 "$(dirname "$0")/inbox" || true

echo
echo "[install] docker $(docker --version | cut -d' ' -f3 | tr -d ,)"
echo "[install] compose $(docker compose version --short)"
echo "[install] next: cp deploy/oracle/.env.example deploy/oracle/.env, edit it, then"
echo "[install]       cd deploy/oracle && docker compose up -d --build"
