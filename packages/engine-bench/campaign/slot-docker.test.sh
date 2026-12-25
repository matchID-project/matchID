#!/usr/bin/env bash
# Point BUNDLE_SRC at the prepared w30 bundle. Use the actual preflight
# (including Docker, Compose, file checks and manifest), no legacy traps.
# This test never executes the legacy runner's power or cleanup handlers.
set -Eeuo pipefail
B=$(cd -- "$(dirname -- "$0")" && pwd)
. "$B/pair-config.sh"
[[ ${DOCKER_CONTEXT:-} == kiri && $(docker context inspect kiri --format '{{.Endpoints.docker.Host}}') == unix:///run/kiri/docker.sock ]] ||
  pair_error 'slot test requires the kiri context and socket'
eval "$(awk '/^(builder_leftovers|preflight)\(\) \{/,/^}/' "$B/run-b.sh")"
eval "$(awk '/^builder_names\(\) \{/,/^}/' "$B/run-j.sh")"
IN=${BUNDLE_SRC:?}/inputs
SURCH_REPO=$IN/surch ENGINE_BENCH=$B/..
MAPPING=$SURCH_REPO/tests/matchid_compat/deces/mapping_real.json
ORACLE=$IN/oracle/b1_oracle
DRY=0 LOCAL=0 ROLE_TAG=j RUN_J_VARIANT=m M_ROLE_MODE=build M_ENGINE=surch-w30 VM_NEEDS_CORPUS_ZST=0
log() { :; }
die() {
  if [[ $1 == "conteneurs déjà présents : "* && $1 == *"$prior"* ]]; then exit 42; fi
  exit 1
}
builder_names
prior=$NET-dataprep-surch-w30
image=$(sed -n 's/^node_img=//p' "$B/live-rehearsal.sh")
unset PAIR_SURCH_DIGEST PAIR_SURCH_REVISION
pair_select_image
SURCH_IMAGE=$surch
CHOWN_IMAGE=$image
[[ $image =~ ^node@sha256:[a-f0-9]{64}$ ]] || pair_error 'missing pinned node image'
for ref in "$image" "$SURCH_IMAGE"; do
  pair_workstation_guard 55000000001
  docker pull --platform linux/amd64 --quiet "$ref" >/dev/null
done
if [[ ! -e $IN/manifest.json ]]; then
  # The VM copies the manifest alongside inputs. Never edit the local bundle.
  IN=$BUNDLE_SRC
fi
preflight
id=$(docker create --name "$prior" --pull=never --network none --read-only --log-driver none --memory 64m --cpus .25 "$image" sleep 60)
trap 'docker rm -fv "$id" >/dev/null' EXIT
docker start "$id" >/dev/null
status=0
(preflight) || status=$?
[[ $status == 42 ]]
docker stop -t 1 "$id" >/dev/null
builder_names
[[ $SURCH_NAME != "$prior" && ! $prior =~ $CONTAINER_RE ]]
preflight
[[ $(docker inspect --format '{{.State.Status}}' "$id") == exited ]]
echo 'ok w30 preflight refuses live dataprep and preserves a stopped predecessor'
echo 'PASS slot-docker.test.sh'
