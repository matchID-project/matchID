export const phaseAckMs = 30000;
export const probeLookupMs = 10000;
export const probeAliasMs = 10000;
export const wideFilterMs = 10000;
export const wideSearchMs = 24000;
export const csvBatchMs = 30000;
export const scaleCsvBatchMs = 60000;
export const scaleWideFilterMs = 45000;
export const scaleWideSearchMs = 120000;
export const scaleBulkMs = 240000;
// At most 194 pages at FULL. Keyed lookups avoid re-sorting the index on
// each Surch scroll page. The 8-minute budget includes refresh and counts.
export const scaleIdPageMs = 120000;
export const scaleIdScanMs = 480000;
export const servingCacheTimeouts = [3000, 10000];
export const scaleHttpMs = {
  snapshot: 300000, restore: 480000, engine: 30000, indexedRead: 120000,
};

const cacheSnapshotsMs = 2 * (2 * 3000);
const scaleCacheSnapshotsMs = 2 * servingCacheTimeouts.reduce((sum, timeout) => sum + timeout, 0);
const commonMs = probeLookupMs + probeAliasMs + cacheSnapshotsMs + 2 * phaseAckMs;
const driverMs = {
  wide: commonMs + wideFilterMs + wideSearchMs + 4000,
  csv: commonMs + 2 * 3000 + 22 * csvBatchMs + 4000,
};

const scaleDriverMs = {
  wide: probeLookupMs + 2 * scaleHttpMs.engine + scaleCacheSnapshotsMs + 2 * phaseAckMs +
    scaleWideFilterMs + scaleWideSearchMs + 10000,
  csv: probeLookupMs + 2 * scaleHttpMs.engine + scaleCacheSnapshotsMs + 2 * phaseAckMs +
    22 * scaleCsvBatchMs + 40000,
  snapshot: scaleHttpMs.snapshot + scaleHttpMs.engine + 2 * phaseAckMs + 5000,
  restore: scaleHttpMs.restore + 6 * scaleHttpMs.engine + 2 * phaseAckMs + 5000,
  count: scaleIdScanMs + 5000,
  reopen: 3 * scaleHttpMs.indexedRead + 5000,
  pool: scaleHttpMs.indexedRead + 15000,
  serve: scaleBulkMs + 2 * phaseAckMs + 60000 + scaleCacheSnapshotsMs,
  terms: 240000, project: 1200000,
};

export function probeDeadlines(mode, scale = false) {
  // Leave time for local processing and let the in-container timer fire first.
  const driver = (scale ? scaleDriverMs : driverMs)[mode];
  return { driver, host: driver + 5000 };
}
