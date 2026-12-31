#!/usr/bin/env bash
# Runs the backend image against real Elasticsearch and surch, with synthetic people:
#   run.sh <backend image> <report directory>
# See measure.mjs for what is checked and measured. Meant for CI runners: it starts about 3 GiB of containers.
set -euo pipefail

backend_image=$1
report_dir=$2
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../../../.." && pwd)"
mkdir -p "$report_dir"

# The versions deployed in production. `annotate --local` only converts the rendered YAML to JSON.
production=$(kubectl kustomize "$repo_root/deploy/k8s/overlays/prod" |
  kubectl annotate --local -f - -o json matchid.test/render=1 |
  jq -s '[.[] | if .kind == "List" then .items[] else . end]')
image_of() {
  jq -er --arg name "$1" '.[] | select(.kind == "StatefulSet" and .metadata.name == $name)
    | .spec.template.spec.containers[] | select(.name == $name) | .image' <<< "$production"
}
es_image=$(image_of elasticsearch)
surch_image=$(image_of surch)
# The index of production, without the settings read from the environment.
yq -o json '.datasets.deces_index.body | del(.settings.index.store)' \
  "$repo_root/packages/deces-dataprep/projects/deces-dataprep/datasets/deces_index.yml" > "$report_dir/index.json"

network=search-copy
containers=(search-copy-es search-copy-surch search-copy-redis search-copy-backend)
cleanup() {
  status=$?
  if ((status)); then
    for name in "${containers[@]}"; do echo "--- $name"; docker logs --tail 40 "$name" 2>&1 || true; done
  fi
  docker rm -f "${containers[@]}" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker network create "$network" >/dev/null
docker run -d --name search-copy-es --network "$network" --network-alias elasticsearch -p 127.0.0.1:19200:9200 \
  --cpus 1 --memory 1536m -e discovery.type=single-node -e xpack.security.enabled=false \
  -e ES_JAVA_OPTS='-Xms768m -Xmx768m' "$es_image" >/dev/null
docker run -d --name search-copy-surch --network "$network" --network-alias surch -p 127.0.0.1:19201:9200 \
  --cpus 1 --memory 2g --tmpfs /data:uid=65532,gid=65532 -e SURCH_HOST=0.0.0.0 -e SURCH_PORT=9200 -e SURCH_DATA_DIR=/data \
  -e RUST_LOG=warn -e SURCH_ELASTIC_PRODUCT_COMPAT=1 "$surch_image" >/dev/null
docker run -d --name search-copy-redis --network "$network" --network-alias redis redis:7.2-alpine >/dev/null

BACKEND_TOKEN_KEY=$(openssl rand -hex 32)
export BACKEND_TOKEN_KEY
data=/deces-backend/data
docker run -d --name search-copy-backend --network "$network" -p 127.0.0.1:18080:8080 --cpus 1 --memory 1536m \
  -e BACKEND_TOKEN_KEY -e NODE_ENV=production -e APP_VERSION=search-copy -e BACKEND_PORT=8080 -e BACKEND_PROXY_PATH=/deces/api/v1 \
  -e ES_INDEX=deces -e BACKEND_LOG_LEVEL=info -e BACKEND_JOB_CONCURRENCY=1 -e BACKEND_CHUNK_CONCURRENCY=2 \
  -e BACKEND_TMPFILE_PERSISTENCE=600000 -e BACKEND_TMP_MAX=1000000 -e BACKEND_TMP_DURATION=14400 -e BACKEND_TMP_WINDOW=86400 \
  -e COMMUNES_JSON=$data/communes.json -e DISPOSABLE_MAIL=$data/disposable-mail.txt -e DB_JSON=$data/userDB.json \
  -e WIKIDATA_LINKS=$data/wikidata.json -e JOBS=$data/jobs -e PROOFS=$data/proofs \
  -e SURCH_BASE_URL=http://surch:9200 "$backend_image" >/dev/null

node "$here/known-gaps.check.mjs"
node "$here/measure.mjs" "$report_dir"
