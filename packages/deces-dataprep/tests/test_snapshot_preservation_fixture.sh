#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/../../.." && pwd)"
work_dir="$(mktemp -d "$script_dir/.work-preservation.XXXXXX")"
es_container="matchid-preserve-es-$$"

cleanup() {
  docker rm -f "$es_container" >/dev/null 2>&1 || true
  rm -rf "$work_dir"
}
trap cleanup EXIT

mkdir -p "$work_dir/repo/packages/deces-dataprep" "$work_dir/bucket" "$work_dir/bin" "$work_dir/es-repo" \
  "$work_dir/repo/packages/deces-backend" "$work_dir/repo/packages/deces-ui/nginx"
chmod 0777 "$work_dir/es-repo"

cp "$repo_root/Makefile" "$work_dir/repo/Makefile"
cp "$repo_root/packages/deces-backend/Dockerfile" "$work_dir/repo/packages/deces-backend/Dockerfile"
cp "$repo_root/packages/deces-ui/nginx/Dockerfile" "$work_dir/repo/packages/deces-ui/nginx/Dockerfile"
tar -C "$repo_root/packages/deces-dataprep" --exclude='tests' --exclude='data' -cf - . | \
  tar -C "$work_dir/repo/packages/deces-dataprep" -xf -
cp -a "$repo_root/packages/deces-infra" "$work_dir/repo/packages/deces-infra"
cp -a "$repo_root/packages/tools" "$work_dir/repo/packages/tools"
rm -rf "$work_dir/repo/packages/tools/configured" \
  "$work_dir/repo/packages/tools/cloud" \
  "$work_dir/repo/packages/tools/data"

mkdir -p "$work_dir/repo/packages/dataprep-backend/log"
printf '1.0.0\n' > "$work_dir/repo/packages/dataprep-backend/VERSION"
cp -a "$repo_root/packages/dataprep-backend/conf" "$work_dir/repo/packages/dataprep-backend/conf"
cp "$repo_root/packages/dataprep-backend/docker-compose-local.yml" "$work_dir/repo/packages/dataprep-backend/docker-compose-local.yml"
cat > "$work_dir/repo/packages/dataprep-backend/Makefile" <<'EOF'
SHELL=/bin/bash
version:
	@echo matchID backend 1.0.0-stub
recipe-run:
	@touch "${STUB_RECIPE_CALLED_MARKER}"
	@mkdir -p "${CURDIR}/log"
	@printf '2026-12-15T00:00:00 - end : run successfully\n' > "${CURDIR}/log/2026-12-15T00:00:00-deces_dataprep.log"
EOF

cat > "$work_dir/bin/rclone" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
while [ "$#" -gt 0 ]; do
  case "$1" in
    -q|--progress|--s3-acl=*) shift ;;
    ls)
      if [ -d "$FIXTURE_BUCKET_DIR" ]; then
        while IFS= read -r -d '' f; do
          printf '123 %s\n' "$(basename "$f")"
        done < <(find "$FIXTURE_BUCKET_DIR" -maxdepth 1 -type f -print0 | LC_ALL=C sort -z)
      fi
      exit 0
      ;;
    copy)
      src="${2#*:}"
      dst="$3"
      file="${src#*/}"
      mkdir -p "$dst"
      cp "$FIXTURE_BUCKET_DIR/$file" "$dst/$file"
      exit 0
      ;;
    *)
      echo "unexpected rclone args: $*" >&2
      exit 1
      ;;
  esac
done
EOF
chmod +x "$work_dir/bin/rclone"

REAL_DOCKER="$(command -v docker)"
cat > "$work_dir/bin/docker" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
case "${1:-}" in
  ps)
    printf '%s\n' "deces-elasticsearch"
    ;;
  network)
    exit 0
    ;;
  exec)
    shift
    while [ "$#" -gt 0 ]; do
      case "$1" in
        -i|-t|-it) shift ;;
        deces-elasticsearch) shift; break ;;
        *) shift ;;
      esac
    done
    if [ "${1:-}" = "curl" ]; then
      shift
      method="GET"
      url=""
      args=()
      prev=""
      for a in "$@"; do
        if [ "$prev" = "-X" ]; then
          method="$a"
        elif [[ "$a" == -X* ]]; then
          method="${a#-X}"
        elif [[ "$a" == http* || "$a" == localhost:* ]]; then
          url="$a"
        fi
        prev="$a"
        args+=("${a//localhost:9200/127.0.0.1:${FIXTURE_ES_PORT}}")
      done
      printf '%s %s\n' "$method" "$url" >> "$ES_HTTP_LOG"
      if [ -n "${MOCK_ES_MODE:-}" ]; then
        case "$MOCK_ES_MODE:$method:$url" in
          put_fails:GET:*/_snapshot/matchID/*)
            printf '{"error":"not_found"}\n404\n'
            exit 0
            ;;
          put_fails:PUT:*/_snapshot/matchID/*)
            printf '{"error":"simulated_put_failure"}\n500\n'
            exit 0
            ;;
          put_race_won:GET:*/_snapshot/matchID/*)
            count_file="$ES_HTTP_LOG.race_count"
            c=0
            [ -f "$count_file" ] && c=$(cat "$count_file")
            c=$((c + 1))
            printf '%s\n' "$c" > "$count_file"
            if [ "$c" -eq 1 ]; then
              printf '{"error":"not_found"}\n404\n'
            else
              printf '{"snapshots":[{"snapshot":"race-snap","state":"SUCCESS"}]}\n200\n'
            fi
            exit 0
            ;;
          put_race_won:PUT:*/_snapshot/matchID/*)
            printf '{"error":{"type":"snapshot_already_exists_exception"}}\n400\n'
            exit 0
            ;;
          failed_snap:GET:*/_snapshot/matchID/_all)
            printf '{"snapshots":[{"snapshot":"broken-snap","state":"FAILED"}]}\n'
            exit 0
            ;;
          failed_snap:GET:*/_snapshot/matchID/*)
            printf '{"snapshots":[{"snapshot":"broken-snap","state":"FAILED"}]}\n200\n'
            exit 0
            ;;
          list_fails:GET:*/_snapshot/matchID/_all)
            printf 'curl: (22) The requested URL returned error: 500\n' >&2
            exit 22
            ;;
          put_http500_accepted:GET:*/_snapshot/matchID/*)
            printf '{"error":"not_found"}\n404\n'
            exit 0
            ;;
          put_http500_accepted:PUT:*/_snapshot/matchID/*)
            printf '{"accepted":true}\n500\n'
            exit 0
            ;;
          tty_crlf:GET:*/_snapshot/matchID/*)
            printf '{"snapshots":[{"snapshot":"tty-snap","state":"SUCCESS"}]}\r\n200\r\n'
            exit 0
            ;;
          *:PUT:*/deces/_settings)
            printf '{"acknowledged":true}\n'
            exit 0
            ;;
        esac
      fi
      exec curl "${args[@]}"
    fi
    exec "$@"
    ;;
  *)
    exec "$REAL_DOCKER" "$@"
    ;;
esac
EOF
chmod +x "$work_dir/bin/docker"

export FIXTURE_BUCKET_DIR="$work_dir/bucket"
export REAL_DOCKER
export ES_HTTP_LOG="$work_dir/es-http.log"
export STUB_RECIPE_CALLED_MARKER="$work_dir/recipe-called"
export PATH="$work_dir/bin:$PATH"

# Populate synthetic bucket.
printf '%-80s%-1s%-8s%-5s%-30s%-30s%-8s%-5s%-10s\n' \
  "TEMOIN*MARIE/" "2" "19420202" "69123" "LYON" "" "20261002" "69123" "000456" \
  | gzip -c > "$work_dir/bucket/deces-2026-m10.txt.gz"
cat <<'EOF' | gzip -c > "$work_dir/bucket/fichier-opposition-deces-2026.csv.gz"
Nom;Prénom;Date de naissance;Code du lieu de naissance;Date de décès;Code du lieu de décès;Numéro d'acte de décès
OPPOSE;JEAN;19400101;75056;20261001;75056;000123
EOF

COMMON_MAKE_ARGS=(
  RCLONE="$work_dir/bin/rclone"
  FILES_TO_PROCESS='deces-2026-m10\.txt\.gz'
  OPPOSITION_FILES_PATTERN='fichier-opposition-deces-.*\.csv\.gz'
  STORAGE_BUCKET=fixture-bucket
  STORAGE_ACCESS_KEY=fixture
  STORAGE_SECRET_KEY=fixture
  REPOSITORY_BUCKET=fixture-repo
)

expected_data=$(make --no-print-directory -s -C "$work_dir/repo" data-version "${COMMON_MAKE_ARGS[@]}" | tail -n 1)
expected_prep=$(make --no-print-directory -s -C "$work_dir/repo/packages/deces-dataprep" dataprep-version)
snapshot_name="esdata_${expected_prep}_${expected_data}"

echo "Starting local Elasticsearch 8.6.1..."
"$REAL_DOCKER" run -d --name "$es_container" \
  -p 127.0.0.1:0:9200 \
  -v "$work_dir/es-repo:/usr/share/elasticsearch/repo" \
  -e path.repo=/usr/share/elasticsearch/repo \
  -e discovery.type=single-node \
  -e xpack.security.enabled=false \
  -e cluster.routing.allocation.disk.threshold_enabled=false \
  -e "ES_JAVA_OPTS=-Xms256m -Xmx256m" \
  docker.elastic.co/elasticsearch/elasticsearch:8.6.1 >/dev/null

es_port=$("$REAL_DOCKER" port "$es_container" 9200/tcp | head -n 1 | awk -F: '{print $NF}')
export FIXTURE_ES_PORT="$es_port"

for _ in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:${es_port}/_cluster/health?wait_for_status=yellow&timeout=1s" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
curl -fsS "http://127.0.0.1:${es_port}/_cluster/health?wait_for_status=yellow&timeout=5s" >/dev/null || {
  "$REAL_DOCKER" logs --tail=50 "$es_container" >&2 || true
  exit 1
}

# Register real fs snapshot repository and pre-seed repo-config markers (repo already configured in ES).
curl -fsS -XPUT "http://127.0.0.1:${es_port}/_snapshot/matchID" -H 'Content-Type: application/json' \
  -d '{"type":"fs","settings":{"location":"/usr/share/elasticsearch/repo"}}' >/dev/null
touch "$work_dir/repo/packages/deces-infra/elasticsearch-repository-plugin" \
  "$work_dir/repo/packages/deces-infra/elasticsearch-repository-creds" \
  "$work_dir/repo/packages/deces-infra/elasticsearch-repository-config"

echo "Producer 1: indexing 1 doc and taking snapshot ${snapshot_name}..."
curl -fsS -XPUT "http://127.0.0.1:${es_port}/deces" -H 'Content-Type: application/json' \
  -d '{"settings":{"number_of_shards":1,"number_of_replicas":0}}' >/dev/null
curl -fsS "http://127.0.0.1:${es_port}/_cluster/health/deces?wait_for_status=green&timeout=15s" >/dev/null
curl -fsS -XPOST "http://127.0.0.1:${es_port}/deces/_doc/ctrl1" -H 'Content-Type: application/json' \
  -d '{"NOM":"TEMOIN","PRENOM":"Marie"}' >/dev/null
curl -fsS -XPOST "http://127.0.0.1:${es_port}/deces/_refresh" >/dev/null

: > "$ES_HTTP_LOG"
make --no-print-directory -s -C "$work_dir/repo/packages/deces-infra" elasticsearch-repository-backup \
  ES_INDEX=deces ES_BACKUP_NAME="$snapshot_name" BACKUP_TIMEOUT=30 \
  STORAGE_ACCESS_KEY=fixture STORAGE_SECRET_KEY=fixture REPOSITORY_BUCKET=fixture-repo

snap_before=$(curl -fsS "http://127.0.0.1:${es_port}/_snapshot/matchID/${snapshot_name}")
uuid_before=$(jq -r '.snapshots[0].uuid' <<<"$snap_before")
state_before=$(jq -r '.snapshots[0].state' <<<"$snap_before")
[ "$state_before" = "SUCCESS" ] || { echo "Producer 1 snapshot failed: $snap_before" >&2; exit 1; }

assert_zero_destructive_calls() {
  local phase="$1"
  if grep -Eq '^DELETE ' "$ES_HTTP_LOG"; then
    printf '%s issued destructive DELETE calls:\n%s\n' "$phase" "$(cat "$ES_HTTP_LOG")" >&2
    exit 1
  fi
  if grep -Eq '^PUT .*/_snapshot/matchID/' "$ES_HTTP_LOG"; then
    printf '%s issued snapshot PUT overwrite:\n%s\n' "$phase" "$(cat "$ES_HTTP_LOG")" >&2
    exit 1
  fi
}

assert_snapshot_preserved() {
  local phase="$1"
  local snap_after uuid_after state_after
  snap_after=$(curl -fsS "http://127.0.0.1:${es_port}/_snapshot/matchID/${snapshot_name}")
  uuid_after=$(jq -r '.snapshots[0].uuid' <<<"$snap_after")
  state_after=$(jq -r '.snapshots[0].state' <<<"$snap_after")
  [ "$state_after" = "SUCCESS" ] && [ "$uuid_after" = "$uuid_before" ] || {
    printf '%s altered existing snapshot! before=%s after=%s\n' "$phase" "$snap_before" "$snap_after" >&2
    exit 1
  }
}

echo "Scenario A: Producer 2 worker detects existing snapshot before recipe-run..."
: > "$ES_HTTP_LOG"
rm -f "$STUB_RECIPE_CALLED_MARKER"
make --no-print-directory -s -C "$work_dir/repo/packages/deces-dataprep" all-step1 watch-run all-step2 \
  EXPECTED_DATA_VERSION="$expected_data" EXPECTED_DATAPREP_VERSION="$expected_prep" \
  BACKUP_TIMEOUT=30 "${COMMON_MAKE_ARGS[@]}"

[ ! -e "$STUB_RECIPE_CALLED_MARKER" ] || { echo "Scenario A ran recipe-run despite existing snapshot" >&2; exit 1; }
assert_zero_destructive_calls "Scenario A"
assert_snapshot_preserved "Scenario A"

echo "Scenario B: Race after all-step1 — Producer 2 deletes local index and runs repository-push + backup..."
curl -fsS -XDELETE "http://127.0.0.1:${es_port}/deces" >/dev/null
curl -fsS -XPUT "http://127.0.0.1:${es_port}/deces" -H 'Content-Type: application/json' \
  -d '{"settings":{"number_of_shards":1,"number_of_replicas":0}}' >/dev/null
curl -fsS "http://127.0.0.1:${es_port}/_cluster/health/deces?wait_for_status=green&timeout=15s" >/dev/null
: > "$ES_HTTP_LOG"
rm -f "$work_dir/repo/packages/deces-dataprep/repository-push" \
  "$work_dir/repo/packages/deces-dataprep/repository-check"

make --no-print-directory -s -C "$work_dir/repo/packages/deces-dataprep" repository-push \
  EXPECTED_DATA_VERSION="$expected_data" EXPECTED_DATAPREP_VERSION="$expected_prep" \
  BACKUP_TIMEOUT=30 "${COMMON_MAKE_ARGS[@]}"
assert_zero_destructive_calls "Scenario B (repository-push)"
assert_snapshot_preserved "Scenario B (repository-push)"

: > "$ES_HTTP_LOG"
make --no-print-directory -s -C "$work_dir/repo/packages/deces-infra" elasticsearch-repository-backup \
  ES_INDEX=deces ES_BACKUP_NAME="$snapshot_name" BACKUP_TIMEOUT=30 \
  STORAGE_ACCESS_KEY=fixture STORAGE_SECRET_KEY=fixture REPOSITORY_BUCKET=fixture-repo
assert_zero_destructive_calls "Scenario B (direct backup)"
assert_snapshot_preserved "Scenario B (direct backup)"

# Prove Producer 1's snapshot is still restorable with its original 1 document.
curl -fsS -XDELETE "http://127.0.0.1:${es_port}/deces" >/dev/null
curl -fsS -XPOST "http://127.0.0.1:${es_port}/_snapshot/matchID/${snapshot_name}/_restore?wait_for_completion=true" \
  -H 'Content-Type: application/json' \
  -d '{"indices":"deces","ignore_unavailable":true,"include_global_state":false}' >/dev/null
restored_count=$(curl -fsS "http://127.0.0.1:${es_port}/deces/_count" | jq -r '.count')
[ "$restored_count" -eq 1 ] || { echo "Expected 1 restored doc from preserved snapshot, got $restored_count" >&2; exit 1; }

echo "Scenario C: Create-only behavior under PUT failure, tight race, and FAILED state..."
: > "$ES_HTTP_LOG"
if MOCK_ES_MODE=put_fails make --no-print-directory -s -C "$work_dir/repo/packages/deces-infra" elasticsearch-repository-backup \
  ES_INDEX=deces ES_BACKUP_NAME="$snapshot_name" BACKUP_TIMEOUT=4 \
  STORAGE_ACCESS_KEY=fixture STORAGE_SECRET_KEY=fixture REPOSITORY_BUCKET=fixture-repo >/dev/null 2>&1; then
  echo "Expected PUT failure to fail" >&2
  exit 1
fi
if grep -Eq '^DELETE ' "$ES_HTTP_LOG"; then
  echo "Scenario C (put_fails) issued DELETE" >&2
  exit 1
fi

: > "$ES_HTTP_LOG"
MOCK_ES_MODE=put_race_won make --no-print-directory -s -C "$work_dir/repo/packages/deces-infra" elasticsearch-repository-backup \
  ES_INDEX=deces ES_BACKUP_NAME=race-snap BACKUP_TIMEOUT=4 \
  STORAGE_ACCESS_KEY=fixture STORAGE_SECRET_KEY=fixture REPOSITORY_BUCKET=fixture-repo
if grep -Eq '^DELETE ' "$ES_HTTP_LOG"; then
  echo "Scenario C (put_race_won) issued DELETE" >&2
  exit 1
fi

: > "$ES_HTTP_LOG"
listed=$(MOCK_ES_MODE=failed_snap make --no-print-directory -s -C "$work_dir/repo/packages/deces-infra" elasticsearch-repository-list \
  STORAGE_ACCESS_KEY=fixture STORAGE_SECRET_KEY=fixture REPOSITORY_BUCKET=fixture-repo)
if grep -Fqx "broken-snap" <<<"$listed"; then
  echo "Expected FAILED snapshot to be excluded from repository-list, got: $listed" >&2
  exit 1
fi
if MOCK_ES_MODE=failed_snap make --no-print-directory -s -C "$work_dir/repo/packages/deces-infra" elasticsearch-repository-backup \
  ES_INDEX=deces ES_BACKUP_NAME=broken-snap BACKUP_TIMEOUT=4 \
  STORAGE_ACCESS_KEY=fixture STORAGE_SECRET_KEY=fixture REPOSITORY_BUCKET=fixture-repo >/dev/null 2>&1; then
  echo "Expected backup to refuse overwriting FAILED snapshot" >&2
  exit 1
fi
if grep -Eq '^DELETE ' "$ES_HTTP_LOG"; then
  echo "Scenario C (failed_snap) issued DELETE" >&2
  exit 1
fi

echo "Scenario D: Failing snapshot listing stops before worker/indexing/backup; HTTP 500 accepted & CRLF status..."
: > "$ES_HTTP_LOG"
rm -f "$STUB_RECIPE_CALLED_MARKER" "$work_dir/repo/packages/deces-dataprep/repository-check"
if MOCK_ES_MODE=list_fails make --no-print-directory -s -C "$work_dir/repo/packages/deces-dataprep" repository-check \
  "${COMMON_MAKE_ARGS[@]}" >/dev/null 2>&1; then
  echo "Expected repository-check to fail when snapshot listing fails" >&2
  exit 1
fi
touch "$work_dir/repo/packages/deces-dataprep/datagouv-to-s3"
rm -f "$work_dir/repo/packages/deces-dataprep/no-remote" "$work_dir/repo/packages/deces-dataprep/repository-check"
if MOCK_ES_MODE=list_fails make --no-print-directory -s -o datagouv-to-s3 -C "$work_dir/repo/packages/deces-dataprep" full-check \
  "${COMMON_MAKE_ARGS[@]}" >/dev/null 2>&1; then
  echo "Expected full-check to fail when snapshot listing fails" >&2
  exit 1
fi
[ ! -e "$work_dir/repo/packages/deces-dataprep/no-remote" ] || { echo "Scenario D (list_fails) touched no-remote on full-check" >&2; exit 1; }
rm -f "$work_dir/repo/packages/deces-dataprep/datagouv-to-s3"
if MOCK_ES_MODE=list_fails make --no-print-directory -s -C "$work_dir/repo/packages/deces-dataprep" all-step1 \
  EXPECTED_DATA_VERSION="$expected_data" EXPECTED_DATAPREP_VERSION="$expected_prep" \
  BACKUP_TIMEOUT=4 "${COMMON_MAKE_ARGS[@]}" >/dev/null 2>&1; then
  echo "Expected all-step1 to fail when snapshot listing fails" >&2
  exit 1
fi
[ ! -e "$STUB_RECIPE_CALLED_MARKER" ] || { echo "Scenario D (list_fails) ran recipe-run despite listing failure" >&2; exit 1; }

: > "$ES_HTTP_LOG"
rm -f "$work_dir/repo/packages/deces-dataprep/repository-push" \
  "$work_dir/repo/packages/deces-dataprep/repository-check"
if MOCK_ES_MODE=list_fails make --no-print-directory -s -C "$work_dir/repo/packages/deces-dataprep" repository-push \
  EXPECTED_DATA_VERSION="$expected_data" EXPECTED_DATAPREP_VERSION="$expected_prep" \
  BACKUP_TIMEOUT=4 "${COMMON_MAKE_ARGS[@]}" >/dev/null 2>&1; then
  echo "Expected repository-push to fail when snapshot listing fails" >&2
  exit 1
fi
assert_zero_destructive_calls "Scenario D (list_fails repository-push)"

: > "$ES_HTTP_LOG"
if MOCK_ES_MODE=put_http500_accepted make --no-print-directory -s -C "$work_dir/repo/packages/deces-infra" elasticsearch-repository-backup \
  ES_INDEX=deces ES_BACKUP_NAME="$snapshot_name" BACKUP_TIMEOUT=4 \
  STORAGE_ACCESS_KEY=fixture STORAGE_SECRET_KEY=fixture REPOSITORY_BUCKET=fixture-repo >/dev/null 2>&1; then
  echo "Expected PUT HTTP 500 with accepted=true to fail" >&2
  exit 1
fi
if grep -Eq '^DELETE ' "$ES_HTTP_LOG"; then
  echo "Scenario D (put_http500_accepted) issued DELETE" >&2
  exit 1
fi

: > "$ES_HTTP_LOG"
MOCK_ES_MODE=tty_crlf make --no-print-directory -s -C "$work_dir/repo/packages/deces-infra" elasticsearch-repository-backup \
  ES_INDEX=deces ES_BACKUP_NAME=tty-snap BACKUP_TIMEOUT=4 \
  STORAGE_ACCESS_KEY=fixture STORAGE_SECRET_KEY=fixture REPOSITORY_BUCKET=fixture-repo
assert_zero_destructive_calls "Scenario D (tty_crlf)"

echo "snapshot preservation fixture test: ok (zero destructive calls, existing snapshot preserved)"
