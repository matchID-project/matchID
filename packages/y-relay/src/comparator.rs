//! Comparateur de paires A/B en RAM (conception v6.1 § 5, constats 14/18).
//!
//! - Compare la réponse A (déjà livrée au client) et la réponse B (copie) d'une même
//!   requête, hors chemin client, sans aucun appel supplémentaire.
//! - Empreintes HMAC-SHA-256 à clé éphémère régénérée à chaque fenêtre (défaut 24 h),
//!   domaines séparés (requête canonique / UID / clés d'agrégat / réponse) ; la clé vit
//!   uniquement en RAM, n'est jamais journalisée ni persistée, et est effacée à la rotation.
//! - Diagnostic cantonné à la RAM : tampon circulaire des 256 dernières divergences
//!   (empreintes uniquement), purgé à la rotation de clé ; jamais exposé par HTTP ni log.
//! - SHA-256/HMAC implémentés ici pour ne pas toucher au `Cargo.lock` figé
//!   (`cargo test --offline --locked`) ; vecteurs publics épinglés en tests.

use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::io::Read;
use std::sync::Mutex;
use std::time::Duration;

use http::Method;
use serde_json::Value;

use crate::policy::CopyRoute;

/// Fenêtre par défaut de la clé éphémère (§ 5.4 : « ex. 24 h »).
pub const DEFAULT_KEY_WINDOW: Duration = Duration::from_secs(24 * 3600);
/// Capacité du tampon circulaire des divergences (§ 5.4 : 256 dernières).
pub const DIVERGENCE_RING_CAPACITY: usize = 256;

const DOMAIN_REQ: &[u8] = b"y-relay-compare/v1/req";
const DOMAIN_UID: &[u8] = b"y-relay-compare/v1/uid";
const DOMAIN_AGGKEY: &[u8] = b"y-relay-compare/v1/aggkey";
const DOMAIN_RESP: &[u8] = b"y-relay-compare/v1/resp";

// --- SHA-256 (FIPS 180-4) -------------------------------------------------

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

fn sha256_compress(state: &mut [u32; 8], block: &[u8]) {
    let mut w = [0u32; 64];
    for i in 0..16 {
        w[i] = u32::from_be_bytes([
            block[i * 4],
            block[i * 4 + 1],
            block[i * 4 + 2],
            block[i * 4 + 3],
        ]);
    }
    for i in 16..64 {
        let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
        let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
        w[i] = w[i - 16]
            .wrapping_add(s0)
            .wrapping_add(w[i - 7])
            .wrapping_add(s1);
    }
    let (mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h) =
        (state[0], state[1], state[2], state[3], state[4], state[5], state[6], state[7]);
    for i in 0..64 {
        let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
        let ch = (e & f) ^ ((!e) & g);
        let t1 = h
            .wrapping_add(s1)
            .wrapping_add(ch)
            .wrapping_add(SHA256_K[i])
            .wrapping_add(w[i]);
        let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
        let maj = (a & b) ^ (a & c) ^ (b & c);
        let t2 = s0.wrapping_add(maj);
        h = g;
        g = f;
        f = e;
        e = d.wrapping_add(t1);
        d = c;
        c = b;
        b = a;
        a = t1.wrapping_add(t2);
    }
    state[0] = state[0].wrapping_add(a);
    state[1] = state[1].wrapping_add(b);
    state[2] = state[2].wrapping_add(c);
    state[3] = state[3].wrapping_add(d);
    state[4] = state[4].wrapping_add(e);
    state[5] = state[5].wrapping_add(f);
    state[6] = state[6].wrapping_add(g);
    state[7] = state[7].wrapping_add(h);
}

/// SHA-256 d'un tampon complet (borné par la capture : ≤ 512 Kio en pratique).
pub fn sha256(data: &[u8]) -> [u8; 32] {
    let mut state: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let mut chunks = data.chunks_exact(64);
    for block in &mut chunks {
        sha256_compress(&mut state, block);
    }
    let mut tail: Vec<u8> = chunks.remainder().to_vec();
    let bit_len = (data.len() as u64).wrapping_mul(8);
    tail.push(0x80);
    while tail.len() % 64 != 56 {
        tail.push(0);
    }
    tail.extend_from_slice(&bit_len.to_be_bytes());
    for block in tail.chunks_exact(64) {
        sha256_compress(&mut state, block);
    }
    let mut out = [0u8; 32];
    for (i, word) in state.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

/// HMAC-SHA-256 (RFC 2104), bloc de 64 octets.
pub fn hmac_sha256(key: &[u8], parts: &[&[u8]]) -> [u8; 32] {
    let mut key_block = [0u8; 64];
    if key.len() > 64 {
        let hashed = sha256(key);
        key_block[..32].copy_from_slice(&hashed);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }
    let mut inner: Vec<u8> = Vec::with_capacity(64 + parts.iter().map(|p| p.len()).sum::<usize>());
    for b in key_block {
        inner.push(b ^ 0x36);
    }
    for part in parts {
        inner.extend_from_slice(part);
    }
    let inner_hash = sha256(&inner);
    let mut outer: Vec<u8> = Vec::with_capacity(64 + 32);
    for b in key_block {
        outer.push(b ^ 0x5c);
    }
    outer.extend_from_slice(&inner_hash);
    sha256(&outer)
}

// --- Verdicts (§ 5.3) -------------------------------------------------------

/// Classe de verdict d'une paire comparée. `Total` couvre aussi les métadonnées
/// de réponse (page/taille/longueur réelle) ; sur les routes `agg`, toute divergence
/// de projection est portée par `Aggregate`. `Order` porte sa sous-classe
/// ([`OrderKind`] : ordre strict vs permutation à égalité) jusqu'aux métriques.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Conformant,
    Total,
    Persons,
    Order(OrderKind),
    Score,
    Aggregate,
    Indecisive,
}

impl Verdict {
    /// Verdict déterministe (conforme ou divergence qualifiée) : la paire compte
    /// comme comparable (§ 5 point 5). Les indécis ne comptent pas.
    pub fn is_determinate(self) -> bool {
        self != Verdict::Indecisive
    }

    /// Divergence qualifiée (hors conforme et indécis) : seule famille journalisée
    /// dans le tampon circulaire RAM (§ 5.4).
    pub fn is_divergence(self) -> bool {
        matches!(
            self,
            Verdict::Total
            | Verdict::Persons
            | Verdict::Order(_)
            | Verdict::Score
            | Verdict::Aggregate
        )
    }
}

/// Sous-classe d'une divergence d'ordre (§ 5.3 : ordre strict vs permutation à égalité).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OrderKind {
    Strict,
    TiePermutation,
}

/// Cause d'indécision : jamais de texte libre ni de donnée personnelle dans ces motifs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum IndecisiveReason {
    InvalidJson,
    HiddenError,
    MissingField,
}

/// Enregistrement de diagnostic d'une divergence, cantonné à la RAM (§ 5.4).
/// Ne contient que des empreintes HMAC et des métadonnées non personnelles ;
/// son `Debug` rédige les empreintes pour interdire toute émission par log.
#[derive(Clone)]
pub struct DivergenceRecord {
    seq: u64,
    route: CopyRoute,
    verdict: Verdict,
    order_kind: Option<OrderKind>,
    generation: u64,
    request_fp: [u8; 32],
    resp_fp_a: [u8; 32],
    resp_fp_b: [u8; 32],
}

impl DivergenceRecord {
    pub fn seq(&self) -> u64 {
        self.seq
    }
    pub fn route(&self) -> CopyRoute {
        self.route
    }
    pub fn verdict(&self) -> Verdict {
        self.verdict
    }
    pub fn order_kind(&self) -> Option<OrderKind> {
        self.order_kind
    }
    pub fn generation(&self) -> u64 {
        self.generation
    }
    pub fn request_fp(&self) -> [u8; 32] {
        self.request_fp
    }
    pub fn resp_fp_a(&self) -> [u8; 32] {
        self.resp_fp_a
    }
    pub fn resp_fp_b(&self) -> [u8; 32] {
        self.resp_fp_b
    }
}

impl fmt::Debug for DivergenceRecord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DivergenceRecord")
            .field("seq", &self.seq)
            .field("route", &self.route)
            .field("verdict", &self.verdict)
            .field("order_kind", &self.order_kind)
            .field("generation", &self.generation)
            .field("request_fp", &"<redacted>")
            .field("resp_fp_a", &"<redacted>")
            .field("resp_fp_b", &"<redacted>")
            .finish()
    }
}

// --- Comparateur ------------------------------------------------------------

struct Inner {
    key: [u8; 32],
    window_started: std::time::Instant,
    ring: VecDeque<DivergenceRecord>,
    next_seq: u64,
    /// Dernière génération de copie vue par `compare` : tout saut de génération
    /// tourne la clé et purge le tampon (§ 5.4), comme un `copy_stop` explicite.
    last_generation: Option<u64>,
}

/// Comparateur § 5 partageable entre tâches de copie (`Arc<Comparator>`).
/// La clé éphémère n'est jamais exposée : aucun accesseur ne la retourne,
/// `Debug` est rédigé, et elle est effacée à chaque rotation.
pub struct Comparator {
    inner: Mutex<Inner>,
    window: Duration,
}

impl fmt::Debug for Comparator {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Comparator")
            .field("key", &"<redacted>")
            .field("window_secs", &self.window.as_secs())
            .field("ring_len", &self.inner.lock().map(|g| g.ring.len()).unwrap_or(0))
            .finish()
    }
}

fn wipe_key(key: &mut [u8; 32]) {
    for b in key.iter_mut() {
        *b = 0;
    }
    std::hint::black_box(&*key);
}

/// Clé aléatoire 32 octets depuis `/dev/urandom` ; repli sur mélange
/// temps/pid/compteur haché SHA-256 si la source système est indisponible.
/// La clé n'est jamais dérivée d'une configuration ni d'un secret applicatif durable.
fn generate_key() -> [u8; 32] {
    let mut key = [0u8; 32];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        if f.read_exact(&mut key).is_ok() {
            return key;
        }
    }
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};
    static FALLBACK_SEQ: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let seq = FALLBACK_SEQ.fetch_add(1, Ordering::Relaxed);
    let mut seed = Vec::with_capacity(40);
    seed.extend_from_slice(&nanos.to_be_bytes());
    seed.extend_from_slice(&std::process::id().to_be_bytes());
    seed.extend_from_slice(&seq.to_be_bytes());
    seed.extend_from_slice(&key);
    sha256(&seed)
}

impl Default for Comparator {
    fn default() -> Self {
        Self::new()
    }
}

impl Comparator {
    /// Fenêtre de clé par défaut : 24 h (§ 5.4).
    pub fn new() -> Self {
        Self::with_window(DEFAULT_KEY_WINDOW)
    }

    pub fn with_window(window: Duration) -> Self {
        Self {
            inner: Mutex::new(Inner {
                key: generate_key(),
                window_started: std::time::Instant::now(),
                ring: VecDeque::with_capacity(DIVERGENCE_RING_CAPACITY),
                next_seq: 1,
                last_generation: None,
            }),
            window: if window.is_zero() {
                DEFAULT_KEY_WINDOW
            } else {
                window
            },
        }
    }

    #[cfg(test)]
    pub(crate) fn with_key_for_tests(key: [u8; 32], window: Duration) -> Self {
        Self {
            inner: Mutex::new(Inner {
                key,
                window_started: std::time::Instant::now(),
                ring: VecDeque::with_capacity(DIVERGENCE_RING_CAPACITY),
                next_seq: 1,
                last_generation: None,
            }),
            window,
        }
    }

    /// Rotation immédiate : nouvelle clé, ancienne effacée, tampon purgé (§ 5.4).
    /// Branchée à l'exécution sur `copy_stop` et tout changement de génération
    /// (voir `CopyDispatcher::stop_all_copies` et la détection dans `compare`).
    pub fn rotate_now(&self) {
        let mut guard = self.inner.lock().expect("comparator mutex poisoned");
        Self::rotate_locked(&mut guard);
        guard.last_generation = None;
    }

    /// Tourne la clé et purge le tampon ; l'appelant tient déjà le verrou.
    fn rotate_locked(guard: &mut Inner) {
        wipe_key(&mut guard.key);
        guard.key = generate_key();
        guard.window_started = std::time::Instant::now();
        guard.ring.clear();
    }

    fn maybe_rotate(&self, guard: &mut Inner) {
        if guard.window_started.elapsed() >= self.window {
            Self::rotate_locked(guard);
            guard.last_generation = None;
        }
    }

    /// Copie RAM du tampon de divergences (diagnostic local/tests uniquement ;
    /// aucun endpoint HTTP ne l'expose, aucun log ne l'émet).
    pub fn ring_snapshot(&self) -> Vec<DivergenceRecord> {
        let guard = self.inner.lock().expect("comparator mutex poisoned");
        guard.ring.iter().cloned().collect()
    }

    pub fn ring_len(&self) -> usize {
        self.inner.lock().map(|g| g.ring.len()).unwrap_or(0)
    }

    fn fingerprint(key: &[u8; 32], domain: &[u8], data: &[u8]) -> [u8; 32] {
        hmac_sha256(key, &[domain, b"\x00", &(data.len() as u64).to_be_bytes(), data])
    }

    /// Compare les réponses A et B déjà copiées par le worker (§ 5) et rend le verdict.
    /// Aucun appel réseau ; les divergences qualifiées entrent dans le tampon RAM.
    /// `generation` est la génération de copie du job (suspension sur rotation
    /// d'index : la génération d'index n'est pas fournie localement, cf. README).
    #[allow(clippy::too_many_arguments)]
    pub fn compare(
        &self,
        route: CopyRoute,
        method: &Method,
        path_and_query: &str,
        req_body: &[u8],
        generation: u64,
        a_body: &[u8],
        b_body: &[u8],
    ) -> Verdict {
        let mut guard = self.inner.lock().expect("comparator mutex poisoned");
        self.maybe_rotate(&mut guard);
        // Tout changement de génération de copie tourne la clé et purge le tampon
        // des divergences, pour ne jamais cohabiter sous une même clé des empreintes
        // de générations différentes au-delà de la fenêtre (§ 5.4).
        match guard.last_generation {
            None => guard.last_generation = Some(generation),
            Some(previous) if previous != generation => {
                Self::rotate_locked(&mut guard);
                guard.last_generation = Some(generation);
            }
            Some(_) => {}
        }
        let key = guard.key;

        let (verdict, order_kind, resp_fp_a, resp_fp_b) =
            compare_bodies(&key, route, a_body, b_body);

        if verdict.is_divergence() {
            let request_fp = {
                let mut canon: Vec<u8> = Vec::with_capacity(
                    method.as_str().len() + path_and_query.len() + req_body.len() + 24,
                );
                canon.extend_from_slice(method.as_str().as_bytes());
                canon.push(0);
                canon.extend_from_slice(path_and_query.as_bytes());
                canon.push(0);
                canon.extend_from_slice(&(req_body.len() as u64).to_be_bytes());
                canon.extend_from_slice(req_body);
                Self::fingerprint(&key, DOMAIN_REQ, &canon)
            };
            if guard.ring.len() >= DIVERGENCE_RING_CAPACITY {
                guard.ring.pop_front();
            }
            let seq = guard.next_seq;
            guard.next_seq = guard.next_seq.wrapping_add(1).max(1);
            guard.ring.push_back(DivergenceRecord {
                seq,
                route,
                verdict,
                order_kind,
                generation,
                request_fp,
                resp_fp_a,
                resp_fp_b,
            });
        }
        verdict
    }
}

impl Drop for Comparator {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.inner.lock() {
            wipe_key(&mut guard.key);
            guard.ring.clear();
        }
    }
}

// --- Projections (§ 5.2, hors request/delay/liens/modifications) ------------

struct PersonProj {
    id_fp: [u8; 32],
    score_bits: Option<u64>,
}

struct SearchProj {
    total: u64,
    page: Option<u64>,
    size: Option<u64>,
    persons: Vec<PersonProj>,
    resp_fp: [u8; 32],
}

struct AggProj {
    total: u64,
    cardinality: Vec<([u8; 32], u64)>,
    buckets: Vec<([u8; 32], u64)>,
    resp_fp: [u8; 32],
}

enum Projection {
    Search(SearchProj),
    Agg(AggProj),
}

impl Projection {
    fn resp_fp(&self) -> [u8; 32] {
        match self {
            Projection::Search(p) => p.resp_fp,
            Projection::Agg(p) => p.resp_fp,
        }
    }
}

/// Extrait l'objet `response` en refusant toute erreur métier cachée (§ 5.1) :
/// deux erreurs ne valent jamais deux réponses vides identiques.
fn extract_response(body: &[u8]) -> Result<Value, IndecisiveReason> {
    let val: Value = serde_json::from_slice(body).map_err(|_| IndecisiveReason::InvalidJson)?;
    let obj = val.as_object().ok_or(IndecisiveReason::MissingField)?;
    if has_hidden_error(obj) {
        return Err(IndecisiveReason::HiddenError);
    }
    let resp = obj
        .get("response")
        .and_then(Value::as_object)
        .ok_or(IndecisiveReason::MissingField)?;
    Ok(Value::Object(resp.clone()))
}

/// Vrai si la valeur racine `msg` signale une erreur métier cachée.
/// Forme réelle de `deces-backend` (vérifiée en `1227f92b`) : en HTTP 200,
/// `buildResult` remplace `request` par `{"msg": result.statusText, ...}` sur
/// échec moteur intercepté (`runRequest`, ex. `"Elasticsearch request failed"`),
/// avec une `response` vide (`total: 0, persons: []`). Les réponses 200 saines de
/// `search`/`id`/`agg` portent `request` et n'émettent jamais `msg` racine.
fn msg_is_hidden_error(v: &Value) -> bool {
    match v {
        Value::Null | Value::Bool(false) => false,
        Value::String(s) => !s.is_empty(),
        Value::Array(items) => !items.is_empty(),
        _ => true,
    }
}

fn has_hidden_error(obj: &serde_json::Map<String, Value>) -> bool {
    let is_err = |v: &Value| !v.is_null() && *v != Value::Bool(false);
    if obj.get("msg").is_some_and(msg_is_hidden_error) {
        return true;
    }
    if obj.get("error").is_some_and(is_err) {
        return true;
    }
    if let Some(resp) = obj.get("response").and_then(Value::as_object) {
        if resp.get("error").is_some_and(is_err) {
            return true;
        }
    }
    false
}

fn extract_total(resp: &Value) -> Result<u64, IndecisiveReason> {
    match resp.get("total") {
        Some(Value::Number(n)) => n.as_u64().ok_or(IndecisiveReason::MissingField),
        Some(Value::Object(o)) => o
            .get("value")
            .and_then(Value::as_u64)
            .ok_or(IndecisiveReason::MissingField),
        _ => Err(IndecisiveReason::MissingField),
    }
}

fn person_id(person: &Value) -> Option<String> {
    if let Some(s) = person.get("id").and_then(Value::as_str) {
        if !s.is_empty() {
            return Some(s.to_string());
        }
    }
    if let Some(s) = person
        .get("_source")
        .and_then(|v| v.get("UID"))
        .and_then(Value::as_str)
    {
        if !s.is_empty() {
            return Some(s.to_string());
        }
    }
    if let Some(s) = person.get("UID").and_then(Value::as_str) {
        if !s.is_empty() {
            return Some(s.to_string());
        }
    }
    None
}

fn person_score_bits(person: &Value) -> Option<u64> {
    person
        .get("score")
        .or_else(|| person.get("_score"))
        .and_then(Value::as_f64)
        .map(f64::to_bits)
}

fn project_search(key: &[u8; 32], body: &[u8]) -> Result<SearchProj, IndecisiveReason> {
    let resp = extract_response(body)?;
    let total = extract_total(&resp)?;
    let page = resp.get("page").and_then(Value::as_u64);
    let size = resp.get("size").and_then(Value::as_u64);
    let persons_arr = resp
        .get("persons")
        .and_then(Value::as_array)
        .ok_or(IndecisiveReason::MissingField)?;
    let mut persons = Vec::with_capacity(persons_arr.len());
    for person in persons_arr {
        let id = person_id(person).ok_or(IndecisiveReason::MissingField)?;
        persons.push(PersonProj {
            id_fp: Comparator::fingerprint(key, DOMAIN_UID, id.as_bytes()),
            score_bits: person_score_bits(person),
        });
    }
    let mut canon: Vec<u8> = Vec::with_capacity(24 + persons.len() * 40);
    canon.extend_from_slice(&total.to_be_bytes());
    canon.extend_from_slice(&page.unwrap_or(u64::MAX).to_be_bytes());
    canon.extend_from_slice(&size.unwrap_or(u64::MAX).to_be_bytes());
    canon.extend_from_slice(&(persons.len() as u64).to_be_bytes());
    for p in &persons {
        canon.extend_from_slice(&p.id_fp);
        canon.extend_from_slice(&p.score_bits.unwrap_or(u64::MAX).to_be_bytes());
    }
    Ok(SearchProj {
        total,
        page,
        size,
        persons,
        resp_fp: Comparator::fingerprint(key, DOMAIN_RESP, &canon),
    })
}

/// Sérialisation canonique d'une clé d'agrégat (clés d'objet triées récursivement).
fn canonical_json(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_string()),
        Value::Array(items) => {
            let parts: Vec<String> = items.iter().map(canonical_json).collect();
            format!("[{}]", parts.join(","))
        }
        Value::Object(obj) => {
            let mut keys: Vec<&String> = obj.keys().collect();
            keys.sort();
            let parts: Vec<String> = keys
                .iter()
                .map(|k| {
                    format!(
                        "{}:{}",
                        serde_json::to_string(k.as_str()).unwrap_or_else(|_| "\"\"".to_string()),
                        canonical_json(&obj[*k])
                    )
                })
                .collect();
            format!("{{{}}}", parts.join(","))
        }
    }
}

fn project_agg(key: &[u8; 32], body: &[u8]) -> Result<AggProj, IndecisiveReason> {
    let resp = extract_response(body)?;
    let total = extract_total(&resp)?;
    let mut cardinality: Vec<([u8; 32], u64)> = Vec::new();
    if let Some(card_obj) = resp.get("cardinality").and_then(Value::as_object) {
        for (k, v) in card_obj {
            let count = v.as_u64().ok_or(IndecisiveReason::MissingField)?;
            cardinality.push((Comparator::fingerprint(key, DOMAIN_AGGKEY, k.as_bytes()), count));
        }
    }
    cardinality.sort();
    let buckets_arr = resp
        .get("aggregations")
        .and_then(Value::as_array)
        .ok_or(IndecisiveReason::MissingField)?;
    let mut buckets: Vec<([u8; 32], u64)> = Vec::with_capacity(buckets_arr.len());
    for bucket in buckets_arr {
        let key_val = bucket.get("key").ok_or(IndecisiveReason::MissingField)?;
        let canon = canonical_json(key_val);
        let count = bucket
            .get("doc_count")
            .and_then(Value::as_u64)
            .ok_or(IndecisiveReason::MissingField)?;
        buckets.push((Comparator::fingerprint(key, DOMAIN_AGGKEY, canon.as_bytes()), count));
    }
    buckets.sort();
    let mut canon: Vec<u8> = Vec::new();
    canon.extend_from_slice(&total.to_be_bytes());
    canon.extend_from_slice(&(cardinality.len() as u64).to_be_bytes());
    for (fp, count) in &cardinality {
        canon.extend_from_slice(fp);
        canon.extend_from_slice(&count.to_be_bytes());
    }
    canon.extend_from_slice(&(buckets.len() as u64).to_be_bytes());
    for (fp, count) in &buckets {
        canon.extend_from_slice(fp);
        canon.extend_from_slice(&count.to_be_bytes());
    }
    Ok(AggProj {
        total,
        cardinality,
        buckets,
        resp_fp: Comparator::fingerprint(key, DOMAIN_RESP, &canon),
    })
}

fn project(key: &[u8; 32], route: CopyRoute, body: &[u8]) -> Result<Projection, IndecisiveReason> {
    match route {
        CopyRoute::GetSearch | CopyRoute::PostSearch | CopyRoute::GetId => {
            Ok(Projection::Search(project_search(key, body)?))
        }
        CopyRoute::GetAgg | CopyRoute::PostAgg => Ok(Projection::Agg(project_agg(key, body)?)),
    }
}

// --- Qualification (§ 5.3) ---------------------------------------------------

/// Rend (verdict, ordre éventuel, empreinte réponse A, empreinte réponse B).
/// Empreintes nulles (zéro) si la projection a échoué et le verdict est indécis.
fn compare_bodies(
    key: &[u8; 32],
    route: CopyRoute,
    a_body: &[u8],
    b_body: &[u8],
) -> (Verdict, Option<OrderKind>, [u8; 32], [u8; 32]) {
    let proj_a = match project(key, route, a_body) {
        Ok(p) => p,
        Err(_) => return (Verdict::Indecisive, None, [0u8; 32], [0u8; 32]),
    };
    let proj_b = match project(key, route, b_body) {
        Ok(p) => p,
        Err(_) => return (Verdict::Indecisive, None, proj_a.resp_fp(), [0u8; 32]),
    };
    let (verdict, order_kind) = match (&proj_a, &proj_b) {
        (Projection::Search(a), Projection::Search(b)) => classify_search(a, b),
        (Projection::Agg(a), Projection::Agg(b)) => (classify_agg(a, b), None),
        // Même route des deux côtés : ce cas est unreachable par construction.
        _ => (Verdict::Indecisive, None),
    };
    (verdict, order_kind, proj_a.resp_fp(), proj_b.resp_fp())
}

fn classify_agg(a: &AggProj, b: &AggProj) -> Verdict {
    if a.total == b.total && a.cardinality == b.cardinality && a.buckets == b.buckets {
        Verdict::Conformant
    } else {
        Verdict::Aggregate
    }
}

fn classify_search(a: &SearchProj, b: &SearchProj) -> (Verdict, Option<OrderKind>) {
    // 1. Total et métadonnées de réponse (page/taille si présentes des deux côtés).
    let page_differs = a.page.is_some() && b.page.is_some() && a.page != b.page;
    let size_differs = a.size.is_some() && b.size.is_some() && a.size != b.size;
    if a.total != b.total || page_differs || size_differs {
        return (Verdict::Total, None);
    }

    // 2. Personnes : multiensemble des empreintes d'UID avec multiplicités (§ 5.2).
    let mut multiset_a: Vec<[u8; 32]> = a.persons.iter().map(|p| p.id_fp).collect();
    let mut multiset_b: Vec<[u8; 32]> = b.persons.iter().map(|p| p.id_fp).collect();
    multiset_a.sort();
    multiset_b.sort();
    if multiset_a != multiset_b {
        return (Verdict::Persons, None);
    }

    // Même multiensemble à partir d'ici : longueur réelle identique.
    let seq_a: Vec<[u8; 32]> = a.persons.iter().map(|p| p.id_fp).collect();
    let seq_b: Vec<[u8; 32]> = b.persons.iter().map(|p| p.id_fp).collect();
    let all_scores_both = a.persons.iter().chain(b.persons.iter()).all(|p| p.score_bits.is_some());

    if seq_a == seq_b {
        // 3a. Même séquence : seule une note différente peut diverger.
        if all_scores_both {
            let scores_differ = a
                .persons
                .iter()
                .zip(b.persons.iter())
                .any(|(pa, pb)| pa.score_bits != pb.score_bits);
            if scores_differ {
                return (Verdict::Score, None);
            }
        }
        return (Verdict::Conformant, None);
    }

    // 3b. Séquence différente, multiensemble égal : l'ordre prime sur la note
    // (§ 5.3 : ordre strict → permutation à égalité → score). Une inversion
    // d'ordre strict est donc qualifiée `Order(Strict)` même si le moindre écart
    // flottant BM25 (ex. 1e-6) fait aussi diverger les notes par personne ;
    // `Score` ne prime qu'à séquence identique (3a ci-dessus).
    if all_scores_both {
        // Permutation à égalité si B ne permute que des ex æquo de A :
        // la suite des notes (lue via la table A UID->note) reste identique.
        let kind = if is_tie_permutation(a, b) {
            OrderKind::TiePermutation
        } else {
            OrderKind::Strict
        };
        return (Verdict::Order(kind), Some(kind));
    }

    // Notes absentes d'au moins un côté : ordre strict sur la séquence seule.
    (Verdict::Order(OrderKind::Strict), Some(OrderKind::Strict))
}

/// Vrai si la séquence B ne permute que des personnes de notes égales dans A.
/// Faux (repli ordre strict) en cas d'UID dupliqué à notes différentes dans A.
fn is_tie_permutation(a: &SearchProj, b: &SearchProj) -> bool {
    let mut score_by_id: HashMap<[u8; 32], u64> = HashMap::with_capacity(a.persons.len());
    for p in &a.persons {
        let score = match p.score_bits {
            Some(s) => s,
            None => return false,
        };
        match score_by_id.get(&p.id_fp) {
            Some(&existing) if existing != score => return false,
            _ => {
                score_by_id.insert(p.id_fp, score);
            }
        }
    }
    let a_scores: Vec<u64> = a.persons.iter().map(|p| p.score_bits.unwrap_or(0)).collect();
    let b_scores_via_a: Vec<u64> = b
        .persons
        .iter()
        .map(|p| score_by_id.get(&p.id_fp).copied().unwrap_or(0))
        .collect();
    a_scores == b_scores_via_a
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(bytes: &[u8; 32]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    fn test_comparator() -> Comparator {
        Comparator::with_key_for_tests([7u8; 32], DEFAULT_KEY_WINDOW)
    }

    fn search_body(total: u64, persons: &[(&str, Option<f64>)]) -> Vec<u8> {
        let persons_json: Vec<Value> = persons
            .iter()
            .map(|(id, score)| match score {
                Some(s) => serde_json::json!({"id": id, "score": s}),
                None => serde_json::json!({"id": id}),
            })
            .collect();
        serde_json::to_vec(&serde_json::json!({
            "request": {"q": "do-not-project"},
            "response": {"total": total, "page": 1, "size": 20, "delay": 3, "persons": persons_json}
        }))
        .unwrap()
    }

    fn compare_search(cmp: &Comparator, a: &[u8], b: &[u8]) -> Verdict {
        cmp.compare(
            CopyRoute::GetSearch,
            &Method::GET,
            "/deces/api/v1/search?q=x",
            &[],
            1,
            a,
            b,
        )
    }

    #[test]
    fn sha256_and_hmac_match_public_vectors() {
        // Vecteurs vérifiés indépendamment avec Python hashlib/hmac (oracle externe).
        assert_eq!(
            hex(&sha256(b"")),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            hex(&sha256(b"abc")),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            hex(&hmac_sha256(b"key", &[b"The quick brown fox jumps over the lazy dog"])),
            "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8"
        );
        assert_eq!(
            hex(&hmac_sha256(&[0x0bu8; 20], &[b"Hi There"])),
            "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
        );
    }

    #[test]
    fn identical_search_responses_are_conformant() {
        let cmp = test_comparator();
        let body = search_body(2, &[("AAAAAAAAAAAA", Some(10.0)), ("BBBBBBBBBBBB", Some(5.0))]);
        assert_eq!(compare_search(&cmp, &body, &body), Verdict::Conformant);
        assert_eq!(cmp.ring_len(), 0, "aucune divergence ne doit entrer dans le tampon");
    }

    #[test]
    fn different_persons_at_equal_total_is_persons_verdict() {
        let cmp = test_comparator();
        let a = search_body(2, &[("AAAAAAAAAAAA", Some(10.0)), ("BBBBBBBBBBBB", Some(5.0))]);
        let b = search_body(2, &[("AAAAAAAAAAAA", Some(10.0)), ("CCCCCCCCCCCC", Some(5.0))]);
        assert_eq!(compare_search(&cmp, &a, &b), Verdict::Persons);
        assert_eq!(cmp.ring_len(), 1);
    }

    #[test]
    fn total_mismatch_is_total_verdict_even_with_same_persons() {
        let cmp = test_comparator();
        let a = search_body(2, &[("AAAAAAAAAAAA", Some(10.0))]);
        let b = search_body(3, &[("AAAAAAAAAAAA", Some(10.0))]);
        assert_eq!(compare_search(&cmp, &a, &b), Verdict::Total);
    }

    #[test]
    fn strict_order_difference_is_order_verdict() {
        let cmp = test_comparator();
        let a = search_body(2, &[("AAAAAAAAAAAA", Some(10.0)), ("BBBBBBBBBBBB", Some(5.0))]);
        let b = search_body(2, &[("BBBBBBBBBBBB", Some(5.0)), ("AAAAAAAAAAAA", Some(10.0))]);
        assert_eq!(
            compare_search(&cmp, &a, &b),
            Verdict::Order(OrderKind::Strict)
        );
        let ring = cmp.ring_snapshot();
        assert_eq!(ring.len(), 1);
        assert_eq!(ring[0].order_kind(), Some(OrderKind::Strict));
        assert_eq!(ring[0].verdict(), Verdict::Order(OrderKind::Strict));
    }

    #[test]
    fn tie_permutation_at_equal_scores_is_order_with_tie_kind() {
        let cmp = test_comparator();
        let a = search_body(2, &[("AAAAAAAAAAAA", Some(10.0)), ("BBBBBBBBBBBB", Some(10.0))]);
        let b = search_body(2, &[("BBBBBBBBBBBB", Some(10.0)), ("AAAAAAAAAAAA", Some(10.0))]);
        assert_eq!(
            compare_search(&cmp, &a, &b),
            Verdict::Order(OrderKind::TiePermutation)
        );
        let ring = cmp.ring_snapshot();
        assert_eq!(ring.len(), 1);
        assert_eq!(ring[0].order_kind(), Some(OrderKind::TiePermutation));
        assert_eq!(
            ring[0].verdict(),
            Verdict::Order(OrderKind::TiePermutation)
        );
    }

    #[test]
    fn score_difference_at_same_sequence_is_score_verdict() {
        let cmp = test_comparator();
        let a = search_body(1, &[("AAAAAAAAAAAA", Some(10.0))]);
        let b = search_body(1, &[("AAAAAAAAAAAA", Some(9.0))]);
        assert_eq!(compare_search(&cmp, &a, &b), Verdict::Score);
    }

    #[test]
    fn aggregate_responses_compare_by_canonical_buckets() {
        let cmp = test_comparator();
        let a = br#"{"response":{"total":100,"cardinality":{"sex":2},"aggregations":[{"key":"F","doc_count":60},{"key":"M","doc_count":40}],"delay":7}}"#;
        let same = br#"{"response":{"total":100,"cardinality":{"sex":2},"aggregations":[{"key":"M","doc_count":40},{"key":"F","doc_count":60}]}}"#;
        let different = br#"{"response":{"total":100,"cardinality":{"sex":2},"aggregations":[{"key":"F","doc_count":61},{"key":"M","doc_count":40}]}}"#;
        let verdict = |b: &[u8]| {
            cmp.compare(
                CopyRoute::GetAgg,
                &Method::GET,
                "/deces/api/v1/agg?aggs=sex",
                &[],
                1,
                a,
                b,
            )
        };
        assert_eq!(verdict(same), Verdict::Conformant, "l'ordre des buckets ne compte pas");
        assert_eq!(verdict(different), Verdict::Aggregate);
    }

    #[test]
    fn undecidable_shapes_are_indecisive_and_not_recorded() {
        let cmp = test_comparator();
        let good = search_body(1, &[("AAAAAAAAAAAA", Some(1.0))]);
        // JSON invalide côté B
        assert_eq!(compare_search(&cmp, &good, b"not-json"), Verdict::Indecisive);
        // Réponse absente (mock {"ok":true} du socle)
        assert_eq!(compare_search(&cmp, &good, br#"{"ok":true}"#), Verdict::Indecisive);
        // Erreur métier cachée des deux côtés : jamais deux vides « identiques »
        let hidden = br#"{"error":"boom","response":{"total":0,"persons":[]}}"#;
        assert_eq!(compare_search(&cmp, hidden, hidden), Verdict::Indecisive);
        // Personne sans identifiant projetable
        let no_id = br#"{"response":{"total":1,"persons":[{"score":1.0}]}}"#;
        assert_eq!(compare_search(&cmp, &good, no_id), Verdict::Indecisive);
        assert_eq!(cmp.ring_len(), 0, "les indécis n'entrent pas dans le tampon de divergences");
    }

    #[test]
    fn ring_is_bounded_to_256_and_carries_no_raw_values() {
        let cmp = test_comparator();
        let a = search_body(1, &[("AAAAAAAAAAAA", Some(1.0))]);
        let b = search_body(1, &[("ZZZZZZZZZZZZ", Some(1.0))]);
        for _ in 0..300 {
            assert_eq!(compare_search(&cmp, &a, &b), Verdict::Persons);
        }
        assert_eq!(cmp.ring_len(), DIVERGENCE_RING_CAPACITY);
        let ring = cmp.ring_snapshot();
        assert_eq!(ring.first().unwrap().seq(), 45, "les 44 plus anciennes sont évincées");
        assert_eq!(ring.last().unwrap().seq(), 300);
        let dbg = format!("{:?}", ring.last().unwrap());
        assert!(!dbg.contains("AAAAAAAAAAAA"), "aucun UID brut dans le Debug : {dbg}");
        assert!(!dbg.contains("do-not-project"));
        assert!(dbg.contains("<redacted>"), "empreintes rédigées dans le Debug : {dbg}");
    }

    #[test]
    fn key_rotation_purges_ring_and_changes_fingerprints() {
        let cmp = test_comparator();
        let a = search_body(1, &[("AAAAAAAAAAAA", Some(1.0))]);
        let b = search_body(1, &[("ZZZZZZZZZZZZ", Some(1.0))]);
        assert_eq!(compare_search(&cmp, &a, &b), Verdict::Persons);
        let before = cmp.ring_snapshot()[0].request_fp();

        cmp.rotate_now();
        assert_eq!(cmp.ring_len(), 0, "rotation = purge du tampon (§ 5.4)");

        assert_eq!(compare_search(&cmp, &a, &b), Verdict::Persons);
        let after = cmp.ring_snapshot()[0].request_fp();
        assert_ne!(before, after, "nouvelle clé = nouvelles empreintes");
    }

    #[test]
    fn domains_are_separated_and_key_never_exposed() {
        let key = [42u8; 32];
        let cmp = Comparator::with_key_for_tests(key, DEFAULT_KEY_WINDOW);
        let uid_fp = Comparator::fingerprint(&key, DOMAIN_UID, b"AAAAAAAAAAAA");
        let agg_fp = Comparator::fingerprint(&key, DOMAIN_AGGKEY, b"AAAAAAAAAAAA");
        let req_fp = Comparator::fingerprint(&key, DOMAIN_REQ, b"AAAAAAAAAAAA");
        assert_ne!(uid_fp, agg_fp);
        assert_ne!(uid_fp, req_fp);
        assert_ne!(agg_fp, req_fp);

        let dbg = format!("{cmp:?}");
        assert!(dbg.contains("<redacted>"));
        assert!(!dbg.contains(&hex(&key)), "la clé ne doit jamais apparaître : {dbg}");
    }

    #[test]
    fn real_buildresult_msg_error_is_indecisive_never_conformant() {
        // Forme réelle de deces-backend en HTTP 200 sur échec moteur intercepté
        // par runRequest (1227f92b, B/models/result.ts:242-254) : racine `msg`,
        // aucun champ `error`, `request` remplacé, réponse vide.
        let cmp = test_comparator();
        let hidden = br#"{"msg":"Elasticsearch request failed","response":{"total":0,"maxScoreES":0,"size":20,"page":1,"delay":0,"persons":[]}}"#;
        let good = search_body(0, &[]);
        // Deux erreurs cachées des deux côtés : jamais deux vides « identiques ».
        assert_eq!(compare_search(&cmp, hidden, hidden), Verdict::Indecisive);
        // Un seul côté en erreur cachée : indécis, pas fausse divergence.
        assert_eq!(compare_search(&cmp, hidden, &good), Verdict::Indecisive);
        assert_eq!(compare_search(&cmp, &good, hidden), Verdict::Indecisive);
        assert_eq!(cmp.ring_len(), 0, "les indécis n'entrent pas dans le tampon");
        // Un `msg` vide ou nul n'est pas un signal d'erreur : comparaison normale.
        let empty_msg = br#"{"msg":"","response":{"total":0,"persons":[]}}"#;
        assert_eq!(compare_search(&cmp, &good, empty_msg), Verdict::Conformant);
    }

    #[test]
    fn strict_order_inversion_with_tiny_score_drift_is_order_strict_not_score() {
        // § 5.3 : l'ordre strict prime sur la note. Le moindre écart flottant BM25
        // (1e-6) par personne ne doit pas masquer une inversion d'ordre strict.
        let cmp = test_comparator();
        let a = search_body(
            2,
            &[("AAAAAAAAAAAA", Some(10.0)), ("BBBBBBBBBBBB", Some(5.0))],
        );
        let b = search_body(
            2,
            &[
                ("BBBBBBBBBBBB", Some(5.000001)),
                ("AAAAAAAAAAAA", Some(10.000001)),
            ],
        );
        assert_eq!(
            compare_search(&cmp, &a, &b),
            Verdict::Order(OrderKind::Strict)
        );
        let ring = cmp.ring_snapshot();
        assert_eq!(ring.len(), 1);
        assert_eq!(ring[0].order_kind(), Some(OrderKind::Strict));
    }

    #[test]
    fn tie_permutation_with_tiny_score_drift_is_order_tie_not_score() {
        // § 5.3 : permutation à égalité avant score. B ne permute que des ex æquo
        // de A (notes lues via A identiques) malgré une dérive flottante de 1e-6.
        let cmp = test_comparator();
        let a = search_body(
            2,
            &[("AAAAAAAAAAAA", Some(10.0)), ("BBBBBBBBBBBB", Some(10.0))],
        );
        let b = search_body(
            2,
            &[
                ("BBBBBBBBBBBB", Some(10.000001)),
                ("AAAAAAAAAAAA", Some(10.000001)),
            ],
        );
        assert_eq!(
            compare_search(&cmp, &a, &b),
            Verdict::Order(OrderKind::TiePermutation)
        );
    }

    #[test]
    fn generation_change_rotates_key_and_purges_ring() {
        // § 5.4 branché à l'exécution : un saut de génération de copie tourne la
        // clé et purge le tampon, sans appel explicite à `rotate_now`.
        let cmp = test_comparator();
        let a = search_body(1, &[("AAAAAAAAAAAA", Some(1.0))]);
        let b = search_body(1, &[("ZZZZZZZZZZZZ", Some(1.0))]);
        let compare_gen = |generation: u64, x: &[u8], y: &[u8]| {
            cmp.compare(
                CopyRoute::GetSearch,
                &Method::GET,
                "/deces/api/v1/search?q=x",
                &[],
                generation,
                x,
                y,
            )
        };
        assert_eq!(compare_gen(1, &a, &b), Verdict::Persons);
        assert_eq!(cmp.ring_len(), 1);
        let before = cmp.ring_snapshot()[0].request_fp();

        // Première comparaison de la génération 2 (conforme) : purge immédiate.
        assert_eq!(compare_gen(2, &a, &a), Verdict::Conformant);
        assert_eq!(cmp.ring_len(), 0, "saut de génération = purge du tampon");

        // Nouvelle divergence en génération 2 : empreintes sous la nouvelle clé.
        assert_eq!(compare_gen(2, &a, &b), Verdict::Persons);
        assert_eq!(cmp.ring_len(), 1);
        let after = cmp.ring_snapshot()[0].request_fp();
        assert_ne!(before, after, "nouvelle génération = nouvelle clé");
    }

    #[test]
    fn excluded_fields_do_not_affect_verdict() {
        // request/delay/liens/modifications exclus de la projection (§ 5.2)
        let cmp = test_comparator();
        let with_extra = br#"{"request":{"q":"someone"},"response":{"total":1,"delay":99,"persons":[{"id":"AAAAAAAAAAAA","score":2.0,"links":{"x":1},"modifications":[{"author":"someone"}]}]}}"#;
        let plain = br#"{"response":{"total":1,"persons":[{"id":"AAAAAAAAAAAA","score":2.0}]}}"#;
        assert_eq!(compare_search(&cmp, with_extra, plain), Verdict::Conformant);
    }
}
