#!/usr/bin/env bash
set -euo pipefail
umask 077
ulimit -c 0
dir=/home/antoinefa/src/matchID/matchID/tmp/bench-cache/bulk-capture-private
scripts=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
[[ -z ${NODE_DEBUG:-} && -z ${NODE_OPTIONS:-} && $# == 1 && -n $1 ]]
[[ -d $dir && ! -L $dir && -O $dir && $(stat -c %a "$dir") == 700 ]]
if [[ $1 == --check ]]; then
  exec node "$scripts/check-bulk-window.mjs" "$dir" 2>/dev/null
fi
exec node "$scripts/extract-bulk-capture.mjs" --context "$1" --incremental "$dir" 2>/dev/null
