use std::sync::atomic::{AtomicU64, AtomicU8, Ordering};
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use http::header::HeaderValue;
use http::{HeaderMap, Method, Request, StatusCode, Uri};
use http_body_util::{BodyExt, Full, Limited};
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::client::legacy::Client;
use hyper_util::rt::{TokioExecutor, TokioTimer};
use serde_json::Value;
use tokio::sync::{mpsc, Notify, OwnedSemaphorePermit, Semaphore};
use tokio::time::Instant;

use crate::circuit::{AdmitOutcome, CircuitBreaker, QueueShedReason};
use crate::comparator::Comparator;
use crate::config::Config;
use crate::metrics::Metrics;
use crate::policy::{self, CopyRoute};

/// Travail de copie asynchrone détaché : ne détient AUCUNE référence vers la connexion client
/// ni vers le flux A (v6.1 § 2, § 4.1, § 4.2).
pub struct CopyJob {
    pub method: Method,
    pub path_and_query: String,
    pub route: CopyRoute,
    pub req_body: Bytes,
    pub a_resp_headers: HeaderMap,
    pub a_resp_body: Bytes,
    pub generation: u64,
    pub deadline: Instant,
}

struct AdmittedCopy {
    job: CopyJob,
    permit: OwnedSemaphorePermit,
    is_probe: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum B429Class {
    Queue(QueueShedReason),
    Memory,
    UnknownFault,
}

/// Classification des `429 Too Many Requests` venant de B / `surch` (v6.1 § 4.2 + R3) :
/// - `X-Copy-Shed: queue` ou `es_rejected_execution_exception` (`queue_full`, `queue_bytes`,
///   `queue_wait` / `queue wait limit`) => délestage hors coupe-circuit de panne.
/// - `X-Copy-Shed: memory` ou `circuit_breaking_exception` / `memory_limit` => arrêt mémoire immédiat.
pub fn classify_429(headers: &HeaderMap, body: &[u8]) -> B429Class {
    let shed_hdr = headers
        .get("x-copy-shed")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_ascii_lowercase());

    if let Some(ref hdr) = shed_hdr {
        if hdr == "memory" || hdr == "memory_limit" {
            return B429Class::Memory;
        }
        if hdr == "queue_wait" {
            return B429Class::Queue(QueueShedReason::QueueWait);
        }
        if hdr == "queue_bytes" {
            return B429Class::Queue(QueueShedReason::QueueBytes);
        }
        if hdr == "queue_full" {
            return B429Class::Queue(QueueShedReason::QueueFull);
        }
    }

    let parsed = serde_json::from_slice::<Value>(body).ok();
    let (err_type, err_reason) = extract_es_error_fields(parsed.as_ref());

    let type_lower = err_type.map(|s| s.to_ascii_lowercase());
    let reason_lower = err_reason.map(|s| s.to_ascii_lowercase());

    if matches!(type_lower.as_deref(), Some("circuit_breaking_exception"))
        || reason_lower
            .as_deref()
            .is_some_and(|r| r.contains("memory_limit") || r.contains("memory limit"))
    {
        return B429Class::Memory;
    }

    let is_queue_shed = matches!(shed_hdr.as_deref(), Some("queue"))
        || matches!(
            type_lower.as_deref(),
            Some("es_rejected_execution_exception")
        );

    if is_queue_shed {
        if let Some(ref r) = reason_lower {
            if r.contains("queue_wait") || r.contains("queue wait") {
                return B429Class::Queue(QueueShedReason::QueueWait);
            }
            if r.contains("queue_bytes") || r.contains("queue bytes") {
                return B429Class::Queue(QueueShedReason::QueueBytes);
            }
        }
        return B429Class::Queue(QueueShedReason::QueueFull);
    }

    B429Class::UnknownFault
}

fn extract_es_error_fields(val: Option<&Value>) -> (Option<&str>, Option<&str>) {
    let Some(obj) = val.and_then(Value::as_object) else {
        return (None, None);
    };
    if let Some(err_obj) = obj.get("error").and_then(Value::as_object) {
        let ty = err_obj.get("type").and_then(Value::as_str);
        let reason = err_obj.get("reason").and_then(Value::as_str);
        if ty.is_some() || reason.is_some() {
            return (ty, reason);
        }
        if let Some(root) = err_obj
            .get("root_cause")
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())
            .and_then(Value::as_object)
        {
            return (
                root.get("type").and_then(Value::as_str),
                root.get("reason").and_then(Value::as_str),
            );
        }
    }
    (
        obj.get("type").and_then(Value::as_str),
        obj.get("reason").and_then(Value::as_str),
    )
}

/// Exécuteur détaché de copies bornées vers B :
/// - `Semaphore::try_acquire_owned` (`copy_max_inflight`, défaut 4)
/// - canal borné `mpsc::Sender::try_send` (`copy_queue_capacity`, défaut 4)
/// - `timeout_at` monotone (`b_total_timeout`, défaut 750 ms)
/// - client HTTP/1.1 dédié totalement isolé de A, zéro relance.
pub struct CopyDispatcher {
    tx: Option<mpsc::Sender<AdmittedCopy>>,
    permits: Arc<Semaphore>,
    circuit: Arc<CircuitBreaker>,
    metrics: Arc<Metrics>,
    copy_percent: Arc<AtomicU8>,
    generation: Arc<AtomicU64>,
    stop_notify: Arc<Notify>,
    b_total_timeout: Duration,
    /// Comparateur § 5 partagé avec la tâche worker : conservé ici pour brancher
    /// la rotation de clé/purge du tampon sur `copy_stop` et les changements de
    /// génération (§ 5.4), au lieu d'une variable locale éphémère au spawn.
    comparator: Arc<Comparator>,
}

impl CopyDispatcher {
    pub fn spawn(
        config: &Config,
        circuit: Arc<CircuitBreaker>,
        metrics: Arc<Metrics>,
        copy_percent: Arc<AtomicU8>,
        generation: Arc<AtomicU64>,
        stop_notify: Arc<Notify>,
    ) -> Arc<Self> {
        let permits = Arc::new(Semaphore::new(config.copy_max_inflight));
        let b_total_timeout = config.b_total_timeout;
        let comparator = Arc::new(Comparator::new());

        let tx = if let Some(b_base_uri) = config.upstream_b_url.clone() {
            let (tx, mut rx) = mpsc::channel::<AdmittedCopy>(config.copy_queue_capacity);

            let mut connector = HttpConnector::new();
            connector.enforce_http(true);
            connector.set_nodelay(true);
            connector.set_connect_timeout(Some(config.b_connect_timeout));

            let client_b: Client<HttpConnector, Full<Bytes>> =
                Client::builder(TokioExecutor::new())
                    .timer(TokioTimer::new())
                    .pool_timer(TokioTimer::new())
                    .pool_max_idle_per_host(config.copy_max_inflight)
                    .retry_canceled_requests(false)
                    .build(connector);

            let worker_circuit = Arc::clone(&circuit);
            let worker_metrics = Arc::clone(&metrics);
            let worker_generation = Arc::clone(&generation);
            let worker_stop = Arc::clone(&stop_notify);
            let worker_comparator = Arc::clone(&comparator);
            let auth_header = config.copy_auth_header.clone();
            let auth_token = config.copy_auth_token.clone();
            let max_resp_bytes = config.capture_max_resp_bytes;

            tokio::spawn(async move {
                while let Some(admitted) = rx.recv().await {
                    let client = client_b.clone();
                    let base = b_base_uri.clone();
                    let cb = Arc::clone(&worker_circuit);
                    let m = Arc::clone(&worker_metrics);
                    let gen_ref = Arc::clone(&worker_generation);
                    let stop_ref = Arc::clone(&worker_stop);
                    let cmp_ref = Arc::clone(&worker_comparator);
                    let hdr_name = auth_header.clone();
                    let hdr_tok = auth_token.clone();

                    tokio::spawn(async move {
                        let _permit = admitted.permit;
                        if gen_ref.load(Ordering::Acquire) != admitted.job.generation {
                            cb.release_unused_probe(admitted.is_probe);
                            return;
                        }

                        // Validation JSON de la paire dans l'exécuteur détaché (hors poll_frame, constat 4) :
                        // le dernier frame A est déjà parti au client sans attendre ce parsing.
                        if admitted.job.method == Method::POST
                            && policy::validate_post_copy_body(
                                admitted.job.route,
                                &admitted.job.req_body,
                            )
                            .is_err()
                        {
                            m.copy_refused_route.fetch_add(1, Ordering::Relaxed);
                            cb.release_unused_probe(admitted.is_probe);
                            return;
                        }

                        if !policy::is_valid_json_response_for_copy(
                            &admitted.job.a_resp_headers,
                            &admitted.job.a_resp_body,
                        ) {
                            cb.release_unused_probe(admitted.is_probe);
                            return;
                        }

                        m.copy_admitted.fetch_add(1, Ordering::Relaxed);
                        let _guard = InflightGuard::new(&m);
                        execute_one_copy(
                            client,
                            &base,
                            admitted.job,
                            admitted.is_probe,
                            &cb,
                            &m,
                            &gen_ref,
                            &stop_ref,
                            &hdr_name,
                            hdr_tok.as_deref(),
                            max_resp_bytes,
                            &cmp_ref,
                        )
                        .await;
                    });
                }
            });

            Some(tx)
        } else {
            None
        };

        Arc::new(Self {
            tx,
            permits,
            circuit,
            metrics,
            copy_percent,
            generation,
            stop_notify,
            b_total_timeout,
            comparator,
        })
    }

    pub fn deadline_from_now(&self) -> Instant {
        Instant::now() + self.b_total_timeout
    }

    pub fn is_enabled(&self) -> bool {
        self.tx.is_some()
    }

    /// Remise strictement non bloquante en O(1), sans attente ni allocation de tâche en cas de refus.
    pub fn try_dispatch(&self, job: CopyJob) {
        let Some(ref tx) = self.tx else {
            return;
        };
        if self.copy_percent.load(Ordering::Relaxed) == 0 {
            return;
        }
        if job.generation != self.generation.load(Ordering::Relaxed) {
            return;
        }

        let is_probe = match self.circuit.try_admit() {
            AdmitOutcome::Admitted { is_probe } => is_probe,
            AdmitOutcome::RejectedOpen
            | AdmitOutcome::RejectedHalfOpenBusy
            | AdmitOutcome::RejectedMemoryTripped => {
                self.metrics
                    .copy_rejected_circuit
                    .fetch_add(1, Ordering::Relaxed);
                return;
            }
        };

        let Ok(permit) = self.permits.clone().try_acquire_owned() else {
            self.circuit.release_unused_probe(is_probe);
            self.metrics.shed_y_permits.fetch_add(1, Ordering::Relaxed);
            return;
        };

        match tx.try_send(AdmittedCopy {
            job,
            permit,
            is_probe,
        }) {
            Ok(()) => {}
            Err(err) => {
                let rejected = err.into_inner();
                self.circuit.release_unused_probe(rejected.is_probe);
                drop(rejected.permit);
                self.metrics.shed_y_permits.fetch_add(1, Ordering::Relaxed);
            }
        }
    }

    /// Réveille les copies en vol après un changement de génération (reprise locale).
    pub fn notify_generation_changed(&self) {
        self.stop_notify.notify_waiters();
    }

    /// Comparateur § 5 partagé (diagnostic local/tests ; jamais exposé par HTTP).
    pub fn comparator(&self) -> &Arc<Comparator> {
        &self.comparator
    }

    /// Tourne la clé du comparateur et purge son tampon RAM (§ 5.4) : appelé sur
    /// `copy_stop` et sur tout changement de génération à l'exécution.
    pub fn rotate_comparator(&self) {
        self.comparator.rotate_now();
    }

    /// Déclenche l'arrêt immédiat des copies en vol (bouton 0 % § 8.2) et purge
    /// le tampon des divergences par rotation de clé (§ 5.4).
    pub fn stop_all_copies(&self) -> u64 {
        self.copy_percent.store(0, Ordering::Release);
        let next_gen = self.generation.fetch_add(1, Ordering::AcqRel) + 1;
        self.stop_notify.notify_waiters();
        self.comparator.rotate_now();
        next_gen
    }
}

struct InflightGuard<'a> {
    metrics: &'a Metrics,
}

impl<'a> InflightGuard<'a> {
    fn new(metrics: &'a Metrics) -> Self {
        metrics.record_inflight_enter();
        Self { metrics }
    }
}

impl Drop for InflightGuard<'_> {
    fn drop(&mut self) {
        self.metrics.record_inflight_exit();
    }
}

#[allow(clippy::too_many_arguments)]
async fn execute_one_copy(
    client: Client<HttpConnector, Full<Bytes>>,
    base_uri: &Uri,
    job: CopyJob,
    is_probe: bool,
    circuit: &CircuitBreaker,
    metrics: &Metrics,
    generation: &AtomicU64,
    stop_notify: &Notify,
    auth_header: &http::header::HeaderName,
    auth_token: Option<&str>,
    max_resp_bytes: usize,
    comparator: &Comparator,
) {
    if generation.load(Ordering::Acquire) != job.generation {
        circuit.release_unused_probe(is_probe);
        return;
    }

    let Some(target_uri) = build_upstream_uri(base_uri, &job.path_and_query) else {
        circuit.release_unused_probe(is_probe);
        return;
    };

    // Construction strictement minimisée vers B (§ 4.3.3 / § 5) :
    // JAMAIS de JWT utilisateur, Cookie, X-Forwarded-*, Referer, User-Agent ou IP.
    let mut req_builder = Request::builder()
        .method(job.method.clone())
        .uri(target_uri)
        .header(http::header::ACCEPT, HeaderValue::from_static("application/json"));

    if job.method == Method::POST {
        req_builder = req_builder.header(
            http::header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
    }

    if let Some(token) = auth_token {
        if let Ok(val) = HeaderValue::from_str(token) {
            req_builder = req_builder.header(auth_header.clone(), val);
        }
    }

    let Ok(req) = req_builder.body(Full::new(job.req_body.clone())) else {
        circuit.release_unused_probe(is_probe);
        return;
    };

    let deadline = job.deadline;
    let job_gen = job.generation;
    // Entrées du comparateur § 5 : réponses A et B déjà copiées, aucun appel
    // supplémentaire inventé (la variante de banc `_msearch` n'est pas branchée ici).
    let compare_route = job.route;
    let compare_method = job.method.clone();
    let compare_path = job.path_and_query.clone();
    let compare_req_body = job.req_body.clone();
    let compare_a_body = job.a_resp_body.clone();

    let stop_fut = async {
        loop {
            let notified = stop_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if generation.load(Ordering::Acquire) != job_gen {
                break;
            }
            notified.await;
            if generation.load(Ordering::Acquire) != job_gen {
                break;
            }
        }
    };

    let work_fut = tokio::time::timeout_at(deadline, async move {
        let resp = match client.request(req).await {
            Ok(r) => r,
            Err(_) => {
                metrics.b_errors_connect.fetch_add(1, Ordering::Relaxed);
                circuit.record_fault();
                return;
            }
        };

        let status = resp.status();
        let headers = resp.headers().clone();
        let limited = Limited::new(resp.into_body(), max_resp_bytes);
        let body_bytes = match limited.collect().await {
            Ok(collected) => collected.to_bytes(),
            Err(_) => {
                metrics
                    .b_errors_invalid_body
                    .fetch_add(1, Ordering::Relaxed);
                circuit.record_fault();
                return;
            }
        };

        if status == StatusCode::OK {
            if serde_json::from_slice::<Value>(&body_bytes).is_ok() {
                metrics.copy_completed.fetch_add(1, Ordering::Relaxed);
                // Comparaison § 5 dans le même budget monotone (750 ms incluses) :
                // un verdict de divergence n'est ni une panne B ni un échec circuit.
                let verdict = comparator.compare(
                    compare_route,
                    &compare_method,
                    &compare_path,
                    &compare_req_body,
                    job_gen,
                    &compare_a_body,
                    &body_bytes,
                );
                metrics.record_pair(verdict);
                circuit.record_success();
            } else {
                metrics
                    .b_errors_invalid_body
                    .fetch_add(1, Ordering::Relaxed);
                circuit.record_fault();
            }
        } else if status == StatusCode::TOO_MANY_REQUESTS {
            match classify_429(&headers, &body_bytes) {
                B429Class::Queue(reason) => {
                    metrics.record_surch_queue_shed(reason);
                    circuit.record_shed_queue();
                }
                B429Class::Memory => {
                    metrics.shed_surch_memory.fetch_add(1, Ordering::Relaxed);
                    circuit.record_memory_trip();
                }
                B429Class::UnknownFault => {
                    metrics.b_errors_5xx.fetch_add(1, Ordering::Relaxed);
                    circuit.record_fault();
                }
            }
        } else {
            metrics.b_errors_5xx.fetch_add(1, Ordering::Relaxed);
            circuit.record_fault();
        }
    });

    tokio::select! {
        biased;
        _ = stop_fut => {
            circuit.release_unused_probe(is_probe);
        }
        res = work_fut => {
            if res.is_err() {
                metrics.b_errors_timeout.fetch_add(1, Ordering::Relaxed);
                circuit.record_fault();
            }
        }
    }
}

pub fn build_upstream_uri(base: &Uri, path_and_query: &str) -> Option<Uri> {
    let scheme = base.scheme_str()?;
    let authority = base.authority()?.as_str();
    let full = format!("{scheme}://{authority}{path_and_query}");
    full.parse::<Uri>().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_all_three_surch_queue_shed_reasons_and_memory_trip() {
        let h_empty = HeaderMap::new();
        let mut h_queue = HeaderMap::new();
        h_queue.insert("x-copy-shed", HeaderValue::from_static("queue"));
        let mut h_mem = HeaderMap::new();
        h_mem.insert("x-copy-shed", HeaderValue::from_static("memory"));

        // R3 : queue_wait par corps surch littéral
        let body_wait = br#"{"error":{"type":"es_rejected_execution_exception","reason":"queue wait limit [150] ms"}}"#;
        assert_eq!(
            classify_429(&h_queue, body_wait),
            B429Class::Queue(QueueShedReason::QueueWait)
        );
        assert_eq!(
            classify_429(&h_empty, body_wait),
            B429Class::Queue(QueueShedReason::QueueWait)
        );

        let body_full =
            br#"{"error":{"type":"es_rejected_execution_exception","reason":"queue_full"}}"#;
        assert_eq!(
            classify_429(&h_queue, body_full),
            B429Class::Queue(QueueShedReason::QueueFull)
        );

        let body_bytes =
            br#"{"error":{"type":"es_rejected_execution_exception","reason":"queue_bytes exceeded"}}"#;
        assert_eq!(
            classify_429(&h_queue, body_bytes),
            B429Class::Queue(QueueShedReason::QueueBytes)
        );

        let body_mem =
            br#"{"error":{"type":"circuit_breaking_exception","reason":"memory_limit exceeded"}}"#;
        assert_eq!(classify_429(&h_empty, body_mem), B429Class::Memory);
        assert_eq!(classify_429(&h_mem, b"{}"), B429Class::Memory);
    }
}
