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
if [[ $# == 1 && $1 == --init ]]; then
  dir=$(mktemp -d "$base/window-XXXXXXXXXXXX")
  basename "$dir"
  exit 0
fi
[[ $# -ge 2 && $2 =~ ^window-[a-zA-Z0-9]{12}$ ]]
dir="$base/$2"
private_dir "$dir"
if [[ $1 == --check ]]; then
  [[ $# -le 3 ]]
  exec node "$scripts/check-bulk-window.mjs" "$dir" "$2" "${@:3}" 2>/dev/null
fi
[[ $# == 2 && -n $1 && $1 != --* ]]
# One workstation reader across all windows, from discovery through publication.
exec 9<"$base"
flock -n 9 || { echo 'pollBusy=1' >&2; exit 3; }
started=$(date +%s%3N)
if ! timeout --kill-after=1s 9s node "$scripts/extract-bulk-capture.mjs" --context "$1" --incremental "$dir" 2>/dev/null; then
  echo 'pollFailed=1' >&2
  exit 1
fi
finished=$(date +%s%3N)
previous=$finished
if [[ -f $dir/.last-success ]]; then
  read -r previous < "$dir/.last-success"
fi
echo "$finished" > "$dir/.last-success"
if (( finished - started > 5000 || finished - previous > 15000 )); then
  echo 'pollDelayed=1' >&2
  exit 3
fi
