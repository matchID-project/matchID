#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d "$here/.work-download.XXXXXX")
trap 'rm -rf "$work"' EXIT
mkdir -p "$work"/{tools,data,bin}
cp "$here"/../{Makefile,artifacts.SCW,artifacts.OS.ovh,artifacts.EC2.outscale,tagfiles.tools.version,datagouv-download.sh} "$work/tools/"
ln -s "$here/../../deces-dataprep" "$work/deces-dataprep"
cd "$work"
export SLACK_WEBHOOK="" FIXTURE=$work PATH="$work/bin:$PATH"
cat > bin/curl <<'EOF'
#!/usr/bin/env bash
set -eu
if [[ $* == *'/fixture/' ]]; then cat "$FIXTURE/resources"; exit 0; fi
[[ $* == *'-fsSL'* && $2 == -o ]]
cp "$FIXTURE/input" "$3"
echo "${STATUS:-200}"
exit "${TRANSFER:-0}"
EOF
cat > bin/rclone <<'EOF'
#!/usr/bin/env bash
set -eu
case "$*" in
  *' ls '*) cat "$FIXTURE/stored" ;;
  *' copy '*) basename "$3" >> "$FIXTURE/copies"; exit "${COPY:-0}" ;;
  *) exit 1 ;;
esac
EOF
chmod +x bin/*
file=fichier-opposition-deces-a.csv
printf "Code du lieu de décès;Date de décès;Numéro d'acte de décès\nA;B;C\n" > valid
printf 'old' > "data/$file.gz"
touch "data/$file.gz.sha1" data/fichier-opposition-deces-stale.csv.gz stored
resources() {
  jq -n --arg url "https://fixture.invalid/$1" --arg sum "$2" --argjson size "$3" \
    '{resources:[{url:$url,checksum:(if $sum=="" then null else {type:"sha256",value:$sum} end),filesize:$size}]}' > resources
}
sync_files() {
  make -s -C tools -o config -B datagouv-to-storage RCLONE="$work/bin/rclone" \
    DATAGOUV_DATASET=fixture DATA_DIR="$work/data" FILES_PATTERN='fichier-opposition-deces-.*\.csv(\.gz)?' \
    FILES_PATTERN_FORCE="$force"
}
reject() {
  if sync_files >log 2>&1; then echo "Unexpected success $*"; exit 1; fi
  [[ ! -e copies && $(cat "data/$file.gz") == old ]]
}
cp valid input
force=''
resources "$file" '' null
TRANSFER=18 reject initial
force='fichier-opposition-deces-.*\.csv(\.gz)?'
echo "1 $file.gz" > stored
TRANSFER=18 reject forced
TRANSFER=22 reject http
STATUS=206 reject partial
STATUS=500 reject error
resources "$file" '' 999
reject size
resources "$file" bad null
reject checksum
jq '.resources[0] |= (.checksum=null | .extras={"analysis:checksum":"0000000000000000000000000000000000000000"})' resources > extra
mv extra resources
reject analysis-checksum
resources "$file.gz" '' null
gzip -c valid | head -c -5 > input
reject truncated
gzip -c /dev/null > input
reject empty
resources "$file" '' null
head -1 valid > input
reject header
echo 'A;B' >> input
reject row
cp valid input
resources "$file" '' null
sync_files >log 2>&1
grep -Fq "::warning::No advertised size or checksum for $file" log
printf 'old' > "data/$file.gz"
: > copies
resources "$file" "$(sha256sum valid | cut -d' ' -f1)" "$(wc -c < valid)"
sync_files >log 2>&1
if grep -Fq '::warning::No advertised' log; then exit 1; fi
gzip -nc valid | cmp - "data/$file.gz"
[[ $(cat copies) == "$file.gz" ]]
jq '.resources += [(.resources[0] | .url |= sub("a.csv";"b.csv"))]' resources > extra
mv extra resources
: > copies
if COPY=1 sync_files >log 2>&1; then exit 1; fi
[[ $(cat copies) == "$file.gz" ]]
echo "Initial, forced, integrity, atomic replacement and upload checks passed"
