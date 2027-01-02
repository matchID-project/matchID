use std::collections::HashSet;
use std::convert::Infallible;
use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::task::{Context, Poll};
use std::time::Duration;

use bytes::Bytes;
use http::header::HeaderName;
use http::{HeaderMap, Method, Request, Response, StatusCode, Uri};
use http_body::Body;
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Incoming;
use hyper::rt::{Read as HyperRead, ReadBufCursor, Write as HyperWrite};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::client::legacy::connect::{Connected, Connection, HttpConnector};
use hyper_util::client::legacy::Client;
use hyper_util::rt::{TokioExecutor, TokioIo, TokioTimer};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{oneshot, Notify, Semaphore};
use tower_service::Service;

use crate::circuit::CircuitBreaker;
use crate::config::Config;
use crate::copy_worker::{build_upstream_uri, CopyDispatcher};
use crate::metrics::{Metrics, MetricsSnapshot};
use crate::policy::{self, CopyDecision, IngressRoute};
use crate::tee_body::{
    OutgoingBody, RequestCaptureState, RequestTeeBody, ResponseCaptureContext, ResponseTeeBody,
    StreamError, TimedIncomingBody, TimeoutKind, UpstreamRequestBody,
};

const HOP_BY_HOP_HEADERS: &[&str] = &[
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailers",
    "transfer-encoding",
    "upgrade",
];

/// Enveloppe I/O appliquant `a_write_timeout` sur toute opération d'écriture TCP bloquée
/// vers A (`poll_write`, `poll_write_vectored`, `poll_flush`, `poll_shutdown`), sans
/// perturber les connexions keep-alive inactives en lecture (§ 4.1 inv. 3).
pub struct TimedWriteIo<T> {
    inner: T,
    write_timeout: Duration,
    write_sleep: Option<Pin<Box<tokio::time::Sleep>>>,
}

impl<T> TimedWriteIo<T> {
    pub fn new(inner: T, write_timeout: Duration) -> Self {
        Self {
            inner,
            write_timeout,
            write_sleep: None,
        }
    }

    fn handle_write_poll<R>(
        &mut self,
        cx: &mut Context<'_>,
        poll: Poll<std::io::Result<R>>,
    ) -> Poll<std::io::Result<R>> {
        match poll {
            Poll::Ready(res) => {
                self.write_sleep = None;
                Poll::Ready(res)
            }
            Poll::Pending => {
                let sleep = self
                    .write_sleep
                    .get_or_insert_with(|| Box::pin(tokio::time::sleep(self.write_timeout)));
                if sleep.as_mut().poll(cx).is_ready() {
                    self.write_sleep = None;
                    Poll::Ready(Err(std::io::Error::new(
                        std::io::ErrorKind::TimedOut,
                        "upstream A write timeout",
                    )))
                } else {
                    Poll::Pending
                }
            }
        }
    }
}

impl<T: Connection> Connection for TimedWriteIo<T> {
    fn connected(&self) -> Connected {
        self.inner.connected()
    }
}

impl<T: HyperRead + Unpin> HyperRead for TimedWriteIo<T> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: ReadBufCursor<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl<T: HyperWrite + Unpin> HyperWrite for TimedWriteIo<T> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        let poll = Pin::new(&mut self.inner).poll_write(cx, buf);
        self.handle_write_poll(cx, poll)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        let poll = Pin::new(&mut self.inner).poll_flush(cx);
        self.handle_write_poll(cx, poll)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        let poll = Pin::new(&mut self.inner).poll_shutdown(cx);
        self.handle_write_poll(cx, poll)
    }

    fn is_write_vectored(&self) -> bool {
        self.inner.is_write_vectored()
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[std::io::IoSlice<'_>],
    ) -> Poll<std::io::Result<usize>> {
        let poll = Pin::new(&mut self.inner).poll_write_vectored(cx, bufs);
        self.handle_write_poll(cx, poll)
    }
}

/// Connecteur HTTP/1.1 vers A encapsulant chaque flux TCP dans `TimedWriteIo`.
#[derive(Clone)]
pub struct TimedHttpConnector {
    inner: HttpConnector,
    write_timeout: Duration,
}

impl TimedHttpConnector {
    pub fn new(inner: HttpConnector, write_timeout: Duration) -> Self {
        Self {
            inner,
            write_timeout,
        }
    }
}

impl Service<Uri> for TimedHttpConnector {
    type Response = TimedWriteIo<TokioIo<TcpStream>>;
    type Error = <HttpConnector as Service<Uri>>::Error;
    type Future = Pin<Box<dyn Future<Output = Result<Self::Response, Self::Error>> + Send>>;

    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        self.inner.poll_ready(cx)
    }

    fn call(&mut self, dst: Uri) -> Self::Future {
        let fut = self.inner.call(dst);
        let write_timeout = self.write_timeout;
        Box::pin(async move {
            let io = fut.await?;
            Ok(TimedWriteIo::new(io, write_timeout))
        })
    }
}

pub struct RelayState {
    pub config: Config,
    pub client_a: Client<TimedHttpConnector, UpstreamRequestBody>,
    pub dispatcher: Arc<CopyDispatcher>,
    pub circuit: Arc<CircuitBreaker>,
    pub metrics: Arc<Metrics>,
    pub capture_buffers: Arc<Semaphore>,
    pub copy_percent: Arc<AtomicU8>,
    pub generation: Arc<AtomicU64>,
    sample_seq: AtomicU64,
    /// Sérialise `copy_stop`/`copy_resume` (§ 8.2) : un `copy-resume` concurrent
    /// ne peut jamais écraser un arrêt d'urgence acquitté en 200 OK. Le chemin
    /// public ne prend que des lectures atomiques et ne paie jamais ce verrou
    /// (sauf l'observation cohérente de `snapshot`, hors trafic A).
    transition_lock: Mutex<()>,
}

impl RelayState {
    pub fn new(config: Config) -> Arc<Self> {
        let mut connector_a = HttpConnector::new();
        connector_a.enforce_http(true);
        connector_a.set_nodelay(true);
        connector_a.set_connect_timeout(Some(config.a_connect_timeout));
        let timed_connector_a = TimedHttpConnector::new(connector_a, config.a_write_timeout);

        let client_a: Client<TimedHttpConnector, UpstreamRequestBody> =
            Client::builder(TokioExecutor::new())
                .timer(TokioTimer::new())
                .pool_timer(TokioTimer::new())
                .http1_preserve_header_case(true)
                .retry_canceled_requests(false)
                .build(timed_connector_a);

        let circuit = Arc::new(CircuitBreaker::new(
            config.cb_failure_threshold,
            config.cb_open_duration,
        ));
        let metrics = Arc::new(Metrics::default());
        let copy_percent = Arc::new(AtomicU8::new(config.copy_percent));
        let generation = Arc::new(AtomicU64::new(1));
        let stop_notify = Arc::new(Notify::new());

        let dispatcher = CopyDispatcher::spawn(
            &config,
            Arc::clone(&circuit),
            Arc::clone(&metrics),
            Arc::clone(&copy_percent),
            Arc::clone(&generation),
            stop_notify,
        );

        let capture_buffers = Arc::new(Semaphore::new(config.capture_max_buffers));

        Arc::new(Self {
            config,
            client_a,
            dispatcher,
            circuit,
            metrics,
            capture_buffers,
            copy_percent,
            generation,
            sample_seq: AtomicU64::new(0),
            transition_lock: Mutex::new(()),
        })
    }

    fn transition_guard(&self) -> MutexGuard<'_, ()> {
        // Récupération sur poisoning : un arrêt d'urgence ne doit jamais être
        // bloqué par un panic antérieur d'une transition concurrente.
        self.transition_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn snapshot(&self) -> MetricsSnapshot {
        // Observation cohérente : jamais d'état transitoire entre l'écriture de
        // `copy_percent` et celle de `generation`/`copy_stopped` d'une transition.
        let _guard = self.transition_guard();
        self.metrics.snapshot(
            self.copy_percent.load(Ordering::Relaxed),
            self.generation.load(Ordering::Relaxed),
            self.circuit.state_label(),
            self.circuit.open_transitions(),
        )
    }

    /// Bouton 0 % du socle (§ 8.2 local) : passage explicite à l'état `stopped`,
    /// génération incrémentée, copies en vol annulées, trafic A inchangé.
    pub fn copy_stop(&self) -> u64 {
        let _guard = self.transition_guard();
        let gen = self.dispatcher.stop_all_copies();
        self.metrics.copy_stopped.store(true, Ordering::Release);
        self.metrics.copy_stop_total.fetch_add(1, Ordering::Relaxed);
        gen
    }

    /// Reprise locale après arrêt explicite : exige l'état `stopped` et la génération
    /// courante (anti-rejeu) ; toute autre combinaison est refusée sans effet.
    /// En production § 8.2, la reprise passe par le `ConfigMap` (D5), pas par cet endpoint.
    pub fn copy_resume(&self, percent: u8, expected_generation: u64) -> Result<u64, ResumeError> {
        let _guard = self.transition_guard();
        if percent == 0 || percent > 100 {
            self.metrics.copy_resume_rejected.fetch_add(1, Ordering::Relaxed);
            return Err(ResumeError::InvalidPercent);
        }
        if !self.metrics.copy_stopped.load(Ordering::Acquire) {
            self.metrics.copy_resume_rejected.fetch_add(1, Ordering::Relaxed);
            return Err(ResumeError::NotStopped);
        }
        self.generation
            .compare_exchange(
                expected_generation,
                expected_generation.wrapping_add(1),
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .map_err(|_| {
                self.metrics.copy_resume_rejected.fetch_add(1, Ordering::Relaxed);
                ResumeError::StaleGeneration
            })?;
        self.copy_percent.store(percent, Ordering::Release);
        self.metrics.copy_stopped.store(false, Ordering::Release);
        self.metrics.copy_resume_total.fetch_add(1, Ordering::Relaxed);
        self.dispatcher.notify_generation_changed();
        // Changement de génération : rotation de clé et purge du tampon (§ 5.4).
        self.dispatcher.rotate_comparator();
        Ok(expected_generation.wrapping_add(1))
    }

    fn should_sample(&self, percent: u8) -> bool {
        match percent {
            0 => false,
            100.. => true,
            p => (self.sample_seq.fetch_add(1, Ordering::Relaxed) % 100) < u64::from(p),
        }
    }
}

/// Handle d'un serveur relais démarré (utilisé par `main` et par les tests d'intégration).
pub struct RunningRelay {
    pub public_addr: SocketAddr,
    pub admin_addr: Option<SocketAddr>,
    pub state: Arc<RelayState>,
    shutdown_public: Option<oneshot::Sender<()>>,
    shutdown_admin: Option<oneshot::Sender<()>>,
}

impl RunningRelay {
    pub fn shutdown(mut self) {
        if let Some(tx) = self.shutdown_public.take() {
            let _ = tx.send(());
        }
        if let Some(tx) = self.shutdown_admin.take() {
            let _ = tx.send(());
        }
    }
}

impl Drop for RunningRelay {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown_public.take() {
            let _ = tx.send(());
        }
        if let Some(tx) = self.shutdown_admin.take() {
            let _ = tx.send(());
        }
    }
}

/// Refus de reprise admin (`POST /admin/copy-resume`, socle local uniquement).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResumeError {
    InvalidPercent,
    NotStopped,
    StaleGeneration,
}

pub async fn start_relay(config: Config) -> std::io::Result<RunningRelay> {
    // Fail-closed au démarrage (§ 8.2, constat 15) : une configuration invalide
    // (ex. port admin sans jeton) refuse le démarrage au lieu d'ouvrir l'admin librement.
    config.validate().map_err(|e| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, e.0)
    })?;
    let public_listener = TcpListener::bind(config.listen_addr).await?;
    let public_addr = public_listener.local_addr()?;

    let admin_listener = match config.admin_listen_addr {
        Some(addr) => Some(TcpListener::bind(addr).await?),
        None => None,
    };
    let admin_addr = admin_listener
        .as_ref()
        .map(|l| l.local_addr())
        .transpose()?;

    let state = RelayState::new(config);

    let (pub_tx, mut pub_rx) = oneshot::channel::<()>();
    let pub_state = Arc::clone(&state);
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut pub_rx => break,
                accepted = public_listener.accept() => {
                    let Ok((stream, _peer)) = accepted else {
                        continue;
                    };
                    let _ = stream.set_nodelay(true);
                    let svc_state = Arc::clone(&pub_state);
                    tokio::spawn(async move {
                        let io = TokioIo::new(stream);
                        let service = service_fn(move |req| {
                            let st = Arc::clone(&svc_state);
                            async move { Ok::<_, Infallible>(handle_public_request(st, req).await) }
                        });
                        let _ = http1::Builder::new()
                            .keep_alive(true)
                            .preserve_header_case(true)
                            .auto_date_header(false)
                            .timer(TokioTimer::new())
                            .serve_connection(io, service)
                            .await;
                    });
                }
            }
        }
    });

    let shutdown_admin = if let Some(listener) = admin_listener {
        let (adm_tx, mut adm_rx) = oneshot::channel::<()>();
        let adm_state = Arc::clone(&state);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut adm_rx => break,
                    accepted = listener.accept() => {
                        let Ok((stream, _peer)) = accepted else {
                            continue;
                        };
                        let _ = stream.set_nodelay(true);
                        let svc_state = Arc::clone(&adm_state);
                        tokio::spawn(async move {
                            let io = TokioIo::new(stream);
                            let service = service_fn(move |req| {
                                let st = Arc::clone(&svc_state);
                                async move { Ok::<_, Infallible>(handle_admin_request(st, req).await) }
                            });
                            let _ = http1::Builder::new()
                                .keep_alive(true)
                                .timer(TokioTimer::new())
                                .serve_connection(io, service)
                                .await;
                        });
                    }
                }
            }
        });
        Some(adm_tx)
    } else {
        None
    };

    Ok(RunningRelay {
        public_addr,
        admin_addr,
        state,
        shutdown_public: Some(pub_tx),
        shutdown_admin,
    })
}

async fn handle_public_request(
    state: Arc<RelayState>,
    req: Request<Incoming>,
) -> Response<OutgoingBody> {
    let route_class = policy::classify_request(req.method(), req.uri(), req.headers());

    match route_class {
        IngressRoute::Health => health_response(&state),
        IngressRoute::RefusedOutsideClosedList => {
            state
                .metrics
                .routes_refused_total
                .fetch_add(1, Ordering::Relaxed);
            refused_route_response()
        }
        IngressRoute::Candidate(copy_decision) => {
            state
                .metrics
                .requests_a_total
                .fetch_add(1, Ordering::Relaxed);
            proxy_to_a_with_optional_copy(state, req, copy_decision).await
        }
    }
}

async fn proxy_to_a_with_optional_copy(
    state: Arc<RelayState>,
    req: Request<Incoming>,
    copy_decision: CopyDecision,
) -> Response<OutgoingBody> {
    let (parts, incoming_body) = req.into_parts();
    let path_and_query = parts
        .uri
        .path_and_query()
        .map(|pq| pq.as_str().to_string())
        .unwrap_or_else(|| "/".to_string());

    let Some(target_a_uri) = build_upstream_uri(&state.config.upstream_a_url, &path_and_query)
    else {
        return json_error_response(StatusCode::BAD_REQUEST, "invalid_target_uri");
    };

    // Décision d'armement de la capture avant envoi à A (court-circuit O(1) à 0 % avant toute allocation).
    let active_capture = match copy_decision {
        CopyDecision::Refused(_) => {
            state
                .metrics
                .copy_refused_route
                .fetch_add(1, Ordering::Relaxed);
            None
        }
        CopyDecision::Eligible(copy_route) => {
            state.metrics.copy_candidates.fetch_add(1, Ordering::Relaxed);
            let percent = state.copy_percent.load(Ordering::Relaxed);
            if percent > 0 && state.dispatcher.is_enabled() && state.should_sample(percent) {
                state.metrics.copy_sampled.fetch_add(1, Ordering::Relaxed);
                let generation = state.generation.load(Ordering::Acquire);
                match state.capture_buffers.clone().try_acquire_owned() {
                    Ok(permit) => {
                        let target_bytes = path_and_query.len();
                        let max_req = state.config.capture_max_req_bytes;
                        let (max_body_bytes, already_overflowed) = if target_bytes > max_req {
                            (0, true)
                        } else {
                            (max_req - target_bytes, false)
                        };
                        let req_cap = Arc::new(Mutex::new(RequestCaptureState::new(
                            max_body_bytes,
                            already_overflowed,
                        )));
                        Some((copy_route, generation, permit, req_cap))
                    }
                    Err(_) => {
                        state.metrics.shed_y_buffers.fetch_add(1, Ordering::Relaxed);
                        None
                    }
                }
            } else {
                None
            }
        }
    };

    let timed_req_body = TimedIncomingBody::new(
        incoming_body,
        state.config.a_write_timeout,
        TimeoutKind::UpstreamWrite,
    );
    let upstream_body = match active_capture {
        Some((_, _, _, ref req_cap)) => {
            UpstreamRequestBody::Tee(RequestTeeBody::new(timed_req_body, Arc::clone(req_cap)))
        }
        None => UpstreamRequestBody::PassThrough(timed_req_body),
    };

    let mut upstream_req = Request::builder()
        .method(parts.method.clone())
        .uri(target_a_uri)
        .body(upstream_body)
        .expect("construction requête amont A valide");

    copy_sanitized_request_headers(
        &parts.headers,
        upstream_req.headers_mut(),
        &state.config.copy_auth_header,
    );

    // Envoi streaming vers A (aucune relance ; a_read_timeout couvre les en-têtes puis chaque
    // frame du corps streamé ; a_write_timeout couvre les écritures TCP et le corps requête).
    let a_result = tokio::time::timeout(
        state.config.a_read_timeout,
        state.client_a.request(upstream_req),
    )
    .await;

    let a_resp = match a_result {
        Ok(Ok(resp)) => resp,
        Ok(Err(err)) => {
            if is_timeout_error(&err) {
                return json_error_response(StatusCode::GATEWAY_TIMEOUT, "upstream_a_timeout");
            }
            return json_error_response(StatusCode::BAD_GATEWAY, "upstream_a_error");
        }
        Err(_) => {
            return json_error_response(StatusCode::GATEWAY_TIMEOUT, "upstream_a_timeout");
        }
    };

    let (a_parts, a_body) = a_resp.into_parts();
    let mut client_resp_builder = Response::builder().status(a_parts.status);
    let mut out_headers = HeaderMap::new();
    copy_sanitized_response_headers(&a_parts.headers, &mut out_headers);

    if let Some(hdrs) = client_resp_builder.headers_mut() {
        *hdrs = out_headers;
    }

    let timed_a_body = TimedIncomingBody::new(
        a_body,
        state.config.a_read_timeout,
        TimeoutKind::UpstreamRead,
    );

    // Armer le tee réponse uniquement si A a répondu 200 OK et qu'une capture a été ouverte.
    let out_body = match active_capture {
        Some((copy_route, generation, capture_permit, req_capture))
            if a_parts.status == StatusCode::OK =>
        {
            let ctx = ResponseCaptureContext {
                buf: Vec::new(),
                max_resp_bytes: state.config.capture_max_resp_bytes,
                overflowed: false,
                req_capture,
                capture_permit,
                method: parts.method,
                path_and_query,
                route: copy_route,
                resp_headers: a_parts.headers,
                generation,
                dispatcher: Arc::clone(&state.dispatcher),
                metrics: Arc::clone(&state.metrics),
            };
            if timed_a_body.is_end_stream() {
                ctx.finalize();
                OutgoingBody::PassThrough(timed_a_body)
            } else {
                OutgoingBody::Tee(ResponseTeeBody::new(timed_a_body, ctx))
            }
        }
        // Statut non-200 de A (400, 402, 413, 503...) : le permit de capture est relâché immédiatement,
        // zéro copie envoyée à B, réponse A transmise octet-pour-octet.
        _ => OutgoingBody::PassThrough(timed_a_body),
    };

    client_resp_builder
        .body(out_body)
        .expect("construction réponse client valide")
}

fn admin_unauthorized() -> Response<Full<Bytes>> {
    Response::builder()
        .status(StatusCode::UNAUTHORIZED)
        .header(http::header::CONTENT_TYPE, "application/json")
        .body(Full::new(Bytes::from_static(br#"{"error":"unauthorized"}"#)))
        .unwrap()
}

async fn handle_admin_request(
    state: Arc<RelayState>,
    req: Request<Incoming>,
) -> Response<Full<Bytes>> {
    // Défense en profondeur fail-closed (constat 15) : sans jeton configuré (ou vide),
    // l'admin refuse tout, même si un listener a pu être démarré hors `validate()`.
    let Some(expected) = state.config.admin_token.as_deref() else {
        return admin_unauthorized();
    };
    if expected.trim().is_empty() {
        return admin_unauthorized();
    }
    let provided = req
        .headers()
        .get(http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .or_else(|| {
            req.headers()
                .get("x-admin-token")
                .and_then(|v| v.to_str().ok())
        });
    match provided {
        Some(tok) if constant_time_eq(tok.as_bytes(), expected.as_bytes()) => {}
        _ => return admin_unauthorized(),
    }

    let method = req.method().clone();
    let path = req.uri().path().to_string();
    match (method, path.as_str()) {
        (Method::GET, "/admin/status") => {
            let snap = state.snapshot();
            let body = serde_json::to_vec(&snap).unwrap_or_else(|_| b"{}".to_vec());
            Response::builder()
                .status(StatusCode::OK)
                .header(http::header::CONTENT_TYPE, "application/json")
                .body(Full::new(Bytes::from(body)))
                .unwrap()
        }
        (Method::POST, "/admin/copy-stop") => {
            let gen = state.copy_stop();
            let body = format!(
                r#"{{"status":"stopped","copy_percent":0,"generation":{gen},"copy_stopped":true}}"#
            );
            Response::builder()
                .status(StatusCode::OK)
                .header(http::header::CONTENT_TYPE, "application/json")
                .body(Full::new(Bytes::from(body)))
                .unwrap()
        }
        (Method::POST, "/admin/copy-resume") => {
            // Reprise locale du socle (primitive de test/dev) : corps borné 8 Kio,
            // génération attendue obligatoire (anti-rejeu), état `stopped` exigé.
            let limited = Limited::new(req.into_body(), 8192);
            let body_bytes = match limited.collect().await {
                Ok(collected) => collected.to_bytes(),
                Err(_) => {
                    state.metrics.copy_resume_rejected.fetch_add(1, Ordering::Relaxed);
                    return Response::builder()
                        .status(StatusCode::BAD_REQUEST)
                        .header(http::header::CONTENT_TYPE, "application/json")
                        .body(Full::new(Bytes::from_static(br#"{"error":"invalid_body"}"#)))
                        .unwrap();
                }
            };
            let parsed: Option<(u64, u64)> = serde_json::from_slice::<serde_json::Value>(&body_bytes)
                .ok()
                .and_then(|v| {
                    Some((
                        v.get("percent")?.as_u64()?,
                        v.get("generation")?.as_u64()?,
                    ))
                });
            let Some((percent, expected_generation)) = parsed else {
                state.metrics.copy_resume_rejected.fetch_add(1, Ordering::Relaxed);
                return Response::builder()
                    .status(StatusCode::BAD_REQUEST)
                    .header(http::header::CONTENT_TYPE, "application/json")
                    .body(Full::new(Bytes::from_static(br#"{"error":"invalid_body"}"#)))
                    .unwrap();
            };
            if !(1..=100).contains(&percent) {
                state.metrics.copy_resume_rejected.fetch_add(1, Ordering::Relaxed);
                return Response::builder()
                    .status(StatusCode::BAD_REQUEST)
                    .header(http::header::CONTENT_TYPE, "application/json")
                    .body(Full::new(Bytes::from_static(br#"{"error":"invalid_percent"}"#)))
                    .unwrap();
            }
            match state.copy_resume(percent as u8, expected_generation) {
                Ok(new_gen) => {
                    let body = format!(
                        r#"{{"status":"resumed","copy_percent":{percent},"generation":{new_gen},"copy_stopped":false}}"#
                    );
                    Response::builder()
                        .status(StatusCode::OK)
                        .header(http::header::CONTENT_TYPE, "application/json")
                        .body(Full::new(Bytes::from(body)))
                        .unwrap()
                }
                Err(ResumeError::StaleGeneration) => Response::builder()
                    .status(StatusCode::CONFLICT)
                    .header(http::header::CONTENT_TYPE, "application/json")
                    .body(Full::new(Bytes::from_static(br#"{"error":"stale_generation"}"#)))
                    .unwrap(),
                Err(ResumeError::NotStopped) => Response::builder()
                    .status(StatusCode::CONFLICT)
                    .header(http::header::CONTENT_TYPE, "application/json")
                    .body(Full::new(Bytes::from_static(br#"{"error":"not_stopped"}"#)))
                    .unwrap(),
                Err(ResumeError::InvalidPercent) => Response::builder()
                    .status(StatusCode::BAD_REQUEST)
                    .header(http::header::CONTENT_TYPE, "application/json")
                    .body(Full::new(Bytes::from_static(br#"{"error":"invalid_percent"}"#)))
                    .unwrap(),
            }
        }
        _ => Response::builder()
            .status(StatusCode::NOT_FOUND)
            .header(http::header::CONTENT_TYPE, "application/json")
            .body(Full::new(Bytes::from_static(br#"{"error":"not_found"}"#)))
            .unwrap(),
    }
}

fn health_response(state: &RelayState) -> Response<OutgoingBody> {
    let snap = state.snapshot();
    let payload = serde_json::json!({
        "status": "ok",
        "copy_percent": snap.copy_percent,
        "circuit_state": snap.circuit_state,
    });
    let bytes = serde_json::to_vec(&payload).unwrap_or_else(|_| br#"{"status":"ok"}"#.to_vec());
    Response::builder()
        .status(StatusCode::OK)
        .header(http::header::CONTENT_TYPE, "application/json")
        .header(http::header::CACHE_CONTROL, "no-store")
        .body(OutgoingBody::Full(Full::new(Bytes::from(bytes))))
        .unwrap()
}

fn refused_route_response() -> Response<OutgoingBody> {
    Response::builder()
        .status(StatusCode::FORBIDDEN)
        .header(http::header::CONTENT_TYPE, "application/json")
        .header("x-y-policy", "route-refused")
        .body(OutgoingBody::Full(Full::new(Bytes::from_static(
            br#"{"error":"route_not_allowed"}"#,
        ))))
        .unwrap()
}

fn is_timeout_error(err: &(dyn std::error::Error + 'static)) -> bool {
    let mut current: Option<&(dyn std::error::Error + 'static)> = Some(err);
    while let Some(e) = current {
        if let Some(se) = e.downcast_ref::<StreamError>() {
            if matches!(
                se,
                StreamError::UpstreamReadTimeout | StreamError::UpstreamWriteTimeout
            ) {
                return true;
            }
        }
        if let Some(io_err) = e.downcast_ref::<std::io::Error>() {
            if io_err.kind() == std::io::ErrorKind::TimedOut {
                return true;
            }
        }
        current = e.source();
    }
    false
}

fn json_error_response(status: StatusCode, code: &'static str) -> Response<OutgoingBody> {
    let body = format!(r#"{{"error":"{code}"}}"#);
    Response::builder()
        .status(status)
        .header(http::header::CONTENT_TYPE, "application/json")
        .body(OutgoingBody::Full(Full::new(Bytes::from(body))))
        .unwrap()
}

fn collect_connection_nominated_headers(headers: &HeaderMap) -> HashSet<String> {
    let mut nominated = HashSet::new();
    for val in headers.get_all(http::header::CONNECTION) {
        if let Ok(raw) = val.to_str() {
            for token in raw.split(',') {
                let name = token.trim().to_ascii_lowercase();
                if !name.is_empty() {
                    nominated.insert(name);
                }
            }
        }
    }
    nominated
}

fn is_hop_by_hop(name: &str, nominated: &HashSet<String>) -> bool {
    HOP_BY_HOP_HEADERS.contains(&name) || nominated.contains(name)
}

fn copy_sanitized_request_headers(
    src: &HeaderMap,
    dst: &mut HeaderMap,
    private_copy_auth_header: &HeaderName,
) {
    let nominated = collect_connection_nominated_headers(src);
    for (name, value) in src.iter() {
        let lower = name.as_str();
        if lower == "host"
            || name == private_copy_auth_header
            || is_hop_by_hop(lower, &nominated)
        {
            continue;
        }
        dst.append(name.clone(), value.clone());
    }
}

fn copy_sanitized_response_headers(src: &HeaderMap, dst: &mut HeaderMap) {
    let nominated = collect_connection_nominated_headers(src);
    for (name, value) in src.iter() {
        let lower = name.as_str();
        if is_hop_by_hop(lower, &nominated) {
            continue;
        }
        dst.append(name.clone(), value.clone());
    }
}

/// Comparaison en temps constant pour le jeton d'administration (:9090, v6.1 § 8.2).
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    let len_diff = a.len() ^ b.len();
    let max_len = a.len().max(b.len());
    let mut acc = len_diff;
    for i in 0..max_len {
        let x = if i < a.len() { a[i] } else { 0 };
        let y = if i < b.len() { b[i] } else { 0 };
        acc |= usize::from(x ^ y);
    }
    acc == 0
}

#[cfg(test)]
mod tests {
    use super::*;
    use http::header::HeaderValue;

    #[test]
    fn constant_time_eq_works() {
        assert!(constant_time_eq(b"secret123", b"secret123"));
        assert!(!constant_time_eq(b"secret123", b"secret124"));
        assert!(!constant_time_eq(b"secret123", b"secret12"));
        assert!(!constant_time_eq(b"", b"a"));
        assert!(constant_time_eq(b"", b""));
    }

    #[test]
    fn strips_private_copy_auth_header_and_hop_by_hop_preserving_public_headers() {
        let mut src = HeaderMap::new();
        src.insert(http::header::HOST, HeaderValue::from_static("deces.matchid.io"));
        src.insert(
            http::header::AUTHORIZATION,
            HeaderValue::from_static("Bearer user-jwt"),
        );
        src.insert(
            "x-matchid-copy-auth",
            HeaderValue::from_static("spoofed-internal-token"),
        );
        src.append("x-custom-dup", HeaderValue::from_static("one"));
        src.append("x-custom-dup", HeaderValue::from_static("two"));
        src.insert(
            http::header::CONNECTION,
            HeaderValue::from_static("keep-alive, x-drop-me"),
        );
        src.insert("x-drop-me", HeaderValue::from_static("secret-hop"));

        let mut dst = HeaderMap::new();
        copy_sanitized_request_headers(
            &src,
            &mut dst,
            &HeaderName::from_static("x-matchid-copy-auth"),
        );

        assert!(!dst.contains_key(http::header::HOST));
        assert!(!dst.contains_key("x-matchid-copy-auth"));
        assert!(!dst.contains_key("x-drop-me"));
        assert!(!dst.contains_key(http::header::CONNECTION));
        assert_eq!(
            dst.get(http::header::AUTHORIZATION).unwrap(),
            "Bearer user-jwt"
        );
        let dups: Vec<&str> = dst
            .get_all("x-custom-dup")
            .iter()
            .map(|v| v.to_str().unwrap())
            .collect();
        assert_eq!(dups, vec!["one", "two"]);
    }

    #[test]
    fn concurrent_stop_and_resume_never_leave_incoherent_state() {
        // § 8.2 : les transitions sont sérialisées — un `copy_resume` concurrent
        // ne peut jamais écraser un `copy_stop` acquitté (course du constat 10).
        use std::sync::Barrier;

        let cfg = Config::with_upstreams(
            "127.0.0.1:0".parse().unwrap(),
            "http://127.0.0.1:1".parse().unwrap(),
            None,
        )
        .unwrap();
        let state = RelayState::new(cfg);
        state.copy_stop();

        for _round in 0..100 {
            let barrier = Arc::new(Barrier::new(2));
            std::thread::scope(|scope| {
                let s1 = Arc::clone(&state);
                let b1 = Arc::clone(&barrier);
                scope.spawn(move || {
                    b1.wait();
                    s1.copy_stop();
                });
                let s2 = Arc::clone(&state);
                let b2 = Arc::clone(&barrier);
                scope.spawn(move || {
                    b2.wait();
                    let gen = s2.generation.load(Ordering::Acquire);
                    let _ = s2.copy_resume(100, gen);
                });
            });
            let snap = state.snapshot();
            assert!(
                !snap.copy_stopped || snap.copy_percent == 0,
                "état incohérent après course stop/resume : {snap:?}"
            );
            assert!(
                snap.copy_stopped || snap.copy_percent == 100,
                "état incohérent après course stop/resume : {snap:?}"
            );
        }
    }

    #[test]
    fn copy_stop_and_resume_rotate_comparator_and_purge_ring() {
        // § 5.4 branché à l'exécution : `copy_stop` (via le dispatcher) et la
        // reprise sur nouvelle génération tournent la clé et purgent le tampon.
        let cfg = Config::with_upstreams(
            "127.0.0.1:0".parse().unwrap(),
            "http://127.0.0.1:1".parse().unwrap(),
            None,
        )
        .unwrap();
        let state = RelayState::new(cfg);
        let comparator = Arc::clone(state.dispatcher.comparator());
        let a_body = br#"{"response":{"total":1,"persons":[{"id":"AAAAAAAAAAAA","score":1.0}]}}"#;
        let b_body = br#"{"response":{"total":1,"persons":[{"id":"ZZZZZZZZZZZZ","score":1.0}]}}"#;
        let gen = state.generation.load(Ordering::Acquire);
        let verdict = comparator.compare(
            policy::CopyRoute::GetSearch,
            &Method::GET,
            "/deces/api/v1/search?q=x",
            &[],
            gen,
            a_body,
            b_body,
        );
        assert_eq!(verdict, crate::comparator::Verdict::Persons);
        assert_eq!(comparator.ring_len(), 1);
        let fp_before = comparator.ring_snapshot()[0].request_fp();

        state.copy_stop();
        assert_eq!(comparator.ring_len(), 0, "copy_stop purge le tampon");

        let stopped_gen = state.generation.load(Ordering::Acquire);
        state.copy_resume(100, stopped_gen).unwrap();
        let resumed_gen = state.generation.load(Ordering::Acquire);
        let verdict = comparator.compare(
            policy::CopyRoute::GetSearch,
            &Method::GET,
            "/deces/api/v1/search?q=x",
            &[],
            resumed_gen,
            a_body,
            b_body,
        );
        assert_eq!(verdict, crate::comparator::Verdict::Persons);
        assert_eq!(comparator.ring_len(), 1);
        assert_ne!(
            comparator.ring_snapshot()[0].request_fp(),
            fp_before,
            "reprise sur nouvelle génération = nouvelle clé"
        );
    }

    #[tokio::test]
    async fn timed_write_io_triggers_timeout_when_writer_stalls() {
        struct PendingWriter;

        impl HyperWrite for PendingWriter {
            fn poll_write(
                self: Pin<&mut Self>,
                _cx: &mut Context<'_>,
                _buf: &[u8],
            ) -> Poll<std::io::Result<usize>> {
                Poll::Pending
            }

            fn poll_flush(
                self: Pin<&mut Self>,
                _cx: &mut Context<'_>,
            ) -> Poll<std::io::Result<()>> {
                Poll::Pending
            }

            fn poll_shutdown(
                self: Pin<&mut Self>,
                _cx: &mut Context<'_>,
            ) -> Poll<std::io::Result<()>> {
                Poll::Pending
            }
        }

        let mut timed = TimedWriteIo::new(PendingWriter, Duration::from_millis(60));
        let started = std::time::Instant::now();
        let err = std::future::poll_fn(|cx| Pin::new(&mut timed).poll_write(cx, b"payload"))
            .await
            .unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::TimedOut);
        assert!(started.elapsed() >= Duration::from_millis(50));
        assert!(started.elapsed() < Duration::from_millis(400));
    }
}
