import { P } from './reframe.mjs';
// The bulk histogram adds up to the indexing actions, as a real one does.
export function diagnostics(wall, writers = 30, actions = P.docs) {
  const rest = actions % 500;
  return {
    utc: '2026-12-21T00:00:00Z',
    writers,
    bulk: [
      { size: 500, count: Math.floor(actions / 500) },
      ...(rest ? [{ size: rest, count: 1 }] : []),
    ],
    phases: { read: 1, transform: 1, write: 1, flush: 1 },
    series: Array.from({ length: Math.floor(wall / 60) + 1 }, (_, i) => ({
      at: i * 60,
      docs: i * 100,
      cpu: 2,
    })),
  };
}
