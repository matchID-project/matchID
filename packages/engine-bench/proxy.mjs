#!/usr/bin/env node
// Proxy enregistreur Node, posé devant le moteur de chaque pile, sur
// `elasticsearch:9200` dans son réseau (étude §2.3, revue point 5).
//
// Pourquoi : deces-backend appelle son moteur par `http://elasticsearch:9200`
// en dur (`src/elasticsearch.ts`) avec `maxRetries: 3`. Les 502/503/504 et les
// coupures de connexion sont donc invisibles dans la sortie HTTP : une erreur
// moteur rejouée trois fois peut produire un 200 identique sur les deux piles.
// Ce proxy relève, pour chaque échange, le statut, la durée, la taille et
// l'empreinte du corps de requête. Les barrières qui en découlent :
//
//   - `fiveXX == 0`          aucune erreur moteur vue par le client ;
//   - `retries == 0`         aucune requête identique rejouée dos à dos (le
//                            client ne réessaie que sur 5xx ou coupure) ;
//   - `upstreamErrors == 0`  aucune coupure de connexion vers le moteur ;
//   - `dsl.*`                les deux backends ont envoyé le même DSL (mêmes
//                            méthodes, mêmes chemins, mêmes empreintes de corps) ;
//   - `prefixes`             (run-c) longueurs des clauses `prefix` envoyées au
//                            moteur, par champ : aucun préfixe de date hors des
//                            bornes `index_prefixes` (4 à 6) ne doit passer.
//
// Il tourne dans l'image backend (aucune image de plus) :
//   entrypoint: ["node", "/proxy/proxy.mjs"]
// Variables : PROXY_PORT (9200), PROXY_UPSTREAM (http://es-upstream:9200),
// PROXY_STACK (es|surch), PROXY_PREFIX (/__bench_proxy).
//
// Endpoints de pilotage, hors espace de noms moteur :
//   GET    <prefixe>/stats   instantané JSON des enregistrements
//   GET    <prefixe>/health  200 {"ok":true}
//   DELETE <prefixe>/stats   remise à zéro
//
// Étapes : c'est un relais octet pour octet (aucune décompression, aucun
// réassemblage JSON) : les en-têtes sont recopiés tels quels, seuls les
// en-têtes de saut sont retirés dans les deux sens.

import { createHash } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import { pathToFileURL } from 'node:url';

const PORT = Number(process.env.PROXY_PORT || 9200);
const UPSTREAM = process.env.PROXY_UPSTREAM || 'http://elasticsearch:9200';
const STACK = process.env.PROXY_STACK || 'unknown';
const PREFIX = process.env.PROXY_PREFIX || '/__bench_proxy';
const MAX_RECORDS = Number(process.env.PROXY_MAX_RECORDS || 20000);

// En-têtes de saut (RFC 7230 §6.1) : jamais retransmis.
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

function cleanHeaders(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (HOP_BY_HOP.has(name.toLowerCase())) continue;
    out[name] = value;
  }
  return out;
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = (sorted.length - 1) * p;
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  if (low === high) return sorted[low];
  return sorted[low] + (sorted[high] - sorted[low]) * (rank - low);
}

const round = (value) => (value === null || value === undefined ? null : Math.round(value * 1000) / 1000);

// run-c (image surch M3 508ff2a) : un préfixe de date hors des bornes
// `index_prefixes` (4 à 6 caractères sur DATE_NAISSANCE / DATE_DECES) retombe
// sur le balayage `_source` et tue surch à 28,9 M sous 4608 MiB. Le proxy compte
// les longueurs des clauses `prefix` que le backend envoie VRAIMENT au moteur
// (`prefixes` du relevé), sans rien changer au relais.
const PREFIX_SCAN_MAX = Number(process.env.PROXY_PREFIX_SCAN_MAX || 8 * 1024 * 1024);

/**
 * Clauses `prefix` d'un corps `_search` / `_msearch` (JSON ou NDJSON) :
 * `[{ field, length }]`. Corps illisible, trop gros ou autre chemin : `[]`.
 */
export function prefixClauses(body, path = '') {
  if (!/_m?search\b/.test(String(path)) || !body || body.length === 0 || body.length > PREFIX_SCAN_MAX) return [];
  const texte = Buffer.isBuffer(body) ? body.toString('utf8') : String(body);
  const documents = [];
  try {
    documents.push(JSON.parse(texte));
  } catch {
    for (const ligne of texte.split('\n')) {
      if (!ligne.trim()) continue;
      try {
        documents.push(JSON.parse(ligne));
      } catch {
        /* ligne NDJSON illisible : ignorée */
      }
    }
  }
  const out = [];
  const marcher = (noeud, profondeur) => {
    if (profondeur > 64 || noeud === null || typeof noeud !== 'object') return;
    if (Array.isArray(noeud)) {
      for (const element of noeud) marcher(element, profondeur + 1);
      return;
    }
    for (const [cle, valeur] of Object.entries(noeud)) {
      if (cle === 'prefix' && valeur && typeof valeur === 'object' && !Array.isArray(valeur)) {
        for (const [champ, spec] of Object.entries(valeur)) {
          const brut = spec && typeof spec === 'object' ? (spec.value ?? spec.prefix) : spec;
          if (typeof brut === 'string' || typeof brut === 'number') out.push({ field: champ, length: String(brut).length });
        }
      } else {
        marcher(valeur, profondeur + 1);
      }
    }
  };
  for (const document of documents) marcher(document, 0);
  return out;
}

/** Fabrique un enregistreur : une instance par pile, testable en isolation. */
export function createRecorder({ stack = STACK, upstream = UPSTREAM } = {}) {
  const records = [];
  const startedAt = new Date().toISOString();
  let dropped = 0;
  // Décompte cumulé des clauses `prefix` (champ → longueur → n) : il survit à
  // la rotation de `records` (MAX_RECORDS).
  const prefixes = new Map();

  return {
    stack,
    upstream,
    add(record) {
      if (records.length >= MAX_RECORDS) {
        records.shift();
        dropped += 1;
      }
      records.push(record);
      for (const { field, length } of record.prefixes || []) {
        const parLongueur = prefixes.get(field) || new Map();
        parLongueur.set(length, (parLongueur.get(length) || 0) + 1);
        prefixes.set(field, parLongueur);
      }
    },
    reset() {
      records.length = 0;
      dropped = 0;
      prefixes.clear();
    },
    size() {
      return records.length;
    },
    stats() {
      const totals = {
        exchanges: records.length,
        twoXX: 0,
        fourXX: 0,
        fiveXX: 0,
        retries: 0,
        upstreamErrors: 0,
        bytesIn: 0,
        bytesOut: 0,
      };
      const parChemin = new Map();
      const multiset = new Map();

      for (const record of records) {
        if (record.upstreamError) {
          totals.upstreamErrors += 1;
          totals.fiveXX += 1;
        } else if (record.status >= 500) totals.fiveXX += 1;
        else if (record.status >= 400) totals.fourXX += 1;
        else if (record.status >= 200) totals.twoXX += 1;
        if (record.retry) totals.retries += 1;
        totals.bytesIn += record.reqBytes || 0;
        totals.bytesOut += record.respBytes || 0;

        const key = `${record.method} ${record.path}`;
        const entry = parChemin.get(key) || { path: record.path, method: record.method, n: 0, ms: [], statuts: {} };
        entry.n += 1;
        entry.ms.push(record.ms);
        const statut = record.upstreamError ? 'cut' : String(record.status);
        entry.statuts[statut] = (entry.statuts[statut] || 0) + 1;
        parChemin.set(key, entry);

        const dslKey = `${record.method} ${record.path} ${record.bodySha}`;
        multiset.set(dslKey, (multiset.get(dslKey) || 0) + 1);
      }

      const byPath = [...parChemin.values()]
        .sort((a, b) => (a.path === b.path ? (a.method < b.method ? -1 : 1) : a.path < b.path ? -1 : 1))
        .map((entry) => ({
          path: entry.path,
          method: entry.method,
          n: entry.n,
          p50: round(percentile(entry.ms, 0.5)),
          p95: round(percentile(entry.ms, 0.95)),
          p99: round(percentile(entry.ms, 0.99)),
          statuts: entry.statuts,
        }));

      const dsl = [...multiset.entries()]
        .map(([key, n]) => {
          const [method, path, bodySha] = key.split(' ');
          return { method, path, bodySha, n };
        })
        .sort((a, b) => {
          if (a.method !== b.method) return a.method < b.method ? -1 : 1;
          if (a.path !== b.path) return a.path < b.path ? -1 : 1;
          return a.bodySha < b.bodySha ? -1 : a.bodySha > b.bodySha ? 1 : 0;
        });

      return {
        schema: 'bench.engine-proxy.v1',
        stack,
        upstream,
        startedAt,
        generatedAt: new Date().toISOString(),
        totals,
        dropped,
        byPath,
        dsl: { count: dsl.length, total: records.length, multiset: dsl },
        prefixes: Object.fromEntries(
          [...prefixes.entries()]
            .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
            .map(([field, parLongueur]) => [field, Object.fromEntries([...parLongueur.entries()].sort((a, b) => a[0] - b[0]))]),
        ),
        sample: records.slice(0, 10).map(({ seq, at, method, path, status, ms, reqBytes, bodySha }) => ({
          seq,
          at,
          method,
          path,
          status,
          ms,
          reqBytes,
          bodySha,
        })),
      };
    },
  };
}

/**
 * Construit le serveur proxy. `fetchBody` et `forward` sont injectables pour
 * les tests ; par défaut, relais HTTP réel vers `upstream`.
 */
export function createProxyServer({ recorder = createRecorder(), prefix = PREFIX, now = () => Date.now() } = {}) {
  const upstreamUrl = new URL(recorder.upstream);
  let seq = 0;
  // Le client ne réessaie qu'après un échec : on ne marque « retry » qu'une
  // requête identique qui suit un échec, jamais deux succès de même forme.
  let previous = null;

  const control = (req, res) => {
    if (!req.url || !req.url.startsWith(`${prefix}/`)) return false;
    const action = req.url.slice(prefix.length + 1).split('?')[0];
    if (action === 'health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, stack: recorder.stack }));
      return true;
    }
    if (action === 'stats') {
      if (req.method === 'DELETE') {
        recorder.reset();
        previous = null;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, reset: true }));
        return true;
      }
      const body = JSON.stringify(recorder.stats());
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(body);
      return true;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'unknown control endpoint' }));
    return true;
  };

  const handle = (req, res) => {
    if (control(req, res)) return;

    const started = now();
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('error', () => {
      /* client interrompu : l'échange est abandonné */
    });
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const bodySha = sha256(body);
      const method = req.method || 'GET';
      const path = req.url || '/';
      const caseSha = sha256(`${method}\n${path}\n${bodySha}`);
      const retry = previous !== null && previous.sha === caseSha && previous.failed;
      const courant = { sha: caseSha, failed: false };
      previous = courant;
      seq += 1;
      let enregistre = false;
      const record = {
        seq,
        at: new Date().toISOString(),
        method,
        path,
        reqBytes: body.length,
        bodySha,
        caseSha,
        retry,
        status: 0,
        ms: 0,
        respBytes: 0,
        upstreamError: null,
        prefixes: prefixClauses(body, path),
      };

      const finish = (extra = {}) => {
        // `finish` est atteignable deux fois pour le même échange : `end` de la
        // réponse amont *et* `close` de la réponse cliente. Le garde était
        // `record.ms` — faux quand l'échange dure 0 ms (surch répond en 0-1 ms),
        // d'où des échanges comptés deux fois. Un drapeau explicite ferme le
        // trou : un échange, un enregistrement.
        if (enregistre) return;
        enregistre = true;
        Object.assign(record, extra);
        record.ms = now() - started;
        courant.failed = record.status >= 500 || Boolean(record.upstreamError);
        recorder.add(record);
      };

      const headers = cleanHeaders(req.headers);
      headers.host = upstreamUrl.host;
      const upstreamRequest = httpRequest(
        {
          protocol: upstreamUrl.protocol,
          hostname: upstreamUrl.hostname,
          port: upstreamUrl.port,
          method,
          path,
          headers,
        },
        (upstreamResponse) => {
          record.status = upstreamResponse.statusCode || 0;
          let respBytes = 0;
          upstreamResponse.on('data', (chunk) => {
            respBytes += chunk.length;
          });
          upstreamResponse.on('end', () => {
            record.respBytes = respBytes;
          });
          res.writeHead(upstreamResponse.statusCode || 500, cleanHeaders(upstreamResponse.headers));
          upstreamResponse.pipe(res);
          upstreamResponse.on('end', () => {
            record.respBytes = respBytes;
            finish();
          });
          upstreamResponse.on('error', (error) => {
            finish({ upstreamError: error.message, respBytes });
          });
          res.on('close', () => {
            finish({ respBytes, interrupted: !res.writableFinished });
          });
        },
      );

      upstreamRequest.on('error', (error) => {
        // Coupure de connexion : c'est exactement ce que maxRetries masque.
        record.status = 502;
        record.upstreamError = error.message;
        if (!res.headersSent) {
          res.writeHead(502, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'proxy upstream failure', message: error.message }));
        } else {
          res.end();
        }
        finish();
      });

      upstreamRequest.end(body);
    });
  };

  const server = createServer(handle);
  server.on('clientError', (error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });
  return server;
}

function main() {
  const recorder = createRecorder();
  const server = createProxyServer({ recorder });
  server.listen(PORT, '0.0.0.0', () => {
    process.stdout.write(
      `${JSON.stringify({
        proxy: 'listening',
        port: PORT,
        stack: recorder.stack,
        upstream: recorder.upstream,
        control: `${PREFIX}/stats`,
      })}\n`,
    );
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.env.BENCH_PROFILE === "reframe") (await import("./campaign/attempts.mjs")).listen(UPSTREAM, PORT);
  else main();
}
