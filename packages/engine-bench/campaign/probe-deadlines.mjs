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

export function probeDeadlines(mode) {
  // Leave time for local processing and let the in-container timer fire first.
  return { driver: driverMs[mode], host: driverMs[mode] + 5000 };
}
