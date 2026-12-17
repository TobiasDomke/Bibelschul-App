#!/bin/sh
# Builds the web app and the home-server service and installs both over SSH.
# Usage: scripts/deploy-server.sh user@host [ssh options …]
# The database in /var/lib/leseweg is never touched, and nothing is deleted.
# Before any file is replaced, the server backs it up; without a checked backup
# nothing is installed.
set -eu
cd "$(dirname "$0")/.."
target="$1"
shift
npm run build
mkdir -p .test-runtime/deploy/migrations .test-runtime/deploy/app
node_modules/.bin/esbuild server/index.ts --bundle --platform=node --target=node22 --format=esm --outfile=.test-runtime/deploy/server.mjs
node_modules/.bin/esbuild server/backup-cli.ts --bundle --platform=node --target=node22 --format=esm --outfile=.test-runtime/deploy/backup.mjs
cp worker/migrations/*.sql .test-runtime/deploy/migrations/
cp server/leseweg.service server/leseweg-backup.service server/leseweg-backup.timer server/leseweg-wiederherstellen .test-runtime/deploy/
# Files of earlier versions stay: an open app may still be loading them.
cp -R dist/. .test-runtime/deploy/app/
COPYFILE_DISABLE=1 tar --no-xattrs --uid 0 --gid 0 -czf - -C .test-runtime/deploy server.mjs backup.mjs leseweg.service leseweg-backup.service leseweg-backup.timer leseweg-wiederherstellen migrations app | ssh "$@" "$target" '
  set -eu
  command -v node >/dev/null || sudo DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends nodejs
  # The complete upload first, then a backup with the program it contains: the
  # first time there is none on the server yet. A failure ends the script here.
  upload=$(mktemp -d)
  trap "rm -rf \"$upload\"" EXIT
  cat > "$upload/paket.tar.gz"
  tar -tzf "$upload/paket.tar.gz" > /dev/null
  tar -xzf "$upload/paket.tar.gz" -C "$upload" backup.mjs
  database=$(sudo sh -c "if [ -e /var/lib/private/leseweg/leseweg.db ]; then echo vorhanden; else echo fehlt; fi")
  if [ "$database" = vorhanden ]; then
    sudo node --disable-warning=ExperimentalWarning "$upload/backup.mjs" vor-aufspielen || {
      echo "Keine Sicherung, deshalb nichts aufgespielt. Auf dem Server ist alles unverändert." >&2
      exit 1
    }
  else
    echo "Noch keine Datenbank auf dem Server, also keine Sicherung vor dem Aufspielen."
  fi
  sudo mkdir -p /opt/leseweg
  sudo tar -xzf "$upload/paket.tar.gz" -C /opt/leseweg --no-same-owner
  # Keys for reminders: created once on the server, they never leave it.
  sudo test -s /etc/leseweg.env || sudo node -e "
    const { generateKeyPairSync } = require(\"node:crypto\");
    const jwk = generateKeyPairSync(\"ec\", { namedCurve: \"prime256v1\" }).privateKey.export({ format: \"jwk\" });
    const pub = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, \"base64url\"), Buffer.from(jwk.y, \"base64url\")]).toString(\"base64url\");
    require(\"node:fs\").writeFileSync(\"/etc/leseweg.env\", \"VAPID_PUBLIC_KEY=\" + pub + \"\\nVAPID_PRIVATE_KEY=\" + jwk.d + \"\\n\", { mode: 0o600, flag: \"wx\" });"
  sudo install -m 644 /opt/leseweg/leseweg.service /etc/systemd/system/leseweg.service
  sudo install -d -m 700 /var/backups/leseweg
  sudo install -m 644 /opt/leseweg/leseweg-backup.service /opt/leseweg/leseweg-backup.timer /etc/systemd/system/
  sudo install -m 755 /opt/leseweg/leseweg-wiederherstellen /usr/local/sbin/leseweg-wiederherstellen
  sudo systemctl daemon-reload
  sudo systemctl enable --quiet leseweg
  sudo systemctl restart leseweg
  restarts() { systemctl show --property=NRestarts --value leseweg; }
  before=$(restarts)
  deadline=$(($(date +%s) + 120))
  sudo systemctl enable --quiet leseweg-backup.timer
  sudo systemctl restart leseweg-backup.timer
  # A slow start is fine, it takes longer with every version. After a crash
  # systemd starts the service again and counts it; twice is a real failure.
  echo "Dienst startet, das kann bis zu 120 Sekunden dauern …"
  until curl -fsS -m 2 http://127.0.0.1:8787/health 2>/dev/null; do
    problem=""
    if [ "$(restarts)" -ge "$((before + 2))" ]; then
      problem="der Dienst ist beim Start zweimal abgestürzt"
    elif [ "$(date +%s)" -ge "$deadline" ]; then
      problem="der Dienst hat nicht innerhalb von 120 Sekunden geantwortet"
    fi
    if [ -n "$problem" ]; then
      sudo journalctl -u leseweg -n 30 --no-pager || true
      echo "Die neuen Dateien sind schon aufgespielt, aber $problem." >&2
      exit 1
    fi
    sleep 1
  done
  echo " Leseweg läuft"'
