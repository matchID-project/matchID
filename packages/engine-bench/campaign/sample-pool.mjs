// Shared with the offline check of the frozen sample. The engine supplies
// the first 2,000 hits in keyword UID order before the eligibility filter.
import { check } from './reframe.mjs';

export function selectPool(hits, root) {
  const rows = hits
    .map((h) => h._source)
    .filter(
      (x) =>
        [
          x.NOM,
          x.PRENOM,
          x.COMMUNE_NAISSANCE,
          x.DEPARTEMENT_NAISSANCE,
          x.SEXE,
          x.UID,
        ].every((v) => typeof v === 'string' && v.trim()) &&
        [x.DATE_NAISSANCE, x.DATE_DECES].every(
          (v) =>
            /^\d{4}(0[1-9]|1[012])(0[1-9]|[12]\d|3[01])$/.test(v) &&
            !isNaN(Date.parse(v.replace(/^(....)(..)(..)$/, '$1-$2-$3'))) &&
            new Date(v.replace(/^(....)(..)(..)$/, '$1-$2-$3'))
              .toISOString()
              .slice(0, 10)
              .replaceAll('-', '') === v,
        ),
    )
    .slice(0, 1104)
    .map((x, i) => ({
      root,
      stratum: i % 6,
      firstName: x.PRENOM,
      lastName: x.NOM,
      birthDate: x.DATE_NAISSANCE,
      deathDate: x.DATE_DECES,
      uid: x.UID,
      birthDepartment: x.DEPARTEMENT_NAISSANCE,
      birthCity: x.COMMUNE_NAISSANCE,
      sex: x.SEXE,
    }));
  check(rows.length === 1104);
  return rows;
}
