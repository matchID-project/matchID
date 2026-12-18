#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
workflow="$root/.github/workflows/dataprep-monthly.yml"
work=$(mktemp -d "$here/.work-version.XXXXXX")
trap 'rm -rf "$work"' EXIT
cd "$work"

# Run the real root and tools recipes against a local catalog only.
mkdir -p bucket packages/tools packages/deces-backend packages/deces-ui/nginx
cp "$root/Makefile" .
cp "$root"/packages/tools/{Makefile,artifacts.SCW,artifacts.OS.ovh,artifacts.EC2.outscale,tagfiles.tools.version} packages/tools/
cp "$root/packages/deces-backend/Dockerfile" packages/deces-backend/
cp "$root/packages/deces-ui/nginx/Dockerfile" packages/deces-ui/nginx/
ln -s "$root/packages/deces-dataprep" packages/deces-dataprep
ln -s "$root/packages/deces-infra" packages/deces-infra
export APP_VERSION=fixture DECES_BACKEND_APP_VERSION=fixture
printf 'override RCLONE := %s/rclone\n' "$work" > packages/tools/artifacts
cat > rclone <<'EOF'
#!/usr/bin/env bash
set -eu
cd "$FIXTURE_BUCKET"
case "$*" in
  *" ls "*) printf '1 %s\n' * ;;
  *" copy "*) src=${@: -2:1}; cp "${src##*/}" "${!#}" ;;
  *) exit 1 ;;
esac
EOF
chmod +x rclone
export FIXTURE_BUCKET="$work/bucket"
export DATAPREP_FILES_TO_PROCESS_PROD
DATAPREP_FILES_TO_PROCESS_PROD=$(sed -n "s/^ *DATAPREP_FILES_TO_PROCESS_PROD: '\(.*\)'$/\1/p" "$workflow")
[[ $DATAPREP_FILES_TO_PROCESS_PROD == *'('*'|'* ]]
export PROD_REPOSITORY_BUCKET=fixture PREVIOUS_SNAPSHOT_NAME='' GITHUB_ENV="$work/env" GITHUB_OUTPUT="$work/output"
awk '
  /^      - name: Capture prod snapshot metadata$/ { step=1 }
  step && /^        run: / { body=1; next }
  body && /^        env:/ { exit }
  body { print substr($0, 11) }
' "$workflow" > capture.sh

selected=(deces-{1970,1999,2000,2024,2025-m01,2026-m12}.txt.gz)
touch "${selected[@]/#/bucket/}" bucket/deces-{1969,2025,2024-m12,2026-m00,2026-m13,2027-m01}.txt.gz \
  bucket/deces-2024xtxt.gz bucket/deaths.txt.gz
register=fichier-opposition-deces-test.csv.gz
printf "Code du lieu de décès;Date de décès;Numéro d'acte de décès\nA;B;C\n" > input.csv
touch -t 202001010000 input.csv
gzip -c input.csv > "bucket/$register"
cp "bucket/$register" original.gz
bash capture.sh
first=$(sed -n 's/^snapshot_name=//p' output)
[[ $first =~ ^esdata_[a-f0-9]{8}_[a-f0-9]{8}$ ]]
printf '%s\n' "${selected[@]}" > expected.catalog
printf '%s\n' "$register" > opposition.catalog
expected=$(bash packages/deces-dataprep/data-version.sh catalog --death-catalog expected.catalog \
  --opp-catalog opposition.catalog --opp-dir bucket)
[[ ${first##*_} == "$expected" ]]
echo "Monthly selected the six expected files and produced $first"

# Exercise the command-line override as well as Monthly's environment variable.
touch -t 202001020000 input.csv
gzip -c input.csv > "bucket/$register"
if cmp -s original.gz "bucket/$register"; then exit 1; fi
second=$(make -s artifact-version-dataprep-snapshot FILES_TO_PROCESS="$DATAPREP_FILES_TO_PROCESS_PROD")
[[ $second == "$first" ]]
sed -i 's/A;B;C/A;B;D/' input.csv
touch -t 202001020000 input.csv
gzip -c input.csv > "bucket/$register"
third=$(make -s artifact-version-dataprep-snapshot FILES_TO_PROCESS="$DATAPREP_FILES_TO_PROCESS_PROD")
[[ $third != "$first" ]]
local_version=$(make -s data-version DATA_VERSION_SOURCE=local DATA_VERSION_INPUT_DIR="$work/bucket" \
  FILES_TO_PROCESS="$DATAPREP_FILES_TO_PROCESS_PROD")
[[ ${third##*_} == "$local_version" ]]
echo "Changed mtime preserved $second and one corrected line produced $third"

printf 'invalid' > "bucket/$register"
if bash capture.sh >/dev/null 2>&1; then exit 1; fi
[[ $(cat .data.sha1) == "$local_version" ]]
echo "Corrupt register rejected without overwriting the last version"
