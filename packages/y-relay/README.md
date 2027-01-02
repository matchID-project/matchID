# `y-relay` — Socle Rust du relais Y (conception v6.1, D2 hors Kubernetes)

Crate Cargo autonome placé dans `packages/y-relay/` selon la convention du dépôt `matchID` (`packages/<composant>/`).

## Périmètre (socle D2 — hors Kubernetes, 0 €)

- **Pass-through streaming octet-pour-octet vers A (§ 4.1) :**
  - Aucune limite de taille de corps sur le trajet Y → A (`POST /deces/api/v1/id/{id}` PDF 100 Mo en streaming $O(1)$).
  - Préservation exacte du statut, des en-têtes publics (y compris multi-valeurs) et des octets du corps ; aucune relance (`retry_canceled_requests(false)`).
  - Retrait systématique de l'en-tête privé `Y_COPY_AUTH_HEADER` (`x-matchid-copy-auth`) en entrée publique.
- **Liste fermée v6.1 § 3 avec refus explicite :**
  - Santé locale : `GET /healthz`, `GET /readyz`.
  - Surface Ingress candidate (§ 4.1) : `/deces/api/v1/search`, `/deces/api/v1/agg`, `/deces/api/v1/id/<segment>` (méthodes `GET`/`POST`/`HEAD`/`OPTIONS`).
  - Toute route hors cette surface (`/auth`, `/register`, `/search/csv`, `/queue`, `/_search`, `/_msearch`, traversée de chemin, etc.) reçoit un **refus explicite `403 Forbidden`** (`X-Y-Policy: route-refused`) sans appel à A ni à B.
  - Copie asynchrone vers B strictement limitée aux **5 combinaisons lecture seule § 3** (`GET/POST /search`, `GET/POST /agg`, `GET /id/{id}` 12 car. `[A-Za-z0-9_-]{12}`), avec parsing `Accept` RFC 9110, `page * size <= 10_000`, interdiction `scroll`/`scrollId`, dimension unique parmi les 10 champs `agg` et `aggsSize` dans `1..=250`.
- **Isolement A/B, admission `8/8/(2+6)` et coupe-circuit hors délestage (§ 4.2 + R3) :**
  - Copie détachée remise **uniquement après fin du flux A**, sans référence à la connexion client.
  - Permis `Semaphore::try_acquire_owned` (`Y_COPY_MAX_INFLIGHT=4`) + canal interne borné sans attente (`Y_COPY_QUEUE_CAPACITY=4`) + budget monotone `timeout_at` (`Y_B_TOTAL_TIMEOUT_MS=750`, `Y_B_CONNECT_TIMEOUT_MS=25`).
  - Coupe-circuit de panne (5 échecs consécutifs ⇒ 30 s ⇒ sonde unique *half-open*) **strictement séparé** des rejets de capacité `429` (`queue_full`, `queue_bytes`, **`queue_wait`** — R3) ; arrêt mémoire immédiat sur `429 circuit_breaking_exception` / `memory_limit`.
  - Canal d'administration optionnel (`Y_ADMIN_LISTEN_ADDR`, ex. `:9090`) avec `GET /admin/status`, `POST /admin/copy-stop` et `POST /admin/copy-resume` (primitive locale du socle, voir « Bouton 0 % du socle »). **Fail-closed (§ 8.2, constat 15)** : adresse admin sans `Y_ADMIN_TOKEN` non vide = configuration invalide (démarrage refusé) ; sans jeton configuré, l'admin refuse tout (401) en défense en profondeur ; jeton vérifié en temps constant.

## Comparateur § 5 (en RAM, hors chemin client)

- La tâche détachée compare la réponse A déjà copiée et la réponse B de la même requête (aucun appel supplémentaire ; la variante de banc `_msearch` n'est pas branchée) dans le même budget monotone de 750 ms. Un verdict de divergence n'est ni une panne B ni un échec du coupe-circuit.
- **Projections (§ 5.2)** : `search`/`id` → total, page/taille si présents, multiensemble et séquence des empreintes d'`id` (multiplicités), notes ; `agg` → total, cardinalités, multiensemble (clé canonique, effectif). `request`, `delay`, liens et modifications sont exclus.
- **Qualification (§ 5.3, précédence)** : indécis (JSON invalide, erreur métier cachée, champ projeté manquant) → total/métadonnées → personnes → ordre strict → permutation à égalité → note ; routes `agg` → agrégat. `Score` ne prime donc qu'à séquence identique : une inversion d'ordre strict n'est jamais masquée par la moindre dérive flottante BM25. Deux erreurs ne valent jamais deux réponses vides identiques. L'erreur métier cachée couvre la forme réelle de `deces-backend` en HTTP 200 (`{"msg":"Elasticsearch request failed","response":{...}}`, `buildResult` sur échec `runRequest`) : tout `msg` racine non vide exclut la copie côté A et rend la paire indécise côté comparateur.
- **Empreintes** : HMAC-SHA-256 à clé éphémère de 32 octets générée en RAM (`/dev/urandom`), fenêtre par défaut 24 h, domaines séparés (requête canonique, UID, clés d'agrégat, réponse), effacée à la rotation. Aucun hachage simple de noms/dates, aucune empreinte en étiquette.
- **Diagnostic cantonné à la RAM (§ 5.4)** : tampon circulaire des 256 dernières divergences (empreintes uniquement, `Debug` rédigé), purgé à la rotation de clé (fenêtre, `copy-stop`, tout changement de génération de copie) et à l'arrêt du processus ; jamais journalisé, jamais exposé par HTTP (seuls les compteurs le sont). Les indécis ne sont pas consignés dans le tampon.
- **Pertes visibles (§ 5 point 5)** : `/admin/status` expose candidats, tirées, admises, abandons par cause (`shed_y_*`, `shed_surch_queue*` dont `queue_wait`, `shed_surch_memory`, erreurs B), paires totales/comparables, verdicts par classe (`conforme`, `total`, `personnes`, `ordre strict`, `permutation à égalité`, `note`, `agrégat`, `indécis`) et `comparable_ratio_permille` — aucune donnée personnelle ni texte libre. La ventilation par forme du ratio reste ouverte (constat 14).
- **Limite assumée** : la suspension sur rotation d'index (§ 5.1) n'est pas alimentée localement (aucune génération d'index publiée par B dans le socle) ; le champ `generation` consigné est la génération de copie locale.

## Bouton 0 % du socle (§ 8.2 local)

- `POST /admin/copy-stop` (jeton requis) : état explicite `copy_stopped=true`, `copy_percent=0`, génération incrémentée, copies en vol annulées, clé du comparateur tournée et tampon des divergences purgé, compteur `copy_stop_total`. Transitions `copy-stop`/`copy-resume` sérialisées par un verrou dédié (un resume concurrent ne peut pas écraser un arrêt acquitté). Le trafic A continue à 100 % sans erreur client (capture désarmée dès 0 %).
- `POST /admin/copy-resume` (jeton requis, primitive locale dev/test uniquement) : corps borné `{"percent":1..100,"generation":<courante>}` ; génération périmée → `409 stale_generation`, hors état arrêté → `409 not_stopped`, corps invalide → `400` (compteur `copy_resume_rejected`). Succès : pourcentage appliqué, génération incrémentée (clé tournée et tampon purgé au changement de génération), `copy_resume_total`.
- **Reste au déploiement Kubernetes (D5, hors périmètre code local, non implémenté ici)** : polling `ConfigMap/recherche-y` toutes les 1 s (génération strictement croissante, `data_generation`, `allowed_pod_uids` ≤ 2) avec fail-closed 5 s, démarrage de chaque pod à 0 % imposé par la plateforme, egress `:6443` et test synthétique de coupure, `NetworkPolicy` `:9090` (voie `kubectl port-forward` ou `Job` éphémère), exclusion Fluent Bit `recherche-y*` (§ 5.4) et retour au direct par `Ingress/deces`. Le polling `ConfigMap` n'est pas ajouté au socle : il exige l'API Kubernetes et les objets D5, et le socle local est piloté par environnement + admin jetonné.

## Variables d'environnement (aucun secret en dur)

| Variable | Défaut | Rôle |
|---|---|---|
| `Y_LISTEN_ADDR` | `127.0.0.1:8080` | Adresse d'écoute publique |
| `Y_ADMIN_LISTEN_ADDR` | *(désactivé)* | Adresse d'écoute admin locale (`:9090`) |
| `Y_UPSTREAM_A_URL` | *(obligatoire)* | Base HTTP du backend A (ex. `http://127.0.0.1:8081`) |
| `Y_UPSTREAM_B_URL` | *(désactivé)* | Base HTTP du backend B lecture seule |
| `Y_COPY_PERCENT` | `0` | Pourcentage de copie `0..=100` (fail-closed) |
| `Y_COPY_AUTH_HEADER` | `x-matchid-copy-auth` | En-tête privé Y → B (strippé en entrée publique) |
| `Y_COPY_AUTH_TOKEN` | *(optionnel)* | Jeton injecté vers B uniquement |
| `Y_ADMIN_TOKEN` | *(obligatoire si admin actif)* | Jeton exigé sur le port admin ; absent/vide avec `Y_ADMIN_LISTEN_ADDR` = démarrage refusé |
| `Y_COPY_MAX_INFLIGHT` | `4` | Permis de copie simultanés par réplique Y |
| `Y_COPY_QUEUE_CAPACITY` | `4` | Capacité canal interne sans attente |
| `Y_CAPTURE_MAX_BUFFERS` | `32` | Tampons de capture actifs pendant le transit A |
| `Y_CAPTURE_MAX_REQ_BYTES` | `65536` | Plafond capture requête (64 Kio) |
| `Y_CAPTURE_MAX_RESP_BYTES` | `524288` | Plafond capture réponse (512 Kio) |
| `Y_A_CONNECT_TIMEOUT_MS` | `5000` | Timeout connexion vers A |
| `Y_A_READ_TIMEOUT_SECS` | `3600` | Timeout lecture amont A (attente en-têtes + inactivité entre frames du corps streamé) |
| `Y_A_WRITE_TIMEOUT_SECS` | `1200` | Timeout écriture amont A (inactivité d'écriture TCP vers A et du corps requête streamé) |
| `Y_B_TOTAL_TIMEOUT_MS` | `750` | Budget monotone total d'une copie B |
| `Y_B_CONNECT_TIMEOUT_MS` | `25` | Timeout connexion vers B |
| `Y_CB_FAILURE_THRESHOLD` | `5` | Échecs consécutifs ouvrant le coupe-circuit B |
| `Y_CB_OPEN_DURATION_MS` | `30000` | Durée d'ouverture du coupe-circuit (ms) |

## Tests

```bash
cd packages/y-relay
cargo test --offline --locked
cargo clippy --offline --locked -- -D warnings
```
