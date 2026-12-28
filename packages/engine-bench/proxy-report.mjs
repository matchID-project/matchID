#!/usr/bin/env node
// Compare les instantanés des deux proxys enregistreurs (proxy.mjs) et rend les
// barrières d'erreur de l'étude §2.3 exécutables (revue point 5).
//
// Usage :
//   node proxy-report.mjs --es <stats-es.json> --surch <stats-surch.json> \
//     [--out rapport.json] [--min-exchanges N] [--quiet]
//
// Sortie : 0 si toutes les barrières tiennent, 1 sinon, 2 en cas d'erreur
// d'usage ou de lecture. Barrières :
//
//   1. `fiveXX == 0` de chaque côté      aucune erreur moteur rendue au client
//   2. `retries == 0` de chaque côté     aucune requête identique rejouée dos à dos
//   3. `upstreamErrors == 0` de chaque côté   aucune coupure vers le moteur
//   4. DSL : même ensemble de (méthode, chemin, empreinte de corps) et mêmes
//      effectifs, une fois ramenés au nombre de passages de chaque pile
//   5. échanges > 0                      un relevé vide ne vaut pas preuve
//
// Deux familles de corps ne sont pas comparables telles quelles et sont donc
// traitées à part, jamais ignorées :
//   - `/_search/scroll` porte un identifiant de curseur propre à chaque pile :
//     l'ensemble est comparé sans le corps, l'effectif et le statut le sont ;
//   - le nombre d'échanges diffère quand une pile rejoue le catalogue deux fois
//     (stabilité) et l'autre une fois : les effectifs sont ramenés au nombre de
//     passages (`--passes-es`, `--passes-surch`), et un écart de ratio échoue.
//
// Aucune valeur n'est masquée : un écart est nommé avec son chemin, son
// empreinte et ses effectifs.

import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const round = (value) => (value === null || value === undefined ? null : Math.round(value * 1000) / 1000);

export function compareProxyStats(reference, candidat, options = {}) {
  const minExchanges = options.minExchanges ?? 1;
  const passesEs = options.passesEs ?? 1;
  const passesSurch = options.passesSurch ?? 1;
  const ecarts = [];

  const fail = (categorie, message, extra = {}) => ecarts.push({ categorie, message, ...extra });

  for (const [role, stats] of [
    ['es', reference],
    ['surch', candidat],
  ]) {
    const totals = (stats && stats.totals) || {};
    if (totals.exchanges === undefined) {
      fail('releve.absent', `instantané ${role} illisible (pas de totals.exchanges)`);
      continue;
    }
    if (!(totals.exchanges >= minExchanges)) {
      fail('releve.vide', `${role} : ${totals.exchanges} échange(s) < ${minExchanges} exigés`, { role });
    }
    if ((totals.fiveXX || 0) > 0) {
      fail('erreur.moteur', `${role} : ${totals.fiveXX} réponse(s) 5xx ou coupure(s) rendue(s) au backend`, {
        role,
        fiveXX: totals.fiveXX,
      });
    }
    if ((totals.upstreamErrors || 0) > 0) {
      fail('erreur.transport', `${role} : ${totals.upstreamErrors} coupure(s) de connexion vers le moteur`, {
        role,
        upstreamErrors: totals.upstreamErrors,
      });
    }
    if ((totals.retries || 0) > 0) {
      fail(
        'client.retry',
        `${role} : ${totals.retries} requête(s) identique(s) rejouée(s) dos à dos — le client a réessayé`,
        { role, retries: totals.retries },
      );
    }
  }

  const dslKey = (entry) => `${entry.method} ${entry.path} ${entry.bodySha}`;
  const estCurseur = (entry) => entry.path.split('?')[0].endsWith('/_search/scroll');
  const multiset = (stats) => ((stats && stats.dsl && stats.dsl.multiset) || []);
  const curseurs = (stats) => multiset(stats).filter(estCurseur).reduce((total, entry) => total + entry.n, 0);
  const refDsl = new Map(
    multiset(reference)
      .filter((entry) => !estCurseur(entry))
      .map((entry) => [dslKey(entry), entry.n]),
  );
  const candDsl = new Map(
    multiset(candidat)
      .filter((entry) => !estCurseur(entry))
      .map((entry) => [dslKey(entry), entry.n]),
  );

  const notSeen = [...refDsl.keys()].filter((key) => !candDsl.has(key)).sort();
  const notSent = [...candDsl.keys()].filter((key) => !refDsl.has(key)).sort();
  // Un passage ES du catalogue doit produire ce qu'un passage surch produit :
  // `n_es * passesSurch` doit égaler `n_surch * passesEs`.
  const counts = [...refDsl.keys()]
    .filter((key) => candDsl.has(key) && candDsl.get(key) * passesEs !== refDsl.get(key) * passesSurch)
    .sort();

  for (const key of notSeen.slice(0, 20)) {
    fail('dsl.manquant', `requête envoyée par ES et absente de surch : ${key}`);
  }
  for (const key of notSent.slice(0, 20)) {
    fail('dsl.en_trop', `requête envoyée par surch et absente d'ES : ${key}`);
  }
  for (const key of counts.slice(0, 20)) {
    fail(
      'dsl.effectif',
      `requête envoyée ${refDsl.get(key)} fois par ES (${passesEs} passage(s)) et ${candDsl.get(key)} fois par surch (${passesSurch} passage(s)) : ${key}`,
    );
  }
  if (refDsl.size !== candDsl.size) {
    fail('dsl.taille', `ES décrit ${refDsl.size} requêtes distinctes hors curseurs, surch ${candDsl.size}`);
  }

  // Curseurs de scroll : identifiants propres à chaque pile, donc comparés en
  // nombre (ramené aux passages) et jamais en corps.
  const curseursEs = curseurs(reference);
  const curseursSurch = curseurs(candidat);
  if (curseursEs === 0 && curseursSurch > 0) {
    fail('scroll.absent', `surch a envoyé ${curseursSurch} curseur(s) de scroll, ES aucun`);
  } else if (curseursSurch === 0 && curseursEs > 0) {
    fail('scroll.absent', `ES a envoyé ${curseursEs} curseur(s) de scroll, surch aucun`);
  } else if (curseursEs * passesSurch !== curseursSurch * passesEs) {
    fail(
      'scroll.effectif',
      `${curseursEs} curseur(s) de scroll côté ES (${passesEs} passage(s)) pour ${curseursSurch} côté surch (${passesSurch} passage(s))`,
    );
  }

  const latence = [];
  const refPaths = new Map(((reference && reference.byPath) || []).map((entry) => [`${entry.method} ${entry.path}`, entry]));
  const candPaths = new Map(((candidat && candidat.byPath) || []).map((entry) => [`${entry.method} ${entry.path}`, entry]));
  for (const key of [...new Set([...refPaths.keys(), ...candPaths.keys()])].sort()) {
    const a = refPaths.get(key);
    const b = candPaths.get(key);
    latence.push({
      requete: key,
      es: a ? { n: a.n, p50: a.p50, p95: a.p95, p99: a.p99, statuts: a.statuts } : null,
      surch: b ? { n: b.n, p50: b.p50, p95: b.p95, p99: b.p99, statuts: b.statuts } : null,
      ratioP95:
        a && b && a.p95 && b.p95 ? round(Number((b.p95 / a.p95).toFixed(3))) : null,
    });
  }

  return {
    ok: ecarts.length === 0,
    schema: 'bench.engine-proxy-report.v1',
    generatedAt: new Date().toISOString(),
    minExchanges,
    passages: { es: passesEs, surch: passesSurch },
    moteurs: {
      es: {
        stack: reference && reference.stack,
        upstream: reference && reference.upstream,
        totals: (reference && reference.totals) || null,
      },
      surch: {
        stack: candidat && candidat.stack,
        upstream: candidat && candidat.upstream,
        totals: (candidat && candidat.totals) || null,
      },
    },
    dsl: {
      requetesDistinctes: { es: refDsl.size, surch: candDsl.size },
      manquantes: notSeen.length,
      enTrop: notSent.length,
      effectifsDifferents: counts.length,
      curseursScroll: { es: curseursEs, surch: curseursSurch },
    },
    latence,
    ecarts,
  };
}

export function formatProxyReport(report) {
  const lines = [];
  const t = (role) => report.moteurs[role] && report.moteurs[role].totals;
  lines.push(
    `Proxy moteur : ES ${t('es') ? t('es').exchanges : '?'} échanges (5xx ${t('es') ? t('es').fiveXX : '?'}, retries ${t('es') ? t('es').retries : '?'}) · ` +
      `surch ${t('surch') ? t('surch').exchanges : '?'} échanges (5xx ${t('surch') ? t('surch').fiveXX : '?'}, retries ${t('surch') ? t('surch').retries : '?'})`,
  );
  lines.push(
    `DSL : ${report.dsl.requetesDistinctes.es} requêtes distinctes ES · ${report.dsl.requetesDistinctes.surch} surch · ${report.dsl.manquantes} manquante(s) · ${report.dsl.enTrop} en trop · ${report.dsl.effectifsDifferents} effectif(s) différent(s) · ` +
      `${report.dsl.curseursScroll.es} curseur(s) de scroll ES · ${report.dsl.curseursScroll.surch} surch (passages ${report.passages.es}/${report.passages.surch})`,
  );
  for (const entry of report.latence.slice(0, 12)) {
    const p95 = (side) => (side && side.p95 !== null ? `${side.p95}ms` : '—');
    lines.push(`  ${entry.requete} : ES ${p95(entry.es)} · surch ${p95(entry.surch)} · ratio ${entry.ratioP95 ?? '—'}`);
  }
  for (const ecart of report.ecarts) {
    lines.push(`ECHEC ${ecart.categorie} : ${ecart.message}`);
  }
  if (report.ok) lines.push('Barrières proxy : ok (5xx=0, retries=0, DSL identique)');
  return lines.join('\n');
}

function parseArgs(argv) {
  const args = { quiet: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--es') args.es = argv[++i];
    else if (token === '--surch') args.surch = argv[++i];
    else if (token === '--out') args.out = argv[++i];
    else if (token === '--min-exchanges') args.minExchanges = Number(argv[++i]);
    else if (token === '--passes-es') args.passesEs = Number(argv[++i]);
    else if (token === '--passes-surch') args.passesSurch = Number(argv[++i]);
    else if (token === '--quiet') args.quiet = true;
    else throw new Error(`argument inconnu : ${token}`);
  }
  if (!args.es || !args.surch) throw new Error('--es et --surch sont requis');
  return args;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`proxy-report.mjs : ${error.message}`);
    console.error('usage : node proxy-report.mjs --es <stats-es.json> --surch <stats-surch.json> [--out rapport.json] [--min-exchanges N] [--passes-es N] [--passes-surch N] [--quiet]');
    process.exit(2);
  }
  let reference;
  let candidat;
  try {
    reference = JSON.parse(readFileSync(args.es, 'utf8'));
    candidat = JSON.parse(readFileSync(args.surch, 'utf8'));
  } catch (error) {
    console.error(`proxy-report.mjs : relevé illisible : ${error.message}`);
    process.exit(2);
  }
  const report = compareProxyStats(reference, candidat, {
    minExchanges: args.minExchanges,
    passesEs: args.passesEs,
    passesSurch: args.passesSurch,
  });
  if (args.out) writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
  if (!args.quiet) console.log(formatProxyReport(report));
  process.exit(report.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
