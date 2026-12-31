import { createHash } from 'node:crypto';
import { classifySearchBody } from './searchAccessLog';

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const aggregationTypes = ['cardinality', 'composite', 'date_histogram', 'terms'];

const aggregationForm = (aggs: Record<string, unknown>): string => {
  const types = Object.values(aggs).flatMap(definition => isObject(definition) ? Object.keys(definition) : ['other'])
    .map(type => aggregationTypes.includes(type) ? type : 'other');
  return `agg.${[...new Set(types)].sort().join('+')}`;
};

const sortSuffix = (sort: unknown): string => {
  const items: unknown[] = Array.isArray(sort) ? sort : sort === undefined ? [] : [sort];
  const names = items.flatMap(item => typeof item === 'string' ? [item] : isObject(item) ? Object.keys(item) : []);
  if (names.some(name => name.startsWith('DATE_'))) return '.sorted_date';
  return names.some(name => name !== '_score') ? '.sorted' : '';
};

/** Name of the form of a search. It is built from constants only, never from what the user typed. */
export const searchForm = (body: any, fullText = false, opensScroll = false): string => {
  if (isObject(body?.aggs)) return aggregationForm(body.aggs);
  const {queryShape} = classifySearchBody(body, fullText);
  return `${queryShape}${sortSuffix(body?.sort)}${opensScroll ? '.scroll' : ''}`;
};

// Only these words can appear in an example. Any other key or text is replaced.
const knownKeys = new Set(`query bool must should filter must_not function_score match match_all prefix range term terms fuzzy
  exists geo_distance multi_match minimum_should_match boost fuzziness operator max_expansions prefix_length distance
  gte lte gt lt lat lon value fields field order min_score track_total_hits sort size from aggs composite sources
  date_histogram calendar_interval format cardinality after scroll _score
  firstName lastName sex birthDate birthCity birthLocationCode birthPostalCode birthDepartment birthCountry
  deathDate deathAge deathCity deathLocationCode deathPostalCode deathDepartment deathCountry bucketResults
  UID SOURCE SOURCE_LINE PRENOMS_NOM PRENOM_NOM NOM PRENOM PRENOMS SEXE AGE_DECES
  DATE_NAISSANCE DATE_NAISSANCE_NORM DATE_DECES DATE_DECES_NORM
  COMMUNE_NAISSANCE COMMUNE_DECES CODE_INSEE_NAISSANCE CODE_INSEE_DECES
  CODE_INSEE_NAISSANCE_HISTORIQUE CODE_INSEE_DECES_HISTORIQUE CODE_POSTAL_NAISSANCE CODE_POSTAL_DECES
  DEPARTEMENT_NAISSANCE DEPARTEMENT_DECES PAYS_NAISSANCE PAYS_DECES GEOPOINT_NAISSANCE GEOPOINT_DECES`.split(/\s+/));
const isKnownKey = (key: string): boolean => knownKeys.has(key.replace(/\.raw$/, '').replace(/_count$/, ''));
// Texts are kept only where the search builder writes them: elsewhere, the same word can come from the user.
const keptTexts: Record<string, RegExp> = {
  fuzziness: /^auto$/i, operator: /^(?:and|or)$/i, calendar_interval: /^month$/, format: /^yyyyMMdd$/, order: /^(?:asc|desc)$/,
};
const settingKeys = ['minimum_should_match', 'boost', 'fuzziness', 'max_expansions', 'prefix_length', 'min_score',
  'track_total_hits', 'size', 'from'];

const syntheticText = (path: string): string => {
  if (/DATE_|Date/.test(path)) return '19010203';
  if (/SEXE|sex/.test(path)) return 'F';
  if (/AGE_|Age/.test(path)) return '50';
  if (/CODE_|DEPARTEMENT|Code|Department/.test(path)) return '01';
  if (/COMMUNE|PAYS|City|Country/.test(path)) return 'exampleville';
  if (/distance$/.test(path)) return '10km';
  return 'ari exemple';
};

const synthesize = (node: unknown, path: string, key = ''): unknown => {
  if (Array.isArray(node)) return node.map(item => synthesize(item, path, key));
  if (isObject(node)) {
    return Object.fromEntries(Object.entries(node).filter(([, value]) => value !== undefined).map(([name, value]) => {
      const safeName = isKnownKey(name) ? name : 'unknown_key';
      return [safeName, synthesize(value, `${path}/${safeName}`, name)];
    }));
  }
  if (typeof node === 'string') {
    if (keptTexts[key]?.test(node)) return node;
    if ((key === 'field' || key === 'fields') && isKnownKey(node)) return node;
    if (path.startsWith('/sort/')) return node === 'desc' ? 'desc' : 'asc';
    return syntheticText(path);
  }
  return typeof node === 'number' && !settingKeys.includes(key) ? 45 : node;
};

/** The search with every value the user typed replaced by a synthetic one, to replay on a synthetic index. */
export const syntheticExample = (body: any): unknown => synthesize({...body, _source: undefined}, '');

// Identity of a request as sent, hashed so no typed text is kept: keys sorted, and the totals
// observation flag dropped (the batch replay asks for totals the live batch body does not;
// the identity of the search itself is unchanged). Distinct typed texts give distinct
// fingerprints even where their synthetic examples collapse to the same constant.
const canonicalRequest = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalRequest);
  if (isObject(value)) {
    return Object.fromEntries(Object.keys(value)
      .filter(key => key !== 'track_total_hits' && value[key] !== undefined).sort()
      .map(key => [key, canonicalRequest(value[key])]));
  }
  return value;
};

export const requestFingerprint = (body: unknown): string =>
  createHash('sha256').update(JSON.stringify(canonicalRequest(body)) ?? '').digest('hex');
