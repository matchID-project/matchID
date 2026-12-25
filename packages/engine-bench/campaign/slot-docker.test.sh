#!/usr/bin/env bash
# A real, inert previous container, then the same container running.
# This test never executes the legacy runner's power or cleanup handlers.
set -Eeuo pipefail
B=$(cd -- "$(dirname -- "$0")" && pwd)
[[ ${DOCKER_CONTEXT:-} == kiri && $(docker context inspect kiri --format '{{.Endpoints.docker.Host}}') == unix:///run/kiri/docker.sock ]] || exit 2
eval "$(awk '/^builder_leftovers\(\) \{/,/^}/' "$B/run-b.sh")"
eval "$(awk '/^builder_names\(\) \{/,/^}/' "$B/run-j.sh")"
builder_names
prior=$SURCH_NAME
image=$(sed -n 's/^node_img=//p' "$B/live-rehearsal.sh")
[[ $image =~ ^node@sha256:[a-f0-9]{64}$ ]]
df -B1 /
cat /proc/loadavg
(( $(df -B1 --output=avail / | tail -1) > 51000000000 ))
awk '{exit $1>=18}' /proc/loadavg
docker pull --platform linux/amd64 --quiet "$image" >/dev/null
id=$(docker create --name "$prior" --pull=never --network none --read-only --log-driver none --memory 64m --cpus .25 "$image" sleep 60)
trap 'docker rm -fv "$id" >/dev/null' EXIT
docker start "$id" >/dev/null
builder_leftovers | grep -Fx "$prior" >/dev/null
docker stop -t 1 "$id" >/dev/null
builder_names
[[ $SURCH_NAME != "$prior" && ! $prior =~ $CONTAINER_RE ]]
inventory=$(builder_leftovers)
if grep -Fxq "$prior" <<< "$inventory"; then exit 1; fi
[[ $(docker inspect --format '{{.State.Status}}' "$id") == exited ]]
echo 'ok real running builder detected, stopped builder preserved and excluded'
echo 'PASS slot-docker.test.sh'
