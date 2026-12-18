import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { debuglog, parseArgs, promisify } from 'node:util';

const exec = promisify(execFile);
const deadline = {timeout: 7000, killSignal: 'SIGKILL'};
const usage = 'Usage: node scripts/extract-bulk-capture.mjs --context CONTEXT [--pass-env NAME[,NAME]] ([--delete] OUTPUT.ndjson | --incremental DIRECTORY)';
const diagnosticMessage = 'Bulk capture export requires Node child process, stream and inspector diagnostics to be disabled.';
const exportFailure = 'Bulk capture export failed or its verification did not pass.';
const deleteFailure = 'Bulk capture deletion could not be confirmed. The verified export was retained.';
const segmentName = /^capture-\d{13}-[a-f0-9-]{36}\.ndjson$/;
const digest = /^[a-f0-9]{64}$/;
const podName = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const maxSegmentBytes = 1024 * 1024;
const maxRecordBytes = 256 * 1024;

function diagnosticsEnabled(debuglog) {
  const flags = [process.env.NODE_OPTIONS, ...process.execArgv.filter(arg => !arg.includes('\n'))].join(' ');
  return debuglog('child_process').enabled || debuglog('stream').enabled || debuglog('inspector').enabled ||
    /(?:^|[\s"'])(?:--inspect[\w-]*|--debug[\w-]*|--trace-events-enabled|--trace-event-categories|--require|--import|-r)(?=$|[=\s"'])/.test(flags);
}

// This exact script runs in the backend container. Segment names and hashes
// are separate arguments and the directory comes from the backend environment.
async function remoteMain(diagnosticsEnabled, maxBytes) {
  const { createHash } = require('node:crypto');
  const { once } = require('node:events');
  const { constants } = require('node:fs');
  const { lstat, open, readFile, readdir, stat, unlink } = require('node:fs/promises');
  const { createServer } = require('node:net');
  const { isAbsolute, join } = require('node:path');
  const { pipeline } = require('node:stream/promises');
  const { debuglog } = require('node:util');

  // Bound the pod-side process even when the workstation disconnects.
  setTimeout(() => process.exit(1), 6000).unref();
  if (diagnosticsEnabled(debuglog)) throw new Error('Diagnostics enabled');
  const [operation, name, expectedSize, expectedHash] = process.argv.slice(1);
  const directory = process.env.BACKEND_BULK_CAPTURE_DIR;
  const segmentName = /^capture-\d{13}-[a-f0-9-]{36}\.ndjson$/;
  if (!directory && operation === 'list') {
    process.stdout.write('{"segments":[],"expired":0}');
    return;
  }
  if (!directory || !isAbsolute(directory)) throw new Error('Invalid capture directory');

  function pidIsAlive(pid) {
    if (!Number.isInteger(pid) || pid < 1 || pid > 0x7fffffff) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if (error.code === 'ESRCH') return false;
      if (error.code === 'EPERM') return true;
      throw error;
    }
  }

  async function withReaderLock(run) {
    const lockPath = join(directory, '.reader.lock');
    const {dev, ino} = await stat(directory, {bigint: true});
    // The Linux abstract socket fences simultaneous stale-lock recovery and
    // stays bound for the whole operation, including stalled stdout writes.
    const gate = createServer(socket => socket.destroy());
    gate.listen(`\0matchid-bulk-capture-${dev}-${ino}`);
    await once(gate, 'listening');
    try {
      const existing = await lstat(lockPath).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (existing) {
        if (!existing.isFile() || existing.size > 16) throw new Error('Invalid reader lock');
        const pid = Number(await readFile(lockPath, 'utf8'));
        // An empty lock can be left by a crash before writing the PID. Age
        // also handles PID reuse once the socket confirms the reader is gone.
        if (Date.now() - existing.mtimeMs < 60_000 && (!pid || pidIsAlive(pid))) {
          throw new Error('Reader lock is busy');
        }
        await unlink(lockPath);
      }
      const lock = await open(lockPath, 'wx', 0o600);
      try {
        await lock.writeFile(`${process.pid}\n`);
        await run();
      } finally {
        try {
          await lock.close();
        } finally {
          await unlink(lockPath);
        }
      }
    } finally {
      await new Promise(resolve => gate.close(resolve));
    }
  }

  async function inspect(path, streamOutput = false) {
    let file;
    try {
      // Check the bound before pinning the blocks of a legacy sealed file.
      if ((await lstat(path)).size > maxBytes) throw new Error('Invalid segment');
      file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (streamOutput) process.stdout.write('0');
      return;
    }
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size < 1 || stat.size > maxBytes || (stat.mode & 0o777) !== 0o600) {
        throw new Error('Invalid segment');
      }
      const stream = file.createReadStream({autoClose: false, end: stat.size - 1});
      if (streamOutput) {
        if (stat.size !== Number(expectedSize)) throw new Error('Size changed');
        process.stdout.write('1');
        await pipeline(stream, process.stdout);
        return;
      }
      const hash = createHash('sha256');
      let count = 0;
      let bytes = 0;
      for await (const chunk of stream) {
        hash.update(chunk);
        bytes += chunk.length;
        let offset = chunk.indexOf(10);
        while (offset !== -1) {
          count++;
          offset = chunk.indexOf(10, offset + 1);
        }
      }
      if (stat.size !== bytes || count < 1) throw new Error('Invalid segment');
      return {bytes, count, sha256: hash.digest('hex'), stat};
    } finally {
      await file.close();
    }
  }

  await withReaderLock(async () => {
    if (operation === 'list') {
      const segments = [];
      let expired = 0;
      const names = (await readdir(directory)).filter(entry => segmentName.test(entry)).sort();
      if (names.length > 4096) throw new Error('Too many segments');
      for (const name of names) {
        const segment = await inspect(join(directory, name));
        if (segment) {
          const {bytes, count, sha256} = segment;
          segments.push({name, bytes, count, sha256});
        } else expired++;
      }
      process.stdout.write(JSON.stringify({segments, expired}));
      return;
    }
    if (!segmentName.test(name)) throw new Error('Invalid segment name');
    const path = join(directory, name);
    if (operation === 'read') {
      await inspect(path, true);
    } else if (operation === 'delete') {
      const segment = await inspect(path);
      if (!segment) throw new Error('Segment missing');
      const {bytes, sha256, stat} = segment;
      if (bytes !== Number(expectedSize) || sha256 !== expectedHash) throw new Error('Segment changed');
      const current = await lstat(path);
      if (current.ino !== stat.ino || current.dev !== stat.dev || current.size !== stat.size ||
        current.mtimeMs !== stat.mtimeMs || current.ctimeMs !== stat.ctimeMs) throw new Error('Segment changed');
      await unlink(path);
      process.stdout.write('1');
    } else {
      throw new Error('Invalid operation');
    }
  });
}

const remoteScript = `(${remoteMain})(${diagnosticsEnabled}, ${maxSegmentBytes}).catch(() => {
  process.exitCode = 1;
  process.stderr.write('Bulk capture remote operation failed.\\n');
});`;

async function copySegment(args, file, segment, kubectlEnv) {
  const child = spawn('kubectl', [...args, 'read', segment.name, String(segment.bytes)], {
    ...deadline, env: kubectlEnv, stdio: ['ignore', 'pipe', 'ignore'],
  });
  const exited = new Promise(resolve => {
    child.once('error', () => resolve(false));
    child.once('close', code => resolve(code === 0));
  });
  const hash = createHash('sha256');
  const decoder = new StringDecoder('utf8');
  let bytes = 0;
  let records = 0;
  let captures = 0;
  let remainder = '';
  let present;
  try {
    for await (let chunk of child.stdout) {
      // The remote process sends a presence byte before any segment content.
      if (present === undefined) {
        const status = chunk.toString('utf8', 0, 1);
        if (status !== '0' && status !== '1') throw new Error('Invalid segment status');
        present = status === '1';
        chunk = chunk.subarray(1);
      }
      if (!chunk.length) continue;
      if (!present) throw new Error('Unexpected segment data');
      bytes += chunk.length;
      if (bytes > segment.bytes) throw new Error('Size exceeded');
      hash.update(chunk);
      const lines = (remainder + decoder.write(chunk)).split('\n');
      remainder = lines.pop();
      if (remainder.length > maxRecordBytes) throw new Error('Record too large');
      for (const line of lines) {
        if (Buffer.byteLength(line) >= maxRecordBytes) throw new Error('Record too large');
        const entry = JSON.parse(line);
        if (entry?.v !== 2) throw new Error('Invalid record');
        if ((entry.type === 'capture' || entry.type === 'search') && typeof entry.body === 'string') {
          captures++;
        } else if (entry.type !== 'stats' && entry.type !== 'jobEnd') {
          throw new Error('Invalid record');
        }
        records++;
      }
      await file.writeFile(chunk);
    }
    if (!await exited || present === undefined) throw new Error('Segment read failed');
    if (!present) return;
    if (remainder + decoder.end() || bytes !== segment.bytes ||
      records !== segment.count || hash.digest('hex') !== segment.sha256) throw new Error('Segment verification failed');
    return {bytes, records, captures};
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

async function exportSegments(output, snapshots, kubectlEnv) {
  const directory = await open(dirname(output), 'r');
  try {
    const file = await open(output, 'wx', 0o600);
    let verified = false;
    try {
      await file.chmod(0o600);
      const totals = {bytes: 0, records: 0, captures: 0, expiredSegments: 0};
      const exported = [];
      for (const {args, segments, expired} of snapshots) {
        totals.expiredSegments += expired;
        const verifiedSegments = [];
        exported.push({args, segments: verifiedSegments});
        for (const segment of segments) {
          const copied = await copySegment(args, file, segment, kubectlEnv);
          if (!copied) {
            totals.expiredSegments++;
            continue;
          }
          verifiedSegments.push(segment);
          totals.bytes += copied.bytes;
          totals.records += copied.records;
          totals.captures += copied.captures;
        }
      }
      if ((await file.stat()).size !== totals.bytes) throw new Error('File size verification failed');
      await file.sync();
      await file.close();
      await directory.sync();
      verified = true;
      return {...totals, exported};
    } finally {
      if (!verified) {
        await file.close().catch(() => {});
        await unlink(output).catch(() => {});
      }
    }
  } finally {
    await directory.close();
  }
}

// Publish only complete, verified segments. Repeated timer runs never need
// to delete pod files or download an overlapping snapshot again.
async function incremental(directory, snapshots, kubectlEnv) {
  const dir = await open(directory, 'r');
  let expiredSegments = 0;
  try {
    for (const {args, segments, expired} of snapshots) {
      expiredSegments += expired;
      for (const segment of segments) {
        const target = join(directory, segment.sha256 + '.ndjson');
        const existing = await lstat(target).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (existing) {
          if (!existing.isFile() || (existing.mode & 0o777) !== 0o600 || existing.size !== segment.bytes ||
              createHash('sha256').update(await readFile(target)).digest('hex') !== segment.sha256) {
            throw new Error('Invalid local segment');
          }
          continue;
        }
        const temp = join(directory, randomUUID() + '.partial');
        const result = await exportSegments(temp, [{args, segments: [segment], expired: 0}], kubectlEnv);
        if (result.expiredSegments) {
          expiredSegments++;
          await unlink(temp);
          continue;
        }
        await rename(temp, target);
        await dir.sync();
        console.log(`records=${result.records} captures=${result.captures} bytes=${result.bytes} sha256=${segment.sha256}`);
      }
    }
  } finally {
    await dir.close();
  }
  console.log(`expiredSegments=${expiredSegments}`);
  if (expiredSegments) process.exitCode = 1;
}

async function main() {
  if (diagnosticsEnabled(debuglog)) {
    console.error(diagnosticMessage);
    process.exitCode = 1;
    return;
  }
  let values;
  let output;
  let passEnv;
  try {
    const parsed = parseArgs({
      options: {context: {type: 'string'}, delete: {type: 'boolean'}, incremental: {type: 'boolean'},
        'pass-env': {type: 'string', multiple: true}},
      allowPositionals: true,
    });
    ({values} = parsed);
    if (parsed.positionals.length !== 1 || !values.context || (values.incremental && values.delete)) {
      throw new Error('Invalid arguments');
    }
    passEnv = values['pass-env']?.flatMap(list => list.split(',')) ?? [];
    if (passEnv.some(name => !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name))) throw new Error('Invalid environment name');
    [output] = parsed.positionals;
  } catch {
    console.error(usage);
    process.exitCode = 1;
    return;
  }

  const kubectlEnv = Object.fromEntries(['PATH', 'HOME', 'KUBECONFIG', ...passEnv].map(name => [name, process.env[name]]));
  const base = ['--context', values.context, '--namespace', 'matchid-prod'];
  const snapshots = [];
  let exported;
  try {
    const {stdout} = await exec('kubectl', [...base, 'get', 'pods', '-l', 'app.kubernetes.io/name=deces-backend',
      '-o', 'jsonpath={range .items[*]}{.metadata.name}{"\\n"}{end}'], {...deadline, env: kubectlEnv});
    const pods = stdout.trim().split('\n');
    if (pods.some(pod => !podName.test(pod))) throw new Error('Invalid backend pod list');
    for (const pod of pods) {
      const args = [...base, 'exec', pod, '-c', 'deces-backend', '--', 'node', '-e', remoteScript, '--'];
      const {stdout} = await exec('kubectl', [...args, 'list'], {...deadline, env: kubectlEnv});
      const {segments, expired} = JSON.parse(stdout);
      if (!Array.isArray(segments) || !Number.isSafeInteger(expired) || expired < 0 ||
        segments.length + expired > 4096 || segments.some(segment =>
        !segmentName.test(segment.name) || !Number.isSafeInteger(segment.bytes) || segment.bytes < 1 ||
        segment.bytes > maxSegmentBytes || !Number.isSafeInteger(segment.count) || segment.count < 1 ||
        segment.count > segment.bytes || !digest.test(segment.sha256)
      ) || new Set(segments.map(segment => segment.name)).size !== segments.length) {
        throw new Error('Invalid segment list');
      }
      snapshots.push({args, segments, expired});
    }
    if (values.incremental) {
      await incremental(output, snapshots, kubectlEnv);
      return;
    }
    const result = await exportSegments(output, snapshots, kubectlEnv);
    exported = result.exported;
    const {bytes, records, captures, expiredSegments} = result;
    console.log(`records=${records} captures=${captures} bytes=${bytes} expiredSegments=${expiredSegments}`);
  } catch {
    console.error(exportFailure);
    process.exitCode = 1;
    return;
  }

  if (!values.delete) return;
  let deleted = 0;
  let failed = false;
  for (const {args, segments} of exported) {
    for (const {name, bytes, sha256} of segments) {
      try {
        const {stdout} = await exec('kubectl', [...args, 'delete', name, String(bytes), sha256], {...deadline, env: kubectlEnv});
        if (stdout !== '1') throw new Error('Deletion not confirmed');
        deleted++;
      } catch {
        failed = true;
      }
    }
  }
  console.log(`deletedSegments=${deleted}`);
  if (failed) {
    console.error(deleteFailure);
    process.exitCode = 1;
  }
}

await main();
