#!/bin/sh
# Builds the home-server service (server/) and installs it over SSH.
# Usage: scripts/deploy-server.sh user@host [ssh options …]
# The database in /var/lib/leseweg is never touched, and nothing is deleted.
set -eu
cd "$(dirname "$0")/.."
target="$1"
shift
mkdir -p .test-runtime/deploy/migrations
node_modules/.bin/esbuild server/index.ts --bundle --platform=node --target=node22 --format=esm --outfile=.test-runtime/deploy/server.mjs
cp worker/migrations/*.sql .test-runtime/deploy/migrations/
cp server/leseweg.service .test-runtime/deploy/
COPYFILE_DISABLE=1 tar --no-xattrs --uid 0 --gid 0 -czf - -C .test-runtime/deploy server.mjs leseweg.service migrations | ssh "$@" "$target" '
  set -eu
  command -v node >/dev/null || sudo DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends nodejs
  sudo mkdir -p /opt/leseweg
  sudo tar -xzf - -C /opt/leseweg --no-same-owner
  sudo install -m 644 /opt/leseweg/leseweg.service /etc/systemd/system/leseweg.service
  sudo systemctl daemon-reload
  sudo systemctl enable --quiet leseweg
  sudo systemctl restart leseweg
  for i in 1 2 3 4 5 6 7 8 9 10; do
    if curl -fsS -m 2 http://127.0.0.1:8787/health 2>/dev/null; then echo " Leseweg läuft"; exit 0; fi
    sleep 1
  done
  sudo journalctl -u leseweg -n 30 --no-pager
  exit 1'
