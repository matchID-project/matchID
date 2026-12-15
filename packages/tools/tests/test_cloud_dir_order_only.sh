#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/../../.." && pwd)"
work_dir="$(mktemp -d "$script_dir/.work-cloud-dir.XXXXXX")"
trap 'rm -rf "$work_dir"' EXIT

mkdir -p "$work_dir/tools/cloud"
cp "$repo_root/packages/tools/Makefile" \
  "$repo_root/packages/tools"/tagfiles.*.version \
  "$repo_root/packages/tools"/artifacts.* \
  "$work_dir/tools/"
printf 'worker\n' > "$work_dir/tools/cloud/SCW.user.first"
printf 'worker\n' > "$work_dir/tools/cloud/SCW.user"
sleep 1
touch "$work_dir/tools/cloud/SCW.sentinel"

make --no-print-directory -s -C "$work_dir/tools" \
  CLOUD=SCW SCW_SSHUSER=ubuntu \
  "$work_dir/tools/cloud/SCW.user.first" \
  "$work_dir/tools/cloud/SCW.user"

actual_first=$(cat "$work_dir/tools/cloud/SCW.user.first")
actual_user=$(cat "$work_dir/tools/cloud/SCW.user")
[ "$actual_first" = "worker" ] || {
  printf 'Expected SCW.user.first to stay worker, got %s\n' "$actual_first" >&2
  exit 1
}
[ "$actual_user" = "worker" ] || {
  printf 'Expected SCW.user to stay worker, got %s\n' "$actual_user" >&2
  exit 1
}

echo "cloud dir order-only prerequisite check: ok"
