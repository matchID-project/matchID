// Load the archived application as shipped. Replace the queue transport,
// out-of-scope notifications and the final connection, never the builder.
import { createRequire } from 'node:module';
import { Socket } from 'node:net';
import { pipeline } from 'node:stream/promises';
import { Readable, Writable } from 'node:stream';
import { readFileSync } from 'node:fs';
import { check } from './reframe.mjs';
import { sample } from './csv-sample.mjs';
import { upload } from './link-client.mjs';
import { headers } from './attempts.mjs';
import { classify, summarize, offlineMatch } from './csv-shapes.mjs';

const output = process.stdout.write.bind(process.stdout);
const error = process.stderr.write.bind(process.stderr);
// Neither application logging nor arbitrary exception text may escape.
process.stdout.write = process.stderr.write = () => true;
let phase = 'load';
async function main() {
  const [stage, work] = process.argv.slice(2);
  Socket.prototype.connect = () => {
    throw Error('offline');
  };
  const req = createRequire(work + '/app/dist/processStream.js');
  const stub = (name, exports) => {
    const id = req.resolve(name);
    req.cache[id] = { id, filename: id, loaded: true, exports };
  };
  const handlers = new Map();
  let calls = 0,
    rows = 0,
    seen = 0,
    single = 0,
    intersection = 0;
  const batches = [];
  class Worker {
    constructor(name, fn) {
      handlers.set(name, fn);
    }
    on() {}
  }
  class Queue {
    constructor(name) {
      this.name = name;
    }
    async add(id, data) {
      check(this.name === 'chunks' && data.chunk.length === 50);
      // Match the Redis JSON round trip. Check one ordered job input per CSV row.
      for (const item of data.chunk) {
        check(
          +item.metadata.source.ordinal === ++rows &&
            item.metadata.sourceLineNumber === rows,
        );
      }
      calls++;
      return {
        waitUntilFinished: () =>
          handlers.get(this.name)({
            id,
            data: JSON.parse(JSON.stringify(data)),
          }),
        remove: async () => {},
      };
    }
  }
  stub('bullmq', { Worker, Queue, QueueEvents: class {} });
  stub('./logger', { write() {} });
  for (const name of ['./mail', './webhook', './models/result', './score'])
    stub(name, {});
  stub('./redisClient', { buildRedisConnectionOptions: () => ({}) });
  process.env.BACKEND_CHUNK_CONCURRENCY = '3';
  process.env.NODE_ENV = 'production';
  process.env.BACKEND_LOG_LEVEL = 'error';
  process.env.BACKEND_LOG_TIMER = '60';
  process.env.ES_INDEX = 'deces';
  const { ProcessStream, validFields } = req('./processStream');
  const client = req('./elasticsearch').getClient();
  const { parse } = req('@fast-csv/parse');
  const { blake3 } = req('../../package/blake3.js');
  phase = 'sample';
  const { csv, counts, planHash } = await sample(stage, work, parse, blake3);
  const root = stage + '/../run/paired/collected/rehearsal/';
  const done = JSON.parse(readFileSync(root + 'DONE.json'));
  check(done.evidence_complete && /^bench-[a-f0-9-]{36}$/.test(done.runId));
  for (const side of ['es', 'surch']) {
    const search = JSON.parse(
      readFileSync(root + done.runId + '/' + side + '-search.json'),
    );
    check(
      search.plan === planHash &&
        ['B', 'M'].every(
          (p) => search[p].bulk.rows === 1100 && search[p].bulk.batches === 22,
        ),
    );
  }
  check(
    counts.records === 27005 &&
      counts.multiple === 3899 &&
      counts.repeated === 504 &&
      counts.all === 5694 &&
      counts.last === 5104 &&
      counts.first === 5178,
  );
  const data = upload(csv);
  const index = 'deces-rehearsal';
  const connections = client.connectionPool.connections;
  check(connections.length === 1);
  let bytes = 0,
    aliases = 0;
  const reply = (payload) => ({
    statusCode: 200,
    headers: {
      'content-type': 'application/json',
      'x-elastic-product': 'Elasticsearch',
    },
    body: JSON.stringify(payload),
  });
  connections[0].request = async ({ method, path, body, querystring }) => {
    if (method === 'GET' && path === '/_alias/deces') {
      aliases++;
      return reply({ [index]: { aliases: { deces: {} } } });
    }
    phase = 'serialized batch';
    check(method === 'POST' && path === '/_msearch' && !querystring);
    const text = body.toString();
    headers(text, index);
    bytes += Buffer.byteLength(text);
    const batch = text
      .trimEnd()
      .split('\n')
      .map((s) => JSON.parse(s));
    batches.push(batch);
    const responses = [];
    for (let i = 1; i < batch.length; i += 2) {
      const row = csv[seen++];
      const one = Boolean(row.firstName) !== Boolean(row.lastName);
      const { zero } = classify(batch[i]);
      single += Number(one);
      intersection += Number(one && zero);
      responses.push({ status: 200, hits: { hits: [] } });
    }
    return reply({ responses });
  };
  phase = 'alias';
  const esIndex = await req('./elasticsearch').resolveConcreteIndex();
  check(esIndex === index && aliases === 1);
  phase = 'CSV';
  const job = {
    id: 'local',
    data: {
      esIndex,
      totalRows: csv.length,
      candidateNumber: data.get('candidateNumber'),
      chunkSize: data.get('chunkSize'),
      size: 10,
    },
    opts: { priority: 1 },
    updateProgress() {},
  };
  const mapping = Object.fromEntries(
    validFields.map((k) => [job.data[k] || k, k]),
  );
  let returned = 0;
  await pipeline(
    Readable.from([Buffer.from(await data.get('file').arrayBuffer())]),
    parse({
      objectMode: true,
      delimiter: ',',
      headers: true,
      ignoreEmpty: true,
      encoding: 'utf8',
      escape: '"',
      quote: '"',
      skipLines: 0,
    }),
    new ProcessStream(job, mapping, {}),
    new Writable({
      objectMode: true,
      write(row, _, done) {
        if (row.metadata.sourceLineNumber) returned++;
        done();
      },
    }),
  );
  await client.close();
  phase = 'count';
  const summary = summarize(batches);
  summary.aliasLookups = aliases;
  summary.engineCalls = aliases + batches.length;
  check(
    returned === 1100 &&
      seen === 1100 &&
      rows === 1100 &&
      calls === 22 &&
      bytes === summary.decodedBytes,
  );
  return { summary, counts, batches, single, intersection };
}

try {
  const { summary, counts, batches, single, intersection } = await main();
  check(offlineMatch(batches));
  output(
    JSON.stringify({
      counts,
      ...summary,
      singleName: single,
      singleNameAndZero: intersection,
      offlineMatch: 1,
    }) + '\n',
  );
} catch {
  error('offline CSV check failed at ' + phase + '\n');
  process.exitCode = 1;
}
