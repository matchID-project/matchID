// The rehearsal supplies host facts and a loopback store. The guest still
// verifies the release, reads the staged bytes and materializes its own seed.
import { readFileSync, writeFileSync } from 'node:fs';
export async function open(role, release, root) {
  const facts = JSON.parse(readFileSync(root + '/boot.json'));
  const { slot, run, base } = release;
  return {
    root,
    sentinel: async () => {
      const r = await fetch(base + '/' + run + '/signals/' + slot + '/startup');
      if (!r.ok || (await r.text()) !== 'started') throw Error();
      return { run, slot, runId: run };
    },
    timer: () => facts.supervised,
    guard: () => facts.hostControls === false,
    credentials: () => facts.credentials,
    manifest: () => JSON.parse(readFileSync(root + '/tree.json')),
    async list(prefix, token) {
      const query = new URLSearchParams({
        'list-type': '2',
        prefix,
        'max-keys': '1',
        ...(token ? { 'continuation-token': token } : {}),
      });
      const response = await fetch(base + '?' + query);
      const xml = await response.text();
      return {
        ok: response.ok && xml.includes('<ListBucketResult'),
        truncated: xml.includes('<IsTruncated>true<'),
        next: /<NextContinuationToken>([^<]+)/.exec(xml)?.[1],
        keys: [...xml.matchAll(/<Key>([^<]+)/g)].map((m) => m[1]),
      };
    },
    seed: () => ({ plan: release.plan, key: readFileSync(root + '/key') }),
    elapsed: () => facts.ready,
    inspect: () => facts,
    ready: (data) =>
      writeFileSync(
        root + '/ready.json',
        JSON.stringify({
          slot,
          calls: data?.calls.length,
          csv: data?.csv.length,
        }),
        { flag: 'wx' },
      ),
  };
}
