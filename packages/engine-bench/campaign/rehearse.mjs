// Entry point of the three rehearsal scripts under BENCH_PROFILE=reframe.
import { check } from './reframe.mjs';
const print = (x) =>
  console.log(JSON.stringify({ ...x, fixture: true, ordering: false }));
try {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === '--launch' && args[0] === '--native-pair') {
    check(args.length === 1);
    const { io, release } = await (
      await import('./release-adapter.mjs')
    ).context('rehearsal');
    const { nativePair } = await import('./rehearsal.mjs');
    console.log(
      JSON.stringify({
        proof: 'native-pair',
        ordering: false,
        ...(await nativePair(io, release.restore)),
      }),
    );
  } else {
    const only = args.find((a) => a.startsWith('--slot='))?.slice(7);
    check(
      (args.includes('--fixtures') || (mode === '--launch' && only)) &&
        args.every((a) => a === '--fixtures' || a === '--slot=' + only),
      'usage: --fixtures [--slot=<slot>]',
    );
    if (mode === '--launch') {
      const { launch, negatives, refuse, roles, store } = await import(
        './launch-proof.mjs'
      );
      check(!only || roles.includes(only), 'unknown slot');
      const s3 = await store();
      try {
        for (const slot of only ? [only] : roles)
          print({ proof: 'launch', ...(await launch(s3, slot)) });
        if (!only)
          for (const name of Object.keys(negatives))
            print({ proof: 'refusal', name, reason: await refuse(s3, name) });
      } finally {
        await s3.close();
      }
    } else {
      check(mode === '--data-path' && !only, 'unknown mode');
      const { adapter, faults } = await import('./data-path.mjs');
      const { simulate } = await import('./rehearsal.mjs');
      const { run } = await import('./phase-0.mjs');
      const { digest } = await import('./reframe.mjs');
      const using = async (options, task) => {
        const io = await adapter(options);
        try {
          return await task(io);
        } finally {
          await io.close();
        }
      };
      for (const branch of ['PASS', 'FAIL'])
        print({
          proof: 'data-path',
          ...(await using({}, async (io) => ({
            ...(await simulate(branch, { io })),
            requests: io.requests(),
          }))),
        });
      for (const [name, options] of Object.entries(faults)) {
        const { decision } = await using(options, (io) =>
          run(io, { release: digest('fixture') }),
        );
        check(decision === 'NO-GO', 'accepted ' + name);
        print({ proof: 'refusal', name, decision });
      }
    }
  }
} catch (e) {
  console.error('Rehearsal failed: ' + e.message);
  process.exitCode = 2;
}
