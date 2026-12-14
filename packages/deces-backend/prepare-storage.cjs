const { chmodSync, chownSync, lstatSync, opendirSync } = require('node:fs');
const { join } = require('node:path');

// Preserve existing owners for host-side backup. Share only the two data trees
// with the backend group, and inherit that group in new subdirectories.
function prepare(path) {
    const entry = lstatSync(path);
    if (!entry.isDirectory() && !entry.isFile()) return;

    const access = entry.isDirectory() ? 0o2770 : 0o660;
    const mode = ((entry.mode & 0o777) | access) & ~0o002;
    if (entry.gid !== 65532) chownSync(path, entry.uid, 65532);
    if ((entry.mode & 0o7777) !== mode || entry.gid !== 65532) chmodSync(path, mode);

    if (entry.isDirectory()) {
        const dir = opendirSync(path);
        try {
            for (let child; (child = dir.readSync()) !== null;) prepare(join(path, child.name));
        } finally {
            dir.closeSync();
        }
    }
}

prepare('data/jobs');
prepare('data/proofs');
