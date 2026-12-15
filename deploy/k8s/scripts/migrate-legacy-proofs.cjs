const { createHash, randomUUID } = require('node:crypto');
const {
  closeSync, constants, copyFileSync, createReadStream, lstatSync, openSync,
  readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');

const mode = process.argv[2];
if (mode !== 'inventory' && mode !== 'migrate') {
  throw new Error('Expected inventory or migrate');
}

const proofsRoot = realpathSync(process.env.PROOFS);
const legacyDir = resolve(tmpdir());
const counts = { stored: 0, recoverable: 0, migrated: 0, unavailable: 0, skipped: 0 };

function isPdf(path) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return false;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const header = Buffer.alloc(5);
    readSync(fd, header, 0, header.length, 0);
    return header.toString() === '%PDF-';
  } finally {
    closeSync(fd);
  }
}

async function record(personId, correction, file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  console.log(JSON.stringify({ personId, updateId: correction.id, sha256: hash.digest('hex') }));
}

async function scan() {
  for (const person of readdirSync(proofsRoot, { withFileTypes: true })) {
    if (!person.isDirectory() || person.name.includes('\\')) continue;
    const dir = join(proofsRoot, person.name);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const json = join(dir, entry.name);
      const correction = JSON.parse(readFileSync(json, 'utf8'));
      const proof = correction.proof;
      if (!proof || (typeof proof === 'string' && /^https?:\/\//.test(proof))) continue;
      if (typeof proof !== 'string' || !/^[a-f0-9]+$/.test(correction.id)) {
        counts.skipped++;
        continue;
      }

      const name = basename(proof);
      if (proof === `${person.name}/${name}` && /^[^/\\\x00]+\.pdf$/i.test(name)) {
        const file = join(dir, name);
        if (isPdf(file)) {
          counts.stored++;
          await record(person.name, correction, file);
        } else {
          counts.unavailable++;
        }
        continue;
      }

      // The legacy Multer writer used os.tmpdir() and
      // Date.now() + "-" + Math.round(Math.random() * 1e9) + "_" + originalname.
      if (proof !== join(legacyDir, name) || dirname(proof) !== legacyDir ||
          !/^\d{13}-(?:0|[1-9]\d{0,8}|1000000000)_[^/\\\x00]+$/.test(name)) {
        counts.skipped++;
        continue;
      }
      if (!isPdf(proof)) {
        counts.unavailable++;
        continue;
      }
      counts.recoverable++;
      if (mode === 'migrate') {
        const filename = `${randomUUID()}.pdf`;
        const dest = join(dir, filename);
        const tempJson = join(dir, `.${filename}.json.tmp`);
        correction.proof = `${person.name}/${filename}`;
        copyFileSync(proof, dest, constants.COPYFILE_EXCL);
        try {
          writeFileSync(tempJson, JSON.stringify(correction), { flag: 'wx', mode: lstatSync(json).mode & 0o777 });
          renameSync(tempJson, json);
        } catch (error) {
          rmSync(tempJson, { force: true });
          rmSync(dest, { force: true });
          throw error;
        }
        counts.migrated++;
        await record(person.name, correction, dest);
      } else {
        await record(person.name, correction, proof);
      }
    }
  }
  console.error(JSON.stringify(counts));
}

scan().catch(error => {
  console.error(`Proof inventory failed (${error.code || error.name})`);
  process.exitCode = 1;
});
