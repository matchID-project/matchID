import { performance } from 'node:perf_hooks';
import { createSamples, type Samples } from './samples';
import type { CopyMode, SearchAccessLog } from './searchAccessLog';
import { compareSearch, observe, type GapClass, type Observation } from './searchCompare';
import { requestFingerprint, searchForm, syntheticExample } from './searchForm';
import { createBreaker, errorReason, postSurch, SurchError } from './surchClient';
import { log, readSplitConfig, type SplitConfig } from './surchConfig';

/**
 * Copy of the searches sent to Elasticsearch: each one is also sent to surch, and both responses are compared.
 * Users only ever get the Elasticsearch response, and never wait for surch.
 */

const index = 'deces';
const maxScrollLinks = 500;
const maxGapSamples = 1000;
const maxUserSamples = 5000;
// Distinct live score divergences recorded per form and gap class, by synthetic example.
// Beyond this, divergences are counted as not recorded instead of being silently dropped.
const maxLiveDivergences = 50;

// Why a search was served without being compared. Each one is counted for its form.
export type NotComparedReason =
  | 'servedBySurch' // surch answered the user: there is no Elasticsearch response to compare with
  | 'surchFailedFirst' // Elasticsearch answered because surch had just failed on this same search
  | 'tooManyCopies' // concurrency and queue limits reached
  | 'waitedTooLong' // still queued after the copy timeout
  | 'breakerOpen' // copies suspended after repeated surch errors
  | 'stopped' // copy cut off while queued or in flight
  | 'scrollNotCopied' // the previous page of this scroll was not copied
  | 'unknownBatch' // msearch whose searches cannot be listed
  | 'outsideShare' // left out by the copied percentage
  | 'internalError';

export type CopiedSearch =
  | {kind: 'search'; body: any; scroll?: string}
  | {kind: 'scroll'; scrollId: string; scroll: string}
  | {kind: 'msearch'; searches: unknown};

// One live score divergence, bound to the request that produced it by a hashed fingerprint of
// that request (its synthetic example only carries the clause structure). An amplitude that
// cannot be measured is counted here, never covered by another divergence maximum.
interface LiveDivergence {
  example: unknown;
  requestFingerprint: string;
  count: number;
  maxRelativeScoreGap?: number;
  unmeasurable?: number;
}

interface FormCounters {
  copies: number;
  identical: number;
  different: number;
  inconclusive: number;
  allowed: {tieOrder: number; cardinalityWithinLimit: number};
  gaps: Partial<Record<GapClass, {
    count: number; example: unknown; maxRelativeScoreGap?: number;
    divergences?: LiveDivergence[]; divergencesOverflow?: number;
  }>>;
  failed: {surch: number; es: number; both: number};
  surchErrors: Record<string, number>;
  notCompared: Partial<Record<NotComparedReason, number>>;
  surchFirst: number;
  esFirst: number;
  notSimultaneous: number;
  gapMs: Samples;
  surchMinusEsMs: Samples;
}

const newForm = (): FormCounters => ({
  copies: 0, identical: 0, different: 0, inconclusive: 0,
  allowed: {tieOrder: 0, cardinalityWithinLimit: 0},
  gaps: {}, failed: {surch: 0, es: 0, both: 0}, surchErrors: {}, notCompared: {},
  surchFirst: 0, esFirst: 0, notSimultaneous: 0,
  gapMs: createSamples(maxGapSamples), surchMinusEsMs: createSamples(maxGapSamples),
});
const newUserResponses = (): Record<CopyMode, Samples> => ({
  copyOff: createSamples(maxUserSamples), notCopied: createSamples(maxUserSamples), copied: createSamples(maxUserSamples),
});

let forms = new Map<string, FormCounters>();
let userResponses = newUserResponses();
let outsideShare = 0;
let runtimePercent: number | undefined;
const breaker = createBreaker('copy');

const formCounters = (form: string): FormCounters => {
  if (!forms.has(form)) forms.set(form, newForm());
  return forms.get(form);
};

const countNotCompared = (form: string, reason: NotComparedReason) => {
  const {notCompared} = formCounters(form);
  notCompared[reason] = (notCompared[reason] ?? 0) + 1;
};

interface ItemResult {
  observation?: Observation;
  error?: string;
}

interface EsReply {
  items: ItemResult[];
  arrivedAt: number;
}

// Links an Elasticsearch scroll to the surch scroll opened by the copy of its first page.
interface ScrollLink {
  body: any;
  seen: number;
  surchId?: string;
  ready: Promise<string | undefined>;
}

interface Copy {
  search: CopiedSearch;
  form: string;
  accessLog?: SearchAccessLog;
  createdAt: number;
  esStartedAt: number;
  es: Promise<EsReply | undefined>;
  controller: AbortController;
  link?: ScrollLink;
  queued: boolean;
  resolveScroll: (id?: string) => void;
}

const scrollLinks = new Map<string, ScrollLink>();
const running = new Set<Copy>();
let queue: Copy[] = [];
// Bumped on every cut-off: a scroll link observed for an older generation must not be registered,
// or pages after a reactivation would be compared with the wrong surch page.
let copyGeneration = 0;

const rememberScroll = (id: string, link: ScrollLink) => {
  scrollLinks.delete(id);
  scrollLinks.set(id, link);
  if (scrollLinks.size > maxScrollLinks) scrollLinks.delete(scrollLinks.keys().next().value);
};

const effectivePercent = (config: SplitConfig): number => config.baseUrl ? runtimePercent ?? config.copyPercent : 0;

class CopyDropped extends Error {
  constructor(readonly reason: NotComparedReason) { super(reason); }
}

/** Searches of a batch, or undefined when they cannot be listed. */
const batchBodies = (searches: unknown): any[] | undefined =>
  Array.isArray(searches) && searches.length % 2 === 0 ? searches.filter((_item, i) => i % 2 === 1) : undefined;

const formOf = (search: CopiedSearch, accessLog?: SearchAccessLog): string =>
  search.kind === 'msearch' ? 'msearch' : search.kind === 'scroll' ? 'scroll_next_page'
    : searchForm(search.body, accessLog?.queryShape.startsWith('fulltext'), Boolean(search.scroll));

/** Form of every search a refusal applies to: one per sub-search of a batch, the batch itself when unlistable. */
const formsOf = (search: CopiedSearch, accessLog?: SearchAccessLog): string[] => {
  const bodies = search.kind === 'msearch' ? batchBodies(search.searches) : undefined;
  return bodies ? bodies.map(body => `msearch.${searchForm(body)}`) : [formOf(search, accessLog)];
};

const countNotComparedFor = (search: CopiedSearch, reason: NotComparedReason, accessLog?: SearchAccessLog) => {
  for (const form of formsOf(search, accessLog)) countNotCompared(form, reason);
};

const observeItem = (response: any, sort: unknown): ItemResult => {
  if (response?.error) return {error: `item_${Number(response.status) || 'error'}`};
  if (response?.timed_out || response?._shards?.failed > 0) return {error: 'partial_response'};
  try {
    return {observation: observe(response, sort)};
  } catch {
    return {error: 'invalid_response'};
  }
};

const observeReply = ({search, link}: Pick<Copy, 'search' | 'link'>, response: any): ItemResult[] => {
  if (search.kind !== 'msearch') return [observeItem(response, search.kind === 'search' ? search.body?.sort : link?.body?.sort)];
  const bodies = batchBodies(search.searches);
  if (!Array.isArray(response?.responses) || response.responses.length !== bodies.length) {
    return bodies.map(() => ({error: 'invalid_response'}));
  }
  return bodies.map((body, i) => observeItem(response.responses[i], body?.sort));
};

const requestOf = (search: CopiedSearch, surchScrollId?: string): {path: string; body: string; contentType?: string} => {
  if (search.kind === 'scroll') {
    return {path: '/_search/scroll', body: JSON.stringify({scroll_id: surchScrollId, scroll: search.scroll})};
  }
  if (search.kind === 'msearch') {
    // Elasticsearch may be addressed by its concrete index name, which surch does not know.
    const lines = batchBodies(search.searches).flatMap(body => [JSON.stringify({index}), JSON.stringify(body)]);
    return {path: '/_msearch', body: `${lines.join('\n')}\n`, contentType: 'application/x-ndjson'};
  }
  const parameters = search.scroll ? `?scroll=${encodeURIComponent(search.scroll)}` : '';
  return {path: `/${index}/_search${parameters}`, body: JSON.stringify(search.body)};
};

const recordRace = (counters: FormCounters, simultaneous: boolean, surchMinusEsArrivalMs: number) => {
  // The winner and the gap are the arrival instants, as the README defines them (which response
  // arrived first, and the interval between responses): a copy that left after the Elasticsearch
  // request (queued, or waited for the surch scroll id) cannot invert the published arrival order
  // with a duration measured from its later start. The departure is still flagged separately.
  if (!simultaneous) counters.notSimultaneous++;
  counters[surchMinusEsArrivalMs < 0 ? 'surchFirst' : 'esFirst']++;
  counters.gapMs.add(Math.abs(surchMinusEsArrivalMs));
  counters.surchMinusEsMs.add(surchMinusEsArrivalMs);
};

// Number behind f32 score bits as stored in an observation ('none' when the search has no score).
const scoreValue = (bits: string): number | null => {
  if (bits === 'none') return null;
  const view = new DataView(new ArrayBuffer(4));
  view.setUint32(0, parseInt(bits, 16));
  return view.getFloat32(0);
};

const compareItem = (
  form: string, es: ItemResult, surch: ItemResult, body: unknown, offset: number, size: number | undefined,
  esMs: number, surchMs: number, simultaneous: boolean, surchMinusEsArrivalMs: number,
) => {
  const counters = formCounters(form);
  if (surch.error) counters.surchErrors[surch.error] = (counters.surchErrors[surch.error] ?? 0) + 1;
  if (es.error || surch.error) {
    counters.failed[es.error && surch.error ? 'both' : es.error ? 'es' : 'surch']++;
    return;
  }
  const result = compareSearch(es.observation, surch.observation, offset, size);
  recordRace(counters, simultaneous, surchMinusEsArrivalMs);
  counters[result.verdict]++;
  if (result.tieOrder) counters.allowed.tieOrder++;
  if (result.cardinalityWithinLimit) counters.allowed.cardinalityWithinLimit++;
  // Largest relative score gap of this search, so a live score gap is bound by amplitude like a replayed one.
  // A score difference whose amplitude cannot be measured (no score on a side, or an Elasticsearch score
  // of 0) makes this divergence unmeasurable: neither its own measurable part nor another divergence
  // maximum may cover it.
  let scoreGap: number | undefined;
  let unmeasurable = false;
  if (result.gaps.includes('score')) {
    const surchScores = new Map(surch.observation.hits.map(hit => [hit.uid, hit.score]));
    for (const hit of es.observation.hits) {
      const other = surchScores.get(hit.uid);
      if (!other || other === hit.score) continue;
      const esScore = scoreValue(hit.score);
      const surchScore = scoreValue(other);
      if (esScore === null || surchScore === null || esScore === 0) {
        unmeasurable = true;
        continue;
      }
      const relative = Math.abs(surchScore - esScore) / Math.abs(esScore);
      scoreGap = scoreGap === undefined ? relative : Math.max(scoreGap, relative);
    }
  }
  const example = result.gaps.length ? syntheticExample(body) : undefined;
  for (const gap of result.gaps) {
    const entry = counters.gaps[gap] ??= {count: 0, example};
    entry.count++;
    if (gap === 'score') {
      // Each divergence is recorded under its own request, so the filter can tie it to its own replay.
      // Grouped by request identity, not by synthetic example: requests differing only by typed
      // text share an example but stay distinct divergences, each tied to its own replay.
      entry.divergences ??= [];
      const fingerprint = requestFingerprint(body);
      let divergence = entry.divergences.find(item => item.requestFingerprint === fingerprint);
      if (!divergence && entry.divergences.length < maxLiveDivergences) {
        divergence = {example, requestFingerprint: fingerprint, count: 0};
        entry.divergences.push(divergence);
      }
      if (divergence) {
        divergence.count++;
        if (unmeasurable) divergence.unmeasurable = (divergence.unmeasurable ?? 0) + 1;
        else if (scoreGap !== undefined) {
          divergence.maxRelativeScoreGap = Math.max(divergence.maxRelativeScoreGap ?? 0, scoreGap);
        }
      } else {
        entry.divergencesOverflow = (entry.divergencesOverflow ?? 0) + 1;
      }
      if (!unmeasurable && scoreGap !== undefined) {
        entry.maxRelativeScoreGap = Math.max(entry.maxRelativeScoreGap ?? 0, scoreGap);
      }
    }
  }
  // Form names, gap names and durations only: nothing that identifies a search, a user or a person.
  if (result.gaps.length) {
    log({code: 'SURCH_COPY_DIFFERENT', form, gaps: result.gaps, 'es-ms': Math.round(esMs), 'surch-ms': Math.round(surchMs)});
  }
};

const compareCopy = (
  {search, form, link}: Copy, es: EsReply, surch: ItemResult[], esMs: number, surchMs: number, simultaneous: boolean,
  surchMinusEsArrivalMs: number,
) => {
  if (search.kind === 'msearch') {
    // The batch has one duration and one pair of arrivals per engine. Its searches are compared
    // and timed one by one, under their own form.
    batchBodies(search.searches).forEach((body, i) =>
      compareItem(`${form}.${searchForm(body)}`, es.items[i], surch[i], body, body?.from ?? 0, body?.size, esMs, surchMs, simultaneous, surchMinusEsArrivalMs));
  } else {
    const body = search.kind === 'search' ? search.body : link.body;
    compareItem(
      form, es.items[0], surch[0], body, search.kind === 'search' ? body?.from ?? 0 : link.seen, body?.size,
      esMs, surchMs, simultaneous, surchMinusEsArrivalMs,
    );
  }
};

const run = async (copy: Copy, config: SplitConfig): Promise<void> => {
  const {controller, form, link, search} = copy;
  if (performance.now() - copy.createdAt > config.copyTimeoutMs) {
    copy.resolveScroll();
    countNotComparedFor(search, 'waitedTooLong', copy.accessLog);
    return;
  }
  const admission = breaker.admit(config);
  if (!admission) {
    copy.resolveScroll();
    countNotComparedFor(search, 'breakerOpen', copy.accessLog);
    return;
  }
  running.add(copy);
  const counters = formCounters(form);
  // One deadline for the whole copy, queue waiting included, armed until the comparison is written:
  // every wait below is raced against the signal, so an abandon frees the place at once.
  const timer = setTimeout(
    () => controller.abort(new SurchError('timeout')),
    Math.max(0, config.copyTimeoutMs - (performance.now() - copy.createdAt)),
  );
  const untilAborted = async <T>(promise: Promise<T>): Promise<T> => {
    if (controller.signal.aborted) throw controller.signal.reason;
    return Promise.race([promise, new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason as Error), {once: true});
    })]);
  };
  let items: ItemResult[];
  let surchMs = 0;
  let sent = false;
  try {
    // The surch scroll id is not known yet when the user asks for the next page before surch has answered.
    const simultaneous = !copy.queued && (!link || link.surchId !== undefined);
    const surchScrollId = link && (link.surchId ?? await untilAborted(link.ready));
    if (link && surchScrollId === undefined) throw new CopyDropped('scrollNotCopied');
    if (controller.signal.aborted) {
      throw controller.signal.reason instanceof CopyDropped ? controller.signal.reason : new CopyDropped('waitedTooLong');
    }
    const {path, body, contentType} = requestOf(search, surchScrollId);
    counters.copies++;
    // A batch copy also counts once under each of its searches, like its race and verdicts do.
    if (search.kind === 'msearch') {
      for (const item of batchBodies(search.searches) ?? []) formCounters(`msearch.${searchForm(item)}`).copies++;
    }
    sent = true;
    // The user response counts as copied only from here: admitted by the breaker and actually sent.
    if (copy.accessLog) copy.accessLog.copy = 'copied';
    const startedAt = simultaneous ? copy.esStartedAt : performance.now();
    try {
      const response = await postSurch(`${config.baseUrl}${path}`, body, controller.signal, contentType);
      surchMs = performance.now() - startedAt;
      items = observeReply(copy, response);
      copy.resolveScroll(response?._scroll_id);
    } catch (error) {
      if (controller.signal.aborted) throw controller.signal.reason;
      throw error;
    }
    breaker.record(config, admission.probe, !items.some(({error}) => error));

    // The deadline stays armed while waiting for Elasticsearch: an abandon leaves the comparison out at once.
    const es = await untilAborted(copy.es);
    const esMs = es.arrivedAt - copy.esStartedAt;
    // Absolute arrivals: surch answered at startedAt + surchMs, Elasticsearch at es.arrivedAt.
    // For a simultaneous copy this is exactly surchMs - esMs, as before.
    compareCopy(copy, es, items, esMs, surchMs, simultaneous, startedAt + surchMs - es.arrivedAt);
  } catch (error) {
    copy.resolveScroll();
    if (error instanceof CopyDropped) {
      if (!items) breaker.release(admission.probe);
      countNotComparedFor(search, error.reason, copy.accessLog);
    } else if (error instanceof SurchError && error.message === 'timeout' && (!sent || items)) {
      // Expired before sending, or waiting for Elasticsearch after surch answered in time.
      if (!items) breaker.release(admission.probe);
      countNotComparedFor(search, 'waitedTooLong', copy.accessLog);
    } else if (!sent || items) {
      if (!items) breaker.release(admission.probe);
      countNotComparedFor(search, 'internalError', copy.accessLog);
    } else {
      breaker.record(config, admission.probe, false);
      const es = await untilAborted(copy.es).catch(() => undefined);
      if (controller.signal.aborted && controller.signal.reason instanceof CopyDropped) {
        countNotComparedFor(search, 'stopped', copy.accessLog);
      } else {
        const reason = errorReason(error);
        log({code: 'SURCH_COPY_FAILED', form, reason});
        const failedBy = es?.items.every(item => item.error) ? 'both' as const : 'surch' as const;
        if (search.kind === 'msearch') {
          // No per-item results on a failed request: count it under each search of the batch.
          for (const item of batchBodies(search.searches) ?? []) {
            const sub = formCounters(`msearch.${searchForm(item)}`);
            sub.surchErrors[reason] = (sub.surchErrors[reason] ?? 0) + 1;
            sub.failed[failedBy]++;
          }
        } else {
          counters.surchErrors[reason] = (counters.surchErrors[reason] ?? 0) + 1;
          counters.failed[failedBy]++;
        }
      }
    }
  } finally {
    clearTimeout(timer);
    running.delete(copy);
    runNext();
  }
};

const runNext = () => {
  const config = readSplitConfig();
  if (!effectivePercent(config)) return stopCopies();
  while (queue.length && running.size < config.copyMaxInFlight) {
    const copy = queue.shift();
    if (performance.now() - copy.createdAt > config.copyTimeoutMs) {
      copy.resolveScroll();
      countNotComparedFor(copy.search, 'waitedTooLong', copy.accessLog);
    } else void run(copy, config);
  }
};

/** Drops every queued copy and aborts those in flight. Scroll links die with the cut-off. */
const stopCopies = () => {
  copyGeneration++;
  scrollLinks.clear();
  const dropped = queue;
  queue = [];
  for (const copy of dropped) {
    copy.resolveScroll();
    countNotComparedFor(copy.search, 'stopped', copy.accessLog);
  }
  for (const {controller} of running) controller.abort(new CopyDropped('stopped'));
};

/**
 * Changes the share of searches copied, without a restart. At 0, new copies stop at once and those in flight are aborted.
 * The value lasts until the process restarts, which brings back SURCH_COPY_PERCENT.
 */
/** Whether searches are currently copied: the access log keeps connection data out of search lines meanwhile. */
export const copyActive = (): boolean => effectivePercent(readSplitConfig()) > 0;

export const setCopyPercent = (percent: number): void => {
  runtimePercent = percent;
  if (percent === 0) stopCopies();
  log({code: 'SURCH_COPY_PERCENT_CHANGED', percent});
};

const startCopy = (
  config: SplitConfig, percent: number, search: CopiedSearch, response: Promise<unknown>, esStartedAt: number,
  accessLog: SearchAccessLog | undefined, skip: NotComparedReason | undefined
): void => {
  const form = formOf(search, accessLog);
  const link = search.kind === 'scroll' ? scrollLinks.get(search.scrollId) : undefined;
  // Each page moves the surch scroll forward: a page that is not copied ends the copy of its scroll.
  if (search.kind === 'scroll') scrollLinks.delete(search.scrollId);
  if (skip) return countNotComparedFor(search, skip, accessLog);
  // The pages of a scroll follow its first page. Other searches are drawn at random.
  if (search.kind === 'scroll' && !link) return countNotComparedFor(search, 'scrollNotCopied', accessLog);
  if (search.kind !== 'scroll' && Math.random() * 100 >= percent) {
    outsideShare++;
    countNotComparedFor(search, 'outsideShare', accessLog);
    return;
  }
  if (search.kind === 'msearch' && !batchBodies(search.searches)) return countNotComparedFor(search, 'unknownBatch', accessLog);
  const queued = running.size >= config.copyMaxInFlight;
  if (queued && queue.length >= config.copyMaxQueued) return countNotComparedFor(search, 'tooManyCopies', accessLog);

  let resolveScroll: (id?: string) => void;
  const ready = new Promise<string | undefined>(resolve => { resolveScroll = resolve; });
  const opensScroll = search.kind === 'scroll' || (search.kind === 'search' && Boolean(search.scroll));
  const nextLink: ScrollLink | undefined = opensScroll
    ? {body: search.kind === 'search' ? search.body : link.body, seen: link?.seen ?? 0, ready} : undefined;
  const generation = copyGeneration;
  // Observed before the caller gets the response, because callers change it.
  const es = response.then((result: any): EsReply => {
    const arrivedAt = performance.now();
    const items = observeReply({search, link}, result);
    if (nextLink && result?._scroll_id && generation === copyGeneration) {
      nextLink.seen += items[0].observation?.hits.length ?? 0;
      rememberScroll(result._scroll_id, nextLink);
    }
    return {items, arrivedAt};
  }).catch((): EsReply => ({
    items: (search.kind === 'msearch' ? batchBodies(search.searches) : [undefined]).map(() => ({error: 'request_failed'})),
    arrivedAt: performance.now(),
  }));
  const copy: Copy = {
    search, form, accessLog, link, queued, es, esStartedAt, createdAt: performance.now(), controller: new AbortController(),
    resolveScroll: id => {
      if (nextLink && id) nextLink.surchId = id;
      resolveScroll(id);
    },
  };
  if (queued) queue.push(copy);
  else void run(copy, config);
};

/**
 * Sends a search to Elasticsearch, and its copy to surch in the same tick when the copy is on.
 * Returns the Elasticsearch response as is. Nothing that happens to the copy can delay or fail it.
 */
export const withCopy = <T>(
  search: CopiedSearch, sendToElasticsearch: () => Promise<T>, accessLog?: SearchAccessLog, skip?: NotComparedReason
): Promise<T> => {
  const config = readSplitConfig();
  const percent = effectivePercent(config);
  if (accessLog) accessLog.copy ??= percent ? 'notCopied' : 'copyOff';
  if (!percent) {
    // A page served while the copy is off ends its scroll copy, like a cut-off does.
    stopCopies();
    return sendToElasticsearch();
  }
  const startedAt = performance.now();
  const response = sendToElasticsearch();
  try {
    startCopy(config, percent, search, response, startedAt, accessLog, skip);
  } catch {
    countNotComparedFor(search, 'internalError', accessLog);
  }
  return response;
};

/** Counts a search that surch answered, which leaves no Elasticsearch response to compare with. */
export const countServedBySurch = (body: any, accessLog?: SearchAccessLog): void => {
  if (!effectivePercent(readSplitConfig())) return;
  countNotCompared(body ? searchForm(body, accessLog?.queryShape.startsWith('fulltext')) : 'scroll_next_page', 'servedBySurch');
};

export const recordUserResponse = (mode: CopyMode, elapsedMs: number): void => userResponses[mode].add(elapsedMs);

export const copyStats = () => {
  const config = readSplitConfig();
  return {
    percent: effectivePercent(config),
    percentSource: runtimePercent === undefined ? 'environment' : 'runtime',
    limits: {inFlight: config.copyMaxInFlight, queued: config.copyMaxQueued, timeoutMs: config.copyTimeoutMs},
    inFlight: running.size,
    queued: queue.length,
    outsideShare,
    ...breaker.stats(config),
    userResponseMs: Object.fromEntries(Object.entries(userResponses).map(([mode, samples]) => [mode, samples.stats()])),
    byForm: Object.fromEntries([...forms].sort(([a], [b]) => a < b ? -1 : 1).map(([form, counters]) => [form, {
      ...counters,
      compared: counters.identical + counters.different + counters.inconclusive,
      gapMs: counters.gapMs.stats(),
      surchMinusEsMs: counters.surchMinusEsMs.stats(),
    }])),
  };
};

export const resetCopyState = (): void => {
  stopCopies();
  forms = new Map();
  userResponses = newUserResponses();
  outsideShare = 0;
  runtimePercent = undefined;
  scrollLinks.clear();
  breaker.reset();
};
