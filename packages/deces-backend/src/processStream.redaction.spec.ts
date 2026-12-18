/* eslint max-classes-per-file: ["error", 3] -- Mock BullMQ constructors while retaining the real Job. */
import fs from 'node:fs';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Job } from 'bullmq';
import type { JobsOptions, MinimalQueue } from 'bullmq';
import iconv from 'iconv-lite';
import supertest from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as capture from './bulkCapture';
import { app } from './server';
import { createCsvFileReconciler } from './processStream';
import { sendJobUpdate } from './mail';
import { webhookRegistry } from './webhook';

vi.hoisted(() => {
  vi.stubEnv('BACKEND_PROXY_PATH', '/deces/api/v1');
  vi.stubEnv('BACKEND_LOG_LEVEL', 'info');
});

const { addJob, processors, handlers, getJob, getJobs, authUser, msearch, writeLog, postWebhook, redis } = vi.hoisted(() => ({
  addJob: vi.fn(),
  processors: new Map<string, (job: Job) => Promise<unknown>>(),
  handlers: new Map<string, (job: Job) => Promise<void>>(),
  getJob: vi.fn(),
  getJobs: vi.fn(),
  authUser: vi.fn(),
  msearch: vi.fn(),
  writeLog: vi.fn<(line: string) => void>(),
  postWebhook: vi.fn(),
  redis: {hget: vi.fn(), eval: vi.fn(), multi: vi.fn()},
}));

vi.mock('bullmq', async importOriginal => {
  const { EventEmitter } = await import('node:events');
  class Queue {
    constructor(private readonly name: string, private readonly options: { defaultJobOptions: JobsOptions }) {}

    add = (id: string, data: unknown, opts: JobsOptions) => addJob(this.name, id, data, {
      ...this.options.defaultJobOptions,
      ...opts,
    });
    getJob = getJob;
    getJobs = getJobs;
    toKey = (key: string) => `bull:${this.name}:${key}`;
    on = vi.fn();
    close = vi.fn();
  }

  class QueueEvents extends EventEmitter {
    waitUntilReady = () => Promise.resolve();
  }

  class Worker {
    constructor(private readonly name: string, processor: (job: Job) => Promise<unknown>) {
      processors.set(name, processor);
    }
    on = (event: string, handler: (job: Job) => Promise<void>) => handlers.set(`${this.name}:${event}`, handler);
  }

  return { ...await importOriginal<typeof import('bullmq')>(), Queue, QueueEvents, Worker };
});

vi.mock('./redisClient', async importOriginal => ({
  ...await importOriginal<typeof import('./redisClient')>(),
  getRedisClient: () => redis,
}));

vi.mock('./logger', async importOriginal => {
  const logger = (await importOriginal<{default: {write(line: string): void}}>()).default;
  return {default: {write: (line: string) => {
    writeLog(line);
    logger.write(line);
  }}};
});
vi.mock('./elasticsearch', () => ({
  getClient: () => ({ msearch }),
  getSearchIndex: () => 'deces-test',
  resolveConcreteIndex: () => Promise.resolve('deces-test'),
}));
vi.mock('./authentification', () => ({
  expressAuthentication: authUser,
}));
vi.mock('./wikidata', () => ({ wikidata: {} }));
vi.mock('./mail', () => ({ sendJobUpdate: vi.fn() }));
vi.mock('axios', () => ({default: {post: postWebhook}}));

const api = supertest(app);
const base = '/deces/api/v1/search';
const marker = 'PRIVATE_CSV_MARKER';
const owner = {user: 'tester@example.test', scopes: ['user']};
const callback = 'https://callback.example.test/events';
const queueRoute = '/deces/api/v1/queue/jobs';

describe('CSV worker error redaction', () => {
  let directory: string;
  let parent: Job;
  let io: {stdout: string[]; stderr: string[]};
  let failBeforeWaiting: number;
  let persisted: string;
  let parentState: string;
  const chunkFailures = new Map<string, string>();
  const failures: { queue: string; failedReason: string; stacktrace: string }[] = [];

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'csv-redaction-'));
    vi.stubEnv('JOBS', directory);
    vi.stubEnv('BACKEND_PROXY_PATH', '/deces/api/v1');
    failures.length = 0;
    parent = undefined;
    persisted = undefined;
    parentState = undefined;
    chunkFailures.clear();
    failBeforeWaiting = 0;
    io = {stdout: [], stderr: []};
    // Vitest's Console wraps the process streams. Winston writes to the console streams directly.
    const consoleStreams = console as Console & {_stdout: typeof process.stdout; _stderr: typeof process.stderr};
    for (const stream of new Set([process.stdout, consoleStreams._stdout])) {
      vi.spyOn(stream, 'write').mockImplementation(chunk => { io.stdout.push(String(chunk)); return true; });
    }
    for (const stream of new Set([process.stderr, consoleStreams._stderr])) {
      vi.spyOn(stream, 'write').mockImplementation(chunk => { io.stderr.push(String(chunk)); return true; });
    }
    msearch.mockReset().mockResolvedValue({ responses: [] });
    addJob.mockReset();
    writeLog.mockClear();
    authUser.mockReset().mockResolvedValue(owner);
    getJobs.mockReset().mockResolvedValue([]);
    vi.mocked(sendJobUpdate).mockClear();
    postWebhook.mockReset().mockResolvedValue({status: 200});
    redis.hget.mockReset().mockImplementation(() => Promise.resolve(persisted));
    redis.eval.mockReset().mockImplementation((_script, keys, ...args) => {
      if (keys === 3) {
        const [parentKey, failureKey, , result] = args;
        if (persisted && parentKey === `bull:jobs:${parent.id}`) chunkFailures.set(failureKey, result);
        return Promise.resolve();
      }
      const [, , raw, updated, requiredState] = args;
      if (raw !== persisted) return Promise.resolve(-1);
      if (requiredState !== parentState) return Promise.resolve(0);
      persisted = updated;
      return Promise.resolve(1);
    });
    redis.multi.mockReset().mockImplementation(() => {
      const transaction = {
        getdel: (key: string) => {
          transaction.exec.mockImplementation(() => {
            const stored = chunkFailures.get(key);
            chunkFailures.delete(key);
            return Promise.resolve([[null, stored], [null, 1]]);
          });
          return transaction;
        },
        zrem: () => transaction,
        exec: vi.fn(),
      };
      return transaction;
    });
    webhookRegistry.set(callback, {status: 'validated', challenge: 'test', createdAt: 0, attempts: 0, fails: 0});
    addJob.mockImplementation(async (queue: string, id: string, data: unknown, opts: JobsOptions) => {
      let state: 'active' | 'completed' | 'failed' = 'active';
      let value: unknown;
      // Use BullMQ's real Job.moveToFailed to capture the fields sent to Redis.
      const stubQueue = {
        toKey: (key: string) => `bull:${queue}:${key}`,
        waitUntilReady: () => {
          if (state === 'failed') failBeforeWaiting++;
          return Promise.resolve();
        },
        on: vi.fn(),
        removeListener: vi.fn(),
        trace: (_kind: unknown, _operation: string, _name: string, operationCallback: () => Promise<unknown>) => operationCallback(),
        scripts: {
          isFinished: () => {
            if (state === 'failed') return opts.removeOnFail === true ? [-1, 'Missing key'] : [2, job.failedReason];
            return [1, JSON.stringify(value ?? null)];
          },
          moveToFinishedKeys: [],
          moveToFinished: vi.fn(),
          moveToFailedArgs: (_job: Job, _reason: string, _remove: unknown, _token: string,
            _fetchNext: boolean, fields: { failedReason: string; stacktrace: string }) => {
            failures.push({ queue, failedReason: fields.failedReason, stacktrace: fields.stacktrace });
            return [];
          },
        },
      } as unknown as MinimalQueue;
      const job = new Job(stubQueue, id, data, opts, id);
      vi.spyOn(job, 'getState').mockImplementation(() => Promise.resolve(state));
      vi.spyOn(job, 'updateProgress').mockResolvedValue(undefined);
      vi.spyOn(job, 'remove').mockResolvedValue(undefined);
      const run = async () => {
        // Exercise the last attempt when the chunk ends in a deterministic row failure.
        job.attemptsMade = Math.max(0, job.opts.attempts - 1);
        try {
          value = await processors.get(queue)(job);
          state = 'completed';
          job.returnvalue = value;
        } catch (error) {
          await job.moveToFailed(error, 'test-token');
          state = 'failed';
        }
        if (queue === 'jobs') {
          parentState = state;
          job.finishedOn = Date.now();
          await handlers.get(`jobs:${state}`)(job);
        }
        if (state === 'failed') throw new Error(job.failedReason);
        return value;
      };
      if (queue === 'jobs') {
        parent = job;
        persisted = JSON.stringify(data);
        parentState = 'active';
        vi.spyOn(job, 'waitUntilFinished').mockImplementation(run);
      } else {
        // A fast chunk finishes on the worker before BullMQ registers the wait listeners.
        await run().catch(() => {});
      }
      return job;
    });
    getJob.mockReset().mockImplementation((id: string) => Promise.resolve(parent?.id === id && persisted
      ? Object.assign(Object.create(Object.getPrototypeOf(parent)), parent, {
        data: JSON.parse(persisted),
        getState: () => parent.getState(),
      })
      : undefined));
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    webhookRegistry.clear();
    await rm(directory, { recursive: true, force: true });
  });

  const upload = async (csv: string | Buffer, fields: Record<string, string> = {}) => {
    const submission = api.post(`${base}/csv`);
    for (const [field, value] of Object.entries(fields)) { submission.field(field, value); }
    const { body } = await submission.attach('fileName', typeof csv === 'string' ? Buffer.from(csv) : csv, 'test.csv').expect(200);
    return body.id as string;
  };

  const assertOutputRedacted = (value: string) => {
    expect(writeLog.mock.calls.map(([line]) => line).join('\n')).not.toContain(value);
    expect(io.stdout.join('')).not.toContain(value);
    expect(io.stderr.join('')).not.toContain(value);
  };

  it('uses configured retention for a legacy multipart upload with literal undefined', async () => {
    vi.stubEnv('BACKEND_TMPFILE_PERSISTENCE', '3600000');
    const id = await upload('firstName\nAri\n', {tmpfilePersistence: 'undefined'});
    expect(JSON.parse(persisted)).toMatchObject({randomKey: id, tmpfilePersistence: 3600000});
    expect(addJob).toHaveBeenCalledOnce();
  });

  it.each([
    {
      name: 'malformed quote', csv: `firstName,lastName\n"${marker},Example\n`,
      fields: {}, code: 'MALFORMED_CSV', msg: 'Malformed CSV',
    },
    {
      name: 'malformed quote with a ten-character preview', csv: 'firstName,lastName\n"A"Z9kQ,Example\n',
      marker: 'Z9kQ', fields: {}, code: 'MALFORMED_CSV', msg: 'Malformed CSV',
    },
    {
      name: 'long CSV row', csv: `firstName,lastName\nAri,Example,${marker}\n`,
      fields: {}, code: 'COLUMN_HEADER_MISMATCH', row: 1, msg: 'CSV column header mismatch at row 1',
    },
    {
      name: 'short CSV row', csv: `firstName,lastName\n${marker}\n`,
      fields: {}, code: 'COLUMN_HEADER_MISMATCH', row: 1, msg: 'CSV column header mismatch at row 1',
    },
    {
      name: 'malformed block cell', csv: `firstName,blocking\nAri,"{}"\nAri,${marker}\n`,
      fields: { block: 'blocking' }, code: 'INVALID_BLOCK_JSON', row: 2,
      msg: 'Invalid JSON in column block at row 2',
    },
    {
      name: 'malformed birth geopoint cell', csv: `firstName,coordinates\nAri,${marker}\n`,
      fields: { birthGeoPoint: 'coordinates' }, code: 'INVALID_BIRTH_GEOPOINT_JSON', row: 1,
      msg: 'Invalid JSON in column birthGeoPoint at row 1',
    },
    {
      name: 'malformed death geopoint cell', csv: `firstName,deathGeoPoint\nAri,${marker}\n`,
      fields: {}, code: 'INVALID_DEATH_GEOPOINT_JSON', row: 1,
      msg: 'Invalid JSON in column deathGeoPoint at row 1',
    },
    {
      name: 'bad date', csv: `firstName,lastName,birthDate\nAri,Example,1902-04-17\nAri,Example,${marker}\n`,
      fields: { dateFormatA: 'yyyy-MM-dd' }, code: 'INVALID_BIRTH_DATE', row: 2, chunkFailed: true,
      msg: 'Invalid date in column birthDate at row 2',
    },
    {
      name: 'engine failure', csv: `firstName,lastName\n${marker},Example\n`,
      fields: {}, code: 'CHUNK_PROCESSING_FAILED', chunkFailed: true, engineFailed: true,
      msg: 'Could not match CSV rows',
    },
  ])('keeps values from a $name out of logs, BullMQ and the result endpoint', async test => {
    if (test.engineFailed) {
      msearch.mockRejectedValue(new Error(`Engine rejected a value: ${marker}`));
    }
    const id = await upload(test.csv, {...test.fields, webhook: callback});
    const reason = test.row === undefined ? test.code : `${test.code}:${test.row}`;
    await expect(parent.waitUntilFinished(undefined)).rejects.toThrow(reason);
    expect(await readdir(directory)).toEqual([]);

    const expected = {status: 'failed', code: test.code, row: test.row, msg: test.msg};
    const privateValue = test.marker ?? marker;
    for (const format of ['csv', 'json']) {
      const response = await api.get(`${base}/${format}/${id}`).expect(400);
      expect(response.body).toEqual(expected);
      expect(response.text).not.toContain(privateValue);
    }
    expect(failures).toEqual((test.chunkFailed ? ['chunks', 'jobs'] : ['jobs']).map(queue => ({
      queue, failedReason: reason, stacktrace: '[]',
    })));
    const logs = writeLog.mock.calls.map(([line]) => JSON.parse(line).backend as Record<string, unknown>);
    expect(logs.filter(log => log.code)).toEqual(failures.map(() => ({
      'server-date': expect.any(String), code: test.code, ...(test.row === undefined ? {} : { row: test.row }),
    })));
    expect(failBeforeWaiting).toBe(test.chunkFailed ? 1 : 0);
    expect(chunkFailures.size).toBe(0);
    if (test.chunkFailed) {
      expect(redis.eval).toHaveBeenCalledWith(expect.any(String), 3, `bull:jobs:${parent.id}`,
        `bull:chunks:failure:${parent.id}-0`, 'bull:chunks:failure-index',
        JSON.stringify({code: test.code, row: test.row}), expect.any(Number), 300, 200);
    }
    expect(JSON.stringify(failures)).not.toContain(privateValue);
    assertOutputRedacted(privateValue);
    expect(io.stdout.join('')).toContain(test.code);
    expect(postWebhook.mock.calls.map(([, payload]) => payload)).toEqual([
      {event: 'started', jobId: id}, {event: 'failed', jobId: id},
    ]);
    expect(vi.mocked(sendJobUpdate).mock.calls).toEqual([
      [owner.user, "L'appariement a bien commencé", id],
      [owner.user, 'Le traitement a échoué', id],
    ]);
  });

  it('redacts legacy failure reasons and stack traces on download', async () => {
    getJob.mockResolvedValue({
      getState: () => Promise.resolve('failed'),
      failedReason: `INVALID_BLOCK_JSON:1\n${marker}`,
      stacktrace: [marker],
    });
    const response = await api.get(`${base}/csv/old-job`).expect(400);
    expect(response.body).toEqual({ status: 'failed', code: 'CSV_PROCESSING_FAILED', msg: 'Could not process CSV' });
    expect(response.text).not.toContain(marker);
  });

  it('downloads both formats after parsing valid rows with a mapped JSON column', async () => {
    const id = await upload('firstName,lastName,birthDate,coordinates\nAri,Example,1902,"{}"\n', {
      birthGeoPoint: 'coordinates',
    });
    await expect(parent.waitUntilFinished(undefined)).resolves.toBeUndefined();
    const json = await api.get(`${base}/json/${id}`).expect(200);
    expect(json.body[1]).toMatchObject({ firstName: 'Ari', birthGeoPoint: '{}', metadata: { sourceLineNumber: 1 } });
    const csv = await api.get(`${base}/csv/${id}`).expect(200);
    expect(csv.text).toContain('Ari,Example,1902,{},1');
    expect(failures).toEqual([]);
  });

  it('returns an empty download with CSV headers for a header-only upload', async () => {
    const id = await upload('firstName,lastName\n');
    await parent.waitUntilFinished(undefined);
    const csv = await api.get(`${base}/csv/${id}`).expect(200).expect('Content-Type', 'text/csv');
    expect(csv.text).toBe('');
    expect(JSON.parse(csv.headers.job)).toMatchObject({id: parent.id, columns: 0});
    const json = await api.get(`${base}/json/${id}`).expect(200).expect('Content-Type', 'application/json');
    expect(json.body).toEqual([]);
  });

  it.each([
    ['iso', {dateFormat: 'yyyy-MM-dd'}, '1902-04-17', '19020417'],
    ['GEDCOM', {dateFormat: 'yyyyMMdd'}, '19020417', '19020417'],
    ['both equivalent options', {dateFormat: 'yyyy-MM-dd', dateFormatA: 'yyyy-MM-dd'}, '1902-04-17', '19020417'],
    ['already queued conflicting options', {}, '1902-04-17', '19020417'],
    ['legacy queued format', {dateFormatA: 'yyyy-MM-dd'}, '1902-04-17', '19020417'],
    ['space-separated', {dateFormat: 'yyyy MM dd'}, '1902 04 17', '19020417'],
    ['historical space-separated', {}, '1902 04 17', '19020417'],
    ['unknown day and month', {dateFormat: 'yyyy-MM-dd'}, '1902-00-00', '19020000'],
    ['year only', {dateFormat: 'dd/MM/yyyy'}, '1902', '1902'],
    ['a range', {dateFormat: 'yyyy-MM-dd'}, '1902-04-17 - 1902-04-19', '19020419'],
    ['a limit', {dateFormat: 'yyyy-MM-dd'}, '> 1902-04-17', '19020417'],
  ] as const)('normalizes %s dates from multipart uploads for matching and scoring', async (name, fields, date, term) => {
    msearch.mockResolvedValue({responses: [{hits: {hits: [{_score: 200, _source: {
      UID: 'candidate', PRENOMS: 'Ari', NOM: 'Example', DATE_NAISSANCE: '19020417',
    }}]}}]});
    const id = await upload(`firstName,lastName,birthDate\nAri,Example,${date}\n`, {...fields, pruneScore: '0'});
    if (name === 'legacy queued format') {
      delete parent.data.dateFormat;
      parent.data.dateFormatA = fields.dateFormatA;
    }
    if (name === 'already queued conflicting options') {
      parent.data.dateFormat = 'dd/MM/yyyy';
      parent.data.dateFormatA = 'yyyy-MM-dd';
    }
    if (name === 'historical space-separated') {
      delete parent.data.csvMappingsVerified;
      parent.data.dateFormatA = 'yyyy MM dd';
    }
    await expect(parent.waitUntilFinished(undefined)).resolves.toBeUndefined();
    expect(JSON.stringify(msearch.mock.calls[0][0])).toContain(term);
    const result = await api.get(`${base}/json/${id}`).expect(200);
    expect(result.body[1]).toMatchObject({birthDate: date, id: 'candidate'});
    if (term === '19020417' && !date.startsWith('>')) expect(result.body[1].scores.birthDate).toBe(1);
  });

  it('rejects conflicting format options safely on a new submission', async () => {
    const {body} = await api.post(`${base}/csv`)
      .field('dateFormat', 'dd/MM/yyyy').field('dateFormatA', 'yyyy-MM-dd')
      .attach('fileName', Buffer.from('birthDate\n17/04/1902\n'), 'test.csv').expect(400);
    expect(body).toEqual({msg: 'Conflicting dateFormat and dateFormatA options'});
    expect(addJob).not.toHaveBeenCalled();
    expect(await readdir(directory)).toEqual([]);
  });

  it.each([['00/00/0000', '00000000'], ['17/04/0000', '00000417']])(
    'documents the matching limitation when the birth year is unknown (%s)', async (date, normalized) => {
      const id = await upload(`firstName,lastName,birthDate\nAri,Example,${date}\n`);
      await parent.waitUntilFinished(undefined);
      const [, request] = msearch.mock.calls[0][0].searches;
      expect(request.query.bool.must[0].function_score.query.bool.must).toContainEqual({
        bool: {
          should: [
            {match: {DATE_NAISSANCE: {query: normalized, fuzziness: 1}}},
            {prefix: {DATE_NAISSANCE: '0000'}},
          ],
          minimum_should_match: 1,
        },
      });
      // 19020417 has no matching prefix and cannot become either term in one edit.
      const candidate = '19020417';
      expect(candidate.startsWith('0000')).toBe(false);
      expect(normalized.split('').filter((digit, index) => digit !== candidate[index]).length).toBeGreaterThan(2);
      const json = await api.get(`${base}/json/${id}`).expect(200);
      expect(json.body[1]).toMatchObject({birthDate: date});
      expect(json.body[1]).not.toHaveProperty('id');
    }
  );

  it('normalizes last-seen-alive date using the public format', async () => {
    msearch.mockResolvedValue({responses: [{hits: {hits: [{_score: 200, _source: {
      UID: 'candidate', PRENOMS: 'Ari', DATE_DECES: '19460417',
    }}]}}]});
    const id = await upload('firstName,lastSeenAliveDate\nAri,1945-04-17\n', {dateFormat: 'yyyy-MM-dd', pruneScore: '0'});
    await expect(parent.waitUntilFinished(undefined)).resolves.toBeUndefined();
    expect(JSON.stringify(msearch.mock.calls[0][0])).toContain('"DATE_DECES":{"gte":"19450417"}');
    const result = await api.get(`${base}/json/${id}`).expect(200);
    expect(result.body[1]).toMatchObject({id: 'candidate', scores: {deathDate: expect.any(Number)}});
  });

  it.each([
    ['coordinates', 'deathCoordinates', 'blocking'],
    ['birthGeoPoint', 'deathGeoPoint', 'block'],
  ])('keeps JSON column types including empty cells for %s', async (birth, death, block) => {
    const coordinates = '{"latitude":45.2,"longitude":4.1,"distance":"2km"}';
    const csvJson = '"' + coordinates.replaceAll('"', '""') + '"';
    const csv = `firstName,${birth},${death},${block}\nAri,,,\nAri,${csvJson},${csvJson},null\n`;
    const id = await upload(csv, {birthGeoPoint: birth, deathGeoPoint: death, block});
    await expect(parent.waitUntilFinished(undefined)).resolves.toBeUndefined();
    const {body} = await api.get(`${base}/json/${id}`).expect(200);
    expect(body[1]).toEqual({
      firstName: 'Ari', metadata: {sourceLineNumber: 1, source: {firstName: 'Ari', [birth]: '', [death]: '', [block]: ''}},
    });
    expect(body[2]).toMatchObject({
      birthGeoPoint: birth === 'coordinates' ? coordinates : JSON.parse(coordinates),
      deathGeoPoint: death === 'deathCoordinates' ? coordinates : JSON.parse(coordinates),
      block: block === 'blocking' ? 'null' : null,
      metadata: {source: {[birth]: coordinates, [death]: coordinates, [block]: 'null'}},
    });
    expect(JSON.stringify(msearch.mock.calls[0][0])).toContain('geo_distance');
  });

  it('applies a job-level block default independently of a canonical block column', async () => {
    const block = {scope: ['firstName'], minimum_match: 1, should: true};
    const id = await upload('firstName,block\nAri,\n', {block: JSON.stringify(block)});
    await expect(parent.waitUntilFinished(undefined)).resolves.toBeUndefined();
    const {body} = await api.get(`${base}/json/${id}`).expect(200);
    expect(body[0].metadata.mapping).toEqual(expect.objectContaining({block: 'block'}));
    expect(body[0].metadata.mapping).not.toHaveProperty(JSON.stringify(block));
    expect(body[1]).not.toHaveProperty('block');
    const [, , chunkData] = addJob.mock.calls.find(([queue]) => queue === 'chunks');
    expect(chunkData.blockDefault).toEqual(block);
  });

  it.each(['[Rule]', '["Rule"]', '{"scope":["firstName"],"minimum_match":1}'])('retains a block column named %s', async label => {
    const id = await upload(`preamble\r\nfirstName;"${label.replaceAll('"', '""')}"\r\nAri;null\r\n`,
      {block: label, sep: ';', skipLines: '1'});
    expect(JSON.parse(persisted)).toMatchObject({block: label, mapField: {[label]: 'block'}});
    await expect(parent.waitUntilFinished(undefined)).resolves.toBeUndefined();
    const result = await api.get(`${base}/json/${id}`).expect(200);
    expect(result.body[0].metadata.mapping).toMatchObject({[label]: 'block'});
    expect(result.body[1].block).toBe('null');
    getJobs.mockImplementation(async type => type === 'completed' ? [await getJob(parent.id)] : []);
    for (const legacy of [false, true]) {
      if (legacy) {
        const data = JSON.parse(persisted);
        delete data.csvLifecycleVersion;
        delete data.csvMappingsVerified;
        persisted = JSON.stringify(data);
      }
      const {body: {job}} = await api.get(queueRoute).query({jobId: parent.id}).expect(200);
      expect(job.data).toMatchObject({block: label, mapField: {[label]: 'block'}});
      for (const query of [{}, {jobsType: 'completed'}]) {
        const response = await api.get(queueRoute).query(query).expect(200);
        expect(response.body.jobs).toEqual([job]);
      }
    }
  });

  it.each([
    ['[Rule]', undefined],
    ['["Rule"]', undefined],
    [JSON.stringify({scope: ['firstName'], minimum_match: 1, extra: marker}),
      '{"scope":["firstName"],"minimum_match":1}'],
  ])('omits an unrelated legacy block mapping for %s on all owner views', async (block, normalized) => {
    await upload('firstName\nAri\n');
    await parent.waitUntilFinished(undefined);
    const data = JSON.parse(persisted);
    delete data.csvLifecycleVersion;
    delete data.csvMappingsVerified;
    data.block = block;
    data.mapField[block] = 'block';
    persisted = JSON.stringify(data);
    getJobs.mockImplementation(async type => type === 'completed' ? [await getJob(parent.id)] : []);
    for (const query of [{jobId: parent.id}, {}, {jobsType: 'completed'}]) {
      const response = await api.get(queueRoute).query(query).expect(200);
      const {data: projected} = response.body.job ?? response.body.jobs[0];
      expect(projected.block).toBe(normalized);
      expect(projected.mapField).not.toHaveProperty([block]);
      expect(response.text).not.toContain(marker);
    }
  });

  it.each([
    ['ISO_8859-1:1987', 'iso-8859-1', 'Prénom', 'André'],
    ['ANSI_X3.4-1968', 'ascii', 'Given name', 'Ari'],
    ['TIS620.2529-1', 'tis620', 'ชื่อ', 'สมชาย'],
    ['TIS620.2533-0', 'tis620', 'ชื่อ', 'สมชาย'],
  ])('normalizes %s before resolving headers and decoding the job', async (alias, encoding, label, name) => {
    const id = await upload(iconv.encode(`${label}\n${name}\n`, encoding), {encoding: alias, firstName: label});
    expect(JSON.parse(persisted)).toMatchObject({encoding, firstName: label, mapField: {[label]: 'firstName'}});
    await parent.waitUntilFinished(undefined);
    const {body} = await api.get(`${base}/json/${id}`).expect(200);
    expect(body[1]).toMatchObject({firstName: name});
  });

  it.each(['verified', 'pre-verification'])('keeps a normalized block default distinct from a header with the same JSON text for %s jobs', async version => {
    const header = '{"scope":["firstName"],"minimum_match":1}';
    const blockOption = ` ${header}`;
    const id = await upload(`"${header.replaceAll('"', '""')}"\nAri\n`,
      {block: blockOption, firstName: header});
    if (version === 'pre-verification') {
      // These uploads normalized the default after collecting the map from the submitted options.
      const data = JSON.parse(persisted);
      delete data.csvMappingsVerified;
      delete data.mapField.block;
      data.mapField[blockOption] = 'block';
      parent.data = data;
      persisted = JSON.stringify(data);
    }
    expect(JSON.parse(persisted)).toMatchObject({block: header, mapField: {[header]: 'firstName'}});
    await expect(parent.waitUntilFinished(undefined)).resolves.toBeUndefined();
    const result = await api.get(`${base}/json/${id}`).expect(200);
    expect(result.body[0].metadata.mapping).toMatchObject({[header]: 'firstName'});
    expect(result.body[1]).toMatchObject({firstName: 'Ari'});
    getJobs.mockImplementation(async type => type === 'completed' ? [await getJob(parent.id)] : []);
    for (const query of [{jobId: parent.id}, {}, {jobsType: 'completed'}]) {
      const response = await api.get(queueRoute).query(query).expect(200);
      const {data} = response.body.job ?? response.body.jobs[0];
      expect(data).toMatchObject({block: header, firstName: header, mapField: {[header]: 'firstName'}});
      expect(data.mapField).not.toHaveProperty([blockOption]);
    }
  });

  it('redacts a scoring exception from a candidate and still returns the result', async () => {
    const startsWith = vi.fn(() => { throw new Error(marker); });
    msearch.mockResolvedValue({responses: [{hits: {hits: [{_score: 100, _source: {
      UID: 'candidate', PRENOMS: 'Ari', NOM: 'Example', DATE_NAISSANCE: {startsWith},
    }}]}}]});
    const id = await upload('firstName,birthDate\nAri,17/04/1902\n', {pruneScore: '0', webhook: callback});
    await expect(parent.waitUntilFinished(undefined)).resolves.toBeUndefined();
    expect(startsWith).toHaveBeenCalledOnce();
    expect(writeLog.mock.calls.map(([line]) => JSON.parse(line).backend)).toContainEqual({
      'server-date': expect.any(String), code: 'SCORING_FAILED', row: 1,
    });
    const result = await api.get(`${base}/json/${id}`).expect(200);
    expect(result.body[1]).toMatchObject({id: 'candidate', scores: {es: 0.5}});
    expect(result.text).not.toContain(marker);
    expect(JSON.stringify(postWebhook.mock.calls)).not.toContain(marker);
    expect(JSON.stringify(vi.mocked(sendJobUpdate).mock.calls)).not.toContain(marker);
    assertOutputRedacted(marker);
  });

  it('retries file cleanup after a late row failure when encrypted output has already been written', async () => {
    const rows = Array.from({length: 450}, () => `Ari,${randomBytes(512).toString('hex')},`);
    const id = await upload(`firstName,reference,block\n${rows.join('\n')}\nAri,,${marker}\n`, {webhook: callback});
    const output = join(directory, parent.id + '.out.enc');
    const remove = fs.promises.rm.bind(fs.promises);
    const unlink = fs.promises.unlink.bind(fs.promises);
    let failedRemovals = 0;
    vi.spyOn(fs.promises, 'rm').mockImplementation(async (path, options) => {
      if (path === output && failedRemovals < 2) {
        failedRemovals++;
        throw new Error(marker);
      }
      await remove(path, options);
    });
    vi.spyOn(fs.promises, 'unlink').mockImplementation(async path => {
      if (path === output && failedRemovals < 2) {
        failedRemovals++;
        throw new Error(marker);
      }
      await unlink(path);
    });
    let outputSize = 0;
    msearch.mockImplementation(async () => {
      if (msearch.mock.calls.length === 9) outputSize = (await stat(output)).size;
      return {responses: []};
    });
    await expect(parent.waitUntilFinished(undefined)).rejects.toThrow('INVALID_BLOCK_JSON:451');
    expect(outputSize).toBeGreaterThan(0);
    expect(failedRemovals).toBe(2);
    expect(await readdir(directory)).toEqual([]);
    expect(JSON.parse(persisted).filesDeletedOn).toBeGreaterThan(0);
    expect(postWebhook.mock.calls.map(([, payload]) => payload.event)).toEqual(['started', 'failed']);
    const {body} = await api.get(`${base}/csv/${id}`).expect(400);
    expect(body).toMatchObject({status: 'failed', code: 'INVALID_BLOCK_JSON', row: 451});
    assertOutputRedacted(marker);
  });

  it('coalesces progress writes and completes while Redis progress is pending', async () => {
    const id = await upload(`firstName\n${'Ari\n'.repeat(151)}`);
    let failProgress: (error: Error) => void;
    const blocked = new Promise<void>((_resolve, reject) => { failProgress = reject; });
    const progress = vi.spyOn(parent, 'updateProgress').mockReturnValueOnce(blocked);
    await expect(parent.waitUntilFinished(undefined)).resolves.toBeUndefined();
    expect(progress).toHaveBeenCalledTimes(1);
    expect(progress.mock.calls[0][0]).toMatchObject({rows: 50});
    failProgress(new Error(marker));
    await vi.waitFor(() => expect(progress).toHaveBeenCalledTimes(2));
    expect(progress.mock.calls[1][0]).toMatchObject({rows: 151});
    await api.get(`${base}/json/${id}`).expect(200);
    assertOutputRedacted(marker);
  });

  it('stops reading upstream and cleans files when cancelled by the stored job ID', async () => {
    const rows = Array.from({length: 1000}, () => `Ari,${randomBytes(512).toString('hex')}`);
    const id = await upload(`firstName,reference\n${rows.join('\n')}\n`, {webhook: callback});
    let finishChunk: (result: unknown) => void;
    const chunk = new Promise(resolve => { finishChunk = resolve; });
    msearch.mockReturnValue(chunk);
    const createStream = fs.createReadStream.bind(fs);
    const read = vi.spyOn(fs, 'createReadStream').mockImplementation(path => createStream(path, {highWaterMark: 1024}));
    const processing = parent.waitUntilFinished(undefined);
    try {
      await vi.waitFor(() => expect(msearch).toHaveBeenCalledOnce());
      const input = read.mock.results[0].value as fs.ReadStream;
      const reader = await getJob(parent.id);
      expect(reader).not.toBe(parent);
      expect(reader.data).not.toBe(parent.data);
      vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'Date']});
      const cancellation = await api.delete(`${base}/csv/${parent.id}`).expect(200);
      expect(cancellation.body).toEqual({msg: 'Job cancelled'});
      await processing;
      expect(input.destroyed).toBe(true);
      expect(input.readableEnded).toBe(false);
      expect(await readdir(directory)).toEqual([]);
      expect(JSON.parse(persisted).filesDeletedOn).toBeGreaterThan(0);
      await vi.advanceTimersByTimeAsync(8 * 60 * 60_000);
      expect(JSON.parse(persisted)).toMatchObject({csvOutcome: 'cancelled', cancelled: true});
      expect(postWebhook.mock.calls.map(([, payload]) => payload.event)).toEqual(['started']);
      const {body} = await api.get(`${base}/json/${id}`).expect(400);
      expect(body).toEqual({msg: 'Job was cancelled'});
      await api.delete(`${base}/csv/${parent.id}`).expect(200, {msg: 'Job already cancelled'});
    } finally {
      finishChunk({responses: []});
    }
  });

  it('accepts a new upload while the confirmed cancellation is still active in BullMQ', async () => {
    await upload('firstName\nAri\n');
    getJobs.mockResolvedValue([await getJob(parent.id)]);
    await api.post(`${base}/csv`).attach('fileName', Buffer.from('firstName\nAri\n'), 'test.csv').expect(429);
    await api.delete(`${base}/csv/${parent.id}`).expect(200, {msg: 'Job cancelled'});
    const cancelled = await getJob(parent.id);
    expect(await cancelled.getState()).toBe('active');
    getJobs.mockResolvedValue([cancelled]);
    await upload('firstName\nAri\n');
  });

  it('keeps completion and expiry when a stale DELETE loses the terminal transition', async () => {
    const id = await upload('firstName\nAri\n', {webhook: callback, tmpfilePersistence: '60000'});
    const reader = await getJob(parent.id);
    expect(reader.data).not.toBe(parent.data);
    getJob.mockResolvedValueOnce(undefined).mockResolvedValueOnce(reader);
    const evaluate = redis.eval.getMockImplementation();
    let release: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    redis.eval.mockImplementationOnce(async (...args) => {
      await blocked;
      return evaluate(...args);
    });
    const cancellation = api.delete(`${base}/csv/${parent.id}`).then(response => response);
    await vi.waitFor(() => expect(redis.eval).toHaveBeenCalledTimes(1));
    try {
      vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'Date']});
      await parent.waitUntilFinished(undefined);
    } finally {
      release();
    }
    expect((await cancellation).body).toEqual({msg: 'job is completed'});
    await vi.advanceTimersByTimeAsync(60_000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(postWebhook.mock.calls.map(([, payload]) => payload.event))
      .toEqual(['started', 'completed', 'deleted']));
    expect(JSON.parse(persisted)).toMatchObject({
      csvOutcome: 'completed', filesDeletedOn: expect.any(Number), filesDeletionSource: 'unlink',
    });
    expect(JSON.parse(persisted)).not.toHaveProperty('cancelled');
    await api.get(`${base}/json/${id}`).expect(200, {msg: 'Job succeeded but results expired'});
  });

  it.each(['result GET', 'queue detail'])('reports the winning cancellation to a %s spanning completion', async endpoint => {
    const id = await upload('firstName\nAri\n', {webhook: callback});
    let finishChunk: (result: unknown) => void;
    msearch.mockReturnValue(new Promise(resolve => { finishChunk = resolve; }));
    const processing = parent.waitUntilFinished(undefined);
    const oldJob: Job = await getJob(parent.id);
    let resumeRead: () => void;
    const paused = new Promise<void>(resolve => { resumeRead = resolve; });
    const state = vi.spyOn(oldJob, 'getState').mockImplementation(async () => {
      await paused;
      return parent.getState();
    });
    getJob.mockResolvedValueOnce(oldJob);
    const request = (endpoint === 'result GET' ? api.get(`${base}/csv/${id}`) : api.get(queueRoute).query({jobId: parent.id}))
      .then(response => response);
    try {
      await vi.waitFor(() => expect(msearch).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(state).toHaveBeenCalledOnce());
      await api.delete(`${base}/csv/${parent.id}`).expect(200, {msg: 'Job cancelled'});
      await processing;
      expect(await parent.getState()).toBe('completed');
    } finally {
      resumeRead();
      finishChunk({responses: []});
    }
    const {status, body} = await request;
    if (endpoint === 'result GET') {
      expect(status).toBe(400);
      expect(body).toEqual({msg: 'Job was cancelled'});
    } else {
      expect(status).toBe(200);
      expect(body.job).toMatchObject({status: 'cancelled', returnvalue: 'job has been stopped'});
    }
    expect(JSON.parse(persisted)).toMatchObject({csvOutcome: 'cancelled'});
    expect(postWebhook.mock.calls.map(([, payload]) => payload.event)).toEqual(['started']);
  });

  it.each([true, false])('requires a terminal claim for capture with cancellation during cleanup = %s', async cancel => {
    const completed = vi.spyOn(capture, 'recordBulkCompletion');
    await upload('firstName\nAri\n');
    const remove = fs.promises.rm;
    vi.spyOn(fs.promises, 'rm').mockImplementationOnce(async (path, options) => {
      if (cancel) persisted = JSON.stringify({...JSON.parse(persisted), cancelled: true, csvOutcome: 'cancelled'});
      await remove(path, options);
    });
    await parent.waitUntilFinished(undefined);
    expect(JSON.parse(persisted).csvOutcome).toBe(cancel ? 'cancelled' : 'completed');
    expect(completed).toHaveBeenCalledTimes(cancel ? 0 : 1);
  });

  it('removes the upload after a confirmed enqueue rejection', async () => {
    addJob.mockRejectedValueOnce(new Error(marker));
    const response = await api.post(`${base}/csv`).attach('fileName', Buffer.from('firstName\nAri\n'), 'test.csv').expect(500);
    expect(response.text).not.toContain(marker);
    assertOutputRedacted(marker);
    expect(await readdir(directory)).toEqual([]);
  });

  it('keeps the upload when enqueue persists the job but loses its acknowledgement', async () => {
    const enqueue = addJob.getMockImplementation();
    addJob.mockImplementationOnce(async (...args) => {
      await enqueue(...args);
      throw new Error(marker);
    });
    const id = await upload('firstName\nAri\n');
    expect(await readdir(directory)).toEqual([`${parent.id}.in.enc`]);
    await parent.waitUntilFinished(undefined);
    await api.get(`${base}/json/${id}`).expect(200);
    assertOutputRedacted(marker);
  });

  it('reconciles expired and orphan files and confirms a deletion only once', async () => {
    await upload('firstName\nAri\n', {webhook: callback, tmpfilePersistence: '60000'});
    await parent.waitUntilFinished(undefined);
    parent.finishedOn = Date.now() - 61_000;
    getJobs.mockImplementation(async status => status === 'completed' ? [await getJob(parent.id)] : []);
    const orphan = 'a'.repeat(64);
    await writeFile(join(directory, `${orphan}.in.enc`), marker);
    await writeFile(join(directory, 'unrelated.enc'), marker);
    const reconcileCsvFiles = createCsvFileReconciler();
    await reconcileCsvFiles();
    await reconcileCsvFiles();
    expect(await readdir(directory)).toEqual(['unrelated.enc']);
    expect(JSON.parse(persisted)).toMatchObject({filesDeletedOn: expect.any(Number), filesDeletionSource: 'unlink'});
    expect(postWebhook.mock.calls.map(([, payload]) => payload.event)).toEqual(['started', 'completed', 'deleted']);
    expect(writeLog.mock.calls.map(([line]) => JSON.parse(line).backend).filter(log => log.code === 'CSV_FILE_RECONCILIATION'))
      .toEqual([
        {'server-date': expect.any(String), code: 'CSV_FILE_RECONCILIATION', confirmed: 1, orphaned: 1, errors: 0},
        {'server-date': expect.any(String), code: 'CSV_FILE_RECONCILIATION', confirmed: 0, orphaned: 0, errors: 0},
      ]);
    assertOutputRedacted(orphan);
    assertOutputRedacted(marker);
  });

  it('backfills an already-absent legacy result without mail or webhook on either scan', async () => {
    await upload('firstName\nAri\n', {webhook: callback, tmpfilePersistence: '60000'});
    const data = JSON.parse(persisted);
    delete data.csvLifecycleVersion;
    persisted = JSON.stringify(data);
    await rm(join(directory, `${parent.id}.in.enc`));
    parent.finishedOn = Date.now() - 61_000;
    parentState = 'completed';
    getJobs.mockImplementation(async status => status === 'completed' ? [await getJob(parent.id)] : []);
    vi.mocked(sendJobUpdate).mockClear();
    postWebhook.mockClear();
    const reconcile = createCsvFileReconciler();
    await reconcile();
    const first = JSON.parse(persisted);
    expect(first).toMatchObject({filesDeletedOn: expect.any(Number), filesDeletionSource: 'backfill'});
    expect(first).not.toHaveProperty('csvOutcome');
    await reconcile();
    expect(JSON.parse(persisted)).toEqual(first);
    expect(sendJobUpdate).not.toHaveBeenCalled();
    expect(postWebhook).not.toHaveBeenCalled();
  });

  it.each(['completed', 'failed'])('recovers a missing %s outcome without replaying terminal callbacks', async terminal => {
    await upload('firstName\nAri\n', {webhook: callback});
    parent.finishedOn = Date.now();
    parentState = terminal;
    getJobs.mockImplementation(async status => status === terminal ? [await getJob(parent.id)] : []);
    expect(JSON.parse(persisted)).not.toHaveProperty('csvOutcome');
    webhookRegistry.clear();
    await createCsvFileReconciler()();
    expect(JSON.parse(persisted)).toMatchObject({csvLifecycleVersion: 1, csvOutcome: terminal});
    expect(JSON.parse(persisted)).not.toHaveProperty('csvTerminalClaimed');
    if (terminal === 'completed') {
      expect(JSON.parse(persisted)).not.toHaveProperty('filesDeletedOn');
    } else {
      expect(await readdir(directory)).toEqual([]);
    }
    expect(sendJobUpdate).toHaveBeenCalledOnce();
    expect(postWebhook.mock.calls.map(([, payload]) => payload.event)).toEqual(['started']);
  });

  it.each([
    ['completed', true],
    ['failed', true],
    ['completed', false],
    ['failed', false],
  ] as const)('dispatches %s once with recovery first = %s', async (terminal, recoveryFirst) => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'Date']});
    await upload('firstName\nAri\n', {webhook: callback, tmpfilePersistence: '60000'});
    vi.spyOn(parent, 'getState').mockResolvedValue(terminal);
    parent.finishedOn = Date.now();
    parentState = terminal;
    getJobs.mockImplementation(async status => status === terminal ? [await getJob(parent.id)] : []);
    const reconcile = createCsvFileReconciler();
    const live = handlers.get(`jobs:${terminal}`);
    if (recoveryFirst) {
      await reconcile();
      expect(JSON.parse(persisted)).toMatchObject({csvOutcome: terminal});
      expect(JSON.parse(persisted)).not.toHaveProperty('csvTerminalClaimed');
    }
    await Promise.all([live(parent), live(parent)]);
    await reconcile();
    expect(JSON.parse(persisted)).toMatchObject({csvOutcome: terminal, csvTerminalClaimed: true});
    expect(sendJobUpdate).toHaveBeenCalledTimes(2);
    expect(postWebhook.mock.calls.map(([, payload]) => payload.event)).toEqual(['started', terminal]);
    if (terminal === 'completed') {
      expect(await readdir(directory)).toEqual([`${parent.id}.in.enc`]);
      await vi.advanceTimersByTimeAsync(60_000);
      vi.useRealTimers();
      await vi.waitFor(() => expect(postWebhook.mock.calls.map(([, payload]) => payload.event))
        .toEqual(['started', 'completed', 'deleted']));
      expect(JSON.parse(persisted)).toMatchObject({filesDeletionSource: 'unlink'});
    }
  });

  it('removes failed chunks without retaining a compact failure for a missing parent', async () => {
    await upload('firstName,birthDate\nAri,invalid\n');
    persisted = undefined;
    await expect(parent.waitUntilFinished(undefined)).rejects.toThrow('CHUNK_PROCESSING_FAILED');
    expect(chunkFailures.size).toBe(0);
    expect(failBeforeWaiting).toBe(1);
    expect(await readdir(directory)).toEqual([]);
  });

  it('projects retained failure details safely on both queue lists and on owner-scoped detail', async () => {
    const block = '{"scope":["name"],"minimum_match":1}';
    const id = await upload('GivenName\nAri\n', {
      firstName: 'GivenName', sep: ';', dateFormatA: 'yyyyMMdd', quote: 'null', escape: '"',
      block: JSON.stringify({...JSON.parse(block), extra: marker}), webhook: callback,
      extraCsvText: `firstName,lastName\n${marker},Example\n`,
    });
    const job = parent;
    expect(persisted).not.toContain(marker);
    expect(JSON.parse(persisted)).toMatchObject({block, mapField: {GivenName: 'firstName'}, csvLifecycleVersion: 1});
    expect(JSON.parse(persisted)).not.toHaveProperty('extraCsvText');
    job.failedReason = marker;
    job.stacktrace = [marker];
    job.progress = {rows: 1, percentage: 42, error: marker};
    job.data.inputFile = marker;
    job.data.unexpected = marker;
    job.data.block = {...JSON.parse(block), extra: marker};
    job.data.mapField[marker] = 'firstName';
    job.attemptsMade = 1;
    job.attemptsStarted = 2;
    job.delay = 123;
    job.opts.attempts = 2;
    job.finishedOn = 100;
    job.processedOn = 50;
    job.returnvalue = marker;
    persisted = JSON.stringify(job.data);
    vi.spyOn(job, 'getState').mockResolvedValue('failed');
    getJobs.mockImplementation(type => Promise.resolve(type === 'failed' ? [job] : []));
    const all = await api.get(queueRoute).expect(200);
    const failed = await api.get(queueRoute).query({jobsType: 'failed'}).expect(200);
    const detail = await api.get(queueRoute).query({jobId: job.id}).expect(200);
    expect(all.body.jobs).toEqual([detail.body.job]);
    expect(failed.body.jobs).toEqual([detail.body.job]);
    expect(detail.body.job).toMatchObject({
      id: job.id, name: job.name, status: 'failed', timestamp: job.timestamp, finishedOn: 100, processedOn: 50,
      opts: {attempts: 2, priority: 1}, attemptsMade: 1, attemptsStarted: 2, delay: 123,
      data: {randomKey: id, firstName: 'GivenName', sep: ';', dateFormat: 'yyyyMMdd', dateFormatA: 'yyyyMMdd',
        quote: null, escape: '"', mapField: {GivenName: 'firstName'}, block: JSON.parse(block), webhook: callback, esIndex: 'deces-test'},
      progress: {rows: 1, percentage: 42}, failure: {code: 'CSV_PROCESSING_FAILED', msg: 'Could not process CSV'},
    });
    for (const response of [all, failed, detail]) {
      expect(response.text).not.toContain(marker);
      expect(response.text).not.toMatch(/failedReason|stacktrace|inputFile/);
    }
    authUser.mockResolvedValue({user: 'other@example.test', scopes: ['user']});
    await api.get(queueRoute).expect(200, {jobs: []});
    await api.get(queueRoute).query({jobsType: 'failed'}).expect(200, {jobs: []});
    await api.get(queueRoute).query({jobId: job.id}).expect(200, {msg: 'job not found'});
    authUser.mockResolvedValue({user: 'admin@example.test', scopes: ['user', 'admin']});
    const admin = await api.get(queueRoute).query({jobId: job.id}).expect(200);
    expect(admin.body.job.data).not.toHaveProperty('randomKey');
    expect(admin.body.job.data).not.toHaveProperty('webhook');
    expect(admin.body.job.data).not.toHaveProperty('mapField');
    expect(job.data.randomKey).toBe(id);
  });

  it.each([
    ['skipLines', `12${marker}`],
    ['dateFormat', `firstName,lastName\nAri,${marker}\n`],
    ['dateFormatA', `firstName,lastName\nAri,${marker}\n`],
    ['tmpfilePersistence', 'undefined '],
    ['candidateNumber', '1.5'],
    ['firstName[]', marker],
    ['firstName', `firstName,lastName\nAri,${marker}`],
    ['block', `firstName,lastName\nAri,${marker}`],
    ['firstName', marker],
    ['encoding', marker],
    ['block', JSON.stringify({scope: [marker], minimum_match: 1})],
    ['block', JSON.stringify({scope: ['name'], minimum_match: '1'})],
    ['block', JSON.stringify({scope: ['name'], minimum_match: 1, should: marker})],
  ])('rejects invalid multipart %s values without retaining them', async (field, value) => {
    await api.post(`${base}/csv`).field(field, value).attach('fileName', Buffer.from('firstName\nAri\n'), 'test.csv')
      .expect(400, {msg: 'Invalid CSV options'});
    expect(addJob).not.toHaveBeenCalled();
    expect(await readdir(directory)).toEqual([]);
    assertOutputRedacted(marker);
  });

  it('keeps a genuine historical multiline label while redacting unrelated mapping text from owner views', async () => {
    const label = 'Given\nname';
    const id = await upload(`"${label}",lastName\nAri,Example\n`, {firstName: label});
    const legacyData = JSON.parse(persisted);
    legacyData.csvMappingsVerified = 'false';
    persisted = JSON.stringify(legacyData);
    const active = await api.get(queueRoute).query({jobId: parent.id}).expect(200);
    expect(active.body.job.data).toMatchObject({firstName: label, mapField: {[label]: 'firstName'}});
    await parent.waitUntilFinished(undefined);
    const result = await api.get(`${base}/json/${id}`).expect(200);
    expect(result.body[0].metadata.header).toContain(label);
    const data = JSON.parse(persisted);
    const privateText = `firstName,lastName\nAri,${marker}`;
    Object.assign(data, {lastName: privateText, block: privateText});
    data.mapField[privateText] = 'block';
    persisted = JSON.stringify(data);
    getJobs.mockImplementation(async type => type === 'completed' ? [await getJob(parent.id)] : []);
    const detail = await api.get(queueRoute).query({jobId: parent.id}).expect(200);
    expect(detail.body.job.data).toMatchObject({firstName: label, mapField: {[label]: 'firstName'}});
    expect(detail.body.job.data).not.toHaveProperty('lastName');
    expect(detail.body.job.data).not.toHaveProperty('block');
    expect(detail.text).not.toContain(marker);
    for (const query of [{}, {jobsType: 'completed'}]) {
      const list = await api.get(queueRoute).query(query).expect(200);
      expect(list.body.jobs).toEqual([detail.body.job]);
      expect(list.text).not.toContain(marker);
    }
  });

  it('validates legacy parser and numeric options on all owner views', async () => {
    await upload('firstName\n', {webhook: callback});
    const data = JSON.parse(persisted);
    expect(persisted).not.toContain(marker);
    Object.assign(data, {
      dateFormat: `firstName,lastName\nAri,${marker}\n`, dateFormatA: marker,
      skipLines: marker, encoding: `utf\n8${marker}`, sep: marker, escape: marker,
      quote: marker, candidateNumber: '10', pruneScore: '0.3', tmpfilePersistence: '60000',
    });
    persisted = JSON.stringify(data);
    getJobs.mockImplementation(async type => type === 'active' ? [await getJob(parent.id)] : []);
    const detail = await api.get(queueRoute).query({jobId: parent.id}).expect(200);
    expect(detail.body.job.data).toMatchObject({
      dateFormat: 'dd/MM/yyyy', candidateNumber: '10', pruneScore: '0.3', tmpfilePersistence: '60000', webhook: callback,
    });
    for (const field of ['dateFormatA', 'skipLines', 'encoding', 'sep', 'escape', 'quote']) {
      expect(detail.body.job.data).not.toHaveProperty(field);
    }
    for (const query of [{}, {jobsType: 'active'}]) {
      const response = await api.get(queueRoute).query(query).expect(200);
      expect(response.body.jobs).toEqual([detail.body.job]);
      expect(response.text).not.toContain(marker);
    }
    expect(detail.text).not.toContain(marker);
  });

  it('includes paused jobs for waiting and keeps wait and paused filters distinct', async () => {
    await upload('firstName\nAri\n');
    const paused = {...parent, id: 'paused-id'};
    getJobs.mockImplementation(type => Promise.resolve(({
      waiting: [parent, paused], wait: [parent], paused: [paused],
    })[type] ?? []));
    for (const [jobsType, ids] of Object.entries({waiting: [parent.id, paused.id], wait: [parent.id], paused: [paused.id]})) {
      const {body} = await api.get(queueRoute).query({jobsType}).expect(200);
      expect(body.jobs.map(({id}) => id)).toEqual(ids);
      expect(getJobs).toHaveBeenLastCalledWith(jobsType);
    }
  });

  it.each(['csv', 'json'])('sends a fixed JSON error before the first %s download byte', async format => {
    const id = await upload('firstName\nAri\n');
    await expect(parent.waitUntilFinished(undefined)).resolves.toBeUndefined();
    await writeFile(join(directory, parent.id + '.out.enc'), marker);
    const response = await api.get(`${base}/${format}/${id}`).expect('Content-Type', /application\/json/).expect(400);
    expect(response.body).toEqual({status: 'failed', code: 'CSV_RESULTS_READ_FAILED', msg: 'Could not read CSV results'});
    expect(response.headers).not.toHaveProperty('job');
    assertOutputRedacted(marker);
  });

  it('terminates a download if reading fails after the response has started', async () => {
    const rows = Array.from({length: 100}, () => `Ari,${randomBytes(512).toString('hex')}`);
    const id = await upload(`firstName,reference\n${rows.join('\n')}\n`);
    await parent.waitUntilFinished(undefined);
    const encrypted = await readFile(join(directory, parent.id + '.out.enc'));
    let interrupt: () => void;
    const interrupted = new Promise<void>(resolve => { interrupt = resolve; });
    async function* fileWithReadError() {
      yield encrypted.subarray(0, 8192);
      await interrupted;
      throw new Error(marker);
    }
    vi.spyOn(fs, 'createReadStream').mockReturnValue(Readable.from(fileWithReadError()) as fs.ReadStream);
    const server = app.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const {port} = server.address() as AddressInfo;
      const result = await new Promise<{status: number; complete: boolean; started: boolean}>((resolve, reject) => {
        const request = get({host: '127.0.0.1', port, path: `${base}/json/${id}`}, response => {
          let started = false;
          const finish = () => resolve({status: response.statusCode, complete: response.complete, started});
          response.once('data', () => {
            started = true;
            interrupt();
          });
          response.once('aborted', finish);
          response.once('end', finish);
        });
        request.setTimeout(2000, () => request.destroy(new Error('Download did not start')));
        request.once('error', reject);
      });
      expect(result).toEqual({status: 200, complete: false, started: true});
      assertOutputRedacted(marker);
    } finally {
      interrupt();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it.each(['swagger.json', 'tsoa.json'])('publishes the result status and download contracts in %s', async document => {
    const {body} = await api.get(`/deces/api/v1/docs/${document}`).expect(200);
    const csv = body.paths['/search/csv/{jobId}'].get.responses;
    const json = body.paths['/search/json/{jobId}'].get.responses;
    expect(csv['400']).toEqual(json['400']);
    expect(csv['400'].content['application/json'].schema.anyOf).toEqual([
      {$ref: '#/components/schemas/BulkResultFailure'}, {$ref: '#/components/schemas/BulkResultCancellation'},
    ]);
    expect(body.components.schemas.BulkResultFailure.properties.row.minimum).toBe(1);
    expect(body.components.schemas.BulkResultFailure.required).toEqual(expect.arrayContaining(['status', 'code', 'msg']));
    expect(body.components.schemas.BulkResultRecord.properties).toHaveProperty('birthGeoPoint');
    expect(csv['200'].content).toHaveProperty('text/csv');
    expect(csv['200'].content).toHaveProperty('application/json');
    expect(json['200'].content['application/json'].schema.anyOf).toContainEqual({
      type: 'array', items: {$ref: '#/components/schemas/BulkResultRecord'},
    });
  });
});
