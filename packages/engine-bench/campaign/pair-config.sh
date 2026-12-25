#!/usr/bin/env bash
# Sourced on both hosts. /proc and the Docker API always use a decimal point.
export LC_ALL=C

pair_error() { printf 'paired rehearsal: %s\n' "$1" >&2; return 1; }

pair_check_probe() {
  PAIR_CSV_PROBE=${PAIR_CSV_PROBE:-0}
  [[ $PAIR_CSV_PROBE == 0 || ( $PAIR_CSV_PROBE == 1 && $1 == sample && $2 == --u100 ) ]] ||
    { pair_error 'PAIR_CSV_PROBE must be 0 or 1 and requires the normal --u100 sample'; return 1; }
  PAIR_WIDE_PROBE=${PAIR_WIDE_PROBE:-0}
  [[ $PAIR_WIDE_PROBE == 0 || ( $PAIR_WIDE_PROBE == 1 && $1 == sample && $2 == --u100 ) ]] ||
    { pair_error 'PAIR_WIDE_PROBE must be 0 or 1 and requires the normal --u100 sample'; return 1; }
  export PAIR_CSV_PROBE PAIR_WIDE_PROBE
}

pair_select_image() {
  if [[ -v PAIR_SURCH_IMAGE_ID ]]; then
    [[ ! -v PAIR_SURCH_DIGEST ]] ||
      { pair_error 'PAIR_SURCH_IMAGE_ID and PAIR_SURCH_DIGEST are mutually exclusive'; return 1; }
    [[ $PAIR_SURCH_IMAGE_ID =~ ^sha256:[0-9a-f]{64}$ && ${PAIR_SURCH_REVISION:-} =~ ^[0-9a-f]{40}$ ]] ||
      { pair_error 'supply both a sha256:<64 lowercase hex> local image ID and the full 40-hex surch revision'; return 1; }
    surch=$PAIR_SURCH_IMAGE_ID
    export PAIR_SURCH_IMAGE_ID PAIR_SURCH_REVISION
    return
  fi
  if [[ ! -v PAIR_SURCH_DIGEST && ! -v PAIR_SURCH_REVISION ]]; then
    PAIR_SURCH_DIGEST=sha256:04f6882d8d5a6727207a9c8d054e5eaae2daec4c178e879d7a8f91111c1f1dad
    PAIR_SURCH_REVISION=7feb241d9b359a7cbfb92b4c52743d6a0a42c301
  fi
  [[ ${PAIR_SURCH_DIGEST:-} =~ ^sha256:[0-9a-f]{64}$ && ${PAIR_SURCH_REVISION:-} =~ ^[0-9a-f]{40}$ ]] ||
    { pair_error 'supply both sha256:<64 lowercase hex> and the full 40-hex surch revision'; return 1; }
  surch=ghcr.io/rhanka/surch@"$PAIR_SURCH_DIGEST"
  export PAIR_SURCH_DIGEST PAIR_SURCH_REVISION
}

pair_check_image() {
  local identity format='{{.Id}} {{.Os}}/{{.Architecture}} {{json (index .Config.Labels "org.opencontainers.image.revision")}}'
  if [[ -v PAIR_SURCH_IMAGE_ID ]]; then
    identity=$(docker image inspect --format "$format" "$surch") ||
      { pair_error 'local surch image ID is unavailable on this daemon'; return 1; }
  else
    identity=$(docker image inspect --format "$format"'{{range .RepoDigests}} {{.}}{{end}}' "$surch") ||
      { pair_error 'cannot inspect pulled surch image'; return 1; }
  fi
  local platform revision digests
  read -r surch_config platform revision digests <<<"$identity"
  [[ $surch_config =~ ^sha256:[0-9a-f]{64}$ && $platform == linux/amd64 ]] ||
    { pair_error 'invalid surch config ID or platform, need linux/amd64'; return 1; }
  if [[ -v PAIR_SURCH_IMAGE_ID ]]; then
    [[ $surch_config == "$PAIR_SURCH_IMAGE_ID" ]] ||
      { pair_error 'inspected surch image ID does not match requested local image ID'; return 1; }
  else
    [[ " $digests " == *" $surch "* ]] ||
      { pair_error 'requested surch digest missing from pulled RepoDigests'; return 1; }
  fi
  [[ $revision == "\"$PAIR_SURCH_REVISION\"" ]] ||
    { pair_error 'surch OCI revision does not match requested revision'; return 1; }
}

pair_record_container() {
  local live id
  live=$(docker container inspect --format \
    '{{.Id}} {{.Image}} {{.Config.Image}} {{index .Config.Labels "org.opencontainers.image.revision"}} {{index .Config.Labels "matchid.rehearsal"}} {{.State.Running}}' "$tag-engine") ||
    { pair_error 'cannot inspect running surch container'; return 1; }
  id=${live%% *}
  [[ $id =~ ^[0-9a-f]{64}$ && $live == "$id $surch_config $surch $PAIR_SURCH_REVISION $tag true" ]] ||
    { pair_error 'running surch container differs from the verified image, revision or run'; return 1; }
  if [[ -v PAIR_SURCH_IMAGE_ID ]]; then
    jq -n --arg id "$id" --arg config "$surch_config" --arg revision "$PAIR_SURCH_REVISION" \
      '{source:"local",containerId:$id,imageId:$config,reference:$config,ociRevision:$revision,platform:"linux/amd64"}'
    return
  fi
  jq -n --arg id "$id" --arg config "$surch_config" --arg ref "$surch" \
    --arg digest "$PAIR_SURCH_DIGEST" --arg revision "$PAIR_SURCH_REVISION" \
    '{containerId:$id,imageId:$config,reference:$ref,digest:$digest,ociRevision:$revision,platform:"linux/amd64"}'
}

pair_check_capacity() {
  local load=$1 free=$2 minimum=$3
  [[ $load =~ ^[0-9]+([.][0-9]+)?$ && $free =~ ^[0-9]+$ ]] ||
    { pair_error 'cannot read numeric load or free space'; return 1; }
  (( free >= minimum )) ||
    { pair_error "free space on / is $free bytes, need at least $minimum bytes"; return 1; }
  awk -v n="$load" 'BEGIN{exit !(n+0 < 18)}' ||
    { pair_error "one-minute load is $load, need less than 18"; return 1; }
}

pair_workstation_guard() {
  local load free
  read -r load _ < /proc/loadavg || { pair_error 'cannot read /proc/loadavg'; return 1; }
  free=$(df -B1 --output=avail / | tail -1) || { pair_error 'cannot check free space on /'; return 1; }
  pair_check_capacity "$load" "${free//[[:space:]]/}" "$1"
}
