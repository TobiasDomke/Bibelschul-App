#!/bin/bash
# Fetches the home server's backups to this Mac and checks each one before keeping it.
# install.sh copies this file next to its settings (abholung.conf); it only runs from there.
# The server is only read. Exit status: 0 fine, 1 problem, 2 server unreachable.
set -uo pipefail
umask 077
export PATH=/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=C

base=$(cd "$(dirname "$0")" && pwd -P) || exit 1
if [ ! -f "$base/abholung.conf" ]; then
  echo "Nicht eingerichtet. Bitte zuerst scripts/mac/install.sh ausführen." >&2
  exit 1
fi

# Defaults; abholung.conf sets ssh_target, ssh_key, known_hosts and log_file.
ssh_bin=/usr/bin/ssh
notify_bin=/usr/bin/osascript
remote_root=/var/backups/leseweg
retry_waits="20 60 120" # the network needs a moment after login or wake
list_limit=60
fetch_limit=900
log_limit=200000
stale_days=3
# shellcheck source=/dev/null
. "$base/abholung.conf"

store="$base/Sicherungen"
state="$base/Status"
work="$base/Arbeit" # same volume as the store, so the final rename is atomic
folders="taeglich woechentlich vor-aufspielen"
pattern='^leseweg-[0-9]{4}(0[1-9]|1[0-2])(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3])[0-5][0-9][0-5][0-9]Z\.tar\.gz$'
child=""

say() {
  printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >>"$log_file"
  printf '%s\n' "$*"
}

notify() {
  timeout 30 "$notify_bin" -e 'on run argv' \
    -e 'display notification (item 1 of argv) with title "Leseweg-Sicherung"' \
    -e 'end run' "$1" >/dev/null 2>&1
}

keep_count() {
  case "$1" in
    taeglich) echo 30 ;;
    woechentlich) echo 26 ;;
    vor-aufspielen) echo 10 ;;
  esac
}

# Passes on real backup names only. Dates in the future would otherwise push
# out good backups and silence the reminder.
valid_names() {
  local name stamp
  while IFS= read -r name; do
    [[ $name =~ $pattern ]] || continue
    stamp=${name#leseweg-}
    [[ ${stamp%.tar.gz} > $latest_allowed ]] || printf '%s\n' "$name"
  done
}

local_names() {
  local file
  for file in "$store/$1"/leseweg-*.tar.gz; do
    if [ -f "$file" ] && [ ! -L "$file" ]; then printf '%s\n' "${file##*/}"; fi
  done | valid_names
}

remote_names() {
  sed -n "s|^$remote_root/$1/||p" "$work/liste" | valid_names
}

# Missing backups among the newest ones. Counting both sides keeps a file that
# was just cleaned up here from being fetched again and again.
missing_names() {
  local name
  { remote_names "$1"; local_names "$1"; } | sort -ru | sed -n "1,$(keep_count "$1")p" |
    while IFS= read -r name; do
      [ -e "$store/$1/$name" ] || [ -L "$store/$1/$name" ] || printf '%s\n' "$name"
    done
}

# remote <seconds> <output file> <command>; never asks anything and ignores ~/.ssh/config.
remote() {
  local status
  timeout -k 10 "$1" "$ssh_bin" -F /dev/null -n -T -i "$ssh_key" \
    -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes \
    -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=\"$known_hosts\"" -o UpdateHostKeys=no \
    -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
    -o ClearAllForwardings=yes -o LogLevel=ERROR \
    "$ssh_target" "$3" >"$2" 2>"$work/ssh-fehler" 9>&- &
  child=$!
  wait "$child"
  status=$?
  child=""
  return "$status"
}

# 255 is ssh's own failure; 124 and 137 come from the time limit.
connection_lost() { [ "$1" -eq 255 ] || [ "$1" -eq 124 ] || [ "$1" -eq 137 ]; }

# The closing marker proves that the list is complete.
list_remote() {
  local status pause
  for pause in $retry_waits ""; do
    remote "$list_limit" "$work/liste" "
      sudo -n true || exit 3
      if sudo -n test -d '$remote_root'; then
        sudo -n find '$remote_root' -mindepth 2 -maxdepth 2 -type f -name 'leseweg-*.tar.gz' -print || exit 4
      fi
      echo ENDE"
    status=$?
    if [ "$status" -eq 0 ]; then
      [ "$(tail -n 1 "$work/liste")" = ENDE ] && return 0
      say "Die Liste vom Server ist unvollständig."
      return 1
    elif ! connection_lost "$status"; then
      say "Der Server konnte die Sicherungen nicht auflisten (Status $status)."
      return 1
    elif grep -q -i 'host key verification failed' "$work/ssh-fehler"; then
      say "Der Host-Schlüssel des Servers ist unbekannt oder hat sich geändert."
      return 1
    elif grep -q -i 'permission denied' "$work/ssh-fehler"; then
      say "Der Server lehnt den SSH-Schlüssel ab."
      return 1
    fi
    if [ -n "$pause" ]; then
      sleep "$pause" 9>&- &
      child=$!
      wait "$child"
      child=""
    fi
  done
  say "Server nicht erreichbar."
  return 2
}

# Sets $problem when the archive is not a complete, healthy backup.
verify() {
  local archive=$1 content="$work/inhalt" sums
  rm -rf "${content:?}"
  mkdir "$content" || { problem="kein Platz zum Prüfen"; return 1; }
  if ! tar -tvzf "$archive" >"$content/eintraege" 2>/dev/null ||
    ! tar -tzf "$archive" >"$content/namen" 2>/dev/null; then
    problem="Archiv unvollständig oder unlesbar"
    return 1
  fi
  if [ "$(sort "$content/namen")" != $'leseweg.db\nleseweg.env\nmanifest.json' ] ||
    [ "$(cut -c1 "$content/eintraege")" != $'-\n-\n-' ]; then
    problem="unerwarteter Inhalt im Archiv"
    return 1
  fi
  # Extracting to stdout never writes paths or links from the archive.
  if ! tar -xOzf "$archive" manifest.json >"$content/manifest.json" 2>/dev/null ||
    ! tar -xOzf "$archive" leseweg.db >"$content/leseweg.db" 2>/dev/null; then
    problem="Archiv ließ sich nicht entpacken"
    return 1
  fi
  sums=$(cd "$content" && sqlite3 -batch -init /dev/null :memory: "
    with manifest(m) as (select cast(readfile('manifest.json') as text))
    select lower(json_extract(m, '\$.files.\"leseweg.db\"')) || ' ' || lower(json_extract(m, '\$.files.\"leseweg.env\"'))
    from manifest where json_extract(m, '\$.format') = 1
      and json_extract(m, '\$.reason') in ('taeglich', 'woechentlich', 'vor-aufspielen')" 2>/dev/null)
  if ! [[ $sums =~ ^[0-9a-f]{64}\ [0-9a-f]{64}$ ]]; then
    problem="manifest.json unvollständig oder unbekanntes Format"
    return 1
  fi
  # The keys are only piped through, never written to disk unpacked.
  if [ "$sums" != "$(shasum -a 256 <"$content/leseweg.db" | cut -d ' ' -f 1) $(tar -xOzf "$archive" leseweg.env 2>/dev/null | shasum -a 256 | cut -d ' ' -f 1)" ]; then
    problem="Prüfsumme stimmt nicht"
    return 1
  fi
  # An empty file also passes integrity_check, so there must be tables too.
  if [ "$(cd "$content" && sqlite3 -batch -init /dev/null 'file:leseweg.db?immutable=1' \
    'pragma integrity_check; select count(*) > 0 from sqlite_schema' 2>/dev/null)" != $'ok\n1' ]; then
    problem="Datenbank beschädigt"
    return 1
  fi
}

# Returns 2 when the connection broke, so that the run stops there.
fetch() {
  local folder=$1 name=$2 part="$work/$2.teil" status
  remote "$fetch_limit" "$part" "sudo -n cat '$remote_root/$folder/$name'"
  status=$?
  if connection_lost "$status"; then
    say "Übertragung abgebrochen: $folder/$name"
    return 2
  elif [ "$status" -ne 0 ]; then
    say "Übertragung fehlgeschlagen: $folder/$name"
    return 1
  fi
  if ! verify "$part"; then
    say "Nicht übernommen: $folder/$name ($problem)"
    rm -rf "${part:?}" "${work:?}/inhalt"
    return 1
  fi
  rm -rf "${work:?}/inhalt"
  sync # a power cut must not leave an empty file under the final name
  if ! chmod 600 "$part" || ! mv -n "$part" "$store/$folder/$name" || [ -e "$part" ]; then
    say "Konnte nicht gespeichert werden: $folder/$name"
    return 1
  fi
  say "Abgeholt und geprüft: $folder/$name"
}

prune() {
  local folder=$1 name
  local_names "$folder" | sort -r | sed "1,$(keep_count "$folder")d" | while IFS= read -r name; do
    rm -f -- "${store:?}/${folder:?}/${name:?}" && say "Alte Sicherung entfernt: $folder/$name"
  done
}

pull() {
  local folder name fetched total=0 result=0
  list_remote || return
  if [ "$(wc -l <"$work/liste")" -eq 1 ]; then
    say "Auf dem Server liegen noch keine Sicherungen."
    return 0
  fi
  for folder in $folders; do
    fetched=0
    while IFS= read -r name <&3; do
      fetch "$folder" "$name"
      case $? in
        0) fetched=$((fetched + 1)) ;;
        2) result=2; break ;;
        *) result=1 ;;
      esac
    done 3< <(missing_names "$folder")
    # Nothing is deleted unless this run brought in a checked backup.
    [ "$fetched" -eq 0 ] || prune "$folder"
    total=$((total + fetched))
    [ "$result" -ne 2 ] || return 2
  done
  [ "$result" -ne 0 ] || [ "$total" -ne 0 ] || say "Nichts Neues."
  return "$result"
}

# Reminds at most once a day when the newest checked backup is too old.
remind() {
  local folder newest since now days today text
  newest=$(for folder in $folders; do local_names "$folder"; done | sort | tail -n 1)
  now=$(date +%s)
  if [ -n "$newest" ]; then
    newest=${newest#leseweg-}
    since=$(date -j -u -f '%Y%m%dT%H%M%SZ' "${newest%.tar.gz}" +%s)
  else
    since=$(cat "$state/installiert" 2>/dev/null)
    if ! [[ $since =~ ^[0-9]+$ ]]; then
      since=$now
      echo "$now" >"$state/installiert"
    fi
  fi
  [ $((now - since)) -gt $((stale_days * 86400)) ] || return 0
  today=$(date +%Y-%m-%d)
  [ "$(cat "$state/erinnert" 2>/dev/null)" != "$today" ] || return 0
  days=$(((now - since) / 86400))
  if [ "$1" -eq 2 ]; then
    text="Seit $days Tagen keine neue Sicherung. Ist der Heimserver an und Tailscale auf diesem Mac verbunden?"
  else
    text="Seit $days Tagen keine neue Sicherung, obwohl der Heimserver antwortet. Näheres im Protokoll ${log_file##*/}."
  fi
  # Noted first: if that fails, staying silent beats reminding every few hours.
  echo "$today" >"$state/erinnert" || return 0
  if notify "$text"; then
    say "Mitteilung gesendet: $text"
  else
    rm -f "${state:?}/erinnert"
    say "Mitteilung ließ sich nicht senden: $text"
  fi
}

if [ "${1:-}" = --mitteilung-testen ]; then
  notify "Sicherungen vom Heimserver landen ab jetzt automatisch auf diesem Mac."
  exit
fi

mkdir -p "$state" "$(dirname "$log_file")" || exit 1
# The lock ends with the script, however that ends.
exec 9>"$base/.sperre" || exit 1
if ! lockf -s -t 0 9; then
  echo "Eine Abholung läuft schon."
  exit 0
fi
trap 'rm -rf "${work:?}"' EXIT
trap '[ -z "$child" ] || kill "$child" 2>/dev/null; exit 143' TERM INT HUP
rm -rf "${work:?}" # left over from a run that was killed
mkdir "$work" || exit 1
for folder in $folders; do
  mkdir -p "$store/$folder" && chmod 700 "$store/$folder" || exit 1
done
chmod 700 "$base" "$store" "$state"

if [ -f "$log_file" ] && [ "$(wc -c <"$log_file")" -gt "$log_limit" ]; then
  tail -n 500 "$log_file" >"$work/protokoll" && cat "$work/protokoll" >"$log_file"
fi

latest_allowed=$(date -u -v+1d +%Y%m%dT%H%M%SZ)
problem=""
pull
result=$?
remind "$result"
exit "$result"
