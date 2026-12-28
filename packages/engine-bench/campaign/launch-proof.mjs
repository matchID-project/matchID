// Launch proof. The files of each role go through a local S3 double, are
// rehashed in an empty guest directory and start the real bootstrap.sh there.
// Block, mount and credential facts remain fixture values: no VM is booted.
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { P, check, digest, sha } from './reframe.mjs';
import { assemble, validate } from './release-tree.mjs';
import { run as phaseZero } from './phase-0.mjs';
import { io as synthetic } from './phase-adapter.fixture.mjs';
import { fresh } from './boot-check.mjs';
import { plan, seal } from './u100-plan.mjs';
const here = fileURLToPath(new URL('.', import.meta.url)),
  source = join(here, '..');
export const roles = [...Object.keys(P.builds), 'serve', 'driver'];
// Static closure of the relative modules and data files read at boot.
export function closure(entry) {
  const files = new Map();
  (function visit(path) {
    if (files.has(path)) return;
    const bytes = readFileSync(join(source, path));
    const requires = [];
    files.set(path, { path, bytes, requires });
    const text = path.endsWith('.json') ? '' : bytes.toString();
    const names = [
      ...text.matchAll(/(?:\bfrom|\bimport\(|\bimport)\s*['"](\.[^'"]+)['"]/g),
      ...text.matchAll(/new URL\(\s*['"](\.\.?\/[^'"]+\.\w+)['"]/g),
      ...text.matchAll(/%\/\*\}\/([\w.-]+\.mjs)/g),
    ].map((m) => normalize(join(dirname(path), m[1])));
    for (const name of new Set(names)) {
      if (!existsSync(join(source, name))) continue;
      requires.push(name);
      visit(name);
    }
  })(entry);
  return files;
}
const userData = (slot) => `#!/bin/bash
# ${slot}
export BENCH_PROFILE=reframe REFRAME_NODE='${process.execPath}'
dir=\${BASH_SOURCE[0]%/*}
exec /bin/bash "$dir/files/campaign/bootstrap.sh" --boot "$dir/.."
`;
export function release() {
  const root = digest('fixture'),
    work = plan(7, root),
    key = randomBytes(32);
  const seed = seal(
    work,
    Array.from({ length: 6 }, (_, stratum) => ({
      stratum,
      root,
      firstName: 'First' + stratum,
      lastName: 'Common',
      birthDate: '19800101',
      deathDate: '20200101',
      uid: String(stratum),
      birthCity: 'Town',
      birthDepartment: '75',
      sex: 'M',
    })),
    key,
  );
  const bytes = new Map([
    ['driver.seed', seed],
    ['producer', Buffer.from('fixture image archive')],
    ['engine', Buffer.from('fixture engine archive')],
  ]);
  const files = [];
  // The shell guard needs only the boot module. Legacy tools stay out.
  const boot = closure('campaign/boot-check.mjs');
  const shell = 'campaign/bootstrap.sh';
  boot.set(shell, {
    path: shell,
    bytes: readFileSync(join(source, shell)),
    requires: ['campaign/boot-check.mjs'],
  });
  for (const f of boot.values()) {
    bytes.set(f.path, f.bytes);
    files.push({ path: f.path, requires: f.requires });
  }
  files.push({ path: 'driver.seed', requires: [] });
  const sized = (f) => ({
    ...f,
    sha256: sha(bytes.get(f.path)),
    bytes: bytes.get(f.path).length,
  });
  const images = Object.fromEntries(
    ['producer', 'engine'].map((k) => [
      k,
      { config: sha(k + ' config'), platform: sha(k + ' platform') },
    ]),
  );
  const slots = Object.fromEntries(
    roles.map((slot) => [
      slot,
      {
        roots: [
          shell,
          ...(slot === 'driver'
            ? ['driver.seed']
            : slot === 'serve'
              ? ['engine']
              : ['producer']),
        ],
        userData: userData(slot),
      },
    ]),
  );
  return {
    work,
    key,
    bytes,
    tree: {
      draft: false,
      missing: [],
      files: files.map(sized),
      images: Object.entries(images).map(([path, pin]) => ({
        ...sized({ path, requires: [] }),
        ...pin,
      })),
      slots,
    },
    pins: {
      seed: sha(seed),
      images,
      slots: Object.fromEntries(
        Object.entries(slots).map(([k, s]) => [
          k,
          { roots: s.roots, userData: sha(s.userData) },
        ]),
      ),
    },
  };
}
export async function store() {
  const root = mkdtempSync(join(here, '.rehearsal-'));
  const child = spawn(
    process.execPath,
    [join(here, 'fake-s3.mjs'), '--root', root, '--port', '0'],
    { env: {}, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  const close = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const gone = new Promise((done) => child.once('exit', done));
      child.kill('SIGKILL');
      await gone;
    }
    rmSync(root, { recursive: true, force: true });
  };
  try {
    const port = await new Promise((done, fail) => {
      child.stdout.once('data', (b) => done(/^fake-s3 (\d+)/.exec(b)?.[1]));
      child.once('exit', () => fail(Error('store')));
      child.once('error', fail);
    });
    check(port);
    const base = 'http://127.0.0.1:' + port + '/bench';
    const call = async (path, options) => {
      const r = await fetch(base + path, options);
      if (!r.ok) throw Error('object ' + r.status);
      return Buffer.from(await r.arrayBuffer());
    };
    return {
      root,
      base,
      close,
      get: (key) => call('/' + key),
      put: (key, body) => call('/' + key, { method: 'PUT', body }),
      remove: (key) => call('/' + key, { method: 'DELETE' }),
      // One key per page, so that every listing really paginates.
      async list(prefix, token) {
        const query = new URLSearchParams({
          'list-type': '2',
          prefix,
          'max-keys': '1',
          ...(token ? { 'continuation-token': token } : {}),
        });
        const xml = (await call('?' + query)).toString();
        return {
          ok: xml.includes('<ListBucketResult'),
          truncated: xml.includes('<IsTruncated>true<'),
          next: /<NextContinuationToken>([^<]+)</.exec(xml)?.[1],
          keys: [...xml.matchAll(/<Key>([^<]+)</g)].map((m) => m[1]),
        };
      },
    };
  } catch (e) {
    await close();
    throw e;
  }
}
function execute(file, env) {
  return new Promise((done, fail) => {
    const child = spawn('/bin/bash', [file], {
      cwd: '/',
      env: { PATH: '', ...env },
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: 20000,
    });
    let stderr = '';
    child.stderr.on('data', (b) => (stderr += b));
    child.on('error', fail);
    child.on('close', (status) => done({ status, stderr }));
  });
}
// `fault` changes the published release, the store, the guest or its evidence.
export async function launch(s3, slot, fault = {}) {
  const r = release(),
    run = digest(randomBytes(16).toString('hex')),
    start = performance.now(),
    elapsed = () => (performance.now() - start) / 1000 + (fault.delay ?? 0);
  fault.release?.(r);
  const manifest = Buffer.from(JSON.stringify(r.tree)),
    input = 'in/' + run + '/';
  // The manifest is pinned outside the store and is published last.
  const pin = sha(manifest);
  await Promise.all(
    [...r.bytes].map(([path, bytes]) => s3.put(input + path, bytes)),
  );
  await s3.put(input + 'manifest.json', manifest);
  await fault.store?.(s3, { input, run });
  const guest = mkdtempSync(join(here, '.rehearsal-'));
  try {
    await s3.put(run + '/signals/' + slot + '/startup', 'started');
    const heartbeat = elapsed();
    await fresh(s3.list, run, slot, { run, slot });
    const received = await s3.get(input + 'manifest.json');
    check(sha(received) === pin, 'manifest digest');
    const tree = JSON.parse(received),
      role = assemble(tree, r.pins)[slot];
    const home = join(guest, slot),
      staged = join(home, 'files');
    let peakBytes = 0;
    for (const f of role.files) {
      const bytes = await s3.get(input + f.path);
      mkdirSync(join(staged, dirname(f.path)), { recursive: true });
      writeFileSync(join(staged, f.path), bytes);
      peakBytes += bytes.length;
    }
    validate(staged, role);
    writeFileSync(join(home, 'manifest.json'), JSON.stringify(role));
    writeFileSync(join(guest, 'tree.json'), received);
    if (slot === 'driver')
      writeFileSync(join(guest, 'key'), r.key, { mode: 0o600 });
    const code = readFileSync(join(here, 'boot-adapter.fixture.mjs'));
    const pins = {
      ...Object.fromEntries(
        ['release', 'backend', 'mapping', 'ES', 'surch'].map((k) => [
          k,
          digest(k),
        ]),
      ),
      plan: digest(r.work),
    };
    const receipt = await phaseZero(synthetic, pins);
    const rel = {
      pins,
      work: receipt.authorized,
      exclusions: [],
      receipt: receipt.id,
      inventory: r.pins,
      adapters: { boot: sha(code) },
      run,
      slot,
      base: s3.base,
      plan: r.work,
    };
    const env = {
      REFRAME_RELEASE: join(guest, 'release'),
      REFRAME_RELEASE_SHA: digest(rel),
      REFRAME_RECEIPT: join(guest, 'receipt'),
      REFRAME_ADAPTER: join(guest, 'adapter'),
    };
    writeFileSync(env.REFRAME_RELEASE, JSON.stringify(rel));
    writeFileSync(env.REFRAME_RECEIPT, JSON.stringify(receipt));
    writeFileSync(env.REFRAME_ADAPTER, code);
    writeFileSync(
      join(guest, 'boot.json'),
      JSON.stringify({
        slot,
        heartbeat,
        ready: elapsed(),
        peakBytes,
        // Fixture facts that only a provider and a guest can establish.
        credentials: true,
        supervised: true,
        hostControls: false,
        disk: 'sbs_5k',
        device: 'data',
        attached: 'data',
        root: 'root',
        mount: '/srv/bench',
        iops: 5000,
        swap: 0,
        ...fault.boot,
      }),
    );
    writeFileSync(join(home, 'user-data'), tree.slots[slot].userData);
    const { status, stderr } = await execute(join(home, 'user-data'), env);
    check(status === 0, 'boot ' + status + ' ' + stderr.trim());
    // The bytes that booted are the bytes of this checkout.
    for (const f of role.files.filter((x) => x.path.startsWith('campaign/')))
      check(
        sha(readFileSync(join(staged, f.path))) ===
          sha(readFileSync(join(source, f.path))),
        'launch bytes',
      );
    return {
      slot,
      files: role.files.length,
      status,
      ready: JSON.parse(readFileSync(join(guest, 'ready.json'))),
    };
  } finally {
    rmSync(guest, { recursive: true, force: true });
  }
}
const without = (path) => (r) =>
  (r.tree.files = r.tree.files.filter((f) => f.path !== path));
// Each entry: role, fault, expected explanation.
export const negatives = {
  'stalled boot': ['serve', { boot: { heartbeat: 181 } }, /boot 2 Boot gated/],
  'wrong role': ['serve', { boot: { slot: 'unknown' } }, /boot 2 Boot gated/],
  'oversized seed': [
    'driver',
    {
      release: (r) =>
        (r.tree.files.find((f) => f.path === 'driver.seed').bytes =
          16 * 1024 ** 2 + 1),
    },
    /^seed size$/,
  ],
  // The three failed boots of trial 4: an incomplete delta, an occupied output
  // prefix and one image listed twice.
  'incomplete delta': [
    'S-A',
    { store: (s, { input }) => s.remove(input + 'campaign/criteres.json') },
    /object 404/,
  ],
  'occupied output prefix': [
    'S-A',
    {
      store: async (s, { run }) => {
        await s.put(run + '/results/a', 'old');
      },
    },
    /stale destination/,
  ],
  'duplicate producer image': [
    'S-A',
    {
      release: (r) => r.tree.images.push({ ...r.tree.images[0], bytes: 1 }),
    },
    /conflicting member/,
  ],
  'missing base in the inventory': [
    'serve',
    { release: without('campaign/reframe.mjs') },
    /missing base/,
  ],
  'altered object': [
    'serve',
    {
      store: (s, { input }) =>
        s.put(input + 'campaign/bootstrap.sh', 'exit 0\n'),
    },
    /^member digest$/,
  ],
  'altered manifest': [
    'serve',
    { store: (s, { input }) => s.put(input + 'manifest.json', '{}') },
    /manifest digest/,
  ],
  'altered user-data': [
    'serve',
    { release: (r) => (r.tree.slots.serve.userData += 'exit 0\n') },
    /^user-data digest$/,
  ],
  'seed on a builder': [
    'S-B',
    {
      release: (r) => {
        for (const x of [r.tree, r.pins])
          x.slots['S-B'].roots = [...x.slots['S-B'].roots, 'driver.seed'];
      },
    },
    /^seed role$/,
  ],
  'wrong seed key': [
    'driver',
    { release: (r) => (r.key = randomBytes(32)) },
    /boot 2 Boot gated/,
  ],
  'late seed': ['driver', { delay: 296 }, /boot 2 Boot gated/],
  'late boot': ['serve', { delay: 296 }, /boot 2 Boot gated/],
  'full 20 GB root': [
    'driver',
    { boot: { peakBytes: 20e9 + 1 } },
    /boot 2 Boot gated/,
  ],
  'unmounted Block': ['S-C', { boot: { device: 'root' } }, /boot 2 Boot gated/],
  'wrong IOPS class': ['S-C', { boot: { iops: 15000 } }, /boot 2 Boot gated/],
  'missing credentials': [
    'E-new',
    { boot: { credentials: false } },
    /boot 2 Boot gated/,
  ],
  'reachable host controls': [
    'E-new',
    { boot: { hostControls: true } },
    /boot 2 Boot gated/,
  ],
};
export async function refuse(s3, name) {
  const [slot, fault, reason] = negatives[name];
  try {
    await launch(s3, slot, fault);
  } catch (e) {
    check(reason.test(e.message), name + ': ' + e.message);
    return e.message;
  }
  throw Error('accepted ' + name);
}
