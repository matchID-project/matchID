import { app } from './server';
import { startCsvFileReconciliation } from './processStream';
import { assertReadonlyStartupConfig, isReadonlyCopy } from './backendMode';

// Fail fast before listening in readonly_copy mode when ES_URL or the
// internal copy token is missing. Bulk workers are started by server.ts
// in public mode only, and CSV reconciliation never runs on the copy.
assertReadonlyStartupConfig();

const port = 8080;

if (!isReadonlyCopy()) {
  // Compose storage uses setgid directories shared with the host restore group.
  process.umask(0o002);
}

app.listen( port, () => {
  // eslint-disable-next-line no-console
  console.log( `server started at http://localhost:${ port }` );
  if (!isReadonlyCopy()) {
    startCsvFileReconciliation();
  }
} );
