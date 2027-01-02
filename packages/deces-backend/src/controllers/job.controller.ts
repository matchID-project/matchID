import express from 'express';
import { Job, Queue, JobType } from 'bullmq';
import { Controller, Get, Route, Tags, Path, Query, Request, Security } from 'tsoa';
import { buildRedisConnectionOptions } from '../redisClient';
import { isReadonlyCopy } from '../backendMode';
import { csvFailureResponse, readCsvFailure } from '../csvFailure';
import type { CsvFailureDetails } from '../csvFailure';
import { isCancelled, readCsvJob, readStoredCsvHeaders } from '../processStream';
import { csvColumnMap, needsCsvHeaderEvidence, projectCsvColumns, projectCsvParserOptions, projectCsvRetention, readCsvBlock, resolveCsvDateFormat } from '../csvOptions';
import type { Block } from '../models/requestInput';

interface QueueJobData {
  [key: string]: string | number | Block | {[header: string]: string} | null;
}

interface QueueJob {
  id: string;
  name: string;
  status: string;
  timestamp: number;
  processedOn?: number;
  finishedOn?: number;
  attemptsMade?: number;
  attemptsStarted?: number;
  delay?: number;
  opts: {priority?: number; attempts?: number; delay?: number; timestamp?: number};
  returnvalue?: null | 'job has been stopped';
  filesDeletedOn?: number;
  filesDeletionSource?: 'unlink' | 'backfill';
  progress?: number | {rows?: number; percentage?: number};
  data: QueueJobData;
  failure?: CsvFailureDetails;
}

const mappingFields = [
  'firstName', 'lastName', 'legalName', 'sex', 'birthDate', 'birthCity', 'birthLocationCode',
  'birthPostalCode', 'birthDepartment', 'birthCountry', 'birthGeoPoint', 'deathDate', 'deathCity',
  'deathLocationCode', 'deathPostalCode', 'deathDepartment', 'deathCountry', 'deathGeoPoint',
  'deathAge', 'lastSeenAliveDate',
];

const jobTypes: JobType[] = ['completed', 'failed', 'active', 'delayed', 'wait', 'waiting-children', 'paused', 'repeat', 'prioritized'];

const numericValue = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

const projectJob = async (job: Job, status: string, owner: boolean): Promise<QueueJob> => {
  const data: QueueJobData = {user: job.data.user, totalRows: numericValue(job.data.totalRows)};
  if (!owner) {
    for (const field of mappingFields) {
      if (typeof job.data[field] === 'string' && job.data[field]) data[field] = field;
    }
  }
  const persistence = projectCsvRetention(job.data.tmpfilePersistence);
  if (persistence !== undefined) data.tmpfilePersistence = owner ? persistence : Number(persistence);
  if (owner) {
    const headers = needsCsvHeaderEvidence(job.data) ? await readStoredCsvHeaders(job, status) : [];
    const columns = projectCsvColumns(job.data, headers);
    Object.assign(data, columns, projectCsvParserOptions(job.data));
    for (const field of ['randomKey', 'webhook', 'esIndex']) {
      const value = job.data[field];
      if (typeof value === 'string') data[field] = value;
    }
    if (job.data.block && columns.block === undefined) {
      try {
        const block = readCsvBlock(job.data.block);
        if (block) data.block = typeof job.data.block === 'string' ? JSON.stringify(block) : block;
      } catch {
        // Legacy jobs may have stored an invalid block.
      }
    }
    if (job.data.mapField) {
      data.mapField = csvColumnMap(job.data.size === 10 ? {...columns, size: '10'} : columns);
    }
    data.dateFormat = resolveCsvDateFormat(job.data);
  }
  const progress = job.progress as number | {rows?: number; percentage?: number};
  const cancelled = isCancelled(job);
  return {
    id: job.id,
    name: job.name,
    status: cancelled ? 'cancelled' : status,
    timestamp: job.timestamp,
    processedOn: job.processedOn,
    finishedOn: job.finishedOn,
    attemptsMade: numericValue(job.attemptsMade),
    attemptsStarted: numericValue(job.attemptsStarted),
    delay: numericValue(job.delay),
    opts: {
      priority: numericValue(job.opts.priority),
      attempts: numericValue(job.opts.attempts),
      delay: numericValue(job.opts.delay),
      timestamp: numericValue(job.opts.timestamp),
    },
    returnvalue: job.returnvalue === null || job.returnvalue === 'job has been stopped' ? job.returnvalue : undefined,
    filesDeletedOn: numericValue(job.data.filesDeletedOn),
    filesDeletionSource: job.data.filesDeletionSource === 'unlink' || job.data.filesDeletionSource === 'backfill'
      ? job.data.filesDeletionSource : undefined,
    progress: progress && typeof progress === 'object'
      ? {rows: numericValue(progress.rows), percentage: numericValue(progress.percentage)}
      : numericValue(progress),
    data,
    failure: status === 'failed' && !cancelled
      ? csvFailureResponse(readCsvFailure(job.failedReason, 'CSV_PROCESSING_FAILED'))
      : undefined,
  };
};

/**
 * @swagger
 * tags:
 *   name: Jobs
 *   description: Verifier le status de jobs
 */
@Route('queue')
export class JobsController extends Controller {

  /**
   * Number of jobs
   * @summary Vérifier le nombre de jobs
   * @param name Name of queue
   */
  @Tags('Jobs')
  @Get('')
  public async jobName(
    @Query() name?: 'jobs'|'chunks',
  ): Promise<any> {
    if (isReadonlyCopy()) {
      this.setStatus(403);
      return { msg: 'Forbidden in readonly_copy mode' };
    }
    if (name !== undefined) {
      const jobQueue = new Queue(name, {
        connection: buildRedisConnectionOptions(),
        skipMetasUpdate: true,
      });
      jobQueue.on('error', () => { /* Request failures are reported by the HTTP error handler. */ });
      try {
        return await jobQueue.getJobCounts();
      } finally {
        await jobQueue.close();
      }
    } else {
      return {msg: 'available queues: "chunks" and "jobs". Use them as a query parameter. For example name=jobs'};
    }
  }

  /**
   * Jobs details
   * @summary Détails du jobs par type et par id
   * @param queueName Name of queue
   * @param jobsType Jobs type or Id
   */
  @Security("jwt", ["user"])
  @Tags('Jobs')
  @Get('{queueName}')
  public async getJobs(
    @Request() request: express.Request,
    @Path() queueName: 'jobs',
    @Query() jobId?: string,
    @Query() jobsType?: JobType,
  ): Promise<{jobs: QueueJob[]} | {job: QueueJob} | {msg: string}> {
    if (isReadonlyCopy()) {
      this.setStatus(403);
      return { msg: 'Forbidden in readonly_copy mode' };
    }
    const {user, scopes} = (request as express.Request & {user: {user: string; scopes: string[]}}).user;
    const admin = scopes.includes('admin');
    const owns = (job: Job) => job.data.user === user;
    const visible = (job: Job) => admin || owns(job);
    const jobQueue = new Queue(queueName, {
      connection: buildRedisConnectionOptions(),
      skipMetasUpdate: true,
    });
    jobQueue.on('error', () => { /* Request failures are reported by the HTTP error handler. */ });
    try {
      if (!jobsType && jobId) {
        const {job, status} = await readCsvJob(jobQueue, jobId);
        return job && visible(job)
          ? {job: await projectJob(job, status, owns(job))}
          : {msg: 'job not found'};
      }
      const jobs = [];
      for (const type of jobsType ? [jobsType] : jobTypes) {
        const batch = await jobQueue.getJobs(type);
        for (const job of batch.filter(visible)) jobs.push(await projectJob(job, type, owns(job)));
      }
      return {jobs};
    } finally {
      await jobQueue.close();
    }
  }

}
