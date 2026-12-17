#!/bin/bash
# Sets up the automatic backup pull for the current Mac user. Safe to repeat.
# Usage: scripts/mac/install.sh user@host [ssh key file]
# Without arguments, an existing setup is updated and keeps its settings.
# Everything is copied out of the project: background jobs may not read the
# Desktop or network volumes.
set -euo pipefail
umask 077
export PATH=/usr/bin:/bin:/usr/sbin:/sbin

source_dir=$(cd "$(dirname "$0")" && pwd -P)
label=${LESEWEG_LABEL:-de.leseweg.sicherung-abholen}
launchctl=${LESEWEG_LAUNCHCTL:-/bin/launchctl}
base="$HOME/Library/Application Support/Leseweg"
log_file="$HOME/Library/Logs/Leseweg/sicherung-abholen.log"
agent="$HOME/Library/LaunchAgents/$label.plist"
domain="gui/$(id -u)"

fail() {
  echo "$*" >&2
  exit 1
}

[ "$(uname)" = Darwin ] || fail "Das geht nur auf dem Mac."
[ "$(id -u)" -ne 0 ] || fail "Bitte ohne sudo ausführen."
for tool in ssh ssh-keygen tar shasum sqlite3 plutil osascript lockf timeout; do
  command -v "$tool" >/dev/null || fail "Es fehlt das Programm $tool."
done

if [ $# -gt 0 ]; then
  ssh_target=$1
  ssh_key=${2:-$HOME/.ssh/id_ed25519_zenserver}
  known_hosts="$HOME/.ssh/known_hosts"
  [[ $ssh_target =~ ^[A-Za-z0-9._-]+@[A-Za-z0-9.:_-]+$ ]] || fail "Aufruf: scripts/mac/install.sh benutzer@server [schlüsseldatei]"
  [ -r "$ssh_key" ] || fail "Schlüsseldatei nicht gefunden: $ssh_key"
  ssh_key="$(cd "$(dirname "$ssh_key")" && pwd -P)/$(basename "$ssh_key")"
  ssh-keygen -F "${ssh_target#*@}" -f "$known_hosts" >/dev/null 2>&1 ||
    fail "Der Server ist noch unbekannt. Bitte einmal von Hand verbinden: ssh -i '$ssh_key' $ssh_target"
elif [ ! -f "$base/abholung.conf" ]; then
  fail "Aufruf: scripts/mac/install.sh benutzer@server [schlüsseldatei]"
fi

mkdir -p "$base/Status" "$base/Sicherungen" "$(dirname "$log_file")"
mkdir -p "$(dirname "$agent")"
chmod 700 "$base" "$base/Status" "$base/Sicherungen"

if [ $# -gt 0 ]; then
  {
    echo "# Geschrieben von scripts/mac/install.sh"
    printf '%s=%q\n' ssh_target "$ssh_target" ssh_key "$ssh_key" known_hosts "$known_hosts" log_file "$log_file"
  } >"$base/abholung.conf.neu"
  mv -f "$base/abholung.conf.neu" "$base/abholung.conf"
fi

install -m 700 "$source_dir/pull-backups.sh" "$base/sicherung-abholen.sh.neu"
mv -f "$base/sicherung-abholen.sh.neu" "$base/sicherung-abholen.sh"

install -m 600 "$source_dir/leseweg-backup-pull.plist" "$base/agent.neu"
plutil -replace Label -string "$label" "$base/agent.neu"
plutil -insert ProgramArguments.0 -string "$base/sicherung-abholen.sh" "$base/agent.neu"
plutil -lint -s "$base/agent.neu"
chmod 644 "$base/agent.neu"
# Files written from within an app such as Claude are marked as quarantined, and
# launchd refuses those. Both were just made here from the project's own files.
for file in "$base/agent.neu" "$base/sicherung-abholen.sh"; do
  xattr -d com.apple.quarantine "$file" 2>/dev/null || true
done

first=0
[ -s "$base/Status/installiert" ] || first=1
"$launchctl" bootout "$domain/$label" 2>/dev/null || true
mv -f "$base/agent.neu" "$agent"
# The previous job may need a moment to go away.
attempt=1
until problem=$("$launchctl" bootstrap "$domain" "$agent" 2>&1); do
  [ "$attempt" -lt 10 ] || fail "macOS hat den Hintergrunddienst nicht angenommen: $problem"
  attempt=$((attempt + 1))
  sleep 1
done

# Without any backup yet, the reminder counts from the first installation. The
# notification makes macOS ask for permission now and not in an emergency.
if [ "$first" -eq 1 ]; then
  date +%s >"$base/Status/installiert"
  "$base/sicherung-abholen.sh" --mitteilung-testen || true
fi

fdesetup status 2>/dev/null | grep -q 'FileVault is On' ||
  echo "Achtung: FileVault ist aus. Die Sicherungen enthalten geheime Schlüssel und liegen unverschlüsselt auf der Festplatte."
echo "Eingerichtet. Die erste Abholung läuft gerade."
echo "Sicherungen: $base/Sicherungen"
echo "Protokoll:   $log_file"
