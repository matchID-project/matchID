/** Most recent values of a measure, for percentiles. The oldest value is dropped once `max` is reached. */
export const createSamples = (max: number) => {
  const values: number[] = [];
  let count = 0;
  return {
    add: (value: number) => {
      values[count % max] = value;
      count++;
    },
    // Nearest-rank percentiles, in milliseconds.
    stats: () => {
      const sorted = [...values].sort((a, b) => a - b);
      const percentile = (part: number): number | null =>
        sorted.length ? Math.round(sorted[Math.ceil(part * sorted.length) - 1] * 100) / 100 : null;
      return {count, median: percentile(0.5), p95: percentile(0.95)};
    },
  };
};

export type Samples = ReturnType<typeof createSamples>;
