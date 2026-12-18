#!/usr/bin/env bash
# Exercise workflow scripts and real staging, processing and publication recipes.
# Replace the remote worker, storage, recipe and ES with local test doubles.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
work=$(mktemp -d "$here/.work-pipeline.XXXXXX")
trap 'rm -rf "$work"' EXIT
cd "$work"
monthly=$root/.github/workflows/dataprep-monthly.yml
ci=$root/.github/workflows/ci.yml
step() {
  awk -v name="$2" '
    $0 == "      - name: " name { active=1 }
    active && /^        run: \|/ { body=1; next }
    body && /^ *$/ { next }
    body && !/^          / { exit }
    body { print substr($0, 11) }
  ' "$1" > "$3"
  test -s "$3"
}
step "$monthly" 'Check dataprep full snapshot' check
step "$monthly" 'Run dataprep full remote-all' worker
step "$monthly" 'Capture prod snapshot metadata' capture
step "$ci" 'Ensure the January test snapshot exists' ensure

mkdir -p bucket packages/{tools,deces-infra,deces-backend,deces-ui/nginx,dataprep-backend/log,deces-dataprep}
cp "$root/Makefile" .
cp "$root/packages/deces-backend/Dockerfile" packages/deces-backend/
cp "$root/packages/deces-ui/nginx/Dockerfile" packages/deces-ui/nginx/
cp -r "$here"/../{Makefile,version.sh,data-version.sh,checked-snapshot.sh,tagfiles.version,projects,docker-compose-local.yml} packages/deces-dataprep/
touch packages/deces-dataprep/insee-overrides.list packages/deces-infra/docker-compose-redis.yml published
export FIXTURE=$work APP_VERSION=fixture DECES_BACKEND_APP_VERSION=fixture
export DATAPREP_BACKEND_IMAGE_VERSION=fixture SLACK_WEBHOOK='' TAG_SHA=0123456789012345678901234567890123456789
export PROD_REPOSITORY_BUCKET=fixture GITHUB_ENV="$work/env" GITHUB_OUTPUT="$work/output"
export DATAPREP_FILES_TO_PROCESS_PROD
DATAPREP_FILES_TO_PROCESS_PROD=$(sed -n "s/^ *DATAPREP_FILES_TO_PROCESS_PROD: '\(.*\)'$/\1/p" "$monthly")
export REGISTER=fichier-opposition-deces-test.csv.gz
printf "Code du lieu de décès;Date de décès;Numéro d'acte de décès\nA;B;C\n" > first
printf 'extra;row;here\n' | cat first - | gzip -nc > changed.gz
gzip -nc first > "bucket/$REGISTER"
echo record | gzip -nc > bucket/deces-2020-m01.txt.gz
cp bucket/deces-2020-m01.txt.gz bucket/deces-1970.txt.gz
cat > packages/tools/Makefile <<'EOF'
SHELL=/bin/bash
config datagouv-to-storage remote-config remote-clean remote-deploy SCW-instance-delete-stale-running:
	@:
get-catalog:
	@cd "$$FIXTURE/bucket"; ls | grep -E '^(${FILES_PATTERN})$$' > "$$CATALOG"
storage-pull:
	@echo "$$FILE" >> "$$FIXTURE/pulls"
	@cp "$$FIXTURE/bucket/$$FILE" "$$DATA_DIR/"
remote-actions:
	@test "$$REMOTE_GIT_COMMIT" = "$$TAG_SHA"
	@test "$$FILES_TO_PROCESS" = "$$DATAPREP_FILES_TO_PROCESS_PROD"
	@echo "$$ACTIONS $$EXPECTED_DATAPREP_VERSION $$EXPECTED_DATA_VERSION" >> "$$FIXTURE/actions"
	@env -u MAKEFLAGS -u MFLAGS make -s -C ../deces-dataprep "$$ACTIONS" \
		EXPECTED_DATA_VERSION="$$EXPECTED_DATA_VERSION" EXPECTED_DATAPREP_VERSION="$$EXPECTED_DATAPREP_VERSION" \
		FILES_TO_PROCESS="$$FILES_TO_PROCESS" DATAPREP_BACKEND_MAKEOVERRIDES=APP_VERSION=fixture
	@if [ "$$ACTIONS" = all-step1 ]; then cp "$$FIXTURE/changed.gz" "$$FIXTURE/bucket/$$REGISTER"; fi
EOF
cat > packages/deces-infra/Makefile <<'EOF'
elasticsearch-local elasticsearch-stop elasticsearch-repository-config:
	@:
elasticsearch-repository-list:
	@test "$$REPOSITORY_BUCKET" = fixture && test -z "$$FAIL_LIST"
	@cat "$$FIXTURE/published"
elasticsearch-repository-backup:
	@test -z "$$FAIL_PUT"
	@echo "$$ES_BACKUP_NAME" >> "$$FIXTURE/published"
EOF
cat > packages/dataprep-backend/Makefile <<'EOF'
version backend-build backend-stop backend-dev-stop:
	@:
recipe-run:
	@test "$$DATAGOUV_CONNECTOR" = upload
	@cp "$$UPLOAD/$$REGISTER" "$$FIXTURE/processed.gz"
	@echo 'end : run successfully end of all' > log/test-deces_dataprep.log
EOF

bash check
export SNAPSHOT_NAME DATAPREP_VERSION DATA_VERSION EXPECTED_DATA_VERSION EXPECTED_DATAPREP_VERSION
SNAPSHOT_NAME=$(sed -n 's/^snapshot_name=//p' output)
DATAPREP_VERSION=$(sed -n 's/^dataprep_version=//p' output)
DATA_VERSION=$(sed -n 's/^data_version=//p' output)
[[ $SNAPSHOT_NAME == "esdata_${DATAPREP_VERSION}_${DATA_VERSION}" && $(cat pulls) == "$REGISTER" ]]
EXPECTED_DATAPREP_VERSION=$DATAPREP_VERSION EXPECTED_DATA_VERSION=$DATA_VERSION
cp changed.gz "bucket/$REGISTER"
if bash worker >log 2>&1; then exit 1; fi
grep -q 'Expected source data version' log || { cat log; exit 1; }
[[ ! -s published && ! -e processed.gz ]]
gzip -nc first > "bucket/$REGISTER"
bash worker
grep -Fxq "all-step1 $DATAPREP_VERSION $DATA_VERSION" actions
grep -Fxq "all-step2 $DATAPREP_VERSION $DATA_VERSION" actions
cmp first <(gzip -dc processed.gz)
cmp changed.gz "bucket/$REGISTER"
[[ $(cat published) == "$SNAPSHOT_NAME" ]]
: > pulls
printf 'now corrupt' > "bucket/$REGISTER"
export PREVIOUS_SNAPSHOT_NAME=esdata_ffffffff_00000000
bash capture
grep -Fxq force_restore=true output
[[ ! -s pulls ]]
echo 'Monthly rejected staging drift and preserved one name across later changes'

unset EXPECTED_DATA_VERSION EXPECTED_DATAPREP_VERSION
gzip -nc first > "bucket/$REGISTER"
bash check
grep -Fxq reuse=true output
[[ -e packages/deces-dataprep/no-remote && $(cat pulls) == "$REGISTER" ]]
: > pulls
cp changed.gz "bucket/$REGISTER"
EXPECTED_DATAPREP_VERSION=$DATAPREP_VERSION EXPECTED_DATA_VERSION=$DATA_VERSION bash worker
PREVIOUS_SNAPSHOT_NAME="esdata_ffffffff_$DATA_VERSION" bash capture
[[ ! -s pulls && $(tail -1 output) == force_restore=false ]]
echo "${SNAPSHOT_NAME}0" > published
: > output
if bash capture >log 2>&1; then exit 1; fi
[[ ! -s output ]]
echo 'Reuse checked exact publication and ignored prep-only changes'

export GIT_BRANCH=dev REPOSITORY_BUCKET=fixture FILES_TO_PROCESS=deces-2020-m01.txt.gz
export REFRESH_INPUTS=false CHUNK_SIZE=1000 ES_THREADS=1 RECIPE_THREADS=1 ES_MEM=1g
make -s -C packages/deces-dataprep clean
: > published
if FAIL_LIST=1 bash ensure >log 2>&1; then exit 1; fi
[[ ! -s output ]]
if FAIL_PUT=1 bash ensure >log 2>&1; then exit 1; fi
[[ ! -s output && ! -s published ]]
make -s -C packages/deces-dataprep clean
bash ensure
[[ $(cat output) == "snapshot_name=$(cat published)" && -s published ]]
rm processed.gz
bash ensure
[[ ! -e processed.gz && $(wc -l < published) == 1 ]]
echo 'CI failed closed on lookup and publication errors, built once, then reused'

make -s -C packages/deces-dataprep clean
: > published
make -s artifact-produce-dataprep-snapshot FILES_TO_PROCESS="$DATAPREP_FILES_TO_PROCESS_PROD"
gzip -nc first > "bucket/$REGISTER"
make -s artifact-publish-dataprep-snapshot FILES_TO_PROCESS="$DATAPREP_FILES_TO_PROCESS_PROD"
[[ $(cat published) == "$(cat packages/deces-dataprep/data/processed-snapshot)" ]]
[[ $(cat published) != "$SNAPSHOT_NAME" ]]
echo 'CD published the processed snapshot after source drift'
