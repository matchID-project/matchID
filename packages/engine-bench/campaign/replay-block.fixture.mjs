// Loaded by the replay CLI as a pinned module. Only the queue and clock are
// synthetic. All direct requests and cache scrapes cross the loopback socket.
export async function open(role, release) {
  const { virtual } = await import(release.fixture);
  const io = virtual(release.engine);
  const direct = io.direct;
  return {
    ...io,
    url: release.url,
    plan: release.plan,
    async direct(f, i, path) {
      const response = await fetch(release.url + path, {
        method: 'POST',
        body: '{}',
      });
      await response.text();
      if (!response.ok) throw Error();
      return direct(f, i, path);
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
