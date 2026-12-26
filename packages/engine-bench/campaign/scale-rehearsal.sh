#!/usr/bin/env bash
# Workstation entry point. The supervisor starts --worker in its own process group.
set -Eeuo pipefail
umask 077
B=$(cd -- "$(dirname -- "$0")" && pwd -P)
. "$B/pair-config.sh"
worker=0
if [[ ${1:-} == --worker ]]; then worker=1; shift; fi
[[ $# == 4 || $# == 6 ]] &&
  [[ $1 =~ ^(small|full)$ && $2 == --local-image ]] ||
  pair_error 'usage: scale-rehearsal.sh small|full --local-image SHA256 REVISION [--index-only REPEATS]'
export PAIR_SCALE_STEP=$1 PAIR_SURCH_IMAGE_ID=$3 PAIR_SURCH_REVISION=$4
export PAIR_SCALE_REPEATS=1 PAIR_SCALE_INDEX_ONLY=0
if [[ $# == 6 ]]; then
  [[ $5 == --index-only && $6 =~ ^([1-9]|[1-9][0-9])$ ]] ||
    pair_error '--index-only requires a repeat count from 1 to 99'
  export PAIR_SCALE_INDEX_ONLY=1 PAIR_SCALE_REPEATS=$6
fi
pair_select_image
[[ -z ${VM_SLOT:-} && -z ${VM_ROLE:-} && ${BENCH_PROFILE:-scale} == scale &&
   ${DOCKER_CONTEXT:-} == kiri && $EUID != 0 && -z ${DOCKER_HOST:-} ]] ||
  pair_error 'scale requires a non-root user on kiri with no VM slot and DOCKER_HOST unset'
[[ $(docker context inspect kiri --format "{{.Endpoints.docker.Host}}") == unix:///run/kiri/docker.sock ]] ||
  pair_error 'scale requires the kiri Unix socket'
read -r daemon docker_root < <(docker info --format "{{.Name}} {{.DockerRootDir}}")
[[ $daemon == kiri && $docker_root == /* ]] || pair_error 'scale requires the local kiri daemon'
common=$(git -C "$B" rev-parse --path-format=absolute --git-common-dir)
main=$(dirname "$common")
mkdir -p "$B/../../../tmp"
base=$(cd "$B/../../../tmp" && pwd -P)
root_device=$(findmnt -rn -T / -o MAJ:MIN)
[[ $base == /home/*/tmp && -n $root_device &&
   $(findmnt -rn -T "$base" -o MAJ:MIN) == "$root_device" &&
   $(findmnt -rn -T "$docker_root" -o MAJ:MIN) == "$root_device" ]] ||
  pair_error 'scale requires private scratch and Docker data on the root filesystem'
if (( ! worker )); then
  # Host admission happens before any staging or data access.
  node "$B/scale-guard.mjs" admit
  BENCH_ROOT=$(mktemp -d "$base/pair.XXXXXXXX")
  export BENCH_ROOT
  printf "private receipts: %s/run/paired/evidence\n" "$BENCH_ROOT"
  exec node "$B/scale-guard.mjs" run "$BENCH_ROOT" bash "$B/scale-rehearsal.sh" --worker "$@"
fi
[[ ${PAIR_SCALE_GUARD_PID:-} == "$PPID" &&
   ${BENCH_ROOT:-} == "$base"/pair.???????? && -O $BENCH_ROOT &&
   $(stat -c %a "$BENCH_ROOT") == 700 ]] || pair_error 'invalid private run directory'
node "$B/scale-guard.mjs" admit
pair_check_image
export BUNDLE_SRC=${BUNDLE_SRC:-"$main/tmp/worktrees/run-m-fleet-ingest/tmp/run-mm3-prep/bundle-mm3"}
export SAMPLE=${SAMPLE:-"$BUNDLE_SRC/../../dataprep-sample"}
export BENCH_REFS_DIR=${BENCH_REFS_DIR:-"$main/packages/deces-backend/backend/data"}
export PAIR_SCALE_SOURCE="$main/packages/dataprep-backend/upload"
cd "$BENCH_ROOT"
exec 8>>"$base/bench-bootstrap.lock"
flock -n 8 || pair_error 'another bootstrap owns this machine'
node "$B/scale-guard.mjs" progress pair staging
mkdir -m 700 stage
bash "$B/stage-rehearsal.sh" scale | tar -xf - -C stage
unset BUNDLE_SRC SAMPLE BENCH_REFS_DIR BENCH_PROFILE
export PAIR_FIRST=es PAIR_MODE=--u100
exec bash stage/packages/engine-bench/campaign/bootstrap.sh --rehearse-scale
