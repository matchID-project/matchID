#!/usr/bin/env bash
set -euo pipefail

image=$1
if ! docker buildx imagetools inspect "$image" --format '{{json .Manifest}}'; then
  echo "Required registry image manifest unavailable: $image" >&2
  exit 1
fi
