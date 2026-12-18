import { Request, Response } from 'express';
import { PassThrough, Readable, Transform } from 'stream';
import type { TransformCallback } from 'stream';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import fs from 'fs';
import { Queue, Worker, Job, QueueEvents } from 'bullmq';
import { bulkSearchFields as validFields, RequestInput } from './models/requestInput';
import type { Block } from './models/requestInput';
import { buildRequest } from './buildRequest';
import { runBulkRequest } from './runRequest';
import { sendJobUpdate } from './mail';
import { sendWebhook } from './webhook';
import { buildResultSingle, ResultRawES } from './models/result';
import { scoreResults } from './score';
import { ScoreParams } from './models/entities'
import { createGzip, createGunzip } from 'node:zlib';
import loggerStream from './logger';
import crypto from 'crypto';
import { format } from '@fast-csv/format';
import iconv from 'iconv-lite';
import { resolveConcreteIndex, getSearchIndex } from './elasticsearch';
import type { SearchAccessLog } from './searchAccessLog';
import { CsvFailure, csvFailureResponse, readCsvFailure } from './csvFailure';
import type { CsvErrorCode } from './csvFailure';
import { createCsvParser, isBlockJson, readCsvHeaders, resolveCsvDateFormat, resolveCsvEncoding } from './csvOptions';

import timer from './timer';
import { buildRedisConnectionOptions, getRedisClient } from './redisClient';
import { bulkCaptureEnabled, captureBlock, fullBulkCapture, recordBulkCompletion, selectBulkCapture, type BulkCaptureOptions } from './bulkCapture';

const timerRunBulkRequest = timer(runBulkRequest, 'runBulkRequest', 1);
const BULK_CHUNK_SIZE = 50;

export { validFields };

const validFieldsForColumnsCount = ['firstName', 'lastName', 'legalName', 'sex', 'birthDate', 'birthCity', 'birthLocationCode', 'birthPostalCode', 'birthDepartment', 'birthCountry',
'birthGeoPoint', 'deathDate', 'deathCity', 'deathLocationCode', 'deathPostalCode', 'deathDepartment', 'deathCountry', 'deathGeoPoint', 'deathAge', 'lastSeenAliveDate']

const log = (json:any) => {
  loggerStream.write(JSON.stringify({
    "backend": {
      "server-date": new Date(Date.now()).toISOString(),
      ...json
    }
  }));
}

const removeJobFile = async (file: string, reportFailure = true): Promise<boolean> => {
  try {
    await fs.promises.rm(file, {force: true});
    return true;
  } catch {
    if (reportFailure) log({code: 'CSV_FILE_CLEANUP_FAILED'});
    return false;
  }
};

const jobFilePath = (id: string, extension: 'in' | 'out') => `${process.env.JOBS}/${id}.${extension}.enc`;

const cleanupJobFiles = async (job: Job, files: 'input' | 'both', reportFailure = true): Promise<boolean> => {
  const paths = [buildJobInput(job).file];
  if (files === 'both') paths.push(jobFilePath(job.id, 'out'));
  return (await Promise.all(paths.map(file => removeJobFile(file, reportFailure)))).every(Boolean);
};

const formatJob = (job:any) => {
  const duration: number = job && job.processedOn && job.finishedOn && (job.finishedOn - job.processedOn) / 1000;
  return job && {
    id: job.id,
    rows: job.data && job.data.totalRows,
    columns: validFieldsForColumnsCount.filter(c => job.data && job.data[c]).length,
    waiting_time: job && job.processedOn && (job.processedOn - job.timestamp) / 1000,
    processing_rate : duration ? Math.floor((job.data && job.data.totalRows || 0) / duration) : undefined,
    processing_time: duration,
  }
}

const encryptioniv = crypto.randomBytes(16);

const runningJobs = new Map<string, AbortController>();
const uploadingJobs = new Set<string>();
const stopJobError = 'job has been stopped';
export const isCancelled = (job: Job) => job?.data?.cancelled === true || job?.returnvalue === stopJobError;
export const JOB_EVENTS_MAX_LEN = 100;
export const CHUNK_EVENTS_MAX_LEN = 200;
export const CHUNK_REMOVE_ON_COMPLETE = {
  age: 300,
  count: 50,
};
export const CHUNK_REMOVE_ON_FAIL = true;
const chunkFailureTtl = 300;
const chunkFailureLimit = 200;

const jobQueue = new Queue('jobs', {
  connection: buildRedisConnectionOptions(),
  defaultJobOptions: {stackTraceLimit: 0},
  streams: {
    events: {
      maxLen: JOB_EVENTS_MAX_LEN,
    },
  },
});

const chunkEvents = new QueueEvents('chunks', {
  connection: buildRedisConnectionOptions()
});

const chunkQueue = new Queue('chunks', {
  connection: buildRedisConnectionOptions(),
  streams: {
    events: {
      maxLen: CHUNK_EVENTS_MAX_LEN,
    },
  },
  defaultJobOptions: {
    removeOnComplete: CHUNK_REMOVE_ON_COMPLETE,
    removeOnFail: CHUNK_REMOVE_ON_FAIL,
    stackTraceLimit: 0,
  },
});

jobQueue.on('error', () => log({code: 'CSV_QUEUE_ERROR'}));
chunkQueue.on('error', () => log({code: 'CHUNK_QUEUE_ERROR'}));
chunkEvents.on('error', () => log({code: 'CHUNK_QUEUE_EVENTS_ERROR'}));

const ToLinesStream = () => {
  let soFar: string;
  return new Transform({
    readableObjectMode: true,
    transform(chunk, encoding, next) {
      const lines = ((soFar != null ? soFar: '') + chunk.toString()).split(/\r?\n/);
      soFar = lines.pop();
      for (const line of lines) { this.push(line); }
      next();
    },
    flush(done) {
      if (soFar) { this.push(soFar); }
      done();
    }
  });
}

const ToJsonStream = () => {
  let sourceHeader: boolean;
  return new Transform({
    objectMode: true,
    transform(row: any, encoding: string, cb: any) {
      if (sourceHeader === undefined) {
        sourceHeader = true;
        this.push('[' + row)
      } else {
        this.push(',' + row);
      }
      cb();
    },
    flush(done: any) {
      this.push(sourceHeader ? ']' : '[]');
      done();
    }
  });
}

const JsonStringifyStream = () => {
  return new Transform({
    objectMode: true,
    transform(row: any, encoding: string, callback: (e?: any) => void) {
        try {
          this.push(JSON.stringify(row) + '\n');
          callback();
        } catch {
          callback(new CsvFailure('CSV_PROCESSING_FAILED'));
        }
      }
    });
  }

const JsonParseStream = () => {
  return new Transform({
    objectMode: true,
    transform(row: any, encoding: string, callback: (e?: any) => void) {
        try {
          this.push(JSON.parse(row));
          callback();
        } catch {
          callback(new CsvFailure('CSV_PROCESSING_FAILED'));
        }
    }
  });
}


const pbkdf2 = (key: string) => {
  return crypto.createHash('sha256').update(key).digest('base64').substring(0, 32);
  // WIP : pbkdf2
  // return crypto.pbkdf2Sync(key, salt, 16, 16, 'sha256');
};

interface MapField {
  [Key: string]: string;
}

// BullMQ emits the same Job instance after committing the terminal state.
const completedPipelines = new WeakMap<Job, {rows: number; singleAttempt: boolean}>();

export const processCsv =  async (job: Job<any>, jobFile: JobInput): Promise<any> => {
  const mapField: MapField = Object.create(null);
  if (job.data.csvLifecycleVersion && job.data.mapField) {
    Object.assign(mapField, job.data.mapField);
  } else {
    for (const key of validFields) {
      const header = key === 'size' && job.data.size === 10 ? '10' : job.data[key] || key;
      mapField[header] = key;
    }
  }

  const controller = new AbortController();
  runningJobs.set(job.id, controller);
  let errorSource: NodeJS.EventEmitter;
  let csvStream: ReturnType<typeof createCsvParser>;
  let failure: unknown;
  try {
    if (isCancelled(job)) return stopJobError;
    csvStream = createCsvParser(job.data);
    csvStream.on('data-invalid', (_row, rowNumber) => {
      csvStream.destroy(new CsvFailure('COLUMN_HEADER_MISMATCH', rowNumber));
    });
    const key = pbkdf2(job.data.randomKey);
    const encoding = resolveCsvEncoding(job.data.encoding) ?? job.data.encoding;
    const converterStream = iconv.decodeStream(encoding.replace('windows-', 'win'));
    const matchingStream = new ProcessStream(job, mapField);
    const streams = [
      fs.createReadStream(jobFile.file),
      crypto.createDecipheriv('aes-256-cbc', key, encryptioniv),
      createGunzip(),
      converterStream,
      csvStream,
      matchingStream,
      JsonStringifyStream(),
      createGzip(),
      crypto.createCipheriv('aes-256-cbc', key, encryptioniv),
      fs.createWriteStream(jobFilePath(job.id, 'out')),
    ];
    // Pipeline forwards errors to other streams. Record which stream emitted first.
    for (const stream of streams as NodeJS.EventEmitter[]) {
      stream.once('error', () => { errorSource ??= stream; });
    }
    await pipeline(streams, {signal: controller.signal});
    completedPipelines.set(job, {
      rows: matchingStream.processedRows, singleAttempt: job.attemptsStarted === 1 && matchingStream.singleAttempt,
    });
  } catch (error) {
    failure = error;
  } finally {
    await cleanupJobFiles(job, failure || controller.signal.aborted || isCancelled(job) ? 'both' : 'input');
    runningJobs.delete(job.id);
  }
  if (controller.signal.aborted || isCancelled(job)) return stopJobError;
  if (failure instanceof CsvFailure) throw failure;
  if (failure) {
    // fast-csv syntax errors carry input text and have no reliable row position.
    throw new CsvFailure(csvStream && errorSource === csvStream ? 'MALFORMED_CSV' : 'CSV_PROCESSING_FAILED');
  }
};

interface BulkSearchParams extends ScoreParams {
  esIndex?: string;
  blockDefault?: Block;
  mappedJsonHeaders?: MapField;
}

const dateErrorCodes = new Map<string, CsvErrorCode>([
  ['birthDate', 'INVALID_BIRTH_DATE'],
  ['deathDate', 'INVALID_DEATH_DATE'],
  ['lastSeenAliveDate', 'INVALID_LAST_SEEN_ALIVE_DATE'],
]);

export const buildBulkSearchRequest = (chunk: any[], params: BulkSearchParams): any => {
  const index = params.esIndex || getSearchIndex();
  return {searches: chunk.map((row: any) => {
    const rowNumber = row.metadata?.sourceLineNumber;
    try {
      const requestInput = new RequestInput({...row, dateFormat: params.dateFormatA, block: row.block ?? params.blockDefault});
      if (rowNumber !== undefined) {
        const invalidDate = requestInput.errors.find(({field}) => dateErrorCodes.has(field));
        if (invalidDate) throw new CsvFailure(dateErrorCodes.get(invalidDate.field), rowNumber);
      }
      return [{index}, buildRequest(requestInput)];
    } catch (error) {
      throw error instanceof CsvFailure ? error : new CsvFailure('CHUNK_PROCESSING_FAILED', rowNumber);
    }
  }).flat()};
};

export const buildJobInput = (job: Job<any>): JobInput => {
  const jobId = String(job.id);
  return {
    id: jobId,
    file: job.data.inputFile || jobFilePath(jobId, 'in'),
    size: Number(job.data.inputSize || job.data.totalRows || 0),
    priority: Number(job.opts.priority || job.data.priority || 0)
  };
};

export const processChunk = async (
  chunk: any[], candidateNumber: number, params: BulkSearchParams,
  capture?: {selected?: boolean; job: () => BulkCaptureOptions},
): Promise<any[]> => {
  const bulkRequest = buildBulkSearchRequest(chunk, params);
  const resultRow = (row: any) => {
    const output = {...row};
    for (const [field, header] of Object.entries(params.mappedJsonHeaders ?? {})) {
      if (field in output) output[field] = row.metadata.source[header];
    }
    return output;
  };

  const result = await timerRunBulkRequest(bulkRequest, undefined, capture ? () => ({
    job: {
      ...capture.job(),
      dateFormatA: params.dateFormatA,
      candidateNumber,
      pruneScore: params.pruneScore,
    },
    rows: chunk,
  }) : true, capture?.selected);
  if (result && result.responses && result.responses.length > 0) {
    return result.responses.map((item: ResultRawES, idx: number) => {
      const row = chunk[idx];
      try {
        if (item.hits.hits.length > 0) {
          const scoredResults = scoreResults(row, item.hits.hits.map(buildResultSingle), {...params});
          if (scoredResults?.length > 0) {
            const output = resultRow(row);
            return scoredResults.slice(0, candidateNumber).map(candidate => ({...output, ...candidate}));
          }
        }
        return [resultRow(row)];
      } catch {
        throw new CsvFailure('CHUNK_PROCESSING_FAILED', row?.metadata?.sourceLineNumber);
      }
    });
  }
  return chunk.map(row => [resultRow(row)]);
}

const runCsvWorker = async <T>(run: () => Promise<T>, fallback: CsvErrorCode): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    const failure = error instanceof CsvFailure ? error : new CsvFailure(fallback);
    log({code: failure.code, row: failure.row});
    throw failure;
  }
};

const saveChunkFailure = `
  if redis.call('EXISTS', KEYS[1]) == 0 then return end
  redis.call('SET', KEYS[2], ARGV[1], 'EX', ARGV[3])
  redis.call('ZADD', KEYS[3], ARGV[2], KEYS[2])
  redis.call('EXPIRE', KEYS[3], ARGV[3])
  local excess = redis.call('ZCARD', KEYS[3]) - tonumber(ARGV[4])
  if excess > 0 then
    for _, key in ipairs(redis.call('ZRANGE', KEYS[3], 0, excess - 1)) do
      redis.call('DEL', key)
      redis.call('ZREM', KEYS[3], key)
    end
  end
`;
const chunkFailureKey = (id: string) => chunkQueue.toKey(`failure:${id}`);
const chunkFailureIndex = () => chunkQueue.toKey('failure-index');
const retainChunkFailure = async (chunkJob: Job, failure: CsvFailure) => {
  try {
    const redis = getRedisClient();
    await redis.eval(saveChunkFailure, 3, jobQueue.toKey(chunkJob.id.replace(/-\d+$/, '')),
      chunkFailureKey(chunkJob.id), chunkFailureIndex(),
      JSON.stringify({code: failure.code, row: failure.row}), Date.now(), chunkFailureTtl, chunkFailureLimit);
  } catch {
    log({code: 'CHUNK_FAILURE_SAVE_FAILED'});
  }
};

const takeChunkFailure = async (id: string): Promise<CsvFailure | undefined> => {
  try {
    const redis = getRedisClient();
    const key = chunkFailureKey(id);
    const [[error, stored]] = await redis.multi().getdel(key).zrem(chunkFailureIndex(), key).exec();
    if (error) throw error;
    if (typeof stored === 'string') {
      const {code, row} = JSON.parse(stored);
      return readCsvFailure(row === undefined ? code : `${code}:${row}`, 'CHUNK_PROCESSING_FAILED');
    }
  } catch {
    log({code: 'CHUNK_FAILURE_READ_FAILED'});
  }
};

const workerChunks = new Worker('chunks', (chunkJob: Job) => runCsvWorker(async () => {
  const {data} = chunkJob;
  try {
    const records = await processChunk(data.chunk, data.candidateNumber, {
      dateFormatA: resolveCsvDateFormat(data),
      pruneScore: data.pruneScore,
      candidateNumber: data.candidateNumber,
      esIndex: data.esIndex,
      blockDefault: data.blockDefault,
      mappedJsonHeaders: data.mappedJsonHeaders,
    }, bulkCaptureEnabled ? {
      selected: data.captureSelected,
      // Older chunks can store these options outside the capture metadata.
      job: () => ({
        chunkSize: data.chunkSize ?? BULK_CHUNK_SIZE,
        requestedChunkSize: data.requestedChunkSize,
        ...data.captureJob,
        chunkId: chunkJob.id,
        attempt: chunkJob.attemptsStarted,
        estimatedLineBreaks: data.captureJob?.estimatedLineBreaks ?? data.captureJob?.totalRows,
      }),
    } : undefined);
    // Return the successful attempt independently of sampling and writer admission.
    return data.reportAttempt ? {records, attempt: chunkJob.attemptsStarted} : records;
  } catch (error) {
    const failure = error instanceof CsvFailure ? error : new CsvFailure('CHUNK_PROCESSING_FAILED');
    if (chunkJob.attemptsMade + 1 >= (chunkJob.opts.attempts || 1)) {
      await retainChunkFailure(chunkJob, failure);
    }
    throw failure;
  }
}, 'CHUNK_PROCESSING_FAILED'), {
  connection: buildRedisConnectionOptions(),
  concurrency: Number(process.env.BACKEND_CHUNK_CONCURRENCY || 1)
})

const workerJobs = new Worker('jobs', (job: Job) =>
  runCsvWorker(() => processCsv(job, buildJobInput(job)), 'CSV_PROCESSING_FAILED'), {
  connection: buildRedisConnectionOptions(),
  concurrency: Number(process.env.BACKEND_JOB_CONCURRENCY || 1)
})

workerChunks.on('error', () => log({code: 'CHUNK_WORKER_ERROR'}));
workerJobs.on('error', () => log({code: 'CSV_WORKER_ERROR'}));

const jsonErrorCodes = new Map<string, CsvErrorCode>([
  ['birthGeoPoint', 'INVALID_BIRTH_GEOPOINT_JSON'],
  ['deathGeoPoint', 'INVALID_DEATH_GEOPOINT_JSON'],
  ['block', 'INVALID_BLOCK_JSON'],
]);

const parseCsvJson = (value: string, code: CsvErrorCode, row: number): unknown => {
  try {
    return JSON.parse(value);
  } catch {
    throw new CsvFailure(code, row);
  }
};

interface Record {
  [Key: string]: any
}

const defaultBlock: Block = {scope: ['name', 'birthDate'], minimum_match: 1, should: true};

export class ProcessStream extends Transform {
  private inputHeaders: string[];
  private outputHeaders: {metadata: {mapping: MapField; header: string[]}};
  private readonly batch: {source: Record; sourceLineNumber: number}[] = [];
  private batchNumber = 0;
  private sourceLineNumber = 1;
  private readonly dateFormat: string;
  private readonly esIndex: string;
  private readonly mappedJsonHeaders: MapField = {};
  private blockDefault = defaultBlock;
  private hasBlockColumn = false;
  private pendingProgress: {rows: number; percentage: number};
  private writingProgress = false;
  private captureJob?: BulkCaptureOptions;
  singleAttempt = true;

  get processedRows(): number {
    return this.sourceLineNumber - 1;
  }

  constructor(private readonly job: Job, private readonly mapField: MapField, options: any = {}) {
    super({...options, objectMode: true});
    this.dateFormat = resolveCsvDateFormat(job.data);
    this.esIndex = job.data.esIndex || getSearchIndex();
  }

  _transform(record: Record, _encoding: string, callback: TransformCallback): void {
    try {
      if (this.sourceLineNumber === 1) this.configureHeaders(Object.keys(record));
      this.batch.push({source: record, sourceLineNumber: this.sourceLineNumber++});
    } catch (error) {
      callback(error);
      return;
    }
    if (this.batch.length === BULK_CHUNK_SIZE) {
      this._flush(callback);
    } else {
      callback();
    }
  }

  _flush(callback: TransformCallback): void {
    if (this.batch.length) {
      this.processBatch().then(() => callback(), callback);
    } else {
      callback();
    }
  }

  private configureHeaders(header: string[]): void {
    this.inputHeaders = header;
    const block = this.job.data.block;
    const blockColumn = this.job.data.csvLifecycleVersion && this.job.data.mapField
      ? this.job.data.mapField[block] === 'block' : header.includes(block);
    if (block && !blockColumn && (typeof block === 'object' || isBlockJson(block))) {
      if (this.mapField[block] === 'block') delete this.mapField[block];
      this.mapField.block = 'block';
      this.blockDefault = (typeof block === 'object' ? block : parseCsvJson(block, 'INVALID_BLOCK_JSON', 1)) ?? defaultBlock;
    }
    for (const key of header) {
      const field = this.mapField[key];
      if (field === 'block') this.hasBlockColumn = true;
      if (!jsonErrorCodes.has(key) && jsonErrorCodes.has(field)) this.mappedJsonHeaders[field] = key;
    }
    this.outputHeaders = {metadata: {mapping: this.mapField, header}};
  }

  private async processBatch(): Promise<void> {
    const jobId = `${this.job.id}-${this.batchNumber++}`;
    const chunk = this.batch.map(record => this.toRequest(record));
    const rows = this.batch[this.batch.length - 1].sourceLineNumber;
    const captureSelected = bulkCaptureEnabled ? selectBulkCapture() : undefined;
    if (captureSelected && !this.captureJob) {
      const mappedFields = this.inputHeaders.map(column => this.mapField[column])
        .filter(field => validFields.some(known => known === field));
      const requestedChunkSize = this.job.data.chunkSize;
      this.captureJob = {
        estimatedLineBreaks: this.job.data.totalRows,
        mappedFields: [...new Set(mappedFields)],
        unmappedColumns: this.inputHeaders.length - mappedFields.length,
        chunkSize: BULK_CHUNK_SIZE,
        requestedChunkSize: typeof requestedChunkSize === 'number' ||
          (typeof requestedChunkSize === 'string' && requestedChunkSize.length <= 32 && requestedChunkSize.trim())
          ? Number(requestedChunkSize) : undefined,
        block: captureBlock(this.blockDefault),
      };
    }
    const job = await chunkQueue.add(jobId, {
      chunk,
      dateFormat: this.dateFormat,
      blockDefault: this.blockDefault,
      mappedJsonHeaders: this.mappedJsonHeaders,
      pruneScore: this.job.data.pruneScore,
      candidateNumber: this.job.data.candidateNumber,
      esIndex: this.esIndex,
      ...(captureSelected !== undefined && {captureSelected}),
      ...(captureSelected && {captureJob: this.captureJob}),
      ...(fullBulkCapture && {reportAttempt: true}),
    }, {attempts: 2, jobId, priority: this.job.opts.priority});

    let records: Record[][];
    try {
      const result = await job.waitUntilFinished(chunkEvents);
      if (result.attempt !== 1) this.singleAttempt = false;
      records = Array.isArray(result) ? result : result.records;
    } catch (error) {
      throw await takeChunkFailure(jobId) ?? readCsvFailure(error instanceof Error ? error.message : undefined, 'CHUNK_PROCESSING_FAILED');
    } finally {
      try {
        await job.remove();
      } catch {
        log({code: 'CHUNK_CLEANUP_FAILED'});
      }
    }
    this.batch.length = 0;
    if (this.destroyed) return;

    if (this.outputHeaders) {
      this.push(this.outputHeaders);
      this.outputHeaders = undefined;
    }
    for (const record of records.flat()) this.push(record);
    this.pendingProgress = {rows, percentage: rows / this.job.data.totalRows * 100};
    if (!this.writingProgress) void this.writeProgress();
  }

  private async writeProgress(): Promise<void> {
    this.writingProgress = true;
    while (this.pendingProgress) {
      const progress = this.pendingProgress;
      this.pendingProgress = undefined;
      try {
        await this.job.updateProgress(progress);
      } catch {
        log({code: 'CSV_PROGRESS_UPDATE_FAILED'});
      }
    }
    this.writingProgress = false;
  }

  private toRequest({source, sourceLineNumber}: {source: Record; sourceLineNumber: number}): any {
    const request: any = {metadata: {source, sourceLineNumber}};
    for (const [header, value] of Object.entries<string>(source)) {
      const field = this.mapField[header];
      if (!field) continue;
      const code = jsonErrorCodes.get(field);
      if (!code) {
        request[field] = value;
      } else if (value.trim()) {
        request[field] = parseCsvJson(value, code, sourceLineNumber);
      }
    }
    if (!this.hasBlockColumn) request.block = this.blockDefault;
    return request;
  }
}

interface Options {
  [Key: string]: any;
}

type TerminalState = 'completed' | 'failed';
const csvLifecycleVersion = 1;
const cleanupInProgress = new Set<string>();

export const readCsvJob = async (queue: Queue, id: string) => {
  const initial = await queue.getJob(id);
  const status = await initial?.getState();
  // Terminal membership is irreversible. A cancellation that won before it is visible in the next hash read.
  const job = status === 'completed' || status === 'failed' ? await queue.getJob(id) : initial;
  return {job, status};
};

const patchCsvJobData = `
  if redis.call('HGET', KEYS[1], 'data') ~= ARGV[1] then return -1 end
  if ARGV[3] == 'active' then
    if not redis.call('LPOS', KEYS[2], ARGV[4]) then return 0 end
  elseif ARGV[3] ~= '' and not redis.call('ZSCORE', KEYS[2], ARGV[4]) then
    return 0
  end
  redis.call('HSET', KEYS[1], 'data', ARGV[2])
  return 1
`;

// Merge with current Redis data and check the BullMQ state in the same write.
const patchJobData = async (id: string, state: 'active' | TerminalState | '',
  patch: (data: Options) => Options | undefined): Promise<Options | undefined> => {
  const redis = getRedisClient();
  const key = jobQueue.toKey(id);
  for (;;) {
    const raw = await redis.hget(key, 'data');
    if (!raw) return;
    const data = JSON.parse(raw);
    const changes = patch(data);
    if (!changes) return;
    const updated = {...data, ...changes};
    const result = await redis.eval(patchCsvJobData, 2, key, state ? jobQueue.toKey(state) : key,
      raw, JSON.stringify(updated), state, id);
    if (result !== -1) return result === 1 ? updated : undefined;
  }
};

const notifyJob = async (data: Options, event: 'completed' | 'failed' | 'deleted') => {
  const messages = {
    completed: "L'appariement est terminé",
    failed: "Le traitement a échoué",
    deleted: "Le fichier a été supprimé",
  };
  await sendJobUpdate(data.user, messages[event], data.randomKey);
  if (data.webhook) await sendWebhook(data.webhook, event, data.randomKey);
};

// A failed unlink is retried after pipeline teardown, when no stream still owns a file.
const confirmJobCleanup = async (job: Job, status: TerminalState, reportFailure = true): Promise<boolean> => {
  if (job.data.filesDeletedOn || cleanupInProgress.has(job.id)) return false;
  cleanupInProgress.add(job.id);
  const files = [buildJobInput(job).file, jobFilePath(job.id, 'out')];
  let unlinked = false;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const removed = await Promise.all(files.map(async file => {
        try {
          await fs.promises.unlink(file);
          unlinked = true;
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return true;
          if (reportFailure) log({code: 'CSV_FILE_CLEANUP_FAILED'});
          return false;
        }
      }));
      if (removed.every(Boolean)) {
        const data = await patchJobData(job.id, status, current => current.filesDeletedOn ? undefined : {
          filesDeletedOn: Date.now(),
          filesDeletionSource: unlinked ? 'unlink' : 'backfill',
        });
        if (data?.csvLifecycleVersion === csvLifecycleVersion && status === 'completed' &&
          !data.cancelled && job.returnvalue !== stopJobError) {
          await notifyJob(data, 'deleted');
        }
        return Boolean(data);
      }
      if (attempt < 2) await delay(100 * (attempt + 1), undefined, {ref: false});
    }
    throw new Error('CSV_FILE_CLEANUP_FAILED');
  } finally {
    cleanupInProgress.delete(job.id);
  }
};

const jobExpiry = (job: Job, data: Options): number => {
  const persistence = Number(data.tmpfilePersistence);
  return (job.finishedOn ?? job.timestamp) + (persistence > 0 && Number.isFinite(persistence) ? persistence : 8 * 60 * 60_000);
};

const finishJob = async (job: Job, status: TerminalState) => {
  if (!job) return;
  try {
    const data = await patchJobData(job.id, status, current =>
      current.cancelled || current.csvOutcome === 'cancelled' || current.csvTerminalClaimed || job.returnvalue === stopJobError
        ? undefined : {csvOutcome: status, csvTerminalClaimed: true});
    if (status === 'failed' || !data) {
      // A failed worker event can also be emitted for a retry.
      if (await job.getState() === status && (status === 'failed' || isCancelled(await jobQueue.getJob(job.id)))) {
        await confirmJobCleanup(job, status).catch(() => log({code: 'CSV_CLEANUP_STATUS_UPDATE_FAILED'}));
      }
    } else {
      const pipelineResult = completedPipelines.get(job);
      if (pipelineResult) recordBulkCompletion(job.id, pipelineResult.rows, pipelineResult.singleAttempt);
      const expiresIn = jobExpiry(job, data) - Date.now();
      // Longer retentions are handled by the periodic reconciler.
      if (expiresIn <= 2_147_483_647) {
        setTimeout(() => {
          void confirmJobCleanup(job, 'completed').catch(() => log({code: 'CSV_CLEANUP_STATUS_UPDATE_FAILED'}));
        }, Math.max(1, expiresIn)).unref();
      }
    }
    if (data) await notifyJob(data, status);
  } catch {
    log({code: 'CSV_TERMINAL_UPDATE_FAILED'});
  }
};

workerJobs.on('completed', (job: Job) => finishJob(job, 'completed'));
workerJobs.on('failed', (job: Job) => finishJob(job, 'failed'));

// The volume survives restarts. Each pass advances a bounded window over the history and volume.
export const createCsvFileReconciler = () => {
  const offsets = {completed: 0, failed: 0};
  let directory: fs.Dir;
  let directoryDone = false;
  return async (): Promise<boolean> => {
    if (!process.env.JOBS) return false;
    let confirmed = 0;
    let orphaned = 0;
    let errors = 0;
    const pageSize = 100;
    try {
      for (const status of ['completed', 'failed'] as const) {
        const offset = offsets[status];
        if (offset < 0) continue;
        const jobs = await jobQueue.getJobs(status, offset, offset + pageSize - 1, true);
        offsets[status] = jobs.length < pageSize ? -1 : offset + pageSize;
        for (const job of jobs) {
          try {
            if (job.data.csvLifecycleVersion === csvLifecycleVersion && !job.data.csvOutcome) {
              await patchJobData(job.id, status, current => current.csvOutcome ? undefined : {
                csvOutcome: current.cancelled || isCancelled(job) ? 'cancelled' : status,
              });
            }
            if (job.data.filesDeletedOn) continue;
            if (status === 'completed' && !isCancelled(job) && Date.now() < jobExpiry(job, job.data)) continue;
            if (await confirmJobCleanup(job, status)) confirmed++;
          } catch {
            errors++;
          }
        }
      }
      if (!directoryDone) {
        directory ??= await fs.promises.opendir(process.env.JOBS);
        for (let index = 0; index < pageSize; index++) {
          const entry = await directory.read();
          if (!entry) {
            await directory.close();
            directory = undefined;
            directoryDone = true;
            break;
          }
          const id = /^([a-f0-9]{64})\.(?:in|out)\.enc$/.exec(entry.name)?.[1];
          if (!entry.isFile() || !id || uploadingJobs.has(id)) continue;
          try {
            if (!await jobQueue.getJob(id) && !uploadingJobs.has(id)) {
              if (await removeJobFile(`${process.env.JOBS}/${entry.name}`, false)) orphaned++;
              else errors++;
            }
          } catch {
            errors++;
          }
        }
      }
    } catch {
      errors++;
      await directory?.close().catch(() => {});
      directory = undefined;
      directoryDone = true;
      offsets.completed = offsets.failed = -1;
    }
    log({code: 'CSV_FILE_RECONCILIATION', confirmed, orphaned, errors});
    const more = !directoryDone || offsets.completed >= 0 || offsets.failed >= 0;
    if (!more) {
      offsets.completed = offsets.failed = 0;
      directoryDone = false;
    }
    return more;
  };
};

export const startCsvFileReconciliation = (): void => {
  const reconcile = createCsvFileReconciler();
  const run = async () => {
    const more = await reconcile();
    setTimeout(() => { void run(); }, more ? 1000 : 5 * 60_000).unref();
  };
  void run();
};

// The progress estimate counts CR and LF separately, including inside quoted fields.
export const countEstimatedLineBreaks = (buffer: Buffer): number => {
  let count = 0;
  for (const separator of ['\r', '\n']) {
    let offset = buffer.indexOf(separator);
    while (offset !== -1) {
      count++;
      offset = buffer.indexOf(separator, offset + 1);
    }
  }
  return count;
};

export const csvHandle = async (request: Request, options: Options, accessLog?: SearchAccessLog): Promise<any> => {
  // Use hash key index
  const jobId = crypto.createHash('sha256').update(options.randomKey).digest('hex');
  const jobsActive = await jobQueue.getJobs(['active', 'prioritized', 'wait'], 0, 100, true);
  const jobsUser = jobsActive.filter(job => job.data.user === options.user && !isCancelled(job));
  if ((jobsUser && jobsUser.length === 0) || (options.user === process.env.BACKEND_TOKEN_USER)) {
    const readStream = Readable.from([(request.files as Express.Multer.File[])[0].buffer]).on('data', (buffer: Buffer) => {
      options.totalRows += countEstimatedLineBreaks(buffer);
    });
    const inputFile = jobFilePath(jobId, 'in');
    uploadingJobs.add(jobId);
    try {
      let esIndex: string;
      try {
        await pipeline(
          readStream,
          createGzip(),
          crypto.createCipheriv('aes-256-cbc', pbkdf2(options.randomKey), encryptioniv),
          fs.createWriteStream(inputFile),
        );
        // Matching runs in the queue worker. Only index resolution runs in this request.
        esIndex = await resolveConcreteIndex(undefined, accessLog);
      } catch {
        await removeJobFile(inputFile);
        const failure = new CsvFailure('CSV_PROCESSING_FAILED');
        log({code: failure.code});
        request.res.status(500).send(csvFailureResponse(failure));
        return;
      }
      const priority = Math.round(options.totalRows/1000)+1;
      try {
        await jobQueue.add(jobId,
          {...options, csvLifecycleVersion, inputFile, inputSize: options.totalRows, priority, esIndex},
          {jobId, priority}
        );
      } catch {
        // A lost acknowledgement may leave a valid job. Remove the file only after a successful lookup.
        if (!await jobQueue.getJob(jobId)) {
          await removeJobFile(inputFile);
          throw new CsvFailure('CSV_PROCESSING_FAILED');
        }
      }
    } finally {
      uploadingJobs.delete(jobId);
    }
    await sendJobUpdate(options.user, "L'appariement a bien commencé", options.randomKey);
    if (options.webhook) {
      await sendWebhook(options.webhook, 'started', options.randomKey);
    }
    return {msg: 'started', id: options.randomKey};
  } else {
    request.res.status(429).send({msg: `There is already ${jobsUser.length} running or waiting jobs`});
    return;
  }
}

const streamDownload = async (
  response: Response, streams: Readable[], contentType: string, job: Job
): Promise<void> => {
  const output = new PassThrough();
  const controller = new AbortController();
  const disconnect = () => controller.abort();
  response.once('close', disconnect);
  const finished = pipeline([...streams, output], {signal: controller.signal});
  // The iterator observes stream errors. Handle the pipeline rejection while the iterator drains.
  void finished.catch(() => {});
  const setHeaders = () => {
    response.setHeader('Content-Type', contentType);
    response.setHeader('Job', JSON.stringify(formatJob(job)));
  };
  try {
    for await (const chunk of output) {
      if (!response.headersSent) setHeaders();
      if (!response.write(chunk)) await once(response, 'drain', {signal: controller.signal});
    }
    await finished;
    if (!response.headersSent) setHeaders();
    response.end();
  } finally {
    response.off('close', disconnect);
    controller.abort();
    await finished.catch(() => {});
  }
};

const decryptedCsvFile = (file: string, key: string) => {
  const decipher = crypto.createDecipheriv('aes-256-cbc', pbkdf2(key), encryptioniv);
  return [fs.createReadStream(file), decipher, createGunzip()] as const;
};

export const readStoredCsvHeaders = async (job: Job, status: string): Promise<string[]> => {
  if (status === 'completed') {
    try {
      const [file, decipher, unzip] = decryptedCsvFile(jobFilePath(job.id, 'out'), job.data.randomKey);
      const lines = ToLinesStream();
      const finished = pipeline(file, decipher, unzip.setEncoding('utf8'), lines).catch(() => {});
      try {
        for await (const line of lines) {
          const header: unknown = JSON.parse(String(line))?.metadata?.header;
          return Array.isArray(header) ? header.filter(value => typeof value === 'string') : [];
        }
        return [];
      } finally {
        lines.destroy();
        await finished;
      }
    } catch {
      return [];
    }
  }
  try {
    const encoding = resolveCsvEncoding(job.data.encoding);
    if (!encoding) return [];
    const [file, decipher, unzip] = decryptedCsvFile(buildJobInput(job).file, job.data.randomKey);
    const finished = pipeline(file, decipher, unzip).catch(() => {});
    try {
      return await readCsvHeaders(unzip, {...job.data, encoding});
    } finally {
      unzip.destroy();
      await finished;
    }
  } catch {
    return [];
  }
};

export const returnBulkResults = async (response: Response, id: string, outputFormat: 'csv' | 'json', order: string): Promise<void> => {
  const jobId = crypto.createHash('sha256').update(id).digest('hex');
  const {job, status: jobStatus} = await readCsvJob(jobQueue, jobId);
  if (job && isCancelled(job)) {
    response.status(400).send({msg: 'Job was cancelled'});
    return;
  }
  if (job && jobStatus === 'completed') {
    try {
      const file = jobFilePath(jobId, 'out');
      const {size} = await fs.promises.stat(file);
      let sourceHeader: any;
      let mapping: any;
      const resultStreams = () => {
        const [input, decipher, unzip] = decryptedCsvFile(file, id);
        return [input, decipher, unzip.setEncoding('utf8'), ToLinesStream()];
      };
      if (size === 0) {
        response.send({msg: 'Empty results'})
      } else if (outputFormat === 'json') {
        await streamDownload(response, [...resultStreams(), ToJsonStream()], 'application/json', job);
      } else {
        await streamDownload(response, [
          ...resultStreams(),
          JsonParseStream(),
          new Transform({
            objectMode: true,
            transform: (row: any, encoding: string, cb: TransformCallback) => {
              let mapped: string[];
              try {
                if (sourceHeader === undefined) {
                  sourceHeader = row.metadata.header;
                  // Write the header without fast-csv's header inference.
                  mapped = [...sourceHeader, 'sourceLineNumber', ...resultsHeader.map(h => h.label.replace(/\.location/, ''))];
                  if (order) {
                    mapping = resultsHeader.map((el, start) => {
                      if (el.id && row.metadata.header.some((x:any) => (row.metadata.mapping[x] && row.metadata.mapping[x] === el.id))) {
                        return { start, end: row.metadata.header.findIndex((x:any) => (row.metadata.mapping[x] && row.metadata.mapping[x] === el.id)) };
                      }
                    }).filter((x:any) => x);
                  }
                } else {
                  if (!row.score) row.sex = '';
                  mapped = [...sourceHeader.map((key: string) => row.metadata.source[key]),
                    row.metadata.sourceLineNumber,
                    ...resultsHeader.map(key => prettyString(jsonPath(row, key.label)))];
                }
                if (mapping) {
                  mapping.forEach((item: any, initial: number) => {
                    mapped.splice(item.end + initial - (initial%2), 0, mapped[sourceHeader.length + item.start + 1]);
                    mapped.splice(sourceHeader.length + item.start + 2, 1);
                  });
                }
              } catch {
                cb(new CsvFailure('CSV_PROCESSING_FAILED'));
                return;
              }
              cb(null, mapped);
            }
          }),
          format({
            headers: false,
            writeHeaders: false,
            delimiter: job.data.sep
          }),
        ], 'text/csv', job);
      }
    } catch (error) {
      if (response.destroyed) return;
      if (response.headersSent) {
        log({code: 'CSV_RESULTS_READ_FAILED'});
        response.destroy();
      } else if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        response.send({msg: 'Job succeeded but results expired'});
      } else {
        const failure = new CsvFailure('CSV_RESULTS_READ_FAILED');
        log({code: failure.code});
        response.status(400).send({status: 'failed', ...csvFailureResponse(failure)});
      }
    }
  } else if (job && jobStatus === 'failed') {
    const failure = readCsvFailure(job.failedReason, 'CSV_PROCESSING_FAILED');
    response.status(400).send({status: jobStatus, ...csvFailureResponse(failure)});
    return
  } else if (job && jobStatus === 'active') {
    response.send({status: 'active', id, progress: job.progress});
  } else if (job && ['wait', 'prioritized'].includes(jobStatus)) {
    const [jobsWaiting, jobsActive] = await Promise.all([
      jobQueue.getJobs(['wait', 'prioritized'], 0, 100, true),
      jobQueue.getJobs(['active'], 0, 100, true),
    ]);
    const remainingRowsActive = jobsActive.map((val: any) => {
      const remainingRows = ((100.0 - val.progress.percentage) * val.progress.rows) / val.progress.percentage
      return {priority: val.opts.priority, progress: val.progress.percentage, remainingRows, rows: val.progress.rows}
    })
    const jobsWaitingBefore = jobsWaiting.reduce((acc: number, val: any) => {
      if (val.timestamp < job.timestamp) {
        return acc + 1
      } else {
        return acc
      }
    }, 0)
    const remainingRowsWaiting = jobsWaiting.reduce((acc: number, val: any) => {
      if (val.timestamp < job.timestamp) {
        return acc + Number(val.data.inputSize || val.data.totalRows || 0)
      } else {
        return acc
      }
    }, 0)
    response.send({status: 'wait', id, remainingRowsActive, remainingRowsWaiting, activeJobs: jobsActive.length, waitingJobs: jobsWaitingBefore, priority: job.opts.priority});
  } else {
    response.send({msg: 'job doesn\'t exists'});
  }
}

export const deleteThreadJob = async (response: Response, id: string, user: {user: string; scopes: string[]}): Promise<void> => {
  const jobId = crypto.createHash('sha256').update(id).digest('hex');
  const job = await jobQueue.getJob(jobId) ?? await jobQueue.getJob(id);
  if (!job || (job.data.user !== user?.user && !user?.scopes?.includes('admin'))) {
    response.send({msg: 'no job found'});
    return;
  }
  const cancelled = await patchJobData(job.id, 'active', data => data.cancelled || data.csvOutcome
    ? undefined : {cancelled: true, csvOutcome: 'cancelled'});
  if (cancelled) {
    runningJobs.get(job.id)?.abort();
    response.send({msg: 'Job cancelled'});
    return;
  }
  const {job: current, status} = await readCsvJob(jobQueue, job.id);
  if (current && (status === 'failed' || (status === 'completed' && isCancelled(current)))) {
    await confirmJobCleanup(current, status).catch(() => log({code: 'CSV_CLEANUP_STATUS_UPDATE_FAILED'}));
  }
  response.send({msg: isCancelled(current) ? 'Job already cancelled' : `job is ${status ?? 'unknown'}`});
}

interface JobInput {
  id: string;
  file: string;
  size: number;
  priority: number
}

interface Json {
  [Key: string]: any;
}

export const jsonPath = (json: Json, path: string): any => {
  if (!json || !path) { return undefined }
  if (!path.includes('.')) {
    return json[path];
  } else {
    return jsonPath(
      json[path.replace(/\..*$/,'')],
      path.replace(/^.*?\./,'')
    );
  }
}

export const prettyString = (json: Json|Json[]|number|string): string => {
  if ((json === undefined) || (json === null)) {
    return '';
  }
  if (typeof(json) === 'object') {
    if (Array.isArray(json)) {
      /* eslint-disable-next-line @typescript-eslint/no-base-to-string */
      return json.join(', ');
    }
    return JSON.stringify(json);
  } else {
    return json.toString();
  }
}

export const resultsHeader = [
  {label: 'score', labelFr: 'score'},
  {label: 'scores', labelFr: 'scores'},
  {label: 'source', labelFr: 'source_INSEE'},
  {label: 'id', labelFr: 'id'},
  {label: 'name.last', labelFr: 'nom', id: 'lastName'},
  {label: 'name.first', labelFr: 'prénoms', id: 'firstName'},
  {label: 'sex', labelFr: 'sexe', id: 'sex'},
  {label: 'birth.date', labelFr: 'date_naissance', id: 'birthDate'},
  {label: 'birth.location.city', labelFr: 'commune_naissance', id: 'birthCity'},
  {label: 'birth.location.code', labelFr: 'code_INSEE_naissance', id: 'birthLocationCode'},
  {label: 'birth.location.codePostal', labelFr: 'code_postal_naissance', id: 'birthPostalCode'},
  {label: 'birth.location.departmentCode', labelFr: 'département_naissance', id: 'birthDepartment'},
  {label: 'birth.location.country', labelFr: 'pays_naissance', id: 'birthCountry'},
  {label: 'birth.location.countryCode', labelFr: 'pays_ISO_naissance'},
  {label: 'birth.location.latitude', labelFr: 'latitude_naissance'},
  {label: 'birth.location.longitude', labelFr: 'longitude_naissance'},
  {label: 'death.certificateId', labelFr: 'id_certificat'},
  {label: 'death.age', id: 'deathAge', labelFr: 'age_décès'},
  {label: 'death.date', id: 'deathDate', labelFr: 'date_décès'},
  {label: 'death.location.city', id: 'deathCity', labelFr: 'commune_décès'},
  {label: 'death.location.code', labelFr: 'code_INSEE_décès', id: 'deathLocationCode'},
  {label: 'death.location.codePostal', labelFr: 'code_postal_décès', id: 'deathPostalCode'},
  {label: 'death.location.departmentCode', id: 'deathDepartment', labelFr: 'département_décès'},
  {label: 'death.location.country', labelFr: 'pays_décès', id: 'deathCountry'},
  {label: 'death.location.countryCode', labelFr: 'pays_ISO_décès'},
  {label: 'death.location.latitude', labelFr: 'latitude_décès'},
  {label: 'death.location.longitude', labelFr: 'longitude_décès'}
]
