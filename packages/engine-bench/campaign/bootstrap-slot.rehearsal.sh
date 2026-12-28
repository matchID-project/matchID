#!/usr/bin/env bash
export LC_ALL=C
if [[ ${BENCH_PROFILE:-} == reframe ]]; then
  exec "${REFRAME_NODE:-/usr/bin/node}" "$(/usr/bin/dirname -- "${BASH_SOURCE[0]}")/rehearse.mjs" --launch "$@"
fi
# bootstrap-slot.rehearsal.sh — démarrage d'un slot de la flotte M, joué par
# bootstrap.rehearsal.sh --slot=<slot> (qui fournit les binaires factices), dans
# un conteneur sans réseau (--network none), ni /run ni socket docker montés.
#
# Le user-data du slot est celui du bundle ; seule sa ligne S3_ENDPOINT change.
# Manifeste, outillage, entrées, images et corpus sont servis tels quels : les
# empreintes du user-data restent celles du bundle.
#
#   rejeu             le fichier du bundle, tel que livré à la VM
#   nominal           mêmes exports, corps = bootstrap.sh de ce répertoire
#   tardif            le secret S3 arrive 25 s après le démarrage
#   muet              S3 accepte la connexion et ne répond jamais, borne de 300 s
#   muet-refus        port fermé, pas de preuve de VM louée : extinction refusée
#   sans-secret       le secret n'arrive jamais
#   dernier-souffle   S3 refuse le signal, accepte le journal poussé à la borne
[ -n "${FAKEBIN:-}" ] && [ -n "${SLOT:-}" ] || { echo "à lancer par bootstrap.rehearsal.sh --slot=<slot>" >&2; exit 2; }
{ [ -e /.dockerenv ] || [ -e /run/.containerenv ]; } || { echo "REFUS : conteneur exigé" >&2; exit 2; }

CASES=${CASES:-nominal,tardif,muet,muet-refus,sans-secret,dernier-souffle}
UD_SRC=$BUNDLE_SRC/user-data-$SLOT.sh
VM=/srv/bench
[ -s "$UD_SRC" ] || { fail "user-data absent : $UD_SRC"; exit 1; }
ud_export() { sed -n "s/^export $1=//p" "$UD_SRC" | head -1; }
PREFIX=$(ud_export S3_PREFIX) BASE=$(ud_export S3_BASE_PREFIX)
CORPUS_K=$(ud_export CORPUS_KEY)
SIG=$PREFIX/results/$SLOT/signals
note "user-data source : sha256 $(sha256sum "$UD_SRC" | cut -d' ' -f1)"

# ---- factices : dans CHAQUE PATH utilisé, avant chaque démarrage ------------
# stop.sh (rôles h/i/j) se donne un PATH système fixe : les factices vont donc
# aussi dans /usr/local/sbin, son premier répertoire, à l'intérieur du conteneur.
poser_factices() {
  local b p
  for b in systemctl poweroff shutdown docker systemd-run iptables ip6tables; do
    cp -f "$FAKEBIN/$b" "/usr/local/sbin/$b" || { fail "factice $b non posé"; exit 1; }
  done
  for p in "$FAKEBIN:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
           "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"; do
    for b in systemctl poweroff shutdown; do
      cmp -s "$(PATH=$p command -v "$b")" "$FAKEBIN/$b" \
        || { fail "$b système atteignable : aucun démarrage"; exit 1; }
    done
  done
  [ ! -e /run/systemd/system ] && [ ! -e /run/dbus ] || { fail "bus système visible"; exit 1; }
}

fin_vm() { # arrête tout ce que le cas a lancé, puis conserve ses traces
  local p
  if [ -n "${BOOT_PID:-}" ]; then kill -KILL "-$BOOT_PID" 2>/dev/null; fi
  p=$(cat $VM/run/runner.pid 2>/dev/null) && kill -KILL "-$p" 2>/dev/null
  if [ -n "${S3_PID:-}" ]; then kill "$S3_PID" 2>/dev/null; fi
  wait 2>/dev/null
  BOOT_PID='' S3_PID=''
  mkdir -p "$C/vm"
  cp -r $VM/run "$C/vm/run" 2>/dev/null; rm -f "$C/vm/run/toolchain.tar.zst"
  rm -rf "$C"/vm/run/bootstrap-trusted "$C"/vm/run/.inputs.*
  cp $VM/out/*.log $VM/out/*.txt $VM/out/*.json "$C/vm/" 2>/dev/null
  cp -r $VM/out/pack "$C/vm/pack" 2>/dev/null
}
trap 'fin_vm' EXIT

demarrer_s3() { # demarrer_s3 [options de fake-s3]
  local r=$C/s3
  mkdir -p "$r/$PREFIX" "$r/$BASE" "$r/$(dirname "$CORPUS_K")"
  ln -s "$BUNDLE_SRC/inputs" "$r/$PREFIX/inputs"
  ln -s "$BUNDLE_SRC/inputs" "$r/$BASE/inputs"
  ln -s "$BUNDLE_SRC/manifest.json" "$r/$PREFIX/manifest.json"
  ln -s "$BUNDLE_SRC/toolchain.tar.zst" "$r/$PREFIX/toolchain.tar.zst"
  ln -s /corpus.zst "$r/$CORPUS_K"
  node "$B/fake-s3.mjs" --root "$r" --port 0 --state "$C/log/s3.log" "$@" > "$C/log/fake-s3.out" 2>&1 &
  S3_PID=$!
  local port=
  for _ in $(seq 1 100); do
    port=$(sed -n 's/^fake-s3 \([0-9][0-9]*\).*/\1/p' "$C/log/fake-s3.out" | head -1)
    [ -n "$port" ] && break
    sleep 0.1
  done
  [ -n "$port" ] || { fail "fake-s3 ne démarre pas"; exit 1; }
  S3_URL=http://127.0.0.1:$port
}

ecrire_secret() { # noms du contrat, valeurs inventées
  install -d -m 700 /etc/bench
  ( umask 077
    printf 'BENCH_S3_ACCESS_KEY=BENCHFAKEKEY\nBENCH_S3_SECRET_KEY=benchfakesecret\nBENCH_S3_BUCKET=campaign-bench\n' > /etc/bench/.s3.env )
  mv /etc/bench/.s3.env /etc/bench/s3.env
  T_SECRET=$(date +%s.%3N)
}

preparer() { # preparer <cas>
  CAS=$1 C=$W/$1
  printf '\n== cas %s\n' "$CAS"
  rm -rf $VM /etc/bench /run/cloud-init "$C"
  rm -f /run/bench-slot-admitted
  mkdir -p "$C/log" /run/cloud-init "$VM"
  mkdir -p "$VM/containerd/io.containerd.metadata.v1.bolt"
  exec 7>"$VM/containerd/io.containerd.metadata.v1.bolt/meta.db"
  printf 'scaleway\n' > /run/cloud-init/cloud-id   # preuve de VM louée, DANS le conteneur
  export FAKELOG=$C/log
  poser_factices
}

demarrer_vm() { # demarrer_vm [VAR=valeur...]
  local ud=$C/user-data.sh
  if [ "$CAS" = rejeu ]; then cp "$UD_SRC" "$ud"
  else
    # Même assemblage que bundle.sh (write_m_fleet_user_data).
    { sed '/^# ---- corps de bootstrap.sh ----$/q' "$UD_SRC"; sed '1{/^#!/d}' "$B/bootstrap.sh"; } > "$ud"
  fi
  sed -i "s#^export S3_ENDPOINT=.*#export S3_ENDPOINT=$S3_URL#" "$ud"
  grep -v '^export S3_ENDPOINT=' "$ud" | grep -qE '^export [A-Z0-9_]+=https?:' && { fail "autre endpoint dans le user-data"; exit 1; }
  T0=$(date +%s.%3N)
  # Comme cloud-init : pas de HOME, environnement vide.
  setsid env -i PATH="$FAKEBIN:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    FAKELOG="$FAKELOG" FAKE_CT_PID="$$" FAKE_MANIFEST=$VM/in/manifest.json "$@" bash "$ud" > "$C/log/boot.out" 2>&1 &
  BOOT_PID=$!
}

vivant() { kill -0 "$BOOT_PID" 2>/dev/null; }
attendre() { # attendre <s> <commande...>
  local fin=$(( $(date +%s) + $1 )); shift
  until "$@"; do [ "$(date +%s)" -lt "$fin" ] || return 1; sleep 0.2; done
}
a_pousse() { grep -qE "Z PUT [^/]+/$1 " "$C/log/s3.log" 2>/dev/null; }
eteint() { grep -qx 'systemctl poweroff' "$C/log/systemctl.log" 2>/dev/null; }
refuse() { grep -q 'shutdown-refused-no-vm-proof' $VM/out/bootstrap.log 2>/dev/null; }
rel() { awk -v a="$1" -v b="$T0" 'BEGIN{printf "%.1f", a-b}'; }
t_put() { # secondes entre le démarrage et le premier PUT accepté de ce motif
  local at; at=$(grep -E "Z PUT [^/]+/$1 " "$C/log/s3.log" | head -1 | cut -d' ' -f1)
  [ -n "$at" ] && rel "$(date -d "$at" +%s.%3N)"
}
entre() { awk -v x="${1:-x}" -v a="$2" -v b="$3" 'BEGIN{exit !(x ~ /^[0-9.]+$/ && x+0>=a && x+0<=b)}'; }
verifie() { local quoi=$1; shift; if "$@" >/dev/null; then ok "$CAS : $quoi"; else fail "$CAS : $quoi"; fi; }
non() { ! "$@"; }

chronologie() {
  local f s
  {
    printf '0.0\tdémarrage du script (%s)\n' "$(date -u -d "@$T0" +%FT%T.%3NZ)"
    [ -e "$C/log/systemd-run.log" ] && printf '%s\tminuteur armé (systemd-run factice)\n' "$(rel "$(stat -c %.3Y "$C/log/systemd-run.log")")"
    for f in $VM/run/steps/*.done; do
      [ -e "$f" ] && printf '%s\tétape %s terminée\n' "$(rel "$(stat -c %.3Y "$f")")" "$(basename "$f" .done)"
    done
    grep -E 'Z (PUT|DENIED|LIST)' "$C/log/s3.log" 2>/dev/null | while read -r at s; do
      printf '%s\tS3 : %s\n' "$(rel "$(date -d "$at" +%s.%3N)")" "$s"
    done
    eteint && printf '%s\textinction demandée au systemctl factice\n' "$(rel "$(stat -c %.3Y "$C/log/systemctl.log")")"
  } | sort -n -s -k1,1 > "$C/chronologie.tsv"
  sed 's/^/       /' "$C/chronologie.tsv" | head -60
}

cas_rejeu() {
  demarrer_s3; ecrire_secret; demarrer_vm
  attendre 900 a_pousse "$PREFIX/results/$SLOT/.*" || fail "rejeu : aucun envoi S3 en 900 s ; $(tail -3 $VM/out/bootstrap.log)"
  ok "rejeu : premier envoi S3 à +$(t_put "$PREFIX/results/$SLOT/.*") s"
  attendre 900 a_pousse "$PREFIX/results/$SLOT/BOOT.json" || true
  verifie "BOOT.json reçu à +$(t_put "$PREFIX/results/$SLOT/BOOT.json") s" a_pousse "$PREFIX/results/$SLOT/BOOT.json"
  # Le runner réel part ensuite sur un docker factice : on note où il en arrive.
  attendre 300 non vivant || true
  note "suite : $(cat $VM/run/stop-reason 2>/dev/null || echo 'aucune raison d'\''arrêt') ; dernière étape $(cat $VM/run/current-step 2>/dev/null)"
}

cas_nominal() {
  demarrer_s3; ecrire_secret; demarrer_vm FAKE_APT_S=15
  attendre 600 non vivant || fail "nominal : le démarrage ne se termine pas en 600 s"
  sleep 12   # la sentinelle voit la fin du bootstrap en 5 s au plus
  local rid s n; rid=$(sed -n 's/^RUN_ID=//p' $VM/run/bench.env)
  s=$C/s3/$SIG/$rid
  verifie "signal reçu à +$(t_put "$SIG/$rid/START.json") s (10 s au plus)" entre "$(t_put "$SIG/$rid/START.json")" 0 10
  verifie "signal parti avant la fin de l'étape packages" entre "$(t_put "$SIG/$rid/START.json")" 0 "$(rel "$(stat -c %.3Y $VM/run/steps/packages.done)")"
  verifie "START.json porte slot, phase, hôte et heure" jq -e --arg s "$SLOT" --arg r "$rid" \
    '.marker == "SIGNAL" and .slot == $s and .run_id == $r and (.phase | length > 0) and (.host | length > 0) and (.at | length == 20)' "$s/START.json"
  n=$(find "$s/journal" -type f | wc -l)
  verifie "journal poussé $n fois (4 au moins)" test "$n" -ge 4
  grep -E "PUT [^/]+/$SIG/$rid/journal/" "$C/log/s3.log" | cut -d' ' -f1 | while read -r at; do date -d "$at" +%s; done \
    | awk 'NR>1{print $1-p} {p=$1}' > "$C/ecarts.txt"
  note "écarts entre journaux (s) : $(tr '\n' ' ' < "$C/ecarts.txt")"
  verifie "écart maximal entre deux journaux 36 s" awk '$1>36{b=1} END{exit b || NR<3}' "$C/ecarts.txt"
  # Les morceaux recollés redonnent le journal local (hors lignes « rien de neuf »).
  cat "$s"/journal/* | grep -v '^\[sentinelle .*aucune nouvelle ligne' > "$C/recolle.log"
  verifie "journal recollé identique au journal local" cmp -s "$C/recolle.log" $VM/out/bootstrap.log
  verifie "étape s3env franchie : nos signaux ne passent pas pour un état hérité" test -e $VM/run/steps/s3env.done
  verifie "BOOT.json toujours poussé" a_pousse "$PREFIX/results/$SLOT/BOOT.json"
  verifie "heartbeat.json toujours poussé" a_pousse "$PREFIX/results/$SLOT/heartbeat.json"
  verifie "aucun arrêt pour silence" test ! -e $VM/run/silent-start
  verifie "aucune clé dans les signaux" non grep -rqE 'BENCHFAKEKEY|benchfakesecret' "$s"
  verifie "curlrc de la sentinelle effacé" test ! -e $VM/run/.sentinel.curlrc
  verifie "sentinelle terminée après le bootstrap" non pgrep -f "$C/user-data.sh"
  note "fin du runner réel sur docker factice : $(cat $VM/run/stop-reason 2>/dev/null)"
}

cas_tardif() {
  demarrer_s3; demarrer_vm
  sleep 25; ecrire_secret
  verifie "signal reçu après l'arrivée du secret" attendre 20 a_pousse "$SIG/.*/START.json"
  local t s; t=$(t_put "$SIG/.*/START.json"); s=$(rel "$T_SECRET")
  verifie "secret à +$s s, signal reçu à +$t s (5 s d'écart au plus)" entre "$t" "$s" "$(awk -v s="$s" 'BEGIN{print s+5}')"
  verifie "l'étape s3env passe ensuite" attendre 60 test -e $VM/run/steps/s3env.done
  verifie "aucune extinction" non eteint
}

borne() { # borne <secondes attendues> : extinction demandée à l'heure dite
  local t; t=$(rel "$(stat -c %.3Y "$C/log/systemctl.log")")
  verifie "extinction demandée à +$t s (borne $1 s)" entre "$t" "$1" "$(( $1 + 14 ))"
}

cas_muet() {
  demarrer_s3 --hang 1; ecrire_secret; demarrer_vm   # borne par défaut, non surchargée
  verifie "arrêt gardé demandé (systemctl poweroff factice)" attendre 350 eteint
  borne 300
  verifie "trace silent-start écrite" test -s $VM/run/silent-start
  verifie "aucun PUT accepté" non grep -q 'Z PUT ' "$C/log/s3.log"
  note "tentatives reçues sans réponse : $(grep -c 'HANG PUT .*START.json' "$C/log/s3.log") signaux, $(grep -c 'HANG PUT .*/journal/' "$C/log/s3.log") journal"
  verifie "journal tenté une dernière fois à la borne" grep -q 'HANG PUT .*/journal/' "$C/log/s3.log"
}

cas_muet_refus() {
  S3_URL=http://127.0.0.1:9; ecrire_secret
  rm -rf /run/cloud-init
  demarrer_vm SENTINEL_STOP_S=20
  verifie "sans preuve de VM louée : refus journalisé" attendre 60 refuse
  verifie "aucune extinction" non eteint
  verifie "la sentinelle survit à la fin du bootstrap" grep -q SILENCE $VM/out/bootstrap.log
  note "bootstrap : $(cat $VM/run/stop-reason 2>/dev/null || echo 'encore en cours')"
}

cas_storage_lost() {
  demarrer_s3; ecrire_secret; demarrer_vm FAKE_ROOT_AFTER_ADMISSION=1
  verifie "bootstrap terminates on the next check" attendre 60 non vivant
  verifie "successful S3 admission before the fault" test -e "$VM/run/steps/s3env.done"
  verifie "containerd drift stops the toolchain" grep -q 'slot storage check failed before toolchain' "$C/log/boot.out" "$VM/out/bootstrap.log"
  verifie "timer armed and subsequently cancelled" test "$(grep -cx 'systemctl stop bench-stop.timer bench-stop.service' "$C/log/systemctl.log")" = 2
  verifie "admission revoked" test ! -e /run/bench-slot-admitted
  verifie "no PARTIAL under the admitted prefix" non a_pousse "$PREFIX/results/$SLOT/PARTIAL.json"
  verifie "no toolchain step" test ! -e "$VM/run/steps/toolchain.done"
}

cas_sans_secret() {
  demarrer_s3; demarrer_vm SENTINEL_STOP_S=20
  verifie "arrêt gardé demandé" attendre 60 eteint
  borne 20
  verifie "aucune requête S3" non grep -qE 'Z (PUT|LIST|GET)' "$C/log/s3.log"
}

cas_dernier_souffle() {
  demarrer_s3 --deny-put 'START\.json|heartbeat\.json|BOOT\.json'; ecrire_secret
  demarrer_vm SENTINEL_STOP_S=20 FAKE_APT_S=60
  verifie "arrêt gardé demandé" attendre 60 eteint
  borne 20
  verifie "journal reçu juste avant l'arrêt" a_pousse "$SIG/.*/journal/.*"
}

for cas in ${CASES//,/ }; do
  declare -F "cas_${cas//-/_}" >/dev/null || { fail "cas inconnu : $cas"; continue; }
  preparer "$cas"
  "cas_${cas//-/_}"
  chronologie
  fin_vm
done
rm -rf $VM
trap - EXIT
if [ "$RC" -eq 0 ]; then printf '\nPASS bootstrap-slot.rehearsal.sh (%s)\n' "$CASES"; else printf '\nFAIL bootstrap-slot.rehearsal.sh (%s)\n' "$CASES"; fi
