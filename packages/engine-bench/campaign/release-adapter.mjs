import { readFileSync } from 'node:fs';
import { check, sha, digest } from './reframe.mjs';
import { verify } from './phase-gate.mjs';

// Load exactly the self-contained adapter bytes approved for this role.
export async function context(role, arg) {
  const read = (key) => JSON.parse(readFileSync(process.env[key]));
  const release = read('REFRAME_RELEASE'),
    receipt = read('REFRAME_RECEIPT');
  check(
    digest(release) === process.env.REFRAME_RELEASE_SHA && release.work?.length,
  );
  verify(receipt, release, release.work);
  const code = readFileSync(process.env.REFRAME_ADAPTER);
  check(sha(code) === release.adapters?.[role]);
  const { open } = await import(
    'data:text/javascript;base64,' + code.toString('base64')
  );
  const io = await open(role, release, arg);
  return { io, release, receipt };
}
