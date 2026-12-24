import { P, check } from './reframe.mjs';
import { CHAMPS_RECHERCHE } from '../formes.mjs';
export const block = {
  scope: ['name', 'birthDate'],
  minimum_match: 1,
  should: true,
};
export const fields = {
  birthDepartment: 'DEPARTEMENT_NAISSANCE',
  sex: 'SEXE',
  deathAge: 'AGE_DECES',
  lastName: 'NOM.raw',
  firstName: 'PRENOM.raw',
  birthCity: 'COMMUNE_NAISSANCE.raw',
};
export const displayDate = (date) =>
  date.replace(/^(\d{4})(\d{2})(\d{2})$/, '$3/$2/$1');
export function api(form, i = 0, person = {}) {
  check(P.forms.includes(form));
  const {
    lastName = i % 2 ? 'Rare' + i : 'Common',
    firstName = 'First0',
    birthDate = '19800101',
    deathDate = '20200101',
    birthCity = 'Town',
    birthDepartment = '75',
    sex = 'M',
  } = person;
  check(typeof birthCity === 'string');
  const name = { lastName, fuzzy: !!(i % 2) },
    agg = Object.keys(fields)[i % 6];
  return [
    { birthDate: displayDate(birthDate) },
    { birthDate: birthDate.slice(0, 4) },
    { birthDate: birthDate.slice(0, 3) + '0-' + birthDate.slice(0, 3) + '9' },
    { deathDate: displayDate(deathDate) },
    { deathDate: deathDate.slice(0, 4) },
    { aggs: [i % 2 ? 'deathDate' : 'birthDate'] },
    { ...name, sort: [{ birthDate: i % 2 ? 'desc' : 'asc' }] },
    name,
    { firstName, fuzzy: name.fuzzy },
    { ...name, firstName },
    { q: [firstName, lastName, displayDate(birthDate)].join(' ') },
    { ...name, birthDate: displayDate(birthDate) },
    { ...name, birthCity },
    { ...name, birthDepartment },
    { ...name, sex },
    {
      aggs: [agg],
      aggsSize: ['firstName', 'lastName'].includes(agg) ? 15 : 250,
    },
    { aggs: ['lastName', 'firstName'], birthDepartment },
    { lastName, page: 2 + (i % 4), size: 10 },
  ][+form.slice(1) - 1];
}
export function request(
  form,
  i,
  person,
  backend,
  mode = 'interactive',
  afterKey,
) {
  const input = api(form, i, person);
  check(
    Object.keys(input).every(
      (k) => CHAMPS_RECHERCHE.includes(k) || ['aggs', 'aggsSize'].includes(k),
    ),
  );
  const body = backend({
    ...input,
    ...(mode === 'blocked' ? { block } : {}),
    afterKey,
  });
  check(body.track_total_hits === (mode !== 'blocked'));
  if (mode === 'direct') delete body.track_total_hits;
  return body;
}
export function aggregation(input, after) {
  const [key, second] = input.aggs;
  if (!second) {
    if (['birthDate', 'deathDate'].includes(key))
      return {
        [key]: {
          date_histogram: {
            field:
              key === 'birthDate' ? 'DATE_NAISSANCE_NORM' : 'DATE_DECES_NORM',
            calendar_interval: 'month',
            format: 'yyyyMMdd',
          },
        },
      };
    check(Object.hasOwn(fields, key));
    return {
      [key]: { terms: { field: fields[key], size: input.aggsSize ?? 250 } },
    };
  }
  check(
    key === 'lastName' && second === 'firstName' && input.aggs.length === 2,
  );
  const composite = {
    size: 1000,
    sources: input.aggs.map((k) => ({ [k]: { terms: { field: fields[k] } } })),
  };
  const result = { bucketResults: { composite } };
  if (after !== undefined) composite.after = after;
  else
    for (const k of input.aggs)
      result[k + '_count'] = { cardinality: { field: fields[k] } };
  return result;
}
export function mapped(mapping, field, type) {
  const [name, child] = field.split('.');
  const f = mapping[name];
  check((child ? f?.fields?.[child] : f)?.type === type);
}
export function eligible(field, spec, sort = {}) {
  return (
    !field.includes('.') &&
    ['date', 'keyword'].includes(spec.type) &&
    spec.certified === true &&
    !spec.normalizer &&
    spec.ignore_above === undefined &&
    !sort.mode &&
    (!sort.missing || sort.missing === '_last')
  );
}
export const controls = ['SEXE', 'DATE_NAISSANCE_NORM'].flatMap((field) =>
  ['asc', 'desc'].map((direction) => ({ field, direction })),
);
export function pages(ledger, n, format) {
  check(Number.isInteger(n) && n >= 0 && n <= 2000);
  const singleton = format === 'json' && n === 1;
  check(ledger.length === (singleton ? 1 : Math.ceil(n / 1000) + 1));
  let previous;
  for (const [i, p] of ledger.entries()) {
    check(
      p.size === Math.max(0, Math.min(1000, n - i * 1000)) &&
        p.siblings === (i === 0) &&
        JSON.stringify(p.after) === JSON.stringify(previous),
    );
    if (p.size) {
      const key = p.after_key;
      check(
        key &&
          Object.keys(key).length === 2 &&
          ['lastName', 'firstName'].every((k) => typeof key[k] === 'string') &&
          (!previous ||
            key.lastName > previous.lastName ||
            (key.lastName === previous.lastName &&
              key.firstName > previous.firstName)),
      );
      previous = key;
    } else check(!Object.hasOwn(p, 'after_key'));
  }
  return { calls: ledger.length, proof: singleton };
}
export function* fixture(size) {
  check(['oracle', 'pressure'].includes(size));
  for (let i = 0; i < (size === 'oracle' ? 3200 : 2000000); i++) {
    const birth =
      i % 37
        ? i % 3
          ? '19800101'
          : String(1900 + (i % 100)) + '0201'
        : undefined;
    yield {
      UID: String(i),
      NOM: i % 2 ? 'Rare' + i : 'Common',
      PRENOM: 'First' + (i % 17),
      PRENOMS: 'First' + (i % 17),
      DATE_NAISSANCE: birth,
      DATE_NAISSANCE_NORM: birth,
      DATE_DECES: '20200101',
      DATE_DECES_NORM: '20200101',
      COMMUNE_NAISSANCE: 'Town',
      DEPARTEMENT_NAISSANCE: i < 3000 ? '75' : '69',
      SEXE: i % 2 ? 'F' : 'M',
      AGE_DECES: 40,
    };
  }
}
