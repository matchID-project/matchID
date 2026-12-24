import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './decision.mjs';
import { P, digest } from './reframe.mjs';
import { monthlySettings as s } from './es-audit.mjs';
import { plan } from './u100-plan.mjs';
const root = digest(1),
  pin = { root, threads: 30, target: P.docs, uidProof: root },
  audit = { run: 'E21', status: 'PASS', root, wall: 690.758 };
function compare(w, L = null) {
  const ref = { ...audit, L };
  return m.indexing(
    { ...ref, id: digest(ref) },
    w.map((wall, i) => ({
      slot: ['S-A', 'S-B', 'S-C'][i],
      host: 'h' + i,
      block: 'b' + i,
      flavor: 'PRO2-L',
      comparable: true,
      plan: pin,
      run: {
        ...pin,
        live: s,
        submitted: s,
        final: s,
        failed: 0,
        dropped: 0,
        hard: 0,
        oom: 0,
        retries: 0,
        recovered: 0,
        distinct: P.docs,
        overwrites: 0,
        actions: P.docs,
        quiet: true,
        refreshes: 1,
        durable: true,
        log: 500,
        error: 0,
        trigger: 0,
        polls: [{ start: wall - 1, end: wall, status: 'success' }],
        counts: Array.from({ length: 7 }, (_, i) => ({
          docs: P.docs,
          shards: 1,
          writes: 0,
          t: i * 5,
        })),
      },
    })),
  );
}
for (const [walls, L, p4, strict] of [
  [[690, 690.758, 691], null, 'PASS', 'OPEN'],
  [[690, 690.759, 700], null, 'FAIL', 'FAIL'],
  [[600, 601, 602], 680, 'PASS', 'PASS'],
  [[547, 702, 705], 680, 'FAIL', 'FAIL'],
  [[550, 620, 630], 680, 'PASS', 'OPEN'],
  [[600, 601, 602], 600, 'PASS', 'OPEN'],
  [[500], null, 'OPEN', 'OPEN'],
])
  test(walls.join(), () => {
    let x = compare(walls, L);
    assert.equal(x.P4, p4);
    assert.equal(x.strict, strict);
  });
test('P1 populations', () => {
  const rows = plan(1, root).calls.map((x) => ({
    ...x,
    client: 1,
    service: 1,
    complete: 100,
  }));
  const r = m.latency(rows, rows, rows);
  assert.equal(r.report.search.e.n, 213);
  assert.equal(r.report.POST.e.n, 165);
  assert.equal(r.P1, 'PASS');
  assert.equal(
    m.latency(
      rows,
      rows,
      rows.map((x) => ({ ...x, service: 2 })),
    ).P1,
    'FAIL',
  );
});
