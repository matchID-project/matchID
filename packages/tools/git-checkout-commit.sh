#!/usr/bin/env bash
set -euo pipefail

repo=$1
path=$2
commit=$3
allow_generated_files=${4:-false}
if [[ ! "$commit" =~ ^[0-9a-f]{40}$ ]]; then
  echo "Expected a full commit SHA, got '$commit'" >&2
  exit 1
fi

if [ ! -e "$path/.git" ]; then
  git init -q "$path"
fi

tracked_changes=$(git -C "$path" status --porcelain --untracked-files=no)
if [ -n "$tracked_changes" ]; then
  printf 'Tracked changes in worker checkout %s:\n%s\n' "$path" "$tracked_changes" >&2
  exit 1
fi

if [ "$allow_generated_files" != true ]; then
  # Include ignored files, which can also override Make and Compose inputs.
  untracked_files=$(git -C "$path" ls-files --others --directory --no-empty-directory)
  if [ -n "$untracked_files" ]; then
    printf 'Untracked files in worker checkout %s:\n%s\n' "$path" "$untracked_files" >&2
    exit 1
  fi
fi

git -C "$path" fetch --no-tags "$repo" "$commit"
git -C "$path" checkout --no-overwrite-ignore --detach "$commit"
if [ "$(git -C "$path" rev-parse HEAD)" != "$commit" ]; then
  echo "HEAD in $path does not match $commit" >&2
  exit 1
fi
