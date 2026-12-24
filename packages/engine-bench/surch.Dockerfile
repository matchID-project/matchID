# Image runtime minimale autour du binaire `surch-api` compilé hors dépôt
# (CARGO_TARGET_DIR externe, cf. stack.sh build-surch). surch reste en
# lecture seule : rien n'est écrit dans ~/src/surch.
#
# Le binaire release exige GLIBC_2.38 (vérifié par `objdump -T`) : la base
# doit donc fournir une glibc >= 2.38. debian:trixie-slim (glibc 2.41) est
# la base la plus petite qui convienne ; debian:bookworm-slim (2.36) échoue
# au chargement du binaire.
#
# Contexte de build = le répertoire `release` de CARGO_TARGET_DIR.
FROM debian:trixie-slim

RUN groupadd --system --gid 65532 surch \
 && useradd --system --uid 65532 --gid 65532 --no-create-home surch \
 && install -d -o 65532 -g 65532 /data \
 && apt-get update \
 && apt-get install -y --no-install-recommends curl \
 && rm -rf /var/lib/apt/lists/*

COPY surch-api /usr/local/bin/surch-api
RUN chmod 0755 /usr/local/bin/surch-api

# MALLOC_CONF : jemalloc est l'allocateur global (crates/surch-api/src/main.rs).
ENV SURCH_HOST=0.0.0.0 \
    SURCH_PORT=9200 \
    RUST_LOG=warn \
    MALLOC_CONF=background_thread:true,dirty_decay_ms:0,muzzy_decay_ms:0

USER 65532:65532
EXPOSE 9200

HEALTHCHECK --interval=10s --timeout=5s --start-period=10s --retries=20 \
  CMD curl -fsS http://localhost:9200/ || exit 1

ENTRYPOINT ["/usr/local/bin/surch-api"]
