#!/usr/bin/env bash
# deliver-s3env.sh — livre /etc/bench/s3.env (mode 600, root) à une VM de
# campagne pendant que bootstrap.sh l'attend (S3ENV_WAIT_S, 900 s par défaut).
#
#   ./deliver-s3env.sh --host <ip> --key <identité ssh> --s3env <fichier> \
#        --fingerprint <SHA256:...> [--user root] [--port 22]
#        [--timeout 900] [--journal-wait 180]
#
# Pourquoi : au premier essai du run mm3 (2026-12-22), le fichier n'a jamais été
# livré aux VM recréées ; elles se sont arrêtées sur `s3env-missing`.
#
# L'empreinte attendue vient d'un canal de confiance (console de la VM, API du
# fournisseur), jamais de ce script. La clé vérifiée est épinglée dans un
# known_hosts jetable, et ssh refuse toute autre clé.
#
# Le contenu du secret ne passe que par l'entrée standard de ssh : jamais en
# argument, jamais affiché. Le dépôt est atomique (fichier provisoire puis mv),
# car bootstrap.sh lit le fichier dès qu'il est non vide.
#
# Sorties : 0 livré et vérifié ; 1 échec ; 2 usage ; 3 empreinte différente
# (rien n'est envoyé) ; 4 livré, mais le bootstrap s'est déjà arrêté.
set -euo pipefail

HOST= KEY= S3ENV= FINGERPRINT=
SSH_USER=root PORT=22 TIMEOUT_S=900 JOURNAL_WAIT_S=180
POLL_S=${POLL_S:-5}

usage() { printf 'usage : %s --host <ip> --key <identité> --s3env <fichier> --fingerprint <SHA256:...> [--user root] [--port 22] [--timeout 900] [--journal-wait 180]\n' "$0" >&2; exit 2; }
log() { printf '[deliver-s3env %s] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
die() { log "FAIL: $*"; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in -h|--help) sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;; esac
  [ $# -ge 2 ] || usage
  case "$1" in
    --host) HOST=$2 ;;
    --key) KEY=$2 ;;
    --s3env) S3ENV=$2 ;;
    --fingerprint) FINGERPRINT=$2 ;;
    --user) SSH_USER=$2 ;;
    --port) PORT=$2 ;;
    --timeout) TIMEOUT_S=$2 ;;
    --journal-wait) JOURNAL_WAIT_S=$2 ;;
    *) usage ;;
  esac
  shift 2
done
[ -n "$HOST" ] && [ -n "$KEY" ] && [ -n "$S3ENV" ] && [ -n "$FINGERPRINT" ] || usage
[[ "$HOST" =~ ^[A-Za-z0-9][A-Za-z0-9.:-]*$ ]] || die "--host invalide"
[[ "$SSH_USER" =~ ^[a-z_][a-z0-9_-]*$ ]] || die "--user invalide"
[[ "$PORT" =~ ^[0-9]+$ && "$TIMEOUT_S" =~ ^[0-9]+$ && "$JOURNAL_WAIT_S" =~ ^[0-9]+$ ]] || die "--port, --timeout et --journal-wait sont des entiers"
[[ "$FINGERPRINT" =~ ^SHA256:[A-Za-z0-9+/]{43}$ ]] || die "--fingerprint : forme SHA256:<43 caractères base64> attendue"
[ -r "$KEY" ] || die "identité ssh illisible : $KEY"
[ -s "$S3ENV" ] || die "fichier secret absent ou vide : $S3ENV"
case "$(stat -c %a -- "$S3ENV")" in 600|400) ;; *) die "$S3ENV doit être en mode 600" ;; esac
# Noms seulement : ce sont ceux que bootstrap.sh exige (load_s3_env).
for name in BENCH_S3_ACCESS_KEY BENCH_S3_SECRET_KEY BENCH_S3_BUCKET; do
  grep -qE "^(export )?$name=." -- "$S3ENV" || die "nom absent ou vide dans $S3ENV : $name"
done
BYTES=$(stat -c %s -- "$S3ENV")

umask 077
WORK=$(mktemp -d "${TMPDIR:-$(dirname -- "$S3ENV")}/.deliver-s3env.XXXXXX")
trap 'rm -rf -- "$WORK"' EXIT
DEADLINE=$(( $(date +%s) + TIMEOUT_S ))
expired() { [ "$(date +%s)" -ge "$DEADLINE" ]; }

# ---- 1. sshd et empreinte de la clé hôte -----------------------------------
log "attente de sshd sur $HOST:$PORT (${TIMEOUT_S}s au plus)"
while :; do
  timeout 20 ssh-keyscan -T 10 -p "$PORT" "$HOST" > "$WORK/scan" 2>/dev/null || true
  grep -qv '^#' "$WORK/scan" && break
  expired && die "sshd injoignable sur $HOST:$PORT"
  sleep "$POLL_S"
done
: > "$WORK/known_hosts"
while IFS= read -r line; do
  case "$line" in ''|'#'*) continue ;; esac
  printf '%s\n' "$line" > "$WORK/one"
  seen=$(ssh-keygen -E sha256 -lf "$WORK/one" 2>/dev/null | awk '{print $2}') || continue
  if [ "$seen" = "$FINGERPRINT" ]; then printf '%s\n' "$line" >> "$WORK/known_hosts"; fi
done < "$WORK/scan"
if [ ! -s "$WORK/known_hosts" ]; then
  log "REFUS : aucune clé hôte de $HOST ne porte l'empreinte attendue $FINGERPRINT — rien n'est envoyé"
  log "empreintes présentées : $(ssh-keygen -E sha256 -lf "$WORK/scan" 2>/dev/null | awk '{printf "%s %s ", $2, $NF}')"
  exit 3
fi
log "clé hôte vérifiée : $FINGERPRINT"

SSH=(ssh -F /dev/null -p "$PORT" -i "$KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=10
  -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$WORK/known_hosts" -o GlobalKnownHostsFile=/dev/null)
# Les scripts distants n'ont ni apostrophe ni valeur : ils passent en `sh -c '…'`.
remote() {
  local sudo=
  [ "$SSH_USER" = root ] || sudo='sudo -n '
  timeout 60 "${SSH[@]}" "$SSH_USER@$HOST" "${sudo}sh -c '$1'"
}

# ---- 2. session ouverte (cloud-init pose la clé après le démarrage de sshd) --
until remote 'true' </dev/null 2>"$WORK/ssh.err"; do
  expired && die "session ssh refusée pour $SSH_USER@$HOST : $(tail -n 1 "$WORK/ssh.err")"
  sleep "$POLL_S"
done

# ---- 3. dépôt atomique, puis vérification ----------------------------------
remote 'set -eu; umask 077
  [ -d /etc/bench ] || mkdir -m 700 /etc/bench
  tmp=$(mktemp /etc/bench/.s3.env.XXXXXX); trap "rm -f \"$tmp\"" EXIT
  cat > "$tmp"
  [ "$(stat -c %s "$tmp")" = '"$BYTES"' ]
  chown root:root "$tmp"; chmod 600 "$tmp"; mv -f "$tmp" /etc/bench/s3.env' < "$S3ENV" \
  || die "dépôt de /etc/bench/s3.env en échec"
got=$(remote 'stat -c "%a %U:%G %s" /etc/bench/s3.env' </dev/null) || die "/etc/bench/s3.env absent après dépôt"
[ "$got" = "600 root:root $BYTES" ] || die "/etc/bench/s3.env : '$got' (attendu '600 root:root $BYTES')"
log "livré : /etc/bench/s3.env (600 root:root, $BYTES octets)"

# ---- 4. au mieux : le bootstrap a-t-il passé l'étape s3env ? ---------------
state=
JOURNAL_END=$(( $(date +%s) + JOURNAL_WAIT_S ))
while :; do
  state=$(remote 'r=/srv/bench/run
    if [ -e $r/steps/s3env.done ]; then echo passed
    elif grep -qs s3env-missing $r/stop-reason; then echo missing
    elif [ -s $r/stop-reason ]; then echo stopped
    else echo waiting; fi' </dev/null 2>/dev/null) || state=unreachable
  case "$state" in passed|missing|stopped) break ;; esac
  [ "$(date +%s)" -lt "$JOURNAL_END" ] || break
  sleep "$POLL_S"
done
case "$state" in
  passed) log "bootstrap : étape s3env passée" ;;
  missing) log "TROP TARD : le bootstrap s'était déjà arrêté sur s3env-missing, il faut le relancer"; exit 4 ;;
  stopped) log "le bootstrap s'est arrêté (voir /srv/bench/run/stop-reason sur la VM)"; exit 4 ;;
  *) log "AVERTISSEMENT étape s3env non vérifiée après ${JOURNAL_WAIT_S}s ($state) : le fichier est en place, l'étape packages peut être en cours" ;;
esac
