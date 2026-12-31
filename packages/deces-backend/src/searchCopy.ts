import { performance } from 'node:perf_hooks';
import { createSamples, type Samples } from './samples';
import type { CopyMode, SearchAccessLog } from './searchAccessLog';
import { compareSearch, observe, type GapClass, type Observation } from './searchCompare';
import { searchForm, syntheticExample } from './searchForm';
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
  | 'internalError';

export type CopiedSearch =
  | {kind: 'search'; body: any; scroll?: string}
  | {kind: 'scroll'; scrollId: string; scroll: string}
  | {kind: 'msearch'; searches: unknown};

interface FormCounters {
  copies: number;
  identical: number;
  different: number;
  inconclusive: number;
  allowed: {tieOrder: number; cardinalityWithinLimit: number};
  gaps: Partial<Record<GapClass, {count: number; example: unknown}>>;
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

const recordRace = (counters: FormCounters, simultaneous: boolean, esMs: number, surchMs: number) => {
  // A copy that left after the Elasticsearch request did not run the same race.
  if (!simultaneous) {
    counters.notSimultaneous++;
    return;
  }
  counters[surchMs < esMs ? 'surchFirst' : 'esFirst']++;
  counters.gapMs.add(Math.abs(surchMs - esMs));
  counters.surchMinusEsMs.add(surchMs - esMs);
};

const compareItem = (form: string, es: ItemResult, surch: ItemResult, body: unknown, offset: number, esMs: number, surchMs: number) => {
  const counters = formCounters(form);
  if (surch.error) counters.surchErrors[surch.error] = (counters.surchErrors[surch.error] ?? 0) + 1;
  if (es.error || surch.error) {
    counters.failed[es.error && surch.error ? 'both' : es.error ? 'es' : 'surch']++;
    return;
  }
  const result = compareSearch(es.observation, surch.observation, offset);
  counters[result.verdict]++;
  if (result.tieOrder) counters.allowed.tieOrder++;
  if (result.cardinalityWithinLimit) counters.allowed.cardinalityWithinLimit++;
  for (const gap of result.gaps) {
    counters.gaps[gap] ??= {count: 0, example: syntheticExample(body)};
    counters.gaps[gap].count++;
  }
  // Form names, gap names and durations only: nothing that identifies a search, a user or a person.
  if (result.gaps.length) {
    log({code: 'SURCH_COPY_DIFFERENT', form, gaps: result.gaps, 'es-ms': Math.round(esMs), 'surch-ms': Math.round(surchMs)});
  }
};

const compareCopy = ({search, form, link}: Copy, es: EsReply, surch: ItemResult[], esMs: number, surchMs: number) => {
  if (search.kind === 'msearch') {
    // The batch has one duration. Its searches are compared one by one, under their own form.
    batchBodies(search.searches).forEach((body, i) =>
      compareItem(`${form}.${searchForm(body)}`, es.items[i], surch[i], body, body?.from ?? 0, esMs, surchMs));
  } else {
    const body = search.kind === 'search' ? search.body : link.body;
    compareItem(form, es.items[0], surch[0], body, search.kind === 'search' ? body?.from ?? 0 : link.seen, esMs, surchMs);
  }
};

const run = async (copy: Copy, config: SplitConfig): Promise<void> => {
  const {controller, form, link, search} = copy;
  const admission = breaker.admit(config);
  if (!admission) {
    copy.resolveScroll();
    countNotCompared(form, 'breakerOpen');
    return;
  }
  running.add(copy);
  const counters = formCounters(form);
  const timer = setTimeout(() => controller.abort(new SurchError('timeout')), config.copyTimeoutMs);
  let items: ItemResult[];
  let surchMs = 0;
  let sent = false;
  try {
    // The surch scroll id is not known yet when the user asks for the next page before surch has answered.
    const simultaneous = !copy.queued && (!link || link.surchId !== undefined);
    const surchScrollId = link && (link.surchId ?? await link.ready);
    if (link && surchScrollId === undefined) throw new CopyDropped('scrollNotCopied');
    if (controller.signal.aborted) {
      throw controller.signal.reason instanceof CopyDropped ? controller.signal.reason : new CopyDropped('waitedTooLong');
    }
    const {path, body, contentType} = requestOf(search, surchScrollId);
    counters.copies++;
    sent = true;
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
    clearTimeout(timer);

    const es = await copy.es;
    // Cut off while waiting for Elasticsearch: leave this comparison out.
    controller.signal.throwIfAborted();
    const esMs = es.arrivedAt - copy.esStartedAt;
    if (![...es.items, ...items].some(({error}) => error)) recordRace(counters, simultaneous, esMs, surchMs);
    compareCopy(copy, es, items, esMs, surchMs);
  } catch (error) {
    copy.resolveScroll();
    if (error instanceof CopyDropped) {
      if (!items) breaker.release(admission.probe);
      countNotCompared(form, error.reason);
    } else if (!sent || items) {
      if (!items) breaker.release(admission.probe);
      countNotCompared(form, 'internalError');
    } else {
      breaker.record(config, admission.probe, false);
      const reason = errorReason(error);
      counters.surchErrors[reason] = (counters.surchErrors[reason] ?? 0) + 1;
      log({code: 'SURCH_COPY_FAILED', form, reason});
      const es = await copy.es;
      counters.failed[es.items.every(item => item.error) ? 'both' : 'surch']++;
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
      countNotCompared(copy.form, 'waitedTooLong');
    } else void run(copy, config);
  }
};

/** Drops every queued copy and aborts those in flight. */
const stopCopies = () => {
  const dropped = queue;
  queue = [];
  for (const {form, resolveScroll} of dropped) {
    resolveScroll();
    countNotCompared(form, 'stopped');
  }
  for (const {controller} of running) controller.abort(new CopyDropped('stopped'));
};

/**
 * Changes the share of searches copied, without a restart. At 0, new copies stop at once and those in flight are aborted.
 * The value lasts until the process restarts, which brings back SURCH_COPY_PERCENT.
 */
export const setCopyPercent = (percent: number): void => {
  runtimePercent = percent;
  if (percent === 0) stopCopies();
  log({code: 'SURCH_COPY_PERCENT_CHANGED', percent});
};

const startCopy = (
  config: SplitConfig, percent: number, search: CopiedSearch, response: Promise<unknown>, esStartedAt: number,
  accessLog: SearchAccessLog | undefined, skip: NotComparedReason | undefined
): void => {
  const form = search.kind === 'msearch' ? 'msearch' : search.kind === 'scroll' ? 'scroll_next_page'
    : searchForm(search.body, accessLog?.queryShape.startsWith('fulltext'), Boolean(search.scroll));
  const link = search.kind === 'scroll' ? scrollLinks.get(search.scrollId) : undefined;
  // Each page moves the surch scroll forward: a page that is not copied ends the copy of its scroll.
  if (search.kind === 'scroll') scrollLinks.delete(search.scrollId);
  if (skip) return countNotCompared(form, skip);
  // The pages of a scroll follow its first page. Other searches are drawn at random.
  if (search.kind === 'scroll' && !link) return countNotCompared(form, 'scrollNotCopied');
  if (search.kind !== 'scroll' && Math.random() * 100 >= percent) {
    outsideShare++;
    return;
  }
  if (search.kind === 'msearch' && !batchBodies(search.searches)) return countNotCompared(form, 'unknownBatch');
  const queued = running.size >= config.copyMaxInFlight;
  if (queued && queue.length >= config.copyMaxQueued) return countNotCompared(form, 'tooManyCopies');

  let resolveScroll: (id?: string) => void;
  const ready = new Promise<string | undefined>(resolve => { resolveScroll = resolve; });
  const opensScroll = search.kind === 'scroll' || (search.kind === 'search' && Boolean(search.scroll));
  const nextLink: ScrollLink | undefined = opensScroll
    ? {body: search.kind === 'search' ? search.body : link.body, seen: link?.seen ?? 0, ready} : undefined;
  // Observed before the caller gets the response, because callers change it.
  const es = response.then((result: any): EsReply => {
    const arrivedAt = performance.now();
    const items = observeReply({search, link}, result);
    if (nextLink && result?._scroll_id) {
      nextLink.seen += items[0].observation?.hits.length ?? 0;
      rememberScroll(result._scroll_id, nextLink);
    }
    return {items, arrivedAt};
  }).catch((): EsReply => ({
    items: (search.kind === 'msearch' ? batchBodies(search.searches) : [undefined]).map(() => ({error: 'request_failed'})),
    arrivedAt: performance.now(),
  }));
  const copy: Copy = {
    search, form, link, queued, es, esStartedAt, createdAt: performance.now(), controller: new AbortController(),
    resolveScroll: id => {
      if (nextLink && id) nextLink.surchId = id;
      resolveScroll(id);
    },
  };
  if (accessLog) accessLog.copy = 'copied';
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
    if (running.size || queue.length) stopCopies();
    return sendToElasticsearch();
  }
  const startedAt = performance.now();
  const response = sendToElasticsearch();
  try {
    startCopy(config, percent, search, response, startedAt, accessLog, skip);
  } catch {
    countNotCompared(search.kind, 'internalError');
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
