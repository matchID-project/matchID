#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

if [ ! -s tagfiles.version ]; then
  echo "Missing or empty dataprep version input list: tagfiles.version" >&2
  exit 1
fi

checksum=$(
  while IFS= read -r path || [ -n "$path" ]; do
    find "$path" -type f ! -name '*.tar.gz' ! -name '*.pyc' ! -name '.gitignore' -print0 || exit 1
  done < tagfiles.version |
    sort -z | xargs -0 -r cat -- | sha1sum
)
printf '%.8s\n' "$checksum"
