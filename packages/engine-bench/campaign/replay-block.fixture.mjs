// Loaded by the replay CLI as a pinned module. Only the queue and clock are
// synthetic. Every search of every phase crosses the production proxy, and the
// cache scrapes reach the engine double, over loopback sockets.
export async function open(role, release) {
  const { virtual } = await import(release.fixture);
  const io = virtual(release.engine);
  const { direct, request, upload, until } = io;
  const pending = new Set();
  function post(path, body, type = 'application/json') {
    const sent = (async () => {
      const response = await fetch(release.proxy + path, {
        method: 'POST',
        body,
        headers: { 'content-type': type },
      });
      const answer = await response.json();
      if (!response.ok || answer.error) throw Error();
    })();
    pending.add(sent);
    const done = () => pending.delete(sent);
    sent.then(done, done);
    return sent;
  }
  const item = JSON.stringify({ index: io.index }) + '\n{}\n';
  return {
    ...io,
    url: release.url,
    plan: release.plan,
    // The virtual clock moves on once the real answers are in.
    async until(time) {
      while (pending.size) await Promise.allSettled(pending);
      return until(time);
    },
    async warm(path) {
      await post(path, '{}');
      return { ok: true, path };
    },
    async direct(f, i, path) {
      await post(path, '{}');
      return direct(f, i, path);
    },
    // As the backend sends them: the alias, and no cache option of its own.
    async request(c, id) {
      if (c.form === 'scroll')
        await post('/_search/scroll', JSON.stringify({ scroll_id: id }));
      else if (c.form !== 'version')
        await post(
          '/deces/_search' + (c.open ? '?scroll=1m' : ''),
          JSON.stringify(c.body),
        );
      return request(c, id);
    },
    async upload(rows, origin) {
      for (let batch = 0; batch < 22; batch++)
        await post('/_msearch', item.repeat(50), 'application/x-ndjson');
      return upload(rows, origin);
    },
    client(q) {
      const rows = Array.from({ length: q === 'jobs' ? 1 : 22 }, (_, i) =>
        ['active', 'completed'].map((event, j) => [
          i * 2 + j + 1 + '-0',
          ['event', event, 'jobId', String(i)],
        ]),
      ).flat();
      let read = false;
      return {
        xinfo: () => [
          'entries-added',
          read ? rows.length : 0,
          'last-generated-id',
          read ? rows.at(-1)[0] : '0-0',
        ],
        async xread(block, ms, streams, key, id) {
          if (
            block !== 'BLOCK' ||
            streams !== 'STREAMS' ||
            key !== 'bull:' + q + ':events'
          )
            throw Error();
          await new Promise((resolve) => setTimeout(resolve, 2));
          read = true;
          return [[key, id === '0-0' ? rows : []]];
        },
      };
    },
  };
}
