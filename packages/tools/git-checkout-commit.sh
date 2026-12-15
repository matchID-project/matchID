#!/usr/bin/env bash
set -euo pipefail

repo=$1
path=$2
commit=$3
if [[ ! "$commit" =~ ^[0-9a-f]{40}$ ]]; then
  echo "Expected a full commit SHA, got '$commit'" >&2
  exit 1
fi

if [ ! -e "$path/.git" ]; then
  git init -q "$path"
fi
git -C "$path" fetch --no-tags "$repo" "$commit"
git -C "$path" checkout --detach "$commit"
if [ "$(git -C "$path" rev-parse HEAD)" != "$commit" ]; then
  echo "HEAD in $path does not match $commit" >&2
  exit 1
fi
