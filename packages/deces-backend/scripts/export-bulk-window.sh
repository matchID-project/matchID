#!/usr/bin/env bash
set -euo pipefail
umask 077
ulimit -c 0
base=/home/antoinefa/src/matchID/matchID/tmp/bench-cache/bulk-capture-private
scripts=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
[[ -z ${NODE_DEBUG:-} && -z ${NODE_OPTIONS:-} ]]
private_dir() {
  [[ -d $1 && ! -L $1 && -O $1 && $(stat -c %a "$1") == 700 ]]
}
private_dir "$base"
if [[ $# == 6 && $1 == --init ]]; then
  dir=$(mktemp -d "$base/window-XXXXXXXXXXXX")
  exec node "$scripts/extract-bulk-capture.mjs" --context "$2" --init --pod "$3" --uid "$4" --start "$5" --until "$6" --incremental "$dir"
fi
[[ $# -ge 2 && $2 =~ ^window-[a-zA-Z0-9]{12}$ ]]
dir="$base/$2"
private_dir "$dir"
if [[ $1 == --check ]]; then
  [[ $# -le 3 ]]
  exec node "$scripts/check-bulk-window.mjs" "$dir" "$2" "${@:3}" 2>/dev/null
fi
[[ $# == 2 && -n $1 && $1 != --* ]]
# Milliseconds from date(1) so a PATH shim can fix the apparent interval in tests.
# BusyBox date has no %3N, so fall back to bash 5 EPOCHREALTIME.
now_ms() {
  local now
  now=$(date +%s%3N)
  if [[ ! $now =~ ^[0-9]+$ ]]; then
    now=${EPOCHREALTIME/[.,]/}
    now=${now:0:-3}
  fi
  [[ $now =~ ^[0-9]+$ ]]
  echo "$now"
}
# One workstation reader across all windows, from discovery through publication.
exec 9<"$base"
flock -n 9 || { echo 'pollBusy=1' >&2; exit 3; }
started=$(now_ms)
# Whole-poll deadline: 9 s, then SIGKILL after 1 s of grace, for the extractor and its kubectl children.
# Built in bash because BusyBox timeout (CI image) rejects --kill-after and signals only one process.
# Each job gets its own process group (set -m), so the deadline and the cleanup signal whole groups.
# The watchdog group is killed as soon as the poll is reaped.
set -m
node "$scripts/extract-bulk-capture.mjs" --context "$1" --incremental "$dir" </dev/null 2>/dev/null &
poll=$!
(sleep 9; kill -TERM -- "-$poll"; sleep 1; kill -KILL -- "-$poll") </dev/null >/dev/null 2>&1 &
watchdog=$!
set +m
stop_poll() {
  kill -KILL -- "-$watchdog" "-$poll" 2>/dev/null || true
  echo 'pollFailed=1' >&2
  exit 1
}
trap stop_poll INT TERM HUP
status=0
wait "$poll" 2>/dev/null || status=$?
trap - INT TERM HUP
kill -KILL -- "-$watchdog" 2>/dev/null || true
wait "$watchdog" 2>/dev/null || true
if (( status == 4 )); then
  echo 'stopAndRevert=1' >&2
  exit 4
elif (( status != 0 )); then
  echo 'pollFailed=1' >&2
  exit 1
fi
finished=$(now_ms)
previous=$finished
if [[ -f $dir/.last-success ]]; then
  read -r previous < "$dir/.last-success"
fi
echo "$finished" > "$dir/.last-success"
if (( finished - started > 5000 || finished - previous > 15000 )); then
  echo 'pollDelayed=1' >&2
  exit 3
fi
