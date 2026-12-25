#!/bin/sh
# Kiri, limited disk space. Use only the three pinned Docker archives, on an
# isolated Docker network, with a read-only outer root and a private tmpfs.
# No host chroot, Docker socket, mount capabilities or published ports.
set -eu
test -f /.dockerenv && test "$(stat -f -c %T /ram)" = tmpfs || exit 2
cd /ram
mkdir root
tar -xf /image.tar
for layer in $(node -p 'require("./manifest.json")[0].Layers.join(" ")'); do
  tar -xzf "$layer" -C root
done
cd root
mkdir -p dev/shm run/scratch
cp /etc/resolv.conf /etc/hosts etc/
export TMPDIR=/run/scratch
case "$1" in
  driver) touch /ram/ready; exec sleep 12600 ;;
  dataprep)
    mkdir -p matchID/log matchID/upload matchID/projects
    cp -r /project matchID/projects/deces-dataprep
    cp /sample/* matchID/upload/
    cat > matchID/projects/deces-dataprep/upload_chunk.yml <<'YAML'
connectors:
  upload:
    type: filesystem
    directory: upload/
    chunk: !ENV ${CHUNK_SIZE}
YAML
    export LANG=C.UTF-8 BACKEND_DEBUG=False BACKEND_RELOAD=False APP=matchID
    exec chroot . /bin/sh -c 'cd /matchID && exec ./code/api.py'
    ;;
  redis)
    exec chroot . /bin/sh -c 'cd /data && exec redis-server --appendonly yes --appendfsync everysec --maxmemory 384mb --maxmemory-policy noeviction --bind 0.0.0.0 --protected-mode no'
    ;;
  backend)
    mkdir -p data/jobs data/proofs refs
    cp /refs/communes.json /refs/disposable-mail.txt /refs/userDB.json /refs/wikidata.json refs/
    exec chroot . /bin/sh -c 'cd /app && exec node .'
    ;;
  *) exit 2 ;;
esac
