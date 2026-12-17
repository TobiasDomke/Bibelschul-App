#!/bin/bash
# Removes the automatic backup pull. The backups themselves stay on this Mac.
set -euo pipefail
export PATH=/usr/bin:/bin:/usr/sbin:/sbin

label=${LESEWEG_LABEL:-de.leseweg.sicherung-abholen}
launchctl=${LESEWEG_LAUNCHCTL:-/bin/launchctl}
base="${HOME:?}/Library/Application Support/Leseweg"
logs="${HOME:?}/Library/Logs/Leseweg"

"$launchctl" bootout "gui/$(id -u)/$label" 2>/dev/null || true
rm -f "${HOME:?}/Library/LaunchAgents/${label:?}.plist"
rm -f "${base:?}/sicherung-abholen.sh" "${base:?}/abholung.conf" "${base:?}/.sperre"
rm -rf "${base:?}/Arbeit" "${base:?}/Status"
rm -f "${logs:?}/sicherung-abholen.log"
rmdir "$logs" 2>/dev/null || true

echo "Die automatische Abholung ist entfernt."
[ ! -d "$base/Sicherungen" ] || echo "Die Sicherungen bleiben liegen: $base/Sicherungen"
