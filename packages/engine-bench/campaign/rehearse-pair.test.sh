#!/usr/bin/env bash
# Usage: rehearse-pair.test.sh [sha256:<digest> <full-revision>]
#        rehearse-pair.test.sh --local-image sha256:<id> <full-revision>
# Only the host bindings differ from the VM command.
set -Eeuo pipefail
umask 077
B=$(cd -- "$(dirname -- "$0")" && pwd -P)
. "$B/pair-config.sh"
case "$#:${1:-}" in
  0:) unset PAIR_SURCH_DIGEST PAIR_SURCH_IMAGE_ID PAIR_SURCH_REVISION ;;
  2:*) unset PAIR_SURCH_IMAGE_ID; PAIR_SURCH_DIGEST=$1 PAIR_SURCH_REVISION=$2 ;;
  3:--local-image) PAIR_SURCH_IMAGE_ID=$2 PAIR_SURCH_REVISION=$3 ;;
  *) pair_error 'usage: rehearse-pair.test.sh [sha256:<digest> <full-revision>] or --local-image sha256:<id> <full-revision>' ;;
esac
pair_select_image
pair_check_probe sample "${PAIR_MODE:---u100}"
[[ ${DOCKER_CONTEXT:-} == kiri && $EUID != 0 && -z ${DOCKER_HOST:-} ]] ||
  pair_error 'require a non-root user, DOCKER_CONTEXT=kiri and DOCKER_HOST unset'
if [[ -v PAIR_SURCH_IMAGE_ID ]]; then
  [[ -z ${VM_SLOT:-} && -z ${VM_ROLE:-} && ${BENCH_PROFILE:-sample} == sample ]] ||
    pair_error 'local surch requires the workstation sample profile'
  [[ $(docker context inspect kiri --format '{{.Endpoints.docker.Host}}') == unix:///run/kiri/docker.sock ]] ||
    pair_error 'local surch requires the kiri Unix socket'
  pair_check_image
fi
[[ ${PAIR_MODE:---u100} =~ ^--(u100|fast|terms)$ && ${PAIR_FIRST:-es} =~ ^(es|surch)$ ]] ||
  pair_error 'invalid PAIR_MODE or PAIR_FIRST'
node -e 'process.exit(Number(parseInt(process.versions.node, 10) < 18))' ||
  pair_error 'need Node 18+ for the sampler and receipt checks'
common=$(git -C "$B" rev-parse --path-format=absolute --git-common-dir) ||
  pair_error 'cannot locate the shared checkout'
main=$(dirname "$common")
export BUNDLE_SRC=${BUNDLE_SRC:-"$main/tmp/worktrees/run-m-fleet-ingest/tmp/run-mm3-prep/bundle-mm3"}
export SAMPLE=${SAMPLE:-"$BUNDLE_SRC/../../dataprep-sample"}
export BENCH_REFS_DIR=${BENCH_REFS_DIR:-"$main/packages/deces-backend/backend/data"}
for input in BUNDLE_SRC SAMPLE BENCH_REFS_DIR; do
  [[ -d ${!input} ]] || pair_error "missing input directory for $input"
done
mkdir -p "$B/../../../tmp"
base=$(cd "$B/../../../tmp" && pwd -P)
[[ $base == /home/*/tmp ]] || pair_error 'scratch must be the worktree tmp directory below /home'
pair_workstation_guard 52000000000
if [[ -v PAIR_SURCH_IMAGE_ID ]]; then
  printf 'surch local and unpublished image ID %s revision %s\n' "$PAIR_SURCH_IMAGE_ID" "$PAIR_SURCH_REVISION"
else
  printf 'surch %s revision %s\n' "$PAIR_SURCH_DIGEST" "$PAIR_SURCH_REVISION"
fi
BENCH_ROOT=$(mktemp -d "$base/pair.XXXXXXXX")
export BENCH_ROOT
cd "$BENCH_ROOT"
echo "private receipts: $BENCH_ROOT/run/paired"
install -d -m 0700 scratch stage
export TMPDIR=$BENCH_ROOT/scratch TMP=$BENCH_ROOT/scratch TEMP=$BENCH_ROOT/scratch
bash "$B/stage-rehearsal.sh" sample | tar -xf - -C stage ||
  pair_error 'sample staging failed, check the frozen inputs, image archives and references'
unset BUNDLE_SRC SAMPLE BENCH_REFS_DIR BENCH_PROFILE VM_SLOT VM_ROLE
entry=stage/packages/engine-bench/campaign/bootstrap.sh
lock=$base/bench-bootstrap.lock
# Cover ten wide host deadlines (135 s each) and eight CSV deadlines (767 s each).
minutes=$((25 + 24 * PAIR_WIDE_PROBE + 104 * PAIR_CSV_PROBE))
timeout -k 30s "${minutes}m" bash "$entry" --rehearse-pair &
child=$!
trap 'kill "$child" 2>/dev/null || true; wait "$child" 2>/dev/null || true' EXIT
while ! grep -qs '^es engine\|^surch engine' run/paired/evidence/limits.txt; do
  if ! kill -0 "$child" 2>/dev/null; then wait "$child"; exit 1; fi
  sleep 1
done
status=0
flock -n "$lock" true || status=$?
[[ $status == 1 ]]
echo 'ok external lock excluded during engine run'
run_status=0
wait "$child" || run_status=$?
(( run_status == 0 || run_status == 10 || run_status == 11 )) || exit "$run_status"
trap - EXIT
flock -n "$lock" true
status=0
bash "$entry" --rehearse-pair >scratch/replay 2>&1 || status=$?
[[ $status == 1 && $(cat scratch/replay) == *"already claimed"* ]]
echo 'ok lock released, persistent claim refused replay'
collected=run/paired/collected/rehearsal
run=$(jq -er .runId "$collected/DONE.json")
jq -e --arg digest "${PAIR_SURCH_DIGEST:-}" --arg image "${PAIR_SURCH_IMAGE_ID:-}" --arg rev "$PAIR_SURCH_REVISION" \
  '.ociRevision==$rev and
   (if $image=="" then .digest==$digest else .source=="local" and .imageId==$image and (has("digest")|not) end)' \
  "$collected/$run/surch-identity.json" >/dev/null ||
  pair_error 'collected surch identity disagrees with launch arguments'
test -s "$collected/$run/resources.md"
node "$B/paired-meter.mjs" "$collected/$run" verify "${PAIR_MODE:---u100}" >/dev/null
if [[ $PAIR_CSV_PROBE == 1 && $run_status == 0 ]]; then
  jq -e '.csvProbe.results|length==8' "$collected/$run/resources.json" >/dev/null ||
    pair_error 'missing measured CSV probe'
fi
if [[ $PAIR_WIDE_PROBE == 1 && $run_status == 0 ]]; then
  jq -e '.wideProbe.results|length==10' "$collected/$run/resources.json" >/dev/null ||
    pair_error 'missing measured wide probe'
fi
expected='["indexing","snapshot","restore","U","B","M"]'
if [[ ${PAIR_MODE:---u100} == --terms ]]; then expected='["indexing","snapshot","restore","diagnostic"]'; fi
if [[ ${PAIR_MODE:---u100} != --terms ]]; then
  jq -e '.records==27005 and (.keys|has("all") and has("last") and has("es") and has("surch")) and
    (.supportsLast+.refutesLast<=1) and
    ([.allVsEs,.allVsSurch,.lastVsEs,.lastVsSurch,.firstVsEs,.firstVsSurch,.lastNonemptyVsSurch,.esVsSurch,.allVsLast] |
      all(.changed==(.lower+.higher) and .mismatches==(.missing+.extra+.changed))) and
    all(..|scalars; type=="number")' "$collected/$run/f16.json" >/dev/null
fi
for side in es surch; do
  jq -e --arg side "$side" --argjson expected "$expected" '
    [.results[] | select(.engine==$side)] |
    map(.phase)==$expected and all(.sampleCount>=2 and .wallSeconds>0 and
      .groups.engine.cpuSeconds>=0 and .groups.engine.meanCores>=0 and
      .groups.engine.maxMemory>0 and .groups.engine.lifetimePeak>0 and
      .groups.engine.throttledSeconds>=0 and (.perSecond|all(.>0)))' \
    "$collected/$run/resources.json" >/dev/null
  jq -e '.docs==27005 and .subchunks==55 and .restore and .snapshot' "run/paired/evidence/$side-index.json" >/dev/null
  if [[ ${PAIR_MODE:---u100} == --terms ]]; then
    jq -e '.controls | .docs==14 and .expectedBuckets==11 and
      ([.before,.after] | all(.buckets==11 and .unexpected==0 and .failures==[]))' "run/paired/evidence/$side-search.json" >/dev/null
  else
    jq -e --arg expected "${PAIR_MODE:---u100}" '.speed==$expected and .U.searches==213 and .M.searches==213 and
      .U.identifiers==21 and .M.identifiers==21 and .M.overlap>0 and
      .B.bulk and .M.bulk' "run/paired/evidence/$side-search.json" >/dev/null
  fi
done
if (( run_status == 11 )); then
  jq -e '.engineFaults | length > 0' "$collected/$run/resources.json" >/dev/null
  exit 11
fi
if (( run_status == 10 )); then
  jq -e '[.csvProbe, .wideProbe] | any(.status == "incomplete")' "$collected/$run/resources.json" >/dev/null
  exit 10
fi
echo 'PASS staged pair'
