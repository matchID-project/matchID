export const phaseAckMs = 30000;
export const probeLookupMs = 10000;
export const probeAliasMs = 10000;
export const wideFilterMs = 10000;
export const wideSearchMs = 24000;
export const csvBatchMs = 30000;

const cacheSnapshotsMs = 2 * (2 * 3000);
const commonMs = probeLookupMs + probeAliasMs + cacheSnapshotsMs + 2 * phaseAckMs;
const driverMs = {
  wide: commonMs + wideFilterMs + wideSearchMs + 4000,
  csv: commonMs + 2 * 3000 + 22 * csvBatchMs + 4000,
};

const scaleDriverMs = {
  wide: 180000, csv: 210000,
  snapshot: 205000, restore: 340000, count: 250000, reopen: 250000, pool: 135000,
  serve: 205000, terms: 205000, project: 300000,
};

export function probeDeadlines(mode, scale = false) {
  // Leave time for local processing and let the in-container timer fire first.
  const driver = (scale ? scaleDriverMs : driverMs)[mode];
  return { driver, host: driver + 5000 };
}
