#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

catalog=$1 stored=$2 dir=$3 pattern=$4 force=$5
stage=$(mktemp -d "$dir/.downloads.XXXXXX")
trap 'rm -rf "$stage"' EXIT
: > "$stage/downloads.list"

verify_download() {
  local source=$1 checksum=$2 size=$3 algorithm digest actual
  [[ -s $source ]]
  # Accepted risk (L-1): without an advertised size or checksum, a response cut
  # at a line boundary still passes the format checks. data.gouv advertised both
  # for the opposition register when this was written; make the gap visible.
  if [[ $size == - && ( $checksum == - || $checksum == no-more-checksum ) ]]; then
    echo "::warning::No advertised size or checksum for $file; only format validation applies" >&2
  fi
  if [[ $size != - ]]; then
    [[ $size == "$(wc -c < "$source")" ]] || { echo "Resource size mismatch" >&2; exit 1; }
  fi
  case "$checksum" in
    -|no-more-checksum) return 0 ;;
    *:*) algorithm=${checksum%%:*}; digest=${checksum#*:} ;;
    *)
      digest=$checksum
      case ${#digest} in
        32) algorithm=md5 ;;
        40) algorithm=sha1 ;;
        64) algorithm=sha256 ;;
        128) algorithm=sha512 ;;
        *) echo "Invalid resource checksum" >&2; exit 1 ;;
      esac
      ;;
  esac
  case "${algorithm,,}" in
    md5|sha1|sha256|sha512) actual=$("${algorithm,,}sum" < "$source") ;;
    *) echo "Unsupported resource checksum" >&2; exit 1 ;;
  esac
  [[ ${actual%% *} == "${digest,,}" ]] || { echo "Resource checksum mismatch" >&2; exit 1; }
}

# Both initial and forced downloads pass through the same validation. Never
# select files for upload by scanning a directory that can contain old data.
refreshed=0
new=0
while read -r file checksum url size; do
  [[ $file =~ ^($pattern)$ ]] || continue
  [[ $file =~ ^[[:alnum:]_-][[:alnum:]_.-]*$ && -n $url ]]
  target="${file%.gz}.gz"
  if [[ -n $force && $file =~ ^($force)$ ]]; then
    refreshed=$((refreshed + 1))
  elif [[ -s $stored ]] && grep -Fxq -- "$target" "$stored"; then
    continue
  else
    new=$((new + 1))
  fi
  [[ ! -e $stage/$target ]]
  echo "Downloading $file"
  status=$(curl -fsSL -o "$stage/source" -w '%{http_code}' "$url")
  [[ $status == 200 ]]
  verify_download "$stage/source" "$checksum" "${size:--}"
  if [[ $file == *.gz ]]; then
    gzip -dc "$stage/source" > "$stage/plain"
  else
    mv "$stage/source" "$stage/plain"
  fi
  [[ -s $stage/plain ]]
  if [[ $file == deces-* && $file > deces-2010 ]]; then
    if ! command -v recode >/dev/null; then
      if command -v apt-get >/dev/null; then sudo apt-get install -yqq recode; else sudo yum install -y recode; fi
    fi
    recode utf8..latin1 "$stage/plain"
  fi
  gzip -n -c "$stage/plain" > "$stage/$target"
  if [[ $file == fichier-opposition-deces-* ]]; then
    bash "$(dirname "$0")/../deces-dataprep/data-version.sh" validate "$stage/$target"
  fi
  printf '%s\n' "$target" >> "$stage/downloads.list"
done < "$catalog"

if [[ -n $force && $refreshed == 0 ]]; then
  echo "Missing required refresh resources in data.gouv catalog" >&2
  exit 1
fi
while IFS= read -r target; do
  mv -fT "$stage/$target" "$dir/$target"
done < "$stage/downloads.list"
mv -fT "$stage/downloads.list" "$dir/downloads.list"
if (( new )); then
  make slack-notification SLACK_TITLE="Dataprep - deces.matchid.io" SLACK_MSG="$new new file(s) from datagouv"
fi
