#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/../../.." && pwd)"
work_dir="$(mktemp -d "$script_dir/.work-privacy.XXXXXX")"
es_container="matchid-privacy-es-$$"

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

# Minimal stub for packages/dataprep-backend (image matchid/matchid-backend is not available locally).
mkdir -p "$work_dir/repo/packages/dataprep-backend/log"
printf '1.0.0\n' > "$work_dir/repo/packages/dataprep-backend/VERSION"
cp -a "$repo_root/packages/dataprep-backend/conf" "$work_dir/repo/packages/dataprep-backend/conf"
cp "$repo_root/packages/dataprep-backend/docker-compose-local.yml" "$work_dir/repo/packages/dataprep-backend/docker-compose-local.yml"

cat > "$work_dir/repo/packages/dataprep-backend/Makefile" <<'EOF'
SHELL=/bin/bash
export DATAPREP_PROJECT_NAME ?= deces-dataprep
export DATAPREP_PROJECT_SOURCE_PATH ?=
export ES_HOST ?= deces-elasticsearch
export ES_INDEX ?= deces
export DATAGOUV_CONNECTOR ?= s3
export UPLOAD ?= $(CURDIR)/upload
export FILES_TO_PROCESS ?=
export OPPOSITION_FILES_PATTERN ?= fichier-opposition-deces-.*\.csv\.gz

version:
	@echo matchID backend 1.0.0-stub

recipe-run:
	@set -euo pipefail; \
	if [ "${DATAGOUV_CONNECTOR}" != "upload" ]; then \
		echo "Expected DATAGOUV_CONNECTOR=upload, got ${DATAGOUV_CONNECTOR}" >&2; \
		exit 1; \
	fi; \
	mkdir -p "${CURDIR}/log"; \
	touch "${STUB_RECIPE_CALLED_MARKER}"; \
	death_files=(); \
	while IFS= read -r -d '' f; do \
		name=$$(basename "$$f"); \
		if grep -Eq "^(${FILES_TO_PROCESS})$$" <<<"$$name"; then \
			death_files+=("$$f"); \
		fi; \
	done < <(find "${UPLOAD}" -maxdepth 1 -type f -print0 | LC_ALL=C sort -z); \
	opp_files=(); \
	while IFS= read -r -d '' f; do \
		name=$$(basename "$$f"); \
		if grep -Eq "^(${OPPOSITION_FILES_PATTERN})$$" <<<"$$name"; then \
			opp_files+=("$$f"); \
		fi; \
	done < <(find "${UPLOAD}" -maxdepth 1 -type f -print0 | LC_ALL=C sort -z); \
	if [ "$${#death_files[@]}" -eq 0 ] || [ "$${#opp_files[@]}" -eq 0 ]; then \
		echo "Missing staged death or opposition files in ${UPLOAD}" >&2; \
		exit 1; \
	fi; \
	opp_keys="$${UPLOAD}/.opp_keys.tmp"; \
	: > "$$opp_keys"; \
	for opp in "$${opp_files[@]}"; do \
		gzip -dc "$$opp" | tr -d '\r' | awk -F';' 'NR > 1 { print $$6 "|" $$5 "|" $$7 }' >> "$$opp_keys"; \
	done; \
	es_port="$${FIXTURE_ES_PORT}"; \
	curl -fsS -XDELETE "http://127.0.0.1:$${es_port}/${ES_INDEX}" >/dev/null 2>&1 || true; \
	curl -fsS -XPUT "http://127.0.0.1:$${es_port}/${ES_INDEX}" -H 'Content-Type: application/json' \
		-d '{"settings":{"number_of_shards":1,"number_of_replicas":0}}' >/dev/null; \
	curl -fsS "http://127.0.0.1:$${es_port}/_cluster/health/${ES_INDEX}?wait_for_status=green&timeout=15s" >/dev/null; \
	for df in "$${death_files[@]}"; do \
		while IFS= read -r line; do \
			nom_prenoms=$$(printf '%s' "$${line:0:80}" | sed 's/[[:space:]]*$$//'); \
			sexe="$${line:80:1}"; \
			dob="$${line:81:8}"; \
			dod="$${line:154:8}"; \
			code_deces="$${line:162:5}"; \
			num_deces=$$(printf '%s' "$${line:167:9}" | sed 's/[[:space:]]*$$//'); \
			key="$${code_deces}|$${dod}|$${num_deces}"; \
			if grep -Fqx "$$key" "$$opp_keys"; then \
				continue; \
			fi; \
			nom="$${nom_prenoms%%\**}"; \
			payload=$$(jq -cn --arg nom "$$nom" --arg nom_prenoms "$$nom_prenoms" \
				--arg sexe "$$sexe" --arg dob "$$dob" --arg dod "$$dod" \
				--arg code "$$code_deces" --arg num "$$num_deces" \
				'{NOM:$$nom,NOM_PRENOMS:$$nom_prenoms,SEXE:$$sexe,DATE_NAISSANCE:$$dob,DATE_DECES:$$dod,CODE_INSEE_DECES:$$code,NUM_DECES:$$num}'); \
			curl -fsS -XPOST "http://127.0.0.1:$${es_port}/${ES_INDEX}/_doc" -H 'Content-Type: application/json' -d "$$payload" >/dev/null; \
		done < <(gzip -dc "$$df"); \
	done; \
	rm -f "$$opp_keys"; \
	curl -fsS -XPOST "http://127.0.0.1:$${es_port}/${ES_INDEX}/_refresh" >/dev/null; \
	printf '2026-12-15T00:00:00 - end : run successfully\n' > "${CURDIR}/log/2026-12-15T00:00:00-deces_dataprep.log"
EOF

# Stub rclone operating solely against $work_dir/bucket.
cat > "$work_dir/bin/rclone" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
while [ "$#" -gt 0 ]; do
  case "$1" in
    -q|--progress|--s3-acl=*) shift ;;
    ls)
      target="${2#*:}"
      bucket_dir="$FIXTURE_BUCKET_DIR"
      if [ -d "$bucket_dir" ]; then
        while IFS= read -r -d '' f; do
          printf '123 %s\n' "$(basename "$f")"
        done < <(find "$bucket_dir" -maxdepth 1 -type f -print0 | LC_ALL=C sort -z)
      fi
      exit 0
      ;;
    copy)
      src="${2#*:}"
      dst="$3"
      file="${src#*/}"
      [ -f "$FIXTURE_BUCKET_DIR/$file" ] || { echo "missing object $file" >&2; exit 1; }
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

# Stub docker for Make targets that check/exec ES container; real ES runs on FIXTURE_ES_PORT.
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
      args=()
      for a in "$@"; do
        args+=("${a//localhost:9200/127.0.0.1:${FIXTURE_ES_PORT}}")
      done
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
export STUB_RECIPE_CALLED_MARKER="$work_dir/recipe-called"
export PATH="$work_dir/bin:$PATH"

# Build synthetic fixed-width death file (exact 177-char INSEE layout: 80+1+8+5+30+30+8+5+10).
format_fwf_record() {
  local nom="$1" sexe="$2" dob="$3" cog_n="$4" com_n="$5" pays_n="$6" dod="$7" cog_d="$8" num="$9"
  printf '%-80s%-1s%-8s%-5s%-30s%-30s%-8s%-5s%-10s\n' \
    "$nom" "$sexe" "$dob" "$cog_n" "$com_n" "$pays_n" "$dod" "$cog_d" "$num"
}

{
  format_fwf_record "OPPOSE*JEAN/" "1" "19400101" "75056" "PARIS" "" "20261001" "75056" "000123"
  format_fwf_record "TEMOIN*MARIE/" "2" "19420202" "69123" "LYON" "" "20261002" "69123" "000456"
} | gzip -c > "$work_dir/bucket/deces-2026-m10.txt.gz"

COMMON_MAKE_ARGS=(
  RCLONE="$work_dir/bin/rclone"
  FILES_TO_PROCESS='deces-2026-m10\.txt\.gz'
  OPPOSITION_FILES_PATTERN='fichier-opposition-deces-.*\.csv\.gz'
  STORAGE_BUCKET=fixture-bucket
  STORAGE_ACCESS_KEY=fixture
  STORAGE_SECRET_KEY=fixture
  REPOSITORY_BUCKET=fixture-repo
)

echo "1) Verifying missing opposition register fails before indexing..."
if make --no-print-directory -s -C "$work_dir/repo" data-version "${COMMON_MAKE_ARGS[@]}" >/dev/null 2>&1; then
  echo "Expected data-version to fail when opposition register is missing" >&2
  exit 1
fi
if make --no-print-directory -s -C "$work_dir/repo/packages/deces-dataprep" snapshot-stage \
  EXPECTED_DATA_VERSION=00000000 "${COMMON_MAKE_ARGS[@]}" >/dev/null 2>&1; then
  echo "Expected snapshot-stage to fail when opposition register is missing" >&2
  exit 1
fi

echo "2) Verifying data version covers opposition register filename & contents..."
cat <<'EOF' | gzip -c > "$work_dir/bucket/fichier-opposition-deces-2026.csv.gz"
Nom;Prénom;Date de naissance;Code du lieu de naissance;Date de décès;Code du lieu de décès;Numéro d'acte de décès
OPPOSE;JEAN;19400101;75056;20261001;75056;000123
EOF
v1=$(make --no-print-directory -s -C "$work_dir/repo" data-version "${COMMON_MAKE_ARGS[@]}" | tail -n 1)
[[ "$v1" =~ ^[0-9a-f]{8}$ ]] || { echo "Invalid data version: $v1" >&2; exit 1; }

cat <<'EOF' | gzip -c > "$work_dir/bucket/fichier-opposition-deces-2026.csv.gz"
Nom;Prénom;Date de naissance;Code du lieu de naissance;Date de décès;Code du lieu de décès;Numéro d'acte de décès
OPPOSE;JEAN;19400101;75056;20261001;75056;000123
AUTRE;PAUL;19500101;75056;20261003;75056;000789
EOF
v2=$(make --no-print-directory -s -C "$work_dir/repo" data-version "${COMMON_MAKE_ARGS[@]}" | tail -n 1)
[ "$v1" != "$v2" ] || { echo "Expected opposition content change to change data version ($v1 == $v2)" >&2; exit 1; }

# Restore single-entry opposition register for the remaining checks.
cat <<'EOF' | gzip -c > "$work_dir/bucket/fichier-opposition-deces-2026.csv.gz"
Nom;Prénom;Date de naissance;Code du lieu de naissance;Date de décès;Code du lieu de décès;Numéro d'acte de décès
OPPOSE;JEAN;19400101;75056;20261001;75056;000123
EOF
expected_data=$(make --no-print-directory -s -C "$work_dir/repo" data-version "${COMMON_MAKE_ARGS[@]}" | tail -n 1)
expected_local=$(make --no-print-directory -s -C "$work_dir/repo" data-version \
  DATA_VERSION_SOURCE=local DATA_VERSION_INPUT_DIR="$work_dir/bucket" \
  FILES_TO_PROCESS='deces-2026-m10\.txt\.gz' \
  OPPOSITION_FILES_PATTERN='fichier-opposition-deces-.*\.csv\.gz' | tail -n 1)
[ "$expected_data" = "$expected_local" ] || {
  echo "Expected storage data-version ($expected_data) to equal local data-version ($expected_local)" >&2
  exit 1
}
expected_prep=$(make --no-print-directory -s -C "$work_dir/repo/packages/deces-dataprep" dataprep-version)

echo "3) Verifying corrupt or malformed opposition register fails before indexing..."
printf 'not-a-gzip' > "$work_dir/bucket/fichier-opposition-deces-2026.csv.gz"
rm -f "$STUB_RECIPE_CALLED_MARKER"
if make --no-print-directory -s -C "$work_dir/repo/packages/deces-dataprep" all-step1 \
  EXPECTED_DATA_VERSION="$expected_data" EXPECTED_DATAPREP_VERSION="$expected_prep" \
  "${COMMON_MAKE_ARGS[@]}" >/dev/null 2>&1; then
  echo "Expected corrupt gzip opposition register to fail before indexing" >&2
  exit 1
fi
[ ! -e "$STUB_RECIPE_CALLED_MARKER" ] || { echo "Indexing ran despite corrupt opposition register" >&2; exit 1; }

printf 'col1;col2;col3\n1;2;3\n' | gzip -c > "$work_dir/bucket/fichier-opposition-deces-2026.csv.gz"
if make --no-print-directory -s -C "$work_dir/repo/packages/deces-dataprep" all-step1 \
  EXPECTED_DATA_VERSION="$expected_data" EXPECTED_DATAPREP_VERSION="$expected_prep" \
  "${COMMON_MAKE_ARGS[@]}" >/dev/null 2>&1; then
  echo "Expected malformed CSV header in opposition register to fail before indexing" >&2
  exit 1
fi
[ ! -e "$STUB_RECIPE_CALLED_MARKER" ] || { echo "Indexing ran despite malformed opposition CSV header" >&2; exit 1; }

# Restore valid opposition register.
cat <<'EOF' | gzip -c > "$work_dir/bucket/fichier-opposition-deces-2026.csv.gz"
Nom;Prénom;Date de naissance;Code du lieu de naissance;Date de décès;Code du lieu de décès;Numéro d'acte de décès
OPPOSE;JEAN;19400101;75056;20261001;75056;000123
EOF

echo "4) Starting local Elasticsearch 8.6.1 and running staging + connector switch + indexing..."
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
curl -fsS -XPUT "http://127.0.0.1:${es_port}/_snapshot/matchID" -H 'Content-Type: application/json' \
  -d '{"type":"fs","settings":{"location":"/usr/share/elasticsearch/repo"}}' >/dev/null

# Pre-seed repository-config marker since local ES uses fs/no S3 plugin; test only exercises staging + indexing here.
touch "$work_dir/repo/packages/deces-infra/elasticsearch-repository-plugin" \
  "$work_dir/repo/packages/deces-infra/elasticsearch-repository-creds" \
  "$work_dir/repo/packages/deces-infra/elasticsearch-repository-config"

make --no-print-directory -s -C "$work_dir/repo/packages/deces-dataprep" all-step1 \
  EXPECTED_DATA_VERSION="$expected_data" EXPECTED_DATAPREP_VERSION="$expected_prep" \
  "${COMMON_MAKE_ARGS[@]}"

[ -f "$STUB_RECIPE_CALLED_MARKER" ] || { echo "Expected recipe-run to execute after valid staging" >&2; exit 1; }
staged_dir="$work_dir/repo/packages/deces-dataprep/data/snapshot-inputs"
[ -f "$staged_dir/deces-2026-m10.txt.gz" ] || { echo "Missing staged death file" >&2; exit 1; }
[ -f "$staged_dir/fichier-opposition-deces-2026.csv.gz" ] || { echo "Missing staged opposition file" >&2; exit 1; }

# Verify repeat staging succeeds cleanly when snapshot-inputs already exists.
make --no-print-directory -s -C "$work_dir/repo/packages/deces-dataprep" snapshot-stage \
  EXPECTED_DATA_VERSION="$expected_data" EXPECTED_DATAPREP_VERSION="$expected_prep" \
  "${COMMON_MAKE_ARGS[@]}"

search_json=$(curl -fsS "http://127.0.0.1:${es_port}/deces/_search")
total_hits=$(jq -r '.hits.total.value' <<<"$search_json")
[ "$total_hits" -eq 1 ] || {
  printf 'Expected 1 indexed document (opposed dropped, control kept), got %s: %s\n' "$total_hits" "$search_json" >&2
  exit 1
}
if grep -q 'OPPOSE' <<<"$search_json"; then
  printf 'Privacy violation: opposed synthetic record present in ES index: %s\n' "$search_json" >&2
  exit 1
fi
if ! grep -q 'TEMOIN' <<<"$search_json"; then
  printf 'Control synthetic record missing from ES index: %s\n' "$search_json" >&2
  exit 1
fi

echo "snapshot privacy fixture test: ok (opposed record absent, control record present)"
