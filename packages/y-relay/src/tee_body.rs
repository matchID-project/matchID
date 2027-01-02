use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;

use bytes::Bytes;
use http::{HeaderMap, Method};
use http_body::{Body, Frame, SizeHint};
use http_body_util::Full;
use hyper::body::Incoming;
use tokio::sync::OwnedSemaphorePermit;

use crate::copy_worker::{CopyDispatcher, CopyJob};
use crate::metrics::Metrics;
use crate::policy::CopyRoute;

/// Erreur de streaming sur le trajet direct Y <-> A (erreur hyper ou expiration du timeout).
#[derive(Debug)]
pub enum StreamError {
    Hyper(hyper::Error),
    UpstreamReadTimeout,
    UpstreamWriteTimeout,
}

impl fmt::Display for StreamError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            StreamError::Hyper(err) => write!(f, "hyper stream error: {err}"),
            StreamError::UpstreamReadTimeout => {
                f.write_str("upstream A read timeout during response body streaming")
            }
            StreamError::UpstreamWriteTimeout => {
                f.write_str("upstream A write timeout during request body streaming")
            }
        }
    }
}

impl std::error::Error for StreamError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            StreamError::Hyper(err) => Some(err),
            StreamError::UpstreamReadTimeout | StreamError::UpstreamWriteTimeout => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TimeoutKind {
    UpstreamRead,
    UpstreamWrite,
}

/// Flux `Incoming` protégé par un timeout d'inactivité réel entre deux frames (§ 4.1 inv. 3).
/// Chaque frame reçu réarme le timer ; un blocage au-delà de `idle_timeout` interrompt le flux
/// sans pendre la connexion client ni amont.
pub struct TimedIncomingBody {
    inner: Incoming,
    idle_timeout: Duration,
    kind: TimeoutKind,
    sleep: Pin<Box<tokio::time::Sleep>>,
}

impl TimedIncomingBody {
    pub fn new(inner: Incoming, idle_timeout: Duration, kind: TimeoutKind) -> Self {
        Self {
            inner,
            idle_timeout,
            kind,
            sleep: Box::pin(tokio::time::sleep(idle_timeout)),
        }
    }
}

impl Body for TimedIncomingBody {
    type Data = Bytes;
    type Error = StreamError;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        match Pin::new(&mut self.inner).poll_frame(cx) {
            Poll::Ready(Some(Ok(frame))) => {
                if !self.inner.is_end_stream() {
                    let next_deadline = tokio::time::Instant::now() + self.idle_timeout;
                    self.sleep.as_mut().reset(next_deadline);
                }
                Poll::Ready(Some(Ok(frame)))
            }
            Poll::Ready(Some(Err(err))) => Poll::Ready(Some(Err(StreamError::Hyper(err)))),
            Poll::Ready(None) => Poll::Ready(None),
            Poll::Pending => {
                if self.sleep.as_mut().poll(cx).is_ready() {
                    let timeout_err = match self.kind {
                        TimeoutKind::UpstreamRead => StreamError::UpstreamReadTimeout,
                        TimeoutKind::UpstreamWrite => StreamError::UpstreamWriteTimeout,
                    };
                    Poll::Ready(Some(Err(timeout_err)))
                } else {
                    Poll::Pending
                }
            }
        }
    }

    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        self.inner.size_hint()
    }
}

/// Tampon borné partagé entre le flux requête streaming vers A et le flux réponse A.
/// Tout dépassement libère immédiatement la mémoire sans jamais interrompre A (v6.1 § 3 / § 4.1).
pub struct RequestCaptureState {
    pub buf: Vec<u8>,
    pub max_body_bytes: usize,
    pub overflowed: bool,
}

impl RequestCaptureState {
    pub fn new(max_body_bytes: usize, already_overflowed: bool) -> Self {
        Self {
            buf: Vec::new(),
            max_body_bytes,
            overflowed: already_overflowed,
        }
    }
}

/// Flux requête streaming O(1) vers A avec prélèvement borné sans bufférisation préalable.
pub struct RequestTeeBody {
    inner: TimedIncomingBody,
    capture: Arc<Mutex<RequestCaptureState>>,
}

impl RequestTeeBody {
    pub fn new(inner: TimedIncomingBody, capture: Arc<Mutex<RequestCaptureState>>) -> Self {
        Self { inner, capture }
    }
}

impl Body for RequestTeeBody {
    type Data = Bytes;
    type Error = StreamError;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        let poll = Pin::new(&mut self.inner).poll_frame(cx);
        if let Poll::Ready(Some(Ok(ref frame))) = poll {
            if let Some(data) = frame.data_ref() {
                if let Ok(mut st) = self.capture.lock() {
                    if !st.overflowed {
                        if st.buf.len().saturating_add(data.len()) > st.max_body_bytes {
                            st.buf = Vec::new();
                            st.overflowed = true;
                        } else {
                            st.buf.extend_from_slice(data.as_ref());
                        }
                    }
                }
            }
        }
        poll
    }

    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        self.inner.size_hint()
    }
}

/// Corps sortant vers A : soit pass-through pur (O(1) sans aucune copie, ex. PDF 100 Mo),
/// soit tee-streaming borné pour les routes éligibles tirées.
pub enum UpstreamRequestBody {
    PassThrough(TimedIncomingBody),
    Tee(RequestTeeBody),
}

impl Body for UpstreamRequestBody {
    type Data = Bytes;
    type Error = StreamError;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        match &mut *self {
            UpstreamRequestBody::PassThrough(inner) => Pin::new(inner).poll_frame(cx),
            UpstreamRequestBody::Tee(tee) => Pin::new(tee).poll_frame(cx),
        }
    }

    fn is_end_stream(&self) -> bool {
        match self {
            UpstreamRequestBody::PassThrough(inner) => inner.is_end_stream(),
            UpstreamRequestBody::Tee(tee) => tee.is_end_stream(),
        }
    }

    fn size_hint(&self) -> SizeHint {
        match self {
            UpstreamRequestBody::PassThrough(inner) => inner.size_hint(),
            UpstreamRequestBody::Tee(tee) => tee.size_hint(),
        }
    }
}

pub struct ResponseCaptureContext {
    pub buf: Vec<u8>,
    pub max_resp_bytes: usize,
    pub overflowed: bool,
    pub req_capture: Arc<Mutex<RequestCaptureState>>,
    pub capture_permit: OwnedSemaphorePermit,
    pub method: Method,
    pub path_and_query: String,
    pub route: CopyRoute,
    pub resp_headers: HeaderMap,
    pub generation: u64,
    pub dispatcher: Arc<CopyDispatcher>,
    pub metrics: Arc<Metrics>,
}

impl ResponseCaptureContext {
    /// Finalise la capture dès la fin du flux A en O(1), sans aucun parsing JSON sur le
    /// chemin client : libère le permis de capture puis remet la paire brute à l'exécuteur
    /// détaché qui effectue la validation JSON hors de `poll_frame` (constat 4).
    pub fn finalize(self) {
        let ResponseCaptureContext {
            buf,
            overflowed,
            req_capture,
            capture_permit,
            method,
            path_and_query,
            route,
            resp_headers,
            generation,
            dispatcher,
            metrics,
            ..
        } = self;

        // Libère le permis de tampon de capture avant la remise asynchrone.
        drop(capture_permit);

        if overflowed {
            metrics.shed_y_size.fetch_add(1, Ordering::Relaxed);
            return;
        }

        let (req_overflowed, req_bytes) = match req_capture.lock() {
            Ok(mut st) => (st.overflowed, std::mem::take(&mut st.buf)),
            Err(_) => return,
        };

        if req_overflowed {
            metrics.shed_y_size.fetch_add(1, Ordering::Relaxed);
            return;
        }

        let job = CopyJob {
            method,
            path_and_query,
            route,
            req_body: Bytes::from(req_bytes),
            a_resp_headers: resp_headers,
            a_resp_body: Bytes::from(buf),
            generation,
            deadline: dispatcher.deadline_from_now(),
        };
        dispatcher.try_dispatch(job);
    }
}

/// Flux réponse streaming vers le client : chaque chunk de A part immédiatement octet-pour-octet ;
/// la copie B n'est remise qu'à la fin complète du flux A, sans référence client ni parsing JSON.
pub struct ResponseTeeBody {
    inner: TimedIncomingBody,
    ctx: Option<Box<ResponseCaptureContext>>,
}

impl ResponseTeeBody {
    pub fn new(inner: TimedIncomingBody, ctx: ResponseCaptureContext) -> Self {
        Self {
            inner,
            ctx: Some(Box::new(ctx)),
        }
    }
}

impl Body for ResponseTeeBody {
    type Data = Bytes;
    type Error = StreamError;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        let poll = Pin::new(&mut self.inner).poll_frame(cx);
        match &poll {
            Poll::Ready(Some(Ok(frame))) => {
                if let Some(ctx) = self.ctx.as_mut() {
                    if let Some(data) = frame.data_ref() {
                        if !ctx.overflowed {
                            if ctx.buf.len().saturating_add(data.len()) > ctx.max_resp_bytes {
                                ctx.buf = Vec::new();
                                ctx.overflowed = true;
                            } else {
                                ctx.buf.extend_from_slice(data.as_ref());
                            }
                        }
                    }
                }
                if self.inner.is_end_stream() {
                    if let Some(ctx) = self.ctx.take() {
                        ctx.finalize();
                    }
                }
            }
            Poll::Ready(None) => {
                if let Some(ctx) = self.ctx.take() {
                    ctx.finalize();
                }
            }
            Poll::Ready(Some(Err(_))) => {
                // Erreur ou timeout flux A : abandon silencieux de la capture, aucune copie envoyée à B.
                self.ctx = None;
            }
            Poll::Pending => {}
        }
        poll
    }

    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        self.inner.size_hint()
    }
}

/// Corps sortant vers le client public : réponse locale (santé / 403 / 502 / 504),
/// pass-through pur O(1) depuis A, ou tee-streaming depuis A.
pub enum OutgoingBody {
    Full(Full<Bytes>),
    PassThrough(TimedIncomingBody),
    Tee(ResponseTeeBody),
}

impl Body for OutgoingBody {
    type Data = Bytes;
    type Error = StreamError;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        match &mut *self {
            OutgoingBody::Full(full) => match Pin::new(full).poll_frame(cx) {
                Poll::Ready(Some(Ok(frame))) => Poll::Ready(Some(Ok(frame))),
                Poll::Ready(Some(Err(infallible))) => match infallible {},
                Poll::Ready(None) => Poll::Ready(None),
                Poll::Pending => Poll::Pending,
            },
            OutgoingBody::PassThrough(inner) => Pin::new(inner).poll_frame(cx),
            OutgoingBody::Tee(tee) => Pin::new(tee).poll_frame(cx),
        }
    }

    fn is_end_stream(&self) -> bool {
        match self {
            OutgoingBody::Full(full) => full.is_end_stream(),
            OutgoingBody::PassThrough(inner) => inner.is_end_stream(),
            OutgoingBody::Tee(tee) => tee.is_end_stream(),
        }
    }

    fn size_hint(&self) -> SizeHint {
        match self {
            OutgoingBody::Full(full) => full.size_hint(),
            OutgoingBody::PassThrough(inner) => inner.size_hint(),
            OutgoingBody::Tee(tee) => tee.size_hint(),
        }
    }
}
