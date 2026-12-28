#!/usr/bin/env node
// s3probe.mjs — sonde de débit en lecture S3 (run D, campaign v1).
//
// Mesure, depuis la VM, le débit de lecture d'un gros objet du bucket de la
// campagne (le corpus de 2,09 Go) par GET à plages concurrentes : pour chaque
// nombre de flux N de `--streams`, l'objet (ou ses `--max-bytes` premiers
// octets) est découpé en N plages contiguës, lues en parallèle, le corps est
// compté puis jeté (rien n'est gardé en mémoire ni écrit sur disque). Le
// rapport donne le débit de chaque flux et le débit agrégé, et, si les options
// `--ref-*` sont données, la référence de démarrage à froid (restauration du
// snapshot surch de 9,6 Go mesurée sur la VM C : 99,6 s).
//
//   node s3probe.mjs --endpoint <https url> --bucket <b> --key <k> [--region fr-par]
//       --streams 1,4,8,16 --out <json> [--max-bytes N] [--timeout-s 300]
//       [--ref-restore-s 99.6] [--ref-snapshot-bytes 9614875508]
//       [--ref-source "run C restore-timing.json"]
//
// Identifiants : AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY (AWS_SESSION_TOKEN
// facultatif), lus dans l'environnement, jamais affichés ni écrits. URL en
// style chemin (`<endpoint>/<bucket>/<clé>`), signature AWS V4 (service s3)
// calculée ici avec node:crypto, sans dépendance.
//
// Sortie : 0 si au moins une configuration a lu tous ses octets, 1 sinon,
// 2 sur argument ou identifiant manquant.
import { createHash, createHmac } from 'node:crypto';
import { writeFileSync, mkdirSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SCHEMA = 'campaign-v1/s3-probe';
// sha256 d'une charge vide : GET et HEAD n'envoient aucun corps.
export const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const sha256Hex = (donnee) => createHash('sha256').update(donnee).digest('hex');
const hmac = (cle, donnee) => createHmac('sha256', cle).update(donnee).digest();

/**
 * Encodage d'URI exigé par SigV4 pour S3 : tout octet hors des non réservés
 * (A-Z a-z 0-9 - _ . ~) est encodé en %XX majuscule ; `/` est gardé entre les
 * segments du chemin. `encodeURIComponent` laisse passer `!'()*` : corrigés.
 */
export function encodeS3Path(chemin) {
  return chemin
    .split('/')
    .map((segment) => encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`))
    .join('/');
}

/** `20130524T000000Z` depuis une Date. */
export function amzDateOf(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Signature AWS V4 d'une requête S3. Entrées explicites (hôte, URI canonique
 * déjà encodée, en-têtes à signer) pour reproduire les vecteurs de la
 * documentation AWS. Rend l'en-tête Authorization et les en-têtes à envoyer
 * (host, x-amz-date, x-amz-content-sha256, jeton de session éventuel, plus
 * ceux donnés, Range compris).
 */
export function signV4({
  method,
  host,
  uri,
  query = '',
  headers = {},
  payloadHash = EMPTY_SHA256,
  accessKey,
  secretKey,
  sessionToken = null,
  region,
  service = 's3',
  amzDate,
}) {
  const jour = amzDate.slice(0, 8);
  const entetes = { ...headers, host, 'x-amz-date': amzDate, 'x-amz-content-sha256': payloadHash };
  if (sessionToken) entetes['x-amz-security-token'] = sessionToken;
  const noms = Object.keys(entetes)
    .map((nom) => nom.toLowerCase())
    .sort();
  const valeurDe = (nom) => {
    const cle = Object.keys(entetes).find((k) => k.toLowerCase() === nom);
    return String(entetes[cle]).trim().replace(/\s+/g, ' ');
  };
  const canoniques = noms.map((nom) => `${nom}:${valeurDe(nom)}\n`).join('');
  const signes = noms.join(';');
  const requeteCanonique = [method, uri, query, canoniques, signes, payloadHash].join('\n');
  const portee = `${jour}/${region}/${service}/aws4_request`;
  const aSigner = ['AWS4-HMAC-SHA256', amzDate, portee, sha256Hex(requeteCanonique)].join('\n');
  const cleSignature = hmac(hmac(hmac(hmac(`AWS4${secretKey}`, jour), region), service), 'aws4_request');
  const signature = createHmac('sha256', cleSignature).update(aSigner).digest('hex');
  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKey}/${portee}, SignedHeaders=${signes}, Signature=${signature}`;
  const envoyes = {};
  for (const nom of Object.keys(entetes)) envoyes[nom.toLowerCase()] = entetes[nom];
  envoyes.authorization = authorization;
  return { authorization, signature, signedHeaders: signes, canonicalRequest: requeteCanonique, stringToSign: aSigner, headers: envoyes };
}

/**
 * Découpe [0, total) en n plages contiguës `[début, fin]` (fin incluse, comme
 * l'en-tête Range), de tailles égales à un octet près, sans recouvrement. Avec
 * n > total, une plage par octet ; total = 0 rend [].
 */
export function splitRanges(total, n) {
  const t = Math.max(0, Math.floor(Number(total) || 0));
  const k = Math.max(1, Math.min(Math.floor(Number(n) || 1), t));
  if (t === 0) return [];
  const base = Math.floor(t / k);
  const reste = t % k;
  const plages = [];
  let debut = 0;
  for (let i = 0; i < k; i += 1) {
    const taille = base + (i < reste ? 1 : 0);
    plages.push([debut, debut + taille - 1]);
    debut += taille;
  }
  return plages;
}

const arrondi = (x, chiffres = 2) => (Number.isFinite(x) ? Math.round(x * 10 ** chiffres) / 10 ** chiffres : null);
const mbS = (octets, ms) => (ms > 0 ? octets / 1e6 / (ms / 1000) : null);
const mibS = (octets, ms) => (ms > 0 ? octets / 1048576 / (ms / 1000) : null);

function mediane(valeurs) {
  if (valeurs.length === 0) return null;
  const triees = [...valeurs].sort((a, b) => a - b);
  const m = Math.floor(triees.length / 2);
  return triees.length % 2 ? triees[m] : (triees[m - 1] + triees[m]) / 2;
}

/**
 * Bilan d'une configuration (N flux) à partir du détail de ses flux :
 * `ok` si chaque flux a lu exactement sa plage, `partial` si une partie
 * seulement, `failed` si rien.
 */
export function summarizeRun(streams, flux, wallMs) {
  const octets = flux.reduce((s, f) => s + (f.bytes || 0), 0);
  const attendus = flux.reduce((s, f) => s + (f.range ? f.range[1] - f.range[0] + 1 : 0), 0);
  const complets = flux.filter((f) => f.status === 'ok');
  const debits = complets.map((f) => f.mb_s).filter((v) => typeof v === 'number');
  const statut = complets.length === flux.length && flux.length > 0 ? 'ok' : octets > 0 ? 'partial' : 'failed';
  return {
    streams,
    status: statut,
    bytes: octets,
    expected_bytes: attendus,
    wall_ms: wallMs,
    mb_s: arrondi(mbS(octets, wallMs)),
    mib_s: arrondi(mibS(octets, wallMs)),
    per_stream_mb_s: {
      min: debits.length ? arrondi(Math.min(...debits)) : null,
      median: arrondi(mediane(debits)),
      max: debits.length ? arrondi(Math.max(...debits)) : null,
    },
    errors: flux.filter((f) => f.status !== 'ok').length,
    streams_detail: flux,
  };
}

/** Rapport complet à partir des configurations mesurées. */
export function summarize({ endpointHost, bucket, key, region, objectBytes, readBytes, maxBytes, timeoutS, runs, reference, at }) {
  const completes = runs.filter((r) => r.status === 'ok');
  const meilleure = completes.reduce((best, r) => (best === null || (r.mb_s ?? 0) > (best.mb_s ?? 0) ? r : best), null);
  const rapport = {
    schema: SCHEMA,
    at: at || new Date().toISOString(),
    endpoint_host: endpointHost,
    bucket,
    key,
    region,
    object_bytes: objectBytes,
    read_bytes: readBytes,
    max_bytes: maxBytes ?? null,
    timeout_s: timeoutS,
    unit: 'MB = 10^6 bytes; mib_s in MiB/s',
    runs,
    best_aggregate_mb_s: meilleure ? meilleure.mb_s : null,
    best_streams: meilleure ? meilleure.streams : null,
    configurations_ok: completes.length,
    errors: runs.reduce((s, r) => s + (r.errors || 0), 0),
  };
  if (reference) {
    const { restoreWallS, snapshotBytes, source } = reference;
    rapport.cold_start_reference = {
      restore_wall_s: restoreWallS ?? null,
      snapshot_bytes: snapshotBytes ?? null,
      effective_mb_s: restoreWallS > 0 && snapshotBytes > 0 ? arrondi(snapshotBytes / restoreWallS / 1e6) : null,
      source: source || null,
    };
  }
  return rapport;
}

// ---- réseau -----------------------------------------------------------------

function requete(url, { method, headers, agent, timeoutMs, signal }) {
  const mod = url.protocol === 'https:' ? https : http;
  return new Promise((resolveP) => {
    const demarre = Date.now();
    let octets = 0;
    let fini = false;
    const finir = (resultat) => {
      if (fini) return;
      fini = true;
      resolveP({ ...resultat, bytes: octets, ms: Date.now() - demarre });
    };
    const req = mod.request(url, { method, headers, agent }, (res) => {
      res.on('data', (morceau) => {
        octets += morceau.length;
      });
      res.on('end', () => finir({ status: res.statusCode, headers: res.headers, error: null }));
      res.on('error', (e) => finir({ status: res.statusCode, headers: res.headers, error: classeErreur(e) }));
      res.on('aborted', () => finir({ status: res.statusCode, headers: res.headers, error: 'aborted' }));
    });
    const minuteur = setTimeout(() => {
      req.destroy(new Error('délai dépassé'));
      finir({ status: null, headers: {}, error: 'timeout' });
    }, timeoutMs);
    if (signal) {
      signal.addEventListener('abort', () => {
        req.destroy(new Error('délai de la configuration dépassé'));
        finir({ status: null, headers: {}, error: 'timeout' });
      });
    }
    req.on('error', (e) => finir({ status: null, headers: {}, error: classeErreur(e) }));
    req.on('close', () => clearTimeout(minuteur));
    req.end();
  });
}

function classeErreur(e) {
  if (!e) return 'erreur';
  if (/délai/.test(String(e.message))) return 'timeout';
  return e.code ? String(e.code) : 'network';
}

function signer(ctx, method, extra = {}) {
  return signV4({
    method,
    host: ctx.url.host,
    uri: ctx.url.pathname,
    headers: extra,
    accessKey: ctx.accessKey,
    secretKey: ctx.secretKey,
    sessionToken: ctx.sessionToken,
    region: ctx.region,
    amzDate: amzDateOf(new Date()),
  }).headers;
}

async function lireConfiguration(ctx, n, total) {
  const plages = splitRanges(total, n);
  const agent = new (ctx.url.protocol === 'https:' ? https : http).Agent({ keepAlive: false, maxSockets: plages.length });
  const controleur = new AbortController();
  const minuteur = setTimeout(() => controleur.abort(), ctx.timeoutMs);
  const demarre = Date.now();
  const flux = await Promise.all(
    plages.map(async ([a, b], i) => {
      const r = await requete(ctx.url, {
        method: 'GET',
        headers: signer(ctx, 'GET', { range: `bytes=${a}-${b}` }),
        agent,
        timeoutMs: ctx.timeoutMs,
        signal: controleur.signal,
      });
      const attendu = b - a + 1;
      let statut = 'ok';
      let erreur = r.error;
      if (!erreur && r.status !== 206 && !(r.status === 200 && a === 0 && attendu === total)) erreur = `http_${r.status}`;
      if (!erreur && r.bytes !== attendu) erreur = 'short_read';
      if (erreur) statut = erreur === 'timeout' ? 'timeout' : 'error';
      return {
        i,
        range: [a, b],
        bytes: r.bytes,
        ms: r.ms,
        mb_s: arrondi(mbS(r.bytes, r.ms)),
        status: statut,
        http_status: r.status,
        error: erreur || null,
      };
    }),
  );
  clearTimeout(minuteur);
  agent.destroy();
  return summarizeRun(n, flux, Date.now() - demarre);
}

// ---- CLI --------------------------------------------------------------------

function lireArgs(argv) {
  const opts = { streams: [1, 4, 8, 16], region: 'fr-par', timeoutS: 300, maxBytes: null };
  const valeur = (i) => {
    if (i + 1 >= argv.length) throw new Error(`valeur manquante pour ${argv[i]}`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    switch (a) {
      case '--endpoint': opts.endpoint = valeur(i); i += 1; break;
      case '--bucket': opts.bucket = valeur(i); i += 1; break;
      case '--key': opts.key = valeur(i); i += 1; break;
      case '--region': opts.region = valeur(i); i += 1; break;
      case '--out': opts.out = valeur(i); i += 1; break;
      case '--streams':
        opts.streams = valeur(i).split(',').map((s) => Number(s.trim()));
        i += 1;
        break;
      case '--max-bytes': opts.maxBytes = Number(valeur(i)); i += 1; break;
      case '--timeout-s': opts.timeoutS = Number(valeur(i)); i += 1; break;
      case '--ref-restore-s': opts.refRestoreS = Number(valeur(i)); i += 1; break;
      case '--ref-snapshot-bytes': opts.refSnapshotBytes = Number(valeur(i)); i += 1; break;
      case '--ref-source': opts.refSource = valeur(i); i += 1; break;
      default:
        throw new Error(`option inconnue : ${a}`);
    }
  }
  for (const requis of ['endpoint', 'bucket', 'key', 'out']) {
    if (!opts[requis]) throw new Error(`--${requis} requis`);
  }
  if (!/^https?:\/\//.test(opts.endpoint)) throw new Error('--endpoint doit être une URL http(s)');
  if (!opts.streams.length || opts.streams.some((n) => !Number.isInteger(n) || n < 1 || n > 256)) {
    throw new Error('--streams : entiers de 1 à 256 séparés par des virgules');
  }
  if (opts.maxBytes !== null && !(Number.isFinite(opts.maxBytes) && opts.maxBytes > 0)) throw new Error('--max-bytes : entier positif');
  if (!(Number.isFinite(opts.timeoutS) && opts.timeoutS > 0)) throw new Error('--timeout-s : nombre positif');
  for (const cle of ['refRestoreS', 'refSnapshotBytes']) {
    if (opts[cle] !== undefined && !(Number.isFinite(opts[cle]) && opts[cle] > 0)) throw new Error('--ref-* : nombre positif');
  }
  return opts;
}

const journal = (ligne) => process.stderr.write(`[s3probe ${new Date().toISOString().slice(11, 19)}] ${ligne}\n`);

/** Point d'entrée testable : rend `{ code, rapport }`, écrit `--out`. */
export async function executer(argv, env = process.env) {
  let opts;
  try {
    opts = lireArgs(argv);
  } catch (e) {
    journal(`usage : ${e.message}`);
    return { code: 2, rapport: null };
  }
  const manquants = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'].filter((nom) => !env[nom]);
  if (manquants.length) {
    journal(`identifiants absents de l'environnement : ${manquants.join(', ')}`);
    return { code: 2, rapport: null };
  }
  const base = opts.endpoint.replace(/\/+$/, '');
  const url = new URL(`${base}/${encodeS3Path(opts.bucket)}/${encodeS3Path(opts.key)}`);
  const ctx = {
    url,
    region: opts.region,
    accessKey: env.AWS_ACCESS_KEY_ID,
    secretKey: env.AWS_SECRET_ACCESS_KEY,
    sessionToken: env.AWS_SESSION_TOKEN || null,
    timeoutMs: Math.round(opts.timeoutS * 1000),
  };
  const reference =
    opts.refRestoreS !== undefined || opts.refSnapshotBytes !== undefined
      ? { restoreWallS: opts.refRestoreS ?? null, snapshotBytes: opts.refSnapshotBytes ?? null, source: opts.refSource || null }
      : null;
  const ecrire = (rapport) => {
    mkdirSync(dirname(resolve(opts.out)), { recursive: true });
    writeFileSync(opts.out, `${JSON.stringify(rapport, null, 2)}\n`);
  };

  const tete = await requete(url, { method: 'HEAD', headers: signer(ctx, 'HEAD'), timeoutMs: Math.min(ctx.timeoutMs, 60000) });
  const taille = Number(tete.headers?.['content-length']);
  if (tete.error || tete.status !== 200 || !Number.isFinite(taille)) {
    const erreur = tete.error || `http_${tete.status}`;
    journal(`HEAD de l'objet en échec (${erreur}) : aucune mesure`);
    const rapport = summarize({
      endpointHost: url.host, bucket: opts.bucket, key: opts.key, region: opts.region,
      objectBytes: null, readBytes: 0, maxBytes: opts.maxBytes, timeoutS: opts.timeoutS, runs: [], reference,
    });
    rapport.head_error = erreur;
    rapport.errors += 1;
    ecrire(rapport);
    return { code: 1, rapport };
  }
  const lus = opts.maxBytes !== null ? Math.min(taille, opts.maxBytes) : taille;
  journal(`objet : ${taille} octets, lecture de ${lus} octets, flux [${opts.streams.join(' ')}], délai ${opts.timeoutS}s par configuration`);
  const runs = [];
  for (const n of opts.streams) {
    const run = await lireConfiguration(ctx, n, lus);
    runs.push(run);
    journal(`${n} flux : ${run.status}, ${run.bytes} octets en ${run.wall_ms} ms, ${run.mb_s ?? '?'} Mo/s agrégés, par flux médian ${run.per_stream_mb_s.median ?? '?'} Mo/s${run.errors ? `, ${run.errors} flux en erreur` : ''}`);
  }
  const rapport = summarize({
    endpointHost: url.host, bucket: opts.bucket, key: opts.key, region: opts.region,
    objectBytes: taille, readBytes: lus, maxBytes: opts.maxBytes, timeoutS: opts.timeoutS, runs, reference,
  });
  ecrire(rapport);
  journal(`meilleur débit agrégé : ${rapport.best_aggregate_mb_s ?? 'aucun'} Mo/s (${rapport.best_streams ?? '-'} flux), ${rapport.configurations_ok}/${runs.length} configuration(s) complète(s)`);
  return { code: rapport.configurations_ok > 0 ? 0 : 1, rapport };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  executer(process.argv.slice(2)).then(
    ({ code }) => process.exit(code),
    (e) => {
      journal(`erreur inattendue : ${e?.message || e}`);
      process.exit(1);
    },
  );
}
