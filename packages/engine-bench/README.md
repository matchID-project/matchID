# engine-bench — banc de bascule moteur matchID

Outillage du plan `tmp/studies/es-to-rust/test-plan-v1.md` : comparaison de
l'iso-sortie HTTP de `deces-backend` entre Elasticsearch 8.6.1 et surch, et
collecte du profil d'usage réel. Node 22 et Bash uniquement.

## Fichiers

| Fichier | Rôle | Lot |
|---|---|---|
| `compare.mjs` | comparateur HTTP (statut, en-têtes métier, corps octet par octet, valeurs masquées) | 3 |
| `compare.test.mjs` | tests du comparateur | 3 |
| `formes.mjs` | empreintes de formes à l'entrée du backend : corps POST, options CSV, colonnes mappées | 2 |
| `profil.mjs` | collecte des agrégats depuis Morgan puis profil de rejeu déterministe | 2 |
| `profil.test.mjs` | tests sur journaux et formes synthétiques | 2 |
| `fixtures/` | journaux, formes et identités de test, tous synthétiques | 2-3 |
| `cas.mjs` | catalogue de cas de rejeu (37 cas smoke, `bulk_concurrent` hors smoke), invariants et échecs attendus déclarés | 4 |
| `cas.test.mjs` | tests du catalogue : volumétrie, invariants, échecs attendus | 4 |
| `replay.mjs` | rejeu `--local` (ES ×2 + surch), capture `--api`, flux scroll et bulk, comparaison, classement des écarts et bilan des journaux | 4 |
| `replay.test.mjs` | tests du rejeu contre une pile HTTP locale simulée | 4 |
| `chemins.mjs` | racine du dépôt et `BENCH_CACHE` (défaut hors dépôt et hors `/tmp`, mode 700), dossier temporaire | 4 |
| `chemins.test.mjs` | tests des chemins : localisation, permissions, surcharge `BENCH_CACHE` | 4 |
| `journaux.mjs` | bilan des journaux de pile : erreurs applicatives et de transport, liste blanche d'alias | 4 |
| `journaux.test.mjs` | tests du bilan de journaux, docker simulé | 4 |
| `proxy.mjs` | proxy enregistreur Node posé sur l'alias `elasticsearch` de chaque pile | 1-4 |
| `proxy-report.mjs` | barrières du proxy : 5xx, retries, coupures, DSL identique, curseurs | 1-4 |
| `proxy.test.mjs` | tests des barrières proxy | 1-4 |
| `smtp-sink.mjs` | puits SMTP minimal (une soumission de job envoie un courriel) | 1 |
| `compose.yml` | pile de référence 10 000 : Elasticsearch 8.6.1 et surch sur deux réseaux étanches, alias `elasticsearch:9200`, un backend et un Redis par pile | 1 |
| `surch.Dockerfile` | image runtime minimale de `surch-api` (binaire compilé hors dépôt, base Debian trixie, glibc >= 2.38) | 1 |
| `stack.sh` | pilotage de la pile : `up`, `verify`, `oracle`, `search`, `proxy`, `replay`, `env`, `status`, `counts`, `engines`, `build`, `logs`, `down`, `reset` | 1-4 |

```bash
node --test packages/engine-bench/compare.test.mjs packages/engine-bench/profil.test.mjs \
  packages/engine-bench/proxy.test.mjs packages/engine-bench/cas.test.mjs \
  packages/engine-bench/chemins.test.mjs packages/engine-bench/journaux.test.mjs \
  packages/engine-bench/replay.test.mjs
```

Les tests ne démarrent aucun conteneur et ne compilent rien : les piles, docker
et les binaires sont simulés, les temporaires passent par `chemins.mjs` (donc
hors `/tmp`) et sont supprimés par chaque test.

## Capture HTTP (contrat avec `replay.mjs`, lot 4)

Un fichier JSON par pile, un cas par requête :

```json
{
  "stack": "es",
  "capturedAt": "2026-12-03T10:00:00.000Z",
  "api": "http://127.0.0.1:18080",
  "cases": [
    {
      "id": "search_q_get",
      "kind": "search",
      "method": "GET",
      "path": "/deces/api/v1/search?q=JEAN%20DUPONT&scroll=1m",
      "status": 200,
      "headers": { "content-type": "application/json; charset=utf-8", "total-results": "2" },
      "bodyBase64": "<octets exacts, base64>",
      "control": "positive",
      "truncated": false
    }
  ]
}
```

- `id` identique et même ordre dans les deux captures ; un cas manquant, en trop
  ou désaligné fait échouer la recette.
- `kind` vaut `search`, `id`, `agg`, `compare`, `version`, `bulk-submit`,
  `bulk-download` ou `other` ; à défaut il est déduit du chemin.
- `bodyBase64` conserve les octets réels (CSV compris) ; `body` (texte utf-8)
  est accepté en repli.
- `control: "positive"` marque un témoin : deux réponses vides échouent.
- `truncated: true` signale un flux coupé : échec immédiat.

Règles de comparaison (étude engine-bench §2.1) :

- masqués après vérification de présence et de type : `response.delay` (y
  compris le `"delay"` final de `/agg`), `response.scrollId`, `id` d'un job
  (`/search/csv` à la soumission, réponse JSON de téléchargement) ;
- `Job` d'un téléchargement : seuls `rows` et `columns` sont comparés ;
- en-têtes exclus : `date`, `etag`, `content-length`, `connection`, ainsi que
  `keep-alive` et `transfer-encoding` (en-têtes de connexion) ;
- curseur de scroll et identifiant de job masqués aussi dans le chemin de
  requête, puisque chaque pile utilise les siens ;
- ordre des personnes et des clés, ex æquo, totaux, `maxScoreES`,
  `scores.es`, buckets, `Content-Type`, `total-results*`,
  `Content-Disposition` : comparaison stricte ;
- exception owner du 04/12, **par champ et non par cas** : la cardinalité
  exacte de surch est acceptée sur l'en-tête `total-results-lastname` et le
  champ `response.cardinality.lastName`, et sur eux seuls. Présence et type
  restent exigés, les deux valeurs sont recopiées en clair dans `exceptions`
  du rapport ; tout autre champ ou en-tête reste comparé octet par octet, et
  un test échoue si un autre champ se met à diverger. L'exception est **bornée**
  comme le motif qui la fonde (erreur d'estimation HLL++, environ 0,5 %) :
  il faut un nombre des deux côtés (`exception.coherence` sinon), un en-tête
  égal au corps de sa propre pile (`exception.coherence`), et un écart relatif
  `|référence − surch| / référence ≤ 2 %` (`exception.ecart` au-delà). Un
  `7 787` contre `1`, ou un en-tête à `0` pour un corps à `7 787`, sont des
  rouges, pas des lignes `EXCEPTION` ;

Barrières complémentaires (revue point 6) :

- `statutAttendu` par cas : deux 401/402/429 identiques **échouent** ; un cas
  d'erreur assumé porte `erreurAttendue` ;
- cohérence CSV avant comparaison : `csvLignes: 'total-results'` pour un export
  de recherche, `csvLignes: 'job-rows'` pour un flux bulk (le total vient de
  l'en-tête `Job`, qui compte la ligne d'en-tête) ;
- cohérence JSON avant comparaison : `jsonLignes: 'job-rows'` sur un
  téléchargement bulk, la réponse étant le tableau `Job.rows` ; un export de
  recherche garde son objet `{ total, rows, columns }`. Un corps **vide** ou
  non analysable échoue `coherence.jsonLignes` : c'est le seul cas que le
  contrôle de forme JSON ne voit pas, puisqu'il n'exige un document lisible que
  si au moins un des deux corps est non vide ;
- job inachevé (`inacheve: true` sur la capture, posé par le rejeu quand le
  polling n'a pas vu le job se terminer) : écart bloquant `job.inacheve`,
  jamais comparé ;
- **échec attendu** (`echecAttendu`) : défaut connu d'une des deux piles, déclaré
  sur le cas et recopié par `replay.mjs` sur ses sous-cas d'export `_csv` et
  `_json`. Le cas est toléré **seulement** si la défaillance est interne au
  backend (`coherence.*`) ou si les deux piles rendent exactement les mêmes
  octets (`corps.json`) ; si le cas se met à passer, il sort en catégorie
  bloquante `attendu.echec` — un échec attendu qui réussit est un rouge, pas un
  vert. Le défaut des multiples de 50 (`bulk_50`, `bulk_100`, `bulk_200`,
  `bulk_concurrent`, `batchSize = 50` dans `processStream`) est corrigé par
  `05c80617` (PR #140) : plus aucun cas ne porte de déclaration, et ces volumes
  doivent désormais passer normalement ;
- cas `exclu: true` (jeton, états de polling) : comptés, jamais comparés ; un
  cas exclu d'un seul côté est un écart de couverture ;
- `version.updateDate` masquée, mais sa valeur relevée est recopiée en clair
  dans le rapport (`MASQUE version — $.updateDate : référence=… surch=…`).

`replay.mjs` classe enfin chaque écart de parité : `ecartEsSurch` (statut ou
corps différent entre piles), `defautIdentique` et `coherenceIdentique`
(même statut et mêmes octets des deux côtés : défaut interne au backend de
référence), `coherenceDivergente`, `attendu.echec` (un cas déclaré en échec
attendu qui passe). Rien n'est fusionné ni tu : `summary` porte `identiques`,
`echecsAttendus` et `exceptions`, et le texte du rapport écrit une ligne
`EXCEPTION` par champ owner 04/12 et une ligne `ATTENDU` par cas toléré.

```bash
node packages/engine-bench/compare.mjs --es captures/es --surch captures/surch --out rapport.json
```

Sortie 0 si identique, 1 si écart, 2 en cas d'usage ou de lecture invalide. Le
rapport nomme pour chaque écart le cas, la catégorie, le premier chemin JSON
divergent et le premier octet divergent des deux côtés. `verdict.mjs` (lot 5)
consomme `report.ok`, `report.summary` et `report.failures`.

## Modes de rejeu (lot 4) et portée du verdict

```bash
node packages/engine-bench/replay.mjs --local --smoke --out "$OUT/api-10k"     # stabilité + parité
node packages/engine-bench/replay.mjs --api http://127.0.0.1:18081 --label surch --out "$OUT/surch"
```

| Mode | Ce qu'il écrit | Ce que vaut `ok` |
|---|---|---|
| `--local` | `es-1/`, `es-2/`, `surch/` (une capture par pile), `stabilite.json`, `parite.json`, `resume.json` | stabilité **et** parité : deux passages ES concordent et surch égale ES |
| `--api <url>` | `capture.json` (une capture comparable par `compare.mjs`) et `resume.json` | **capture seule** : chaque cas a reçu une réponse (`status > 0`). Aucun verdict de parité — il se lit dans `compare.mjs --es … --surch …` |

`--api` sert à capturer une pile réelle (lot 6 et 7 : passage moteur par passage
moteur, avant démontage) puis à comparer hors ligne. Un `ok: true` de ce mode ne
prouve jamais l'iso-sortie ; `resume.json` porte l'avertissement
`mode capture (--api) : … aucun verdict de parité`.

Barrière des journaux : elle n'est exercée que si au moins un
`--docker-logs <conteneur>` est passé (répétable, un par backend).
`stack.sh replay` les passe toujours. Sans eux, le rejeu l'écrit à l'écran
(`barrière des journaux NON exercée`) et dans
`resume.json.avertissements` : un rejeu `--local` sans `--docker-logs` reste
donc utilisable pour la parité, mais ne prouve rien sur les journaux backend.

## Formes d'entrée (contrat avec la collecte, lot 2)

`formes.mjs` lit un NDJSON, une requête par ligne, et n'écrit que des noms de
champs, des classes fermées et des effectifs :

```json
{"route":"search","method":"POST","body":{"firstName":"…","fuzzy":true}}
{"route":"search","method":"GET","url":"/deces/api/v1/search?firstName=…"}
{"route":"agg","body":{"aggs":["sex"]}}
{"route":"bulk","colonnes":["lastName","firstName"],"colonnesTotal":5,"options":{"sep":";"},"lignes":1200}
```

`colonnes` porte les champs backend obtenus par la table `mapField` de
`processStream.ts:178`, pas les en-têtes bruts du fichier client.

## Profil (lots 2 et 4)

```bash
node packages/engine-bench/profil.mjs --morgan <fichier|répertoire> --formes formes.json \
  --jours 7 --mode reel --out observations.json
node packages/engine-bench/profil.mjs --observations observations.json \
  --identites <slice INSEE public.ndjson[.gz]> --seed 42 --out profil.json
```

- `observations.json` : fenêtre, source (noms de fichiers, lignes, lignes
  illisibles), couverture (jours, routes, jobs dédupliqués, `complet`,
  `manques`), routes, remplissage GET, part fuzzy, classes de forme avec
  effectifs, latences p50/p95/p99, arrivées et pointe horaire, agrégats bulk
  (lignes/fichier, colonnes, options, durées, débit, recherches simultanées).
  Aucune valeur nominative, aucun identifiant de job, aucune URL brute.
- `profil.json` : mêmes fenêtre, source et couverture, plus les classes
  `observe`/`planifie` (chaque classe à moins de 0,5 de son effectif exact) et
  un rejeu déterministe (`rejeu.cas`) sur identités INSEE publiques ou, sans
  `--identites`, sur un jeu synthétique de personnes notoires.
- `--mode reel` (défaut) refuse un profil incomplet (jours manquants, aucune
  forme de recherche, jobs non dédupliqués) avec le code 1 ; `--mode test`
  l'accepte en le signalant dans `meta.avertissements`.

## Pile de référence 10 000 (lot 1)

```bash
bash packages/engine-bench/stack.sh up       # images si besoin, pile, attente des /readiness
bash packages/engine-bench/stack.sh oracle   # bootstrap des deux moteurs + 17 requêtes --strict-hits
bash packages/engine-bench/stack.sh verify   # critères du lot 1 (readiness, _count, digest, référentiels, proxy)
bash packages/engine-bench/stack.sh search   # recherche positive rendue par le backend (une par pile)
bash packages/engine-bench/stack.sh proxy    # barrières du proxy sur le trafic déjà enregistré
bash packages/engine-bench/stack.sh proxy report 1 2 1   # min-échanges, passages ES, passages surch
bash packages/engine-bench/stack.sh replay --smoke       # lot 4 : 37 cas déclarés (53 captures au moins)
bash packages/engine-bench/stack.sh env      # écrit $BENCH_CACHE/bench.env (OUT, CARGO_TARGET_DIR, URLs)
bash packages/engine-bench/stack.sh down     # arrêt, volumes conservés   ·   reset : volumes supprimés
```

Ports sur l'hôte : API ES `18080`, API surch `18081`, moteur ES `19200`,
moteur surch `17700` (dans son réseau, surch écoute sur `9200`), proxy
enregistreur ES `19201`, proxy enregistreur surch `17701`.

- `deces-backend` code en dur `http://elasticsearch:9200`
  (`src/elasticsearch.ts`, `maxRetries: 3`) : chaque pile place son **proxy
  enregistreur** sur cet alias, le moteur derrière lui sous `*-upstream`. Le
  proxy relaie les en-têtes et le corps tels quels, et relève statut, durée,
  taille et empreinte de corps par échange (`/__bench_proxy/stats`,
  `/__bench_proxy/health`, `DELETE /__bench_proxy/stats`). `net-es` et
  `net-surch` ne sont jamais reliés.
- Les référentiels du backend (`communes.json`, `userDB.json`,
  `wikidata.json`, `disposable-mail.txt`) sont copiés par `stack.sh` depuis
  `data/` du dépôt principal (`MATCHID_DATA`, non versionné) vers `refs/`
  (ignoré par git), monté en lecture seule et **identique** sur les deux
  backends. Sans `wikidata.json`, `wikidata` vaut `undefined` et
  `buildResultSingle` lève sur `wikidata[id]` : toute recherche avec au moins
  un résultat répond 500.
- `init-es` / `init-surch` sont deux tâches éphémères qui créent
  `/data/jobs` et `/data/proofs` dans le volume de chaque pile : sans
  `/data/jobs`, le premier envoi de fichier tue le backend
  (`ENOENT ... .in.enc`).
- `SURCH_ELASTIC_PRODUCT_COMPAT=1` : sans `x-elastic-product: Elasticsearch`,
  le client `@elastic/elasticsearch` v8 refuse surch (`/readiness` en 503,
  `elasticsearch: false`).
- Redis, volumes `jobs`/`proofs` et volumes d'index sont propres à chaque pile.
- `cluster.routing.allocation.disk.threshold_enabled=false` sur la pile ES :
  le disque du poste dépasse 90 %, sans quoi aucun shard n'est alloué et
  l'index reste rouge.
- Quota anonyme levé (`BACKEND_TMP_MAX=1000000`) : à 150 requêtes par IP et par
  fenêtre, un rejeu de 10 000 cas serait banni des deux côtés avec des 422
  identiques, donc un faux vert. Les cas authentifiés utilisent le compte de
  banc (`BACKEND_TOKEN_*`) et un puits SMTP local par pile.
- Binaires, tranche et rapports vont dans `BENCH_CACHE`, jamais dans le dépôt
  et jamais dans `/tmp` ; `~/src/surch` n'est jamais modifié
  (`CARGO_TARGET_DIR` externe). Défaut :
  `<racine matchID>/tmp/bench-cache`, créé en mode 700 par `chemins.mjs` —
  la racine est celle du dépôt principal (`git rev-parse --git-common-dir`),
  donc partagée par tous les worktrees. `BENCH_CACHE=/autre/chemin` force un
  autre emplacement. `stack.sh` résout ce défaut par `node chemins.mjs --cache`
  et les temporaires de test passent par le même module.
- `bash packages/engine-bench/stack.sh env` écrit `$BENCH_CACHE/bench.env` ;
  les outils le relisent par `source "$BENCH_CACHE/bench.env"` (`BENCH` y est
  exporté). `.env` (jetons locaux) et `refs/` sont générés par `stack.sh` et
  ignorés par git.
