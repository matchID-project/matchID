#!/usr/bin/env bash
# Unit tests only. The function below supplies projected inspect fields.
set -euo pipefail
B=$(cd -- "$(dirname -- "$0")" && pwd)
if [[ -z ${LC_ALL:-} ]] && locale -a | grep -qi '^fr_FR\.utf8$'; then
  export LC_NUMERIC=fr_FR.UTF-8
fi
. "$B/pair-config.sh"
reject() {
  local reason
  if reason=$("$@" 2>&1); then echo 'unexpected guard success' >&2; exit 1; fi
  [[ $reason == *'paired rehearsal:'* ]]
}
for load in 0.01 6.69 17.99; do pair_check_capacity "$load" 52000000000 52000000000; done
PAIR_CSV_PROBE=0 pair_check_probe monthly --u100
PAIR_CSV_PROBE=1 pair_check_probe sample --u100
PAIR_CSV_PROBE=1 reject pair_check_probe monthly --u100
PAIR_CSV_PROBE=1 reject pair_check_probe sample --terms
PAIR_CSV_PROBE=2 reject pair_check_probe sample --u100
PAIR_WIDE_PROBE=0 pair_check_probe monthly --u100
PAIR_WIDE_PROBE=1 PAIR_CSV_PROBE=1 pair_check_probe sample --u100
PAIR_WIDE_PROBE=1 reject pair_check_probe monthly --u100
PAIR_WIDE_PROBE=1 reject pair_check_probe sample --terms
PAIR_WIDE_PROBE=1 reject pair_check_probe sample --fast
PAIR_WIDE_PROBE=2 reject pair_check_probe sample --u100
for load in 18.00 20.2 100.01 6,69 ''; do reject pair_check_capacity "$load" 52000000000 52000000000; done
reject pair_check_capacity 6.69 51999999999 52000000000
# Actual caps predicate, including fractional CPU and MiB units.
caps='250000000 671088640 671088640' cpu=0.25 mem=640m role=redis
eval "$(sed -n '/^  awk -v c="\$cpu"/,+1p' "$B/live-rehearsal.sh")"
# Exercise an invalid invocation without starting the staging or Docker code.
docker() { return 1; }
export -f docker
reject bash "$B/rehearse-pair.test.sh" bad
reject bash "$B/rehearse-pair.test.sh" bad bad
unset PAIR_SURCH_DIGEST PAIR_SURCH_IMAGE_ID PAIR_SURCH_REVISION
pair_select_image
[[ $PAIR_SURCH_REVISION == 7feb241d9b359a7cbfb92b4c52743d6a0a42c301 && $surch == ghcr.io/rhanka/surch@sha256:04f6882d8d5a6727207a9c8d054e5eaae2daec4c178e879d7a8f91111c1f1dad ]]
unset PAIR_SURCH_DIGEST
reject pair_select_image
printf -v PAIR_SURCH_DIGEST 'sha256:%064d' 1
unset PAIR_SURCH_REVISION
reject pair_select_image
PAIR_SURCH_REVISION=7feb241
reject pair_select_image
printf -v PAIR_SURCH_REVISION '%040d' 2
pair_select_image
[[ $surch == "ghcr.io/rhanka/surch@$PAIR_SURCH_DIGEST" ]]
PAIR_WIDE_PROBE=1 PAIR_CSV_PROBE=1 pair_check_probe sample --u100
printf -v config 'sha256:%064d' 3
printf -v id '%064d' 4
tag=bench-test
image="$config linux/amd64 \"$PAIR_SURCH_REVISION\" $surch"
runtime="$id $config $surch $PAIR_SURCH_REVISION $tag true"
docker() {
  case "$1 $2" in
    "image inspect")
      [[ $4 == *'{{range .RepoDigests}} {{.}}{{end}}' && $4 != *'join .RepoDigests'* ]] || return 1
      [[ $5 == "$surch" ]] && echo "$image" ;;
    "container inspect") [[ $5 == "$tag-engine" ]] && echo "$runtime" ;;
    *) return 1 ;;
  esac
}
pair_check_image
pair_record_container | jq -e --arg rev "$PAIR_SURCH_REVISION" --arg digest "$PAIR_SURCH_DIGEST" \
  --arg config "$config" --arg id "$id" '.ociRevision==$rev and .digest==$digest and .imageId==$config and .containerId==$id' >/dev/null
image=${image/amd64/arm64} reject pair_check_image
image=${image/$PAIR_SURCH_REVISION/missing} reject pair_check_image
image=${image/$PAIR_SURCH_REVISION/"$PAIR_SURCH_REVISION suffix"} reject pair_check_image
image=${image/$surch/wrong} reject pair_check_image
runtime=${runtime/$config/wrong} reject pair_record_container
runtime=${runtime/$PAIR_SURCH_REVISION/wrong} reject pair_record_container
runtime=${runtime/$tag/wrong} reject pair_record_container

PAIR_SURCH_IMAGE_ID=$config reject pair_select_image
unset PAIR_SURCH_DIGEST
PAIR_SURCH_IMAGE_ID=${config%?} reject pair_select_image
PAIR_SURCH_IMAGE_ID=$config PAIR_SURCH_REVISION=bad reject pair_select_image
PAIR_SURCH_IMAGE_ID=$config
pair_select_image
[[ $surch == "$config" ]]
image="$config linux/amd64 \"$PAIR_SURCH_REVISION\""
runtime="$id $config $config $PAIR_SURCH_REVISION $tag true"
docker() {
  case "$1 $2" in
    "context inspect") echo "${endpoint:-unix:///run/kiri/docker.sock}" ;;
    "image inspect")
      [[ $4 != *RepoDigests* && $5 == "$PAIR_SURCH_IMAGE_ID" && -n $image ]] && echo "$image" ;;
    "container inspect") [[ $5 == "$tag-engine" ]] && echo "$runtime" ;;
    *) return 1 ;;
  esac
}
pair_check_image
pair_record_container | jq -e --arg rev "$PAIR_SURCH_REVISION" --arg config "$config" --arg id "$id" \
  '.source=="local" and .ociRevision==$rev and (has("digest")|not) and .imageId==$config and .reference==$config and .containerId==$id' >/dev/null
image='' reject pair_check_image
image=${image/$config/sha256:$id} reject pair_check_image
image=${image/amd64/arm64} reject pair_check_image
image=${image/$PAIR_SURCH_REVISION/wrong} reject pair_check_image
runtime=${runtime/$config/sha256:$id} reject pair_record_container
runtime=${runtime/$PAIR_SURCH_REVISION/wrong} reject pair_record_container
runtime=${runtime/$tag/wrong} reject pair_record_container

reject bash "$B/rehearse-pair.test.sh" --local-image bad "$PAIR_SURCH_REVISION"
if [[ $EUID != 0 ]]; then
  unset DOCKER_HOST VM_SLOT VM_ROLE BENCH_PROFILE
  export DOCKER_CONTEXT=kiri
  export endpoint=tcp://fixture.invalid:2375 image=''
  launch=(bash "$B/rehearse-pair.test.sh" --local-image "$config" "$PAIR_SURCH_REVISION")
  [[ $("${launch[@]}" 2>&1 || :) == *'requires the kiri Unix socket'* ]]
  endpoint=unix:///run/kiri/docker.sock
  [[ $("${launch[@]}" 2>&1 || :) == *'local surch image ID is unavailable'* ]]
  [[ $(VM_SLOT=fixture "${launch[@]}" 2>&1 || :) == *'requires the workstation sample profile'* ]]
fi
for target in '/srv/bench --rehearse-pair' '/tmp/fixture --rehearse-monthly'; do
  read -r root mode <<<"$target"
  reason=$(env -u DOCKER_HOST -u VM_SLOT -u VM_ROLE -u BENCH_PROFILE BENCH_ROOT="$root" \
    bash "$B/bootstrap.sh" "$mode" 2>&1) && exit 1
  [[ $reason == *'local surch requires the workstation sample profile'* ]]
done
echo 'PASS locale, capacity, registry and local image identity checks'
