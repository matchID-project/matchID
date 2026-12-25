export function diagnostics(wall, writers = 30) {
  return {
    utc: '2026-12-21T00:00:00Z',
    writers,
    bulk: [{ size: 500, count: 100 }],
    phases: { read: 1, transform: 1, write: 1, flush: 1 },
    series: Array.from({ length: Math.floor(wall / 60) + 1 }, (_, i) => ({
      at: i * 60,
      docs: i * 100,
      cpu: 2,
    })),
  };
}
