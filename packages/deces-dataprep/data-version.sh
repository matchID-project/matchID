#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

usage() {
  cat >&2 <<'EOF'
Usage:
  data-version.sh local [--strict-dir] --input-dir DIR --files-pattern REGEX --opp-pattern REGEX
  data-version.sh catalog --death-catalog FILE --opp-catalog FILE --opp-dir DIR
EOF
  exit 1
}

validate_opposition_file() {
  local filepath="$1"
  if [ ! -f "$filepath" ] || [ -L "$filepath" ] || [ ! -s "$filepath" ]; then
    printf 'Missing or empty opposition register: %s\n' "$filepath" >&2
    exit 1
  fi
  if ! gzip -t "$filepath" 2>/dev/null; then
    printf 'Unreadable or corrupt gzip opposition register: %s\n' "$filepath" >&2
    exit 1
  fi
  local header
  header=$(gzip -dc "$filepath" | head -n 1 | tr -d '\r')
  if [ -z "$header" ] ||
    [[ "$header" != *"Code du lieu de décès"* ]] ||
    [[ "$header" != *"Date de décès"* ]] ||
    [[ "$header" != *"Numéro d'acte de décès"* ]]; then
    printf 'Invalid opposition register CSV header in %s\n' "$filepath" >&2
    exit 1
  fi
}

compute_hash_from_arrays() {
  local opp_dir="$1"
  shift
  local -a death_files=()
  local -a opp_files=()
  local reading_opp=false
  local item
  for item in "$@"; do
    if [ "$item" = "--" ]; then
      reading_opp=true
      continue
    fi
    if [ "$reading_opp" = false ]; then
      death_files+=("$item")
    else
      opp_files+=("$item")
    fi
  done

  if [ "${#death_files[@]}" -eq 0 ]; then
    printf 'No death data files found\n' >&2
    exit 1
  fi
  if [ "${#opp_files[@]}" -eq 0 ]; then
    printf 'No RGPD opposition register files found\n' >&2
    exit 1
  fi

  local overlap
  overlap=$(comm -12 <(printf '%s\n' "${death_files[@]}" | sort -u) <(printf '%s\n' "${opp_files[@]}" | sort -u) || true)
  if [ -n "$overlap" ]; then
    printf 'Input matched both death and opposition patterns: %s\n' "$overlap" >&2
    exit 1
  fi

  local full_hash
  full_hash=$(
    {
      printf '%s\n' "${death_files[@]}" | LC_ALL=C sort
      while IFS= read -r opp_file; do
        [ -n "$opp_file" ] || continue
        validate_opposition_file "$opp_dir/$opp_file"
        local file_sha1
        file_sha1=$(sha1sum "$opp_dir/$opp_file" | awk '{print $1}')
        printf '%s  %s\n' "$file_sha1" "$opp_file"
      done < <(printf '%s\n' "${opp_files[@]}" | LC_ALL=C sort)
    } | sha1sum | awk '{print $1}'
  )
  printf '%.8s\n' "$full_hash"
}

mode="${1:-}"
[ -n "$mode" ] || usage
shift

case "$mode" in
  local)
    strict_dir=false
    input_dir=""
    files_pattern=""
    opp_pattern=""
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --strict-dir) strict_dir=true; shift ;;
        --input-dir) input_dir="${2:-}"; shift 2 ;;
        --files-pattern) files_pattern="${2:-}"; shift 2 ;;
        --opp-pattern) opp_pattern="${2:-}"; shift 2 ;;
        *) usage ;;
      esac
    done
    [ -n "$input_dir" ] && [ -n "$files_pattern" ] && [ -n "$opp_pattern" ] || usage
    if [ ! -d "$input_dir" ]; then
      printf 'Missing input directory: %s\n' "$input_dir" >&2
      exit 1
    fi
    if [ "$strict_dir" = true ]; then
      unexpected=$(find "$input_dir" -mindepth 1 -maxdepth 1 ! -type f -print -quit)
      if [ -n "$unexpected" ]; then
        printf 'Unexpected snapshot input: %s\n' "$unexpected" >&2
        exit 1
      fi
    fi

    death_files=()
    opp_files=()
    while IFS= read -r -d '' path; do
      name=$(basename "$path")
      matched=false
      if grep -Eq "^(${files_pattern})$" <<<"$name"; then
        death_files+=("$name")
        matched=true
      fi
      if grep -Eq "^(${opp_pattern})$" <<<"$name"; then
        opp_files+=("$name")
        matched=true
      fi
      if [ "$strict_dir" = true ] && [ "$matched" = false ]; then
        printf 'Unexpected staged file: %s\n' "$name" >&2
        exit 1
      fi
    done < <(find "$input_dir" -mindepth 1 -maxdepth 1 -type f -print0 | LC_ALL=C sort -z)

    compute_hash_from_arrays "$input_dir" "${death_files[@]}" "--" "${opp_files[@]}"
    ;;

  catalog)
    death_catalog=""
    opp_catalog=""
    opp_dir=""
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --death-catalog) death_catalog="${2:-}"; shift 2 ;;
        --opp-catalog) opp_catalog="${2:-}"; shift 2 ;;
        --opp-dir) opp_dir="${2:-}"; shift 2 ;;
        *) usage ;;
      esac
    done
    [ -n "$death_catalog" ] && [ -n "$opp_catalog" ] && [ -n "$opp_dir" ] || usage
    [ -d "$opp_dir" ] || { printf 'Missing opposition directory: %s\n' "$opp_dir" >&2; exit 1; }
    [ -f "$death_catalog" ] || { printf 'Missing death catalog: %s\n' "$death_catalog" >&2; exit 1; }
    [ -f "$opp_catalog" ] || { printf 'Missing opposition catalog: %s\n' "$opp_catalog" >&2; exit 1; }

    mapfile -t death_files < <(grep -v '^[[:space:]]*$' "$death_catalog" || true)
    mapfile -t opp_files < <(grep -v '^[[:space:]]*$' "$opp_catalog" || true)

    compute_hash_from_arrays "$opp_dir" "${death_files[@]}" "--" "${opp_files[@]}"
    ;;

  *)
    usage
    ;;
esac
