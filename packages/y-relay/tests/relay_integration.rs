use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use bytes::Bytes;
use http::header::HeaderValue;
use http::{HeaderMap, Method, Request, Response, StatusCode, Uri};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::client::legacy::Client;
use hyper_util::rt::{TokioExecutor, TokioIo, TokioTimer};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{oneshot, Mutex};

use y_relay::circuit::CircuitStateLabel;
use y_relay::{start_relay, Config};

struct MockServer {
    addr: SocketAddr,
    shutdown: Option<oneshot::Sender<()>>,
}

impl MockServer {
    fn base_uri(&self) -> Uri {
        format!("http://{}", self.addr).parse().unwrap()
    }
}

impl Drop for MockServer {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
    }
}

async fn spawn_mock<F, Fut>(handler: F) -> MockServer
where
    F: Fn(Request<Incoming>) -> Fut + Send + Sync + 'static,
    Fut: std::future::Future<Output = Response<Full<Bytes>>> + Send + 'static,
{
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handler = Arc::new(handler);
    let (tx, mut rx) = oneshot::channel::<()>();

    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut rx => break,
                accepted = listener.accept() => {
                    let Ok((stream, _)) = accepted else { continue };
                    let _ = stream.set_nodelay(true);
                    let h = Arc::clone(&handler);
                    tokio::spawn(async move {
                        let io = TokioIo::new(stream);
                        let svc = service_fn(move |req| {
                            let h = Arc::clone(&h);
                            async move { Ok::<_, Infallible>(h(req).await) }
                        });
                        let _ = http1::Builder::new()
                            .keep_alive(true)
                            .serve_connection(io, svc)
                            .await;
                    });
                }
            }
        }
    });

    MockServer {
        addr,
        shutdown: Some(tx),
    }
}

fn http_client() -> Client<HttpConnector, Full<Bytes>> {
    let mut conn = HttpConnector::new();
    conn.set_nodelay(true);
    Client::builder(TokioExecutor::new())
        .timer(TokioTimer::new())
        .pool_timer(TokioTimer::new())
        .build(conn)
}

async fn wait_until<F>(timeout: Duration, mut cond: F)
where
    F: FnMut() -> bool,
{
    let start = Instant::now();
    while start.elapsed() < timeout {
        if cond() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

async fn raw_read_some(stream: &TcpStream, buf: &mut [u8]) -> std::io::Result<usize> {
    loop {
        stream.readable().await?;
        match stream.try_read(buf) {
            Ok(n) => return Ok(n),
            Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => continue,
            Err(e) => return Err(e),
        }
    }
}

async fn raw_write_all(stream: &TcpStream, mut data: &[u8]) -> std::io::Result<()> {
    while !data.is_empty() {
        stream.writable().await?;
        match stream.try_write(data) {
            Ok(0) => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::WriteZero,
                    "write zero",
                ));
            }
            Ok(n) => data = &data[n..],
            Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn b_slow_does_not_block_a_on_persistent_keepalive_connection() {
    let expected_body = Bytes::from_static(br#"{"response":{"total":1,"persons":[{"id":"AbCdEf0123_-"}]}}"#);
    let body_a = expected_body.clone();
    let mock_a = spawn_mock(move |_req| {
        let b = body_a.clone();
        async move {
            Response::builder()
                .status(StatusCode::OK)
                .header(http::header::CONTENT_TYPE, "application/json")
                .body(Full::new(b))
                .unwrap()
        }
    })
    .await;

    let b_hits = Arc::new(AtomicUsize::new(0));
    let b_hits_srv = Arc::clone(&b_hits);
    let mock_b = spawn_mock(move |_req| {
        let hits = Arc::clone(&b_hits_srv);
        async move {
            hits.fetch_add(1, Ordering::Relaxed);
            // B très lent (2 s), bien au-delà du budget B (120 ms)
            tokio::time::sleep(Duration::from_secs(2)).await;
            Response::builder()
                .status(StatusCode::OK)
                .header(http::header::CONTENT_TYPE, "application/json")
                .body(Full::new(Bytes::from_static(br#"{"response":{"total":1}}"#)))
                .unwrap()
        }
    })
    .await;

    let mut cfg = Config::with_upstreams(
        "127.0.0.1:0".parse().unwrap(),
        mock_a.base_uri(),
        Some(mock_b.base_uri()),
    )
    .unwrap();
    cfg.copy_percent = 100;
    cfg.b_total_timeout = Duration::from_millis(120);
    cfg.b_connect_timeout = Duration::from_millis(50);

    let relay = start_relay(cfg).await.unwrap();

    // Une SEULE connexion HTTP/1.1 persistante vers Y (vérifie l'absence du couplage nginx mirror).
    let stream = TcpStream::connect(relay.public_addr).await.unwrap();
    stream.set_nodelay(true).unwrap();
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .unwrap();
    let conn_task = tokio::spawn(async move {
        let _ = conn.await;
    });

    let started = Instant::now();
    for i in 0..6 {
        sender.ready().await.unwrap();
        let req = Request::builder()
            .method(Method::GET)
            .uri(format!("/deces/api/v1/search?q=dupont{i}"))
            .header(http::header::HOST, "deces.matchid.io")
            .body(Full::new(Bytes::new()))
            .unwrap();
        let resp = sender.send_request(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(bytes, expected_body);
    }
    let elapsed = started.elapsed();

    // 6 requêtes séquentielles sur la même connexion persistante doivent rester très rapides
    // (aucune attente de B lent 2 s ni même du timeout B de 120 ms).
    assert!(
        elapsed < Duration::from_millis(250),
        "A a été ralenti par B lent sur connexion persistante: {elapsed:?}"
    );

    wait_until(Duration::from_millis(600), || {
        relay.state.snapshot().b_errors_timeout >= 1
    })
    .await;
    let snap = relay.state.snapshot();
    assert_eq!(snap.requests_a_total, 6);
    assert!(snap.b_errors_timeout >= 1);
    assert!(b_hits.load(Ordering::Relaxed) >= 1);

    drop(sender);
    conn_task.abort();
    relay.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn b_stopped_is_invisible_to_a() {
    let expected_body = Bytes::from_static(br#"{"response":{"total":2,"persons":[]}}"#);
    let body_a = expected_body.clone();
    let mock_a = spawn_mock(move |_req| {
        let b = body_a.clone();
        async move {
            Response::builder()
                .status(StatusCode::OK)
                .header(http::header::CONTENT_TYPE, "application/json")
                .body(Full::new(b))
                .unwrap()
        }
    })
    .await;

    // Port fermé immédiatement : simule B arrêté (ECONNREFUSED).
    let dead_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_addr = dead_listener.local_addr().unwrap();
    drop(dead_listener);

    let mut cfg = Config::with_upstreams(
        "127.0.0.1:0".parse().unwrap(),
        mock_a.base_uri(),
        Some(format!("http://{dead_addr}").parse().unwrap()),
    )
    .unwrap();
    cfg.copy_percent = 100;
    cfg.cb_failure_threshold = 5;
    cfg.b_total_timeout = Duration::from_millis(200);
    cfg.b_connect_timeout = Duration::from_millis(50);

    let relay = start_relay(cfg).await.unwrap();
    let client = http_client();

    let started = Instant::now();
    for i in 0..8 {
        let uri: Uri = format!("http://{}/deces/api/v1/search?q=arrete{i}", relay.public_addr)
            .parse()
            .unwrap();
        let resp = client.get(uri).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(bytes, expected_body);
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(
        started.elapsed() < Duration::from_millis(500),
        "A doit rester rapide quand B est arrêté"
    );

    wait_until(Duration::from_millis(500), || {
        relay.state.snapshot().circuit_state == CircuitStateLabel::Open
    })
    .await;

    let snap = relay.state.snapshot();
    assert_eq!(snap.requests_a_total, 8);
    assert!(snap.b_errors_connect >= 5);
    assert_eq!(snap.circuit_state, CircuitStateLabel::Open);
    assert_eq!(snap.circuit_open_transitions, 1);

    relay.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn b_refusing_requests_is_invisible_to_a() {
    let expected_body = Bytes::from_static(br#"{"response":{"total":3,"persons":[]}}"#);
    let body_a = expected_body.clone();
    let mock_a = spawn_mock(move |_req| {
        let b = body_a.clone();
        async move {
            Response::builder()
                .status(StatusCode::OK)
                .header(http::header::CONTENT_TYPE, "application/json")
                .body(Full::new(b))
                .unwrap()
        }
    })
    .await;

    let mock_b = spawn_mock(move |_req| async move {
        Response::builder()
            .status(StatusCode::SERVICE_UNAVAILABLE)
            .header(http::header::CONTENT_TYPE, "application/json")
            .body(Full::new(Bytes::from_static(br#"{"error":"refused"}"#)))
            .unwrap()
    })
    .await;

    let mut cfg = Config::with_upstreams(
        "127.0.0.1:0".parse().unwrap(),
        mock_a.base_uri(),
        Some(mock_b.base_uri()),
    )
    .unwrap();
    cfg.copy_percent = 100;
    cfg.cb_failure_threshold = 5;

    let relay = start_relay(cfg).await.unwrap();
    let client = http_client();

    let started = Instant::now();
    for i in 0..7 {
        let uri: Uri = format!("http://{}/deces/api/v1/search?q=refus{i}", relay.public_addr)
            .parse()
            .unwrap();
        let resp = client.get(uri).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(bytes, expected_body);
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(started.elapsed() < Duration::from_millis(400));

    wait_until(Duration::from_millis(500), || {
        relay.state.snapshot().circuit_state == CircuitStateLabel::Open
    })
    .await;

    let snap = relay.state.snapshot();
    assert_eq!(snap.requests_a_total, 7);
    assert!(snap.b_errors_5xx >= 5);
    assert_eq!(snap.circuit_state, CircuitStateLabel::Open);

    relay.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn admission_bound_strictly_enforced_without_blocking_a() {
    let expected_body = Bytes::from_static(br#"{"response":{"total":42,"persons":[]}}"#);
    let body_a = expected_body.clone();
    let mock_a = spawn_mock(move |_req| {
        let b = body_a.clone();
        async move {
            Response::builder()
                .status(StatusCode::OK)
                .header(http::header::CONTENT_TYPE, "application/json")
                .body(Full::new(b))
                .unwrap()
        }
    })
    .await;

    let active_b = Arc::new(AtomicUsize::new(0));
    let peak_b = Arc::new(AtomicUsize::new(0));
    let active_srv = Arc::clone(&active_b);
    let peak_srv = Arc::clone(&peak_b);

    let mock_b = spawn_mock(move |_req| {
        let act = Arc::clone(&active_srv);
        let pk = Arc::clone(&peak_srv);
        async move {
            let cur = act.fetch_add(1, Ordering::SeqCst) + 1;
            pk.fetch_max(cur, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(250)).await;
            act.fetch_sub(1, Ordering::SeqCst);
            Response::builder()
                .status(StatusCode::OK)
                .header(http::header::CONTENT_TYPE, "application/json")
                .body(Full::new(Bytes::from_static(br#"{"response":{"total":42}}"#)))
                .unwrap()
        }
    })
    .await;

    let mut cfg = Config::with_upstreams(
        "127.0.0.1:0".parse().unwrap(),
        mock_a.base_uri(),
        Some(mock_b.base_uri()),
    )
    .unwrap();
    cfg.copy_percent = 100;
    cfg.copy_max_inflight = 2;
    cfg.copy_queue_capacity = 2;
    cfg.b_total_timeout = Duration::from_millis(1_500);

    let relay = start_relay(cfg).await.unwrap();
    let client = http_client();

    let started = Instant::now();
    let mut handles = Vec::new();
    for i in 0..12 {
        let c = client.clone();
        let addr = relay.public_addr;
        let exp = expected_body.clone();
        handles.push(tokio::spawn(async move {
            let uri: Uri = format!("http://{addr}/deces/api/v1/search?q=burst{i}")
                .parse()
                .unwrap();
            let resp = c.get(uri).await.unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
            let bytes = resp.into_body().collect().await.unwrap().to_bytes();
            assert_eq!(bytes, exp);
        }));
    }
    for h in handles {
        h.await.unwrap();
    }
    assert!(
        started.elapsed() < Duration::from_millis(200),
        "Les 12 requêtes A doivent rester rapides malgré saturation des permis B"
    );

    wait_until(Duration::from_millis(800), || {
        let s = relay.state.snapshot();
        s.copy_completed >= 2 && s.copy_inflight == 0
    })
    .await;

    let snap = relay.state.snapshot();
    assert_eq!(snap.requests_a_total, 12);
    assert!(
        peak_b.load(Ordering::SeqCst) <= 2,
        "La concurrence sur B a dépassé la borne 2: {}",
        peak_b.load(Ordering::SeqCst)
    );
    assert!(snap.copy_inflight_peak <= 2);
    assert!(snap.shed_y_permits >= 10, "expected >=10 sheds, got {}", snap.shed_y_permits);
    assert_eq!(snap.circuit_open_transitions, 0);
    assert_eq!(snap.circuit_state, CircuitStateLabel::Closed);

    relay.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn byte_for_byte_fidelity_header_isolation_and_large_post_id_passthrough() {
    let seen_a_headers: Arc<Mutex<Vec<HeaderMap>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_a_hdr_srv = Arc::clone(&seen_a_headers);

    let mock_a = spawn_mock(move |req| {
        let log_h = Arc::clone(&seen_a_hdr_srv);
        async move {
            let path = req.uri().path().to_string();
            let headers = req.headers().clone();
            log_h.lock().await.push(headers);
            let body = req.into_body().collect().await.unwrap().to_bytes();

            if path == "/deces/api/v1/search" {
                // Réponse volontairement non normalisée (espaces, UTF-8, en-têtes multiples)
                let exact = Bytes::from(
                    "{\n  \"z_first\" : \"Éléonore\",\n  \"a_second\" : [ 1 , 2 , 3 ]\n}\n",
                );
                Response::builder()
                    .status(StatusCode::OK)
                    .header(http::header::CONTENT_TYPE, "application/json; charset=utf-8")
                    .header("x-exact-a", "alpha")
                    .header("x-multi", "v1")
                    .header("x-multi", "v2")
                    .body(Full::new(exact))
                    .unwrap()
            } else {
                // Echo binaire exact pour POST /deces/api/v1/id/{id} (256 Kio)
                Response::builder()
                    .status(StatusCode::CREATED)
                    .header(http::header::CONTENT_TYPE, "application/octet-stream")
                    .body(Full::new(body))
                    .unwrap()
            }
        }
    })
    .await;

    let seen_b: Arc<Mutex<Vec<(String, HeaderMap, Bytes)>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_b_srv = Arc::clone(&seen_b);
    let mock_b = spawn_mock(move |req| {
        let log_b = Arc::clone(&seen_b_srv);
        async move {
            let pq = req
                .uri()
                .path_and_query()
                .map(|x| x.as_str().to_string())
                .unwrap_or_default();
            let hdrs = req.headers().clone();
            let body = req.into_body().collect().await.unwrap().to_bytes();
            log_b.lock().await.push((pq, hdrs, body));
            Response::builder()
                .status(StatusCode::OK)
                .header(http::header::CONTENT_TYPE, "application/json")
                .body(Full::new(Bytes::from_static(br#"{"ok":true}"#)))
                .unwrap()
        }
    })
    .await;

    let mut cfg = Config::with_upstreams(
        "127.0.0.1:0".parse().unwrap(),
        mock_a.base_uri(),
        Some(mock_b.base_uri()),
    )
    .unwrap();
    cfg.copy_percent = 100;
    cfg.copy_auth_token = Some("internal-b-secret-xyz".into());

    let relay = start_relay(cfg).await.unwrap();
    let client = http_client();

    // 1) POST /deces/api/v1/search : vérification octet-pour-octet + isolement en-têtes
    let req_body = Bytes::from_static(br#"{"lastName":"Dupont","size":20,"page":1}"#);
    let req = Request::builder()
        .method(Method::POST)
        .uri(format!("http://{}/deces/api/v1/search", relay.public_addr))
        .header(http::header::CONTENT_TYPE, "application/json")
        .header(http::header::AUTHORIZATION, "Bearer user-jwt-secret")
        .header(http::header::COOKIE, "session=private-cookie")
        .header("x-forwarded-for", "198.51.100.7")
        .header("x-matchid-copy-auth", "spoofed-by-client")
        .body(Full::new(req_body.clone()))
        .unwrap();

    let resp = client.request(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(resp.headers().get("x-exact-a").unwrap(), "alpha");
    let multi: Vec<&str> = resp
        .headers()
        .get_all("x-multi")
        .iter()
        .map(|v| v.to_str().unwrap())
        .collect();
    assert_eq!(multi, vec!["v1", "v2"]);
    let resp_bytes = resp.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(
        resp_bytes,
        Bytes::from("{\n  \"z_first\" : \"Éléonore\",\n  \"a_second\" : [ 1 , 2 , 3 ]\n}\n")
    );

    // 2) POST /deces/api/v1/id/{id} avec 256 Kio binaire (> 64 Kio capture) :
    //    pass-through exact vers A, ZÉRO copie vers B.
    let big_payload: Vec<u8> = (0..(256 * 1024)).map(|i| (i % 251) as u8).collect();
    let req_pdf = Request::builder()
        .method(Method::POST)
        .uri(format!(
            "http://{}/deces/api/v1/id/AbCdEf0123_-",
            relay.public_addr
        ))
        .header(http::header::CONTENT_TYPE, "application/pdf")
        .body(Full::new(Bytes::from(big_payload.clone())))
        .unwrap();
    let resp_pdf = client.request(req_pdf).await.unwrap();
    assert_eq!(resp_pdf.status(), StatusCode::CREATED);
    let echoed = resp_pdf.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(echoed.as_ref(), big_payload.as_slice());

    wait_until(Duration::from_millis(400), || {
        relay.state.snapshot().copy_completed == 1
    })
    .await;

    // A a reçu le JWT utilisateur mais PAS l'en-tête interne falsifié.
    let a_hdrs = seen_a_headers.lock().await;
    assert_eq!(a_hdrs.len(), 2);
    assert_eq!(
        a_hdrs[0].get(http::header::AUTHORIZATION).unwrap(),
        "Bearer user-jwt-secret"
    );
    assert!(!a_hdrs[0].contains_key("x-matchid-copy-auth"));

    // B n'a reçu QUE le POST /search (pas le POST /id), avec le jeton interne et ZÉRO secret client.
    let b_reqs = seen_b.lock().await;
    assert_eq!(b_reqs.len(), 1);
    assert_eq!(b_reqs[0].0, "/deces/api/v1/search");
    assert_eq!(b_reqs[0].2, req_body);
    assert_eq!(
        b_reqs[0].1.get("x-matchid-copy-auth").unwrap(),
        "internal-b-secret-xyz"
    );
    assert!(!b_reqs[0].1.contains_key(http::header::AUTHORIZATION));
    assert!(!b_reqs[0].1.contains_key(http::header::COOKIE));
    assert!(!b_reqs[0].1.contains_key("x-forwarded-for"));

    relay.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn routes_outside_closed_list_explicitly_refused_with_403() {
    let a_hits = Arc::new(AtomicUsize::new(0));
    let b_hits = Arc::new(AtomicUsize::new(0));
    let a_srv = Arc::clone(&a_hits);
    let b_srv = Arc::clone(&b_hits);

    let mock_a = spawn_mock(move |_req| {
        let h = Arc::clone(&a_srv);
        async move {
            h.fetch_add(1, Ordering::Relaxed);
            Response::builder()
                .status(StatusCode::OK)
                .header(http::header::CONTENT_TYPE, "application/json")
                .body(Full::new(Bytes::from_static(br#"{"ok":true}"#)))
                .unwrap()
        }
    })
    .await;

    let mock_b = spawn_mock(move |_req| {
        let h = Arc::clone(&b_srv);
        async move {
            h.fetch_add(1, Ordering::Relaxed);
            Response::builder()
                .status(StatusCode::OK)
                .header(http::header::CONTENT_TYPE, "application/json")
                .body(Full::new(Bytes::from_static(br#"{"ok":true}"#)))
                .unwrap()
        }
    })
    .await;

    let mut cfg = Config::with_upstreams(
        "127.0.0.1:0".parse().unwrap(),
        mock_a.base_uri(),
        Some(mock_b.base_uri()),
    )
    .unwrap();
    cfg.copy_percent = 100;

    let relay = start_relay(cfg).await.unwrap();
    let client = http_client();

    for (method, path) in [
        (Method::POST, "/deces/api/v1/auth"),
        (Method::POST, "/deces/api/v1/register"),
        (Method::POST, "/deces/api/v1/search/csv"),
        (Method::GET, "/deces/api/v1/queue"),
        (Method::GET, "/_search"),
        (Method::POST, "/_msearch"),
        (Method::DELETE, "/deces/api/v1/search"),
        (Method::GET, "/deces/api/v1/id/../auth"),
    ] {
        let req = Request::builder()
            .method(method)
            .uri(format!("http://{}{}", relay.public_addr, path))
            .body(Full::new(Bytes::new()))
            .unwrap();
        let resp = client.request(req).await.unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::FORBIDDEN,
            "route {path} doit recevoir 403 explicite"
        );
        assert_eq!(resp.headers().get("x-y-policy").unwrap(), "route-refused");
    }

    assert_eq!(a_hits.load(Ordering::Relaxed), 0);
    assert_eq!(b_hits.load(Ordering::Relaxed), 0);

    // Requêtes sur la surface candidate mais exclues par § 3 : A les sert, B ne reçoit RIEN.
    for (path, accept) in [
        ("/deces/api/v1/search?scroll=1m", "application/json"),
        ("/deces/api/v1/search?page=201&size=50", "application/json"),
        ("/deces/api/v1/search?q=dupont", "text/csv"),
    ] {
        let req = Request::builder()
            .method(Method::GET)
            .uri(format!("http://{}{}", relay.public_addr, path))
            .header(http::header::ACCEPT, HeaderValue::from_static(accept))
            .body(Full::new(Bytes::new()))
            .unwrap();
        let resp = client.request(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
    }

    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(a_hits.load(Ordering::Relaxed), 3);
    assert_eq!(b_hits.load(Ordering::Relaxed), 0);
    let snap = relay.state.snapshot();
    assert_eq!(snap.routes_refused_total, 8);
    assert_eq!(snap.copy_refused_route, 3);

    relay.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r3_surch_429_queue_wait_never_trips_circuit_while_memory_trips_immediately() {
    let mock_a = spawn_mock(move |_req| async move {
        Response::builder()
            .status(StatusCode::OK)
            .header(http::header::CONTENT_TYPE, "application/json")
            .body(Full::new(Bytes::from_static(br#"{"response":{"total":1}}"#)))
            .unwrap()
    })
    .await;

    let mode = Arc::new(AtomicUsize::new(0)); // 0 = 429 queue_wait, 1 = 429 memory
    let mode_srv = Arc::clone(&mode);
    let mock_b = spawn_mock(move |_req| {
        let m = Arc::clone(&mode_srv);
        async move {
            if m.load(Ordering::SeqCst) == 0 {
                Response::builder()
                    .status(StatusCode::TOO_MANY_REQUESTS)
                    .header("x-copy-shed", "queue")
                    .header(http::header::CONTENT_TYPE, "application/json")
                    .body(Full::new(Bytes::from_static(
                        br#"{"error":{"type":"es_rejected_execution_exception","reason":"queue wait limit [150] ms"}}"#,
                    )))
                    .unwrap()
            } else {
                Response::builder()
                    .status(StatusCode::TOO_MANY_REQUESTS)
                    .header("x-copy-shed", "memory")
                    .header(http::header::CONTENT_TYPE, "application/json")
                    .body(Full::new(Bytes::from_static(
                        br#"{"error":{"type":"circuit_breaking_exception","reason":"memory_limit"}}"#,
                    )))
                    .unwrap()
            }
        }
    })
    .await;

    let mut cfg = Config::with_upstreams(
        "127.0.0.1:0".parse().unwrap(),
        mock_a.base_uri(),
        Some(mock_b.base_uri()),
    )
    .unwrap();
    cfg.copy_percent = 100;
    cfg.cb_failure_threshold = 5;

    let relay = start_relay(cfg).await.unwrap();
    let client = http_client();

    // 8 rejets 429 queue_wait consécutifs (> seuil 5) -> 0 ouverture du coupe-circuit.
    for i in 0..8 {
        let uri: Uri = format!("http://{}/deces/api/v1/search?q=qw{i}", relay.public_addr)
            .parse()
            .unwrap();
        let resp = client.get(uri).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
    }

    wait_until(Duration::from_millis(500), || {
        relay.state.snapshot().shed_surch_queue_wait == 8
    })
    .await;

    let snap = relay.state.snapshot();
    assert_eq!(snap.shed_surch_queue, 8);
    assert_eq!(snap.shed_surch_queue_wait, 8);
    assert_eq!(snap.circuit_state, CircuitStateLabel::Closed);
    assert_eq!(snap.circuit_open_transitions, 0);

    // 1 rejet mémoire -> arrêt immédiat MemoryTripped.
    mode.store(1, Ordering::SeqCst);
    let uri: Uri = format!("http://{}/deces/api/v1/search?q=oom", relay.public_addr)
        .parse()
        .unwrap();
    let resp = client.get(uri).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    wait_until(Duration::from_millis(500), || {
        relay.state.snapshot().circuit_state == CircuitStateLabel::MemoryTripped
    })
    .await;

    let snap2 = relay.state.snapshot();
    assert_eq!(snap2.shed_surch_memory, 1);
    assert_eq!(snap2.circuit_state, CircuitStateLabel::MemoryTripped);
    assert_eq!(snap2.circuit_open_transitions, 1);

    relay.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn healthz_and_admin_copy_stop_work_with_token() {
    let mock_a = spawn_mock(move |_req| async move {
        Response::builder()
            .status(StatusCode::OK)
            .header(http::header::CONTENT_TYPE, "application/json")
            .body(Full::new(Bytes::from_static(br#"{"ok":true}"#)))
            .unwrap()
    })
    .await;

    let b_hits = Arc::new(AtomicUsize::new(0));
    let b_srv = Arc::clone(&b_hits);
    let mock_b = spawn_mock(move |_req| {
        let h = Arc::clone(&b_srv);
        async move {
            h.fetch_add(1, Ordering::Relaxed);
            Response::builder()
                .status(StatusCode::OK)
                .header(http::header::CONTENT_TYPE, "application/json")
                .body(Full::new(Bytes::from_static(br#"{"ok":true}"#)))
                .unwrap()
        }
    })
    .await;

    let mut cfg = Config::with_upstreams(
        "127.0.0.1:0".parse().unwrap(),
        mock_a.base_uri(),
        Some(mock_b.base_uri()),
    )
    .unwrap();
    cfg.admin_listen_addr = Some("127.0.0.1:0".parse().unwrap());
    cfg.admin_token = Some("adm-secret-42".into());
    cfg.copy_percent = 100;

    let relay = start_relay(cfg).await.unwrap();
    let admin_addr = relay.admin_addr.unwrap();
    let client = http_client();

    // Santé minimale locale
    let h_resp = client
        .get(format!("http://{}/healthz", relay.public_addr).parse().unwrap())
        .await
        .unwrap();
    assert_eq!(h_resp.status(), StatusCode::OK);
    let h_json: serde_json::Value =
        serde_json::from_slice(&h_resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(h_json["status"], "ok");

    // Admin sans jeton -> 401
    let unauth = client
        .get(format!("http://{admin_addr}/admin/status").parse().unwrap())
        .await
        .unwrap();
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

    // Admin POST /admin/copy-stop avec jeton -> bascule immédiate à 0 %
    let stop_req = Request::builder()
        .method(Method::POST)
        .uri(format!("http://{admin_addr}/admin/copy-stop"))
        .header(http::header::AUTHORIZATION, "Bearer adm-secret-42")
        .body(Full::new(Bytes::new()))
        .unwrap();
    let stop_resp = client.request(stop_req).await.unwrap();
    assert_eq!(stop_resp.status(), StatusCode::OK);

    // Requête suivante : A sert, 0 copie vers B
    let resp = client
        .get(
            format!("http://{}/deces/api/v1/search?q=afterstop", relay.public_addr)
                .parse()
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert_eq!(b_hits.load(Ordering::Relaxed), 0);
    assert_eq!(relay.state.snapshot().copy_percent, 0);

    relay.shutdown();
}

/// Constats 4 & 8 :
/// - clés de query encodées (%73croll, %73ize), doublons (size), clés inconnues refusées ;
/// - clés JSON POST dupliquées ou \u0073croll refusées de façon déterministe dans l'exécuteur
///   détaché (hors poll_frame), sans bloquer ni perturber A ;
/// - POST valide bien copiée ensuite.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn encoded_query_keys_and_duplicate_json_post_keys_are_refused_without_blocking_a() {
    let a_hits = Arc::new(AtomicUsize::new(0));
    let b_hits = Arc::new(AtomicUsize::new(0));
    let a_srv = Arc::clone(&a_hits);
    let b_srv = Arc::clone(&b_hits);

    let mock_a = spawn_mock(move |req| {
        let h = Arc::clone(&a_srv);
        async move {
            h.fetch_add(1, Ordering::Relaxed);
            let _ = req.into_body().collect().await;
            Response::builder()
                .status(StatusCode::OK)
                .header(http::header::CONTENT_TYPE, "application/json")
                .body(Full::new(Bytes::from_static(
                    br#"{"response":{"total":1,"persons":[]}}"#,
                )))
                .unwrap()
        }
    })
    .await;

    let mock_b = spawn_mock(move |req| {
        let h = Arc::clone(&b_srv);
        async move {
            h.fetch_add(1, Ordering::Relaxed);
            let _ = req.into_body().collect().await;
            Response::builder()
                .status(StatusCode::OK)
                .header(http::header::CONTENT_TYPE, "application/json")
                .body(Full::new(Bytes::from_static(br#"{"ok":true}"#)))
                .unwrap()
        }
    })
    .await;

    let mut cfg = Config::with_upstreams(
        "127.0.0.1:0".parse().unwrap(),
        mock_a.base_uri(),
        Some(mock_b.base_uri()),
    )
    .unwrap();
    cfg.copy_percent = 100;

    let relay = start_relay(cfg).await.unwrap();
    let client = http_client();

    // 1) GET /search avec clés encodées / doublons / inconnues -> A sert, 0 copie B
    for pq in [
        "/deces/api/v1/search?%73croll=1m",
        "/deces/api/v1/search?size=1&%73ize=50",
        "/deces/api/v1/search?size=1&size=50",
        "/deces/api/v1/search?q=dupont&unknownParam=1",
    ] {
        let resp = client
            .get(format!("http://{}{}", relay.public_addr, pq).parse().unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let _ = resp.into_body().collect().await.unwrap();
    }

    // 2) POST /search avec doublon de clé JSON ou \u0073croll -> A sert, validation détachée refuse
    for bad_json in [
        br#"{"lastName":"Dupont","size":10,"size":50}"#.as_slice(),
        br#"{"lastName":"Dupont","size":10,"SIZE":50}"#.as_slice(),
        br#"{"\u0073croll":"1m"}"#.as_slice(),
        br#"{"lastName":"Dupont","unknownField":1}"#.as_slice(),
    ] {
        let req = Request::builder()
            .method(Method::POST)
            .uri(format!("http://{}/deces/api/v1/search", relay.public_addr))
            .header(http::header::CONTENT_TYPE, "application/json")
            .body(Full::new(Bytes::copy_from_slice(bad_json)))
            .unwrap();
        let resp = client.request(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let _ = resp.into_body().collect().await.unwrap();
    }

    wait_until(Duration::from_millis(500), || {
        relay.state.snapshot().copy_refused_route == 8
    })
    .await;

    let snap_before = relay.state.snapshot();
    assert_eq!(a_hits.load(Ordering::Relaxed), 8);
    assert_eq!(b_hits.load(Ordering::Relaxed), 0);
    assert_eq!(snap_before.copy_refused_route, 8);
    assert_eq!(snap_before.copy_admitted, 0);
    assert_eq!(snap_before.copy_completed, 0);

    // 3) POST /search valide -> A sert ET B reçoit exactement 1 copie
    let valid_req = Request::builder()
        .method(Method::POST)
        .uri(format!("http://{}/deces/api/v1/search", relay.public_addr))
        .header(http::header::CONTENT_TYPE, "application/json")
        .body(Full::new(Bytes::from_static(
            br#"{"lastName":"Dupont","size":20,"page":1}"#,
        )))
        .unwrap();
    let resp = client.request(valid_req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let _ = resp.into_body().collect().await.unwrap();

    wait_until(Duration::from_millis(500), || {
        relay.state.snapshot().copy_completed == 1
    })
    .await;

    let snap_after = relay.state.snapshot();
    assert_eq!(a_hits.load(Ordering::Relaxed), 9);
    assert_eq!(b_hits.load(Ordering::Relaxed), 1);
    assert_eq!(snap_after.copy_admitted, 1);
    assert_eq!(snap_after.copy_completed, 1);

    relay.shutdown();
}

/// Constat 5 : un amont A qui stalle en plein corps streamé ne doit pas faire pendre la
/// connexion client ; `a_read_timeout` interrompt le flux (en mode tee comme en pass-through),
/// libère le permis de capture et n'envoie aucune copie vers B.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn upstream_a_mid_body_stall_triggers_read_timeout_without_hanging() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let stall_a_addr = listener.local_addr().unwrap();
    let (stop_tx, mut stop_rx) = oneshot::channel::<()>();

    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut stop_rx => break,
                accepted = listener.accept() => {
                    let Ok((stream, _)) = accepted else { continue };
                    tokio::spawn(async move {
                        let mut buf = [0u8; 2048];
                        let _ = raw_read_some(&stream, &mut buf).await;
                        // Envoie les en-têtes 200 OK et un premier chunk JSON incomplet, puis stalle.
                        let partial = concat!(
                            "HTTP/1.1 200 OK\r\n",
                            "Content-Type: application/json\r\n",
                            "Transfer-Encoding: chunked\r\n",
                            "\r\n",
                            "c\r\n",
                            "{\"partial\":1\r\n"
                        );
                        let _ = raw_write_all(&stream, partial.as_bytes()).await;
                        tokio::time::sleep(Duration::from_secs(30)).await;
                    });
                }
            }
        }
    });

    let b_hits = Arc::new(AtomicUsize::new(0));
    let b_srv = Arc::clone(&b_hits);
    let mock_b = spawn_mock(move |_req| {
        let h = Arc::clone(&b_srv);
        async move {
            h.fetch_add(1, Ordering::Relaxed);
            Response::builder()
                .status(StatusCode::OK)
                .header(http::header::CONTENT_TYPE, "application/json")
                .body(Full::new(Bytes::from_static(br#"{"ok":true}"#)))
                .unwrap()
        }
    })
    .await;

    let mut cfg = Config::with_upstreams(
        "127.0.0.1:0".parse().unwrap(),
        format!("http://{stall_a_addr}").parse().unwrap(),
        Some(mock_b.base_uri()),
    )
    .unwrap();
    cfg.copy_percent = 100;
    cfg.a_read_timeout = Duration::from_millis(150);
    let max_buffers = cfg.capture_max_buffers;

    let relay = start_relay(cfg).await.unwrap();
    let client = http_client();

    // 1) Chemin Tee (GET /search tiré pour copie)
    let started_tee = Instant::now();
    let resp_tee = client
        .get(
            format!("http://{}/deces/api/v1/search?q=stall", relay.public_addr)
                .parse()
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_tee.status(), StatusCode::OK);
    let body_res = resp_tee.into_body().collect().await;
    let elapsed_tee = started_tee.elapsed();
    assert!(
        body_res.is_err(),
        "le flux stallé en plein corps doit se terminer en erreur au timeout"
    );
    assert!(
        elapsed_tee >= Duration::from_millis(120) && elapsed_tee < Duration::from_millis(700),
        "durée attendue proche de a_read_timeout (150ms), observée: {elapsed_tee:?}"
    );

    // 2) Chemin PassThrough pur (POST /id/{id})
    let started_pt = Instant::now();
    let req_pt = Request::builder()
        .method(Method::POST)
        .uri(format!(
            "http://{}/deces/api/v1/id/AbCdEf0123_-",
            relay.public_addr
        ))
        .header(http::header::CONTENT_TYPE, "application/pdf")
        .body(Full::new(Bytes::from_static(b"%PDF-1.7")))
        .unwrap();
    let resp_pt = client.request(req_pt).await.unwrap();
    assert_eq!(resp_pt.status(), StatusCode::OK);
    let body_pt_res = resp_pt.into_body().collect().await;
    let elapsed_pt = started_pt.elapsed();
    assert!(body_pt_res.is_err());
    assert!(
        elapsed_pt >= Duration::from_millis(120) && elapsed_pt < Duration::from_millis(700),
        "durée pass-through attendue proche de 150ms, observée: {elapsed_pt:?}"
    );

    tokio::time::sleep(Duration::from_millis(60)).await;
    assert_eq!(b_hits.load(Ordering::Relaxed), 0);
    assert_eq!(relay.state.capture_buffers.available_permits(), max_buffers);

    let _ = stop_tx.send(());
    relay.shutdown();
}

/// Constat 5 : `a_write_timeout` est appliqué sur le streaming montant vers A : un corps de
/// requête qui stalle déclenche le timeout d'écriture sans attendre `a_read_timeout`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn upstream_a_write_timeout_terminates_stalled_request_body() {
    let mock_a = spawn_mock(move |req| async move {
        // Consomme le corps entrant jusqu'à la fin (ou erreur amont).
        let _ = req.into_body().collect().await;
        Response::builder()
            .status(StatusCode::OK)
            .header(http::header::CONTENT_TYPE, "application/json")
            .body(Full::new(Bytes::from_static(br#"{"ok":true}"#)))
            .unwrap()
    })
    .await;

    let mut cfg = Config::with_upstreams(
        "127.0.0.1:0".parse().unwrap(),
        mock_a.base_uri(),
        None,
    )
    .unwrap();
    cfg.a_write_timeout = Duration::from_millis(150);
    cfg.a_read_timeout = Duration::from_secs(5);

    let relay = start_relay(cfg).await.unwrap();

    let stream = TcpStream::connect(relay.public_addr).await.unwrap();
    stream.set_nodelay(true).unwrap();

    let started = Instant::now();
    let incomplete_req = concat!(
        "POST /deces/api/v1/id/AbCdEf0123_- HTTP/1.1\r\n",
        "Host: deces.matchid.io\r\n",
        "Content-Type: application/pdf\r\n",
        "Content-Length: 10000\r\n",
        "\r\n",
        "hello"
    );
    raw_write_all(&stream, incomplete_req.as_bytes())
        .await
        .unwrap();

    let mut resp_buf = vec![0u8; 1024];
    let n = tokio::time::timeout(
        Duration::from_millis(800),
        raw_read_some(&stream, &mut resp_buf),
    )
    .await
    .expect("a_write_timeout doit déclencher bien avant a_read_timeout (5s)")
    .unwrap();
    let elapsed = started.elapsed();

    let resp_str = String::from_utf8_lossy(&resp_buf[..n]);
    assert!(
        resp_str.starts_with("HTTP/1.1 504") || resp_str.starts_with("HTTP/1.1 502"),
        "réponse attendue 504/502 au timeout d'écriture, reçu: {resp_str:?}"
    );
    assert!(
        elapsed >= Duration::from_millis(120) && elapsed < Duration::from_millis(800),
        "durée attendue proche de a_write_timeout (150ms), observée: {elapsed:?}"
    );

    relay.shutdown();
}

/// Constat 11 : couverture des 4 branches d'abandon de capture sans impact sur A :
/// 1) requête > 64 Kio (`shed_y_size`),
/// 2) réponse > 512 Kio (`shed_y_size`),
/// 3) réponse A 200 OK avec erreur métier cachée,
/// 4) flux A tronqué (EOF prématuré).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn overflow_business_error_and_truncated_a_stream_branches() {
    let big_resp_payload = {
        let padding = "x".repeat(560 * 1024);
        Bytes::from(format!(r#"{{"response":{{"total":1,"pad":"{padding}"}}}}"#))
    };
    let big_resp_srv = big_resp_payload.clone();

    let mock_a = spawn_mock(move |req| {
        let big = big_resp_srv.clone();
        async move {
            let query = req.uri().query().unwrap_or("").to_string();
            let method = req.method().clone();
            let req_bytes = req.into_body().collect().await.unwrap().to_bytes();

            if method == Method::POST {
                // Retourne la taille exacte reçue pour prouver qu'aucune troncature n'a eu lieu sur A.
                let body = format!(r#"{{"received_bytes":{}}}"#, req_bytes.len());
                Response::builder()
                    .status(StatusCode::OK)
                    .header(http::header::CONTENT_TYPE, "application/json")
                    .body(Full::new(Bytes::from(body)))
                    .unwrap()
            } else if query == "q=bigresp" {
                Response::builder()
                    .status(StatusCode::OK)
                    .header(http::header::CONTENT_TYPE, "application/json")
                    .body(Full::new(big))
                    .unwrap()
            } else if query == "q=bizerr1" {
                Response::builder()
                    .status(StatusCode::OK)
                    .header(http::header::CONTENT_TYPE, "application/json")
                    .body(Full::new(Bytes::from_static(
                        br#"{"error":"backend_query_failed"}"#,
                    )))
                    .unwrap()
            } else {
                Response::builder()
                    .status(StatusCode::OK)
                    .header(http::header::CONTENT_TYPE, "application/json")
                    .body(Full::new(Bytes::from_static(
                        br#"{"response":{"error":"nested_es_error","total":0}}"#,
                    )))
                    .unwrap()
            }
        }
    })
    .await;

    let b_hits = Arc::new(AtomicUsize::new(0));
    let b_srv = Arc::clone(&b_hits);
    let mock_b = spawn_mock(move |_req| {
        let h = Arc::clone(&b_srv);
        async move {
            h.fetch_add(1, Ordering::Relaxed);
            Response::builder()
                .status(StatusCode::OK)
                .header(http::header::CONTENT_TYPE, "application/json")
                .body(Full::new(Bytes::from_static(br#"{"ok":true}"#)))
                .unwrap()
        }
    })
    .await;

    let mut cfg = Config::with_upstreams(
        "127.0.0.1:0".parse().unwrap(),
        mock_a.base_uri(),
        Some(mock_b.base_uri()),
    )
    .unwrap();
    cfg.copy_percent = 100;
    let max_buffers = cfg.capture_max_buffers;

    let relay = start_relay(cfg).await.unwrap();
    let client = http_client();

    // Branche 1 : requête POST /search > 64 Kio -> transmise intacte à A, capture abandonnée (`shed_y_size`)
    let big_req_body = Bytes::from(format!(r#"{{"lastName":"{}"}}"#, "A".repeat(70 * 1024)));
    let req_over = Request::builder()
        .method(Method::POST)
        .uri(format!("http://{}/deces/api/v1/search", relay.public_addr))
        .header(http::header::CONTENT_TYPE, "application/json")
        .body(Full::new(big_req_body.clone()))
        .unwrap();
    let resp_over = client.request(req_over).await.unwrap();
    assert_eq!(resp_over.status(), StatusCode::OK);
    let resp_over_bytes = resp_over.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(
        resp_over_bytes,
        Bytes::from(format!(r#"{{"received_bytes":{}}}"#, big_req_body.len()))
    );

    // Branche 2 : réponse A > 512 Kio -> livrée octet-pour-octet au client, capture abandonnée (`shed_y_size`)
    let resp_big = client
        .get(
            format!("http://{}/deces/api/v1/search?q=bigresp", relay.public_addr)
                .parse()
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_big.status(), StatusCode::OK);
    let got_big = resp_big.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(got_big, big_resp_payload);

    // Branche 3 : réponses A 200 OK avec erreur métier cachée (racine et imbriquée) -> 0 copie B
    for q in ["q=bizerr1", "q=bizerr2"] {
        let resp_err = client
            .get(
                format!("http://{}/deces/api/v1/search?{q}", relay.public_addr)
                    .parse()
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp_err.status(), StatusCode::OK);
        let _ = resp_err.into_body().collect().await.unwrap();
    }

    tokio::time::sleep(Duration::from_millis(80)).await;
    let snap = relay.state.snapshot();
    assert_eq!(snap.requests_a_total, 4);
    assert_eq!(snap.shed_y_size, 2);
    assert_eq!(snap.copy_admitted, 0);
    assert_eq!(snap.copy_completed, 0);
    assert_eq!(b_hits.load(Ordering::Relaxed), 0);
    assert_eq!(relay.state.capture_buffers.available_permits(), max_buffers);

    relay.shutdown();

    // Branche 4 : flux A tronqué (Content-Length annoncé 500, coupure TCP après 14 octets)
    let trunc_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let trunc_addr = trunc_listener.local_addr().unwrap();
    let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut stop_rx => break,
                accepted = trunc_listener.accept() => {
                    let Ok((stream, _)) = accepted else { continue };
                    tokio::spawn(async move {
                        let mut buf = [0u8; 2048];
                        let _ = raw_read_some(&stream, &mut buf).await;
                        let truncated = concat!(
                            "HTTP/1.1 200 OK\r\n",
                            "Content-Type: application/json\r\n",
                            "Content-Length: 500\r\n",
                            "\r\n",
                            "{\"truncated\":1"
                        );
                        let _ = raw_write_all(&stream, truncated.as_bytes()).await;
                        drop(stream);
                    });
                }
            }
        }
    });

    let mut cfg_trunc = Config::with_upstreams(
        "127.0.0.1:0".parse().unwrap(),
        format!("http://{trunc_addr}").parse().unwrap(),
        Some(mock_b.base_uri()),
    )
    .unwrap();
    cfg_trunc.copy_percent = 100;
    let relay_trunc = start_relay(cfg_trunc).await.unwrap();

    let resp_trunc = client
        .get(
            format!(
                "http://{}/deces/api/v1/search?q=trunc",
                relay_trunc.public_addr
            )
            .parse()
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_trunc.status(), StatusCode::OK);
    assert!(
        resp_trunc.into_body().collect().await.is_err(),
        "un flux A tronqué doit remonter une erreur de corps au client"
    );

    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(b_hits.load(Ordering::Relaxed), 0);
    assert_eq!(relay_trunc.state.snapshot().copy_admitted, 0);
    assert_eq!(
        relay_trunc.state.capture_buffers.available_permits(),
        max_buffers
    );

    let _ = stop_tx.send(());
    relay_trunc.shutdown();
}

/// Constat 15 : un port admin sans jeton refuse le démarrage (fail-closed),
/// jamais un accès libre accidentel après une erreur de configuration.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn admin_listen_without_token_is_refused_at_startup() {
    let mock_a = spawn_mock(move |_req| async move {
        Response::builder()
            .status(StatusCode::OK)
            .header(http::header::CONTENT_TYPE, "application/json")
            .body(Full::new(Bytes::from_static(br#"{"ok":true}"#)))
            .unwrap()
    })
    .await;

    let mut cfg = Config::with_upstreams(
        "127.0.0.1:0".parse().unwrap(),
        mock_a.base_uri(),
        None,
    )
    .unwrap();
    cfg.admin_listen_addr = Some("127.0.0.1:0".parse().unwrap());
    // Pas de jeton : démarrage refusé.
    assert!(start_relay(cfg.clone()).await.is_err());

    // Avec jeton : démarrage accepté.
    cfg.admin_token = Some("adm-secret-42".into());
    let relay = start_relay(cfg).await.unwrap();
    assert!(relay.admin_addr.is_some());
    relay.shutdown();
}

/// Comparateur § 5 bout-à-bout : A et B identiques -> conforme ; B avec une
/// personne différente à total égal -> verdict `persons`, ratio comparable visible.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn comparator_counts_conformant_then_persons_divergence() {
    const BODY_A: &[u8] = br#"{"response":{"total":2,"page":1,"size":20,"persons":[{"id":"AAAAAAAAAAAA","score":10.0},{"id":"BBBBBBBBBBBB","score":5.0}]}}"#;
    const BODY_B_DIFF: &[u8] = br#"{"response":{"total":2,"page":1,"size":20,"persons":[{"id":"AAAAAAAAAAAA","score":10.0},{"id":"CCCCCCCCCCCC","score":5.0}]}}"#;

    let mock_a = spawn_mock(move |_req| async move {
        Response::builder()
            .status(StatusCode::OK)
            .header(http::header::CONTENT_TYPE, "application/json")
            .body(Full::new(Bytes::from_static(BODY_A)))
            .unwrap()
    })
    .await;

    let b_mode = Arc::new(AtomicUsize::new(0));
    let b_mode_srv = Arc::clone(&b_mode);
    let mock_b = spawn_mock(move |_req| {
        let m = Arc::clone(&b_mode_srv);
        async move {
            let body: &[u8] = if m.load(Ordering::Relaxed) == 0 {
                BODY_A
            } else {
                BODY_B_DIFF
            };
            Response::builder()
                .status(StatusCode::OK)
                .header(http::header::CONTENT_TYPE, "application/json")
                .body(Full::new(Bytes::copy_from_slice(body)))
                .unwrap()
        }
    })
    .await;

    let mut cfg = Config::with_upstreams(
        "127.0.0.1:0".parse().unwrap(),
        mock_a.base_uri(),
        Some(mock_b.base_uri()),
    )
    .unwrap();
    cfg.copy_percent = 100;
    let relay = start_relay(cfg).await.unwrap();

    let search = |relay_addr: SocketAddr| {
        let client = http_client();
        async move {
            let resp = client
                .get(
                    format!("http://{relay_addr}/deces/api/v1/search?q=dupont")
                        .parse()
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
            let _ = resp.into_body().collect().await.unwrap();
        }
    };

    // 1) A == B : conforme, paire comparable, ratio 1000 permille.
    search(relay.public_addr).await;
    wait_until(Duration::from_millis(500), || {
        relay.state.snapshot().verdict_conformant == 1
    })
    .await;
    let snap = relay.state.snapshot();
    assert_eq!(snap.pairs_total, 1);
    assert_eq!(snap.pairs_comparable, 1);
    assert_eq!(snap.verdict_conformant, 1);
    assert_eq!(snap.comparable_ratio_permille, 1000);

    // 2) B diverge par les personnes à total égal : verdict persons.
    b_mode.store(1, Ordering::Relaxed);
    search(relay.public_addr).await;
    wait_until(Duration::from_millis(500), || {
        relay.state.snapshot().verdict_persons == 1
    })
    .await;
    let snap = relay.state.snapshot();
    assert_eq!(snap.pairs_total, 2);
    assert_eq!(snap.pairs_comparable, 2);
    assert_eq!(snap.verdict_persons, 1);
    assert_eq!(snap.verdict_total, 0);
    assert_eq!(snap.verdict_indecisive, 0);

    relay.shutdown();
}

/// Bouton 0 % du socle (§ 8.2 local) : arrêt explicite puis reprise sur génération
/// courante ; A sert toujours 200, B ne reçoit rien pendant l'arrêt.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn copy_stop_then_resume_restores_copies_without_affecting_a() {
    const BODY: &[u8] = br#"{"response":{"total":1,"persons":[{"id":"AAAAAAAAAAAA","score":1.0}]}}"#;

    let mock_a = spawn_mock(move |_req| async move {
        Response::builder()
            .status(StatusCode::OK)
            .header(http::header::CONTENT_TYPE, "application/json")
            .body(Full::new(Bytes::from_static(BODY)))
            .unwrap()
    })
    .await;

    let b_hits = Arc::new(AtomicUsize::new(0));
    let b_srv = Arc::clone(&b_hits);
    let mock_b = spawn_mock(move |_req| {
        let h = Arc::clone(&b_srv);
        async move {
            h.fetch_add(1, Ordering::Relaxed);
            Response::builder()
                .status(StatusCode::OK)
                .header(http::header::CONTENT_TYPE, "application/json")
                .body(Full::new(Bytes::from_static(BODY)))
                .unwrap()
        }
    })
    .await;

    let mut cfg = Config::with_upstreams(
        "127.0.0.1:0".parse().unwrap(),
        mock_a.base_uri(),
        Some(mock_b.base_uri()),
    )
    .unwrap();
    cfg.admin_listen_addr = Some("127.0.0.1:0".parse().unwrap());
    cfg.admin_token = Some("adm-secret-42".into());
    cfg.copy_percent = 100;

    let relay = start_relay(cfg).await.unwrap();
    let admin_addr = relay.admin_addr.unwrap();
    let client = http_client();

    let do_search = |addr: SocketAddr| {
        let client = http_client();
        async move {
            let resp = client
                .get(format!("http://{addr}/deces/api/v1/search?q=dupont").parse().unwrap())
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
            let _ = resp.into_body().collect().await.unwrap();
        }
    };

    // Copie active avant arrêt.
    do_search(relay.public_addr).await;
    wait_until(Duration::from_millis(500), || {
        b_hits.load(Ordering::Relaxed) == 1
    })
    .await;
    assert_eq!(b_hits.load(Ordering::Relaxed), 1);

    // Arrêt explicite (401 sans jeton, puis 200 avec jeton).
    let unauth_stop = Request::builder()
        .method(Method::POST)
        .uri(format!("http://{admin_addr}/admin/copy-stop"))
        .body(Full::new(Bytes::new()))
        .unwrap();
    assert_eq!(
        client.request(unauth_stop).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );

    let stop_req = Request::builder()
        .method(Method::POST)
        .uri(format!("http://{admin_addr}/admin/copy-stop"))
        .header(http::header::AUTHORIZATION, concat!("Bearer ", "adm-secret-42"))
        .body(Full::new(Bytes::new()))
        .unwrap();
    let stop_resp = client.request(stop_req).await.unwrap();
    assert_eq!(stop_resp.status(), StatusCode::OK);
    let stop_json: serde_json::Value =
        serde_json::from_slice(&stop_resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let stopped_generation = stop_json["generation"].as_u64().unwrap();
    assert_eq!(stop_json["copy_stopped"], serde_json::Value::Bool(true));

    let snap = relay.state.snapshot();
    assert!(snap.copy_stopped);
    assert_eq!(snap.copy_percent, 0);
    assert_eq!(snap.copy_stop_total, 1);

    // Pendant l'arrêt : A sert toujours 200, zéro hit B supplémentaire.
    do_search(relay.public_addr).await;
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(b_hits.load(Ordering::Relaxed), 1);

    // Reprise avec une génération périmée : 409, aucun effet.
    let stale_req = Request::builder()
        .method(Method::POST)
        .uri(format!("http://{admin_addr}/admin/copy-resume"))
        .header(http::header::AUTHORIZATION, concat!("Bearer ", "adm-secret-42"))
        .header(http::header::CONTENT_TYPE, "application/json")
        .body(Full::new(Bytes::from(
            br#"{"percent":100,"generation":1}"#.as_slice(),
        )))
        .unwrap();
    let stale_resp = client.request(stale_req).await.unwrap();
    assert_eq!(stale_resp.status(), StatusCode::CONFLICT);
    assert_eq!(b_hits.load(Ordering::Relaxed), 1);
    assert!(relay.state.snapshot().copy_stopped);

    // Reprise sur la génération courante : 200, copies restaurées.
    let resume_body = format!(r#"{{"percent":100,"generation":{stopped_generation}}}"#);
    let resume_req = Request::builder()
        .method(Method::POST)
        .uri(format!("http://{admin_addr}/admin/copy-resume"))
        .header(http::header::AUTHORIZATION, concat!("Bearer ", "adm-secret-42"))
        .header(http::header::CONTENT_TYPE, "application/json")
        .body(Full::new(Bytes::from(resume_body)))
        .unwrap();
    let resume_resp = client.request(resume_req).await.unwrap();
    assert_eq!(resume_resp.status(), StatusCode::OK);
    let resume_json: serde_json::Value =
        serde_json::from_slice(&resume_resp.into_body().collect().await.unwrap().to_bytes())
            .unwrap();
    assert_eq!(resume_json["copy_stopped"], serde_json::Value::Bool(false));

    let snap = relay.state.snapshot();
    assert!(!snap.copy_stopped);
    assert_eq!(snap.copy_percent, 100);
    assert_eq!(snap.copy_resume_total, 1);
    assert!(snap.copy_resume_rejected >= 1);

    // Reprise immédiate sans nouvel arrêt : 409 not_stopped.
    let again_body = format!(r#"{{"percent":100,"generation":{}}}"#, snap.generation);
    let again_req = Request::builder()
        .method(Method::POST)
        .uri(format!("http://{admin_addr}/admin/copy-resume"))
        .header(http::header::AUTHORIZATION, concat!("Bearer ", "adm-secret-42"))
        .header(http::header::CONTENT_TYPE, "application/json")
        .body(Full::new(Bytes::from(again_body)))
        .unwrap();
    assert_eq!(
        client.request(again_req).await.unwrap().status(),
        StatusCode::CONFLICT
    );

    // La copie repart après reprise, toujours sans impacter A.
    do_search(relay.public_addr).await;
    wait_until(Duration::from_millis(500), || {
        b_hits.load(Ordering::Relaxed) == 2
    })
    .await;
    assert_eq!(b_hits.load(Ordering::Relaxed), 2);

    relay.shutdown();
}

/// Constat 1 (§ 5.1) : la forme réelle de l'erreur métier cachée de
/// `deces-backend` en HTTP 200 (`{"msg":"Elasticsearch request failed",...}`,
/// `B/models/result.ts:242-254` en `1227f92b`) est exclue de la copie côté A et
/// qualifiée `Indecisive` — jamais `Conformant` — côté B.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn hidden_msg_error_form_is_never_copied_and_never_conformant() {
    const HEALTHY: &[u8] = br#"{"response":{"total":1,"persons":[{"id":"AAAAAAAAAAAA","score":1.0}]}}"#;
    const MSG_FORM: &[u8] = br#"{"msg":"Elasticsearch request failed","response":{"total":0,"maxScoreES":0,"size":20,"page":1,"delay":0,"persons":[]}}"#;

    let a_mode = Arc::new(AtomicUsize::new(1));
    let a_mode_srv = Arc::clone(&a_mode);
    let mock_a = spawn_mock(move |_req| {
        let m = Arc::clone(&a_mode_srv);
        async move {
            let body: &[u8] = if m.load(Ordering::Relaxed) == 1 {
                MSG_FORM
            } else {
                HEALTHY
            };
            Response::builder()
                .status(StatusCode::OK)
                .header(http::header::CONTENT_TYPE, "application/json")
                .body(Full::new(Bytes::copy_from_slice(body)))
                .unwrap()
        }
    })
    .await;

    let b_mode = Arc::new(AtomicUsize::new(0));
    let b_mode_srv = Arc::clone(&b_mode);
    let b_hits = Arc::new(AtomicUsize::new(0));
    let b_hits_srv = Arc::clone(&b_hits);
    let mock_b = spawn_mock(move |_req| {
        let m = Arc::clone(&b_mode_srv);
        let h = Arc::clone(&b_hits_srv);
        async move {
            h.fetch_add(1, Ordering::Relaxed);
            let body: &[u8] = if m.load(Ordering::Relaxed) == 1 {
                MSG_FORM
            } else {
                HEALTHY
            };
            Response::builder()
                .status(StatusCode::OK)
                .header(http::header::CONTENT_TYPE, "application/json")
                .body(Full::new(Bytes::copy_from_slice(body)))
                .unwrap()
        }
    })
    .await;

    let mut cfg = Config::with_upstreams(
        "127.0.0.1:0".parse().unwrap(),
        mock_a.base_uri(),
        Some(mock_b.base_uri()),
    )
    .unwrap();
    cfg.copy_percent = 100;
    let relay = start_relay(cfg).await.unwrap();

    let do_search = |addr: SocketAddr| {
        let client = http_client();
        async move {
            let resp = client
                .get(format!("http://{addr}/deces/api/v1/search?q=dupont").parse().unwrap())
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
            let _ = resp.into_body().collect().await.unwrap();
        }
    };

    // A en erreur cachée réelle (HTTP 200) : zéro copie vers B.
    do_search(relay.public_addr).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(b_hits.load(Ordering::Relaxed), 0, "aucun hit B sur A en erreur cachée");
    let snap = relay.state.snapshot();
    assert_eq!(snap.copy_admitted, 0);
    assert_eq!(snap.copy_completed, 0);
    assert_eq!(snap.pairs_total, 0);

    // A sain, B en erreur cachée réelle : verdict indecisive, jamais conforme.
    a_mode.store(0, Ordering::Relaxed);
    b_mode.store(1, Ordering::Relaxed);
    do_search(relay.public_addr).await;
    wait_until(Duration::from_millis(500), || {
        relay.state.snapshot().verdict_indecisive == 1
    })
    .await;
    let snap = relay.state.snapshot();
    assert_eq!(snap.pairs_total, 1);
    assert_eq!(snap.verdict_indecisive, 1);
    assert_eq!(snap.verdict_conformant, 0);
    assert_eq!(snap.verdict_total, 0);
    assert_eq!(snap.verdict_persons, 0);

    relay.shutdown();
}

/// Constat 2 (§ 5.3 + § 5.5) : `OrderKind` survit jusqu'aux métriques — compteurs
/// séparés ordre strict / permutation à égalité — et une inversion d'ordre strict
/// n'est pas masquée en `Score` par une dérive flottante BM25 de 1e-6.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn order_strict_and_tie_have_separate_counters_end_to_end() {
    const A_STRICT: &[u8] = br#"{"response":{"total":2,"page":1,"size":20,"persons":[{"id":"AAAAAAAAAAAA","score":10.0},{"id":"BBBBBBBBBBBB","score":5.0}]}}"#;
    const B_STRICT_DRIFT: &[u8] = br#"{"response":{"total":2,"page":1,"size":20,"persons":[{"id":"BBBBBBBBBBBB","score":5.000001},{"id":"AAAAAAAAAAAA","score":10.000001}]}}"#;
    const A_TIE: &[u8] = br#"{"response":{"total":2,"page":1,"size":20,"persons":[{"id":"AAAAAAAAAAAA","score":10.0},{"id":"BBBBBBBBBBBB","score":10.0}]}}"#;
    const B_TIE: &[u8] = br#"{"response":{"total":2,"page":1,"size":20,"persons":[{"id":"BBBBBBBBBBBB","score":10.0},{"id":"AAAAAAAAAAAA","score":10.0}]}}"#;

    let a_mode = Arc::new(AtomicUsize::new(0));
    let a_mode_srv = Arc::clone(&a_mode);
    let mock_a = spawn_mock(move |_req| {
        let m = Arc::clone(&a_mode_srv);
        async move {
            let body: &[u8] = if m.load(Ordering::Relaxed) == 0 {
                A_STRICT
            } else {
                A_TIE
            };
            Response::builder()
                .status(StatusCode::OK)
                .header(http::header::CONTENT_TYPE, "application/json")
                .body(Full::new(Bytes::copy_from_slice(body)))
                .unwrap()
        }
    })
    .await;

    let b_mode = Arc::new(AtomicUsize::new(0));
    let b_mode_srv = Arc::clone(&b_mode);
    let mock_b = spawn_mock(move |_req| {
        let m = Arc::clone(&b_mode_srv);
        async move {
            let body: &[u8] = if m.load(Ordering::Relaxed) == 0 {
                B_STRICT_DRIFT
            } else {
                B_TIE
            };
            Response::builder()
                .status(StatusCode::OK)
                .header(http::header::CONTENT_TYPE, "application/json")
                .body(Full::new(Bytes::copy_from_slice(body)))
                .unwrap()
        }
    })
    .await;

    let mut cfg = Config::with_upstreams(
        "127.0.0.1:0".parse().unwrap(),
        mock_a.base_uri(),
        Some(mock_b.base_uri()),
    )
    .unwrap();
    cfg.copy_percent = 100;
    let relay = start_relay(cfg).await.unwrap();

    let do_search = |addr: SocketAddr| {
        let client = http_client();
        async move {
            let resp = client
                .get(format!("http://{addr}/deces/api/v1/search?q=dupont").parse().unwrap())
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
            let _ = resp.into_body().collect().await.unwrap();
        }
    };

    // Inversion d'ordre strict + dérive flottante 1e-6 : ordre strict, pas score.
    do_search(relay.public_addr).await;
    wait_until(Duration::from_millis(500), || {
        relay.state.snapshot().verdict_order_strict == 1
    })
    .await;

    // Permutation d'ex æquo : compteur séparé.
    a_mode.store(1, Ordering::Relaxed);
    b_mode.store(1, Ordering::Relaxed);
    do_search(relay.public_addr).await;
    wait_until(Duration::from_millis(500), || {
        relay.state.snapshot().verdict_order_tie == 1
    })
    .await;

    let snap = relay.state.snapshot();
    assert_eq!(snap.pairs_total, 2);
    assert_eq!(snap.pairs_comparable, 2);
    assert_eq!(snap.verdict_order_strict, 1);
    assert_eq!(snap.verdict_order_tie, 1);
    assert_eq!(snap.verdict_score, 0);
    assert_eq!(snap.verdict_conformant, 0);

    relay.shutdown();
}

/// Constat 3 (§ 5.4) : `copy_stop` tourne la clé du comparateur et purge son
/// tampon RAM à l'exécution ; la reprise sur nouvelle génération repart sous
/// une clé fraîche (empreintes incompatibles avec l'ancienne génération).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn copy_stop_purges_divergence_ring_and_resume_rotates_key() {
    const BODY_A: &[u8] = br#"{"response":{"total":2,"page":1,"size":20,"persons":[{"id":"AAAAAAAAAAAA","score":10.0},{"id":"BBBBBBBBBBBB","score":5.0}]}}"#;
    const BODY_B_DIFF: &[u8] = br#"{"response":{"total":2,"page":1,"size":20,"persons":[{"id":"AAAAAAAAAAAA","score":10.0},{"id":"CCCCCCCCCCCC","score":5.0}]}}"#;

    let mock_a = spawn_mock(move |_req| async move {
        Response::builder()
            .status(StatusCode::OK)
            .header(http::header::CONTENT_TYPE, "application/json")
            .body(Full::new(Bytes::from_static(BODY_A)))
            .unwrap()
    })
    .await;

    let mock_b = spawn_mock(move |_req| async move {
        Response::builder()
            .status(StatusCode::OK)
            .header(http::header::CONTENT_TYPE, "application/json")
            .body(Full::new(Bytes::from_static(BODY_B_DIFF)))
            .unwrap()
    })
    .await;

    let mut cfg = Config::with_upstreams(
        "127.0.0.1:0".parse().unwrap(),
        mock_a.base_uri(),
        Some(mock_b.base_uri()),
    )
    .unwrap();
    cfg.admin_listen_addr = Some("127.0.0.1:0".parse().unwrap());
    cfg.admin_token = Some("adm-secret-42".into());
    cfg.copy_percent = 100;
    let relay = start_relay(cfg).await.unwrap();
    let admin_addr = relay.admin_addr.unwrap();
    let client = http_client();
    let comparator = relay.state.dispatcher.comparator().clone();

    let do_search = |addr: SocketAddr| {
        let client = http_client();
        async move {
            let resp = client
                .get(format!("http://{addr}/deces/api/v1/search?q=dupont").parse().unwrap())
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
            let _ = resp.into_body().collect().await.unwrap();
        }
    };

    // Une divergence persons entre dans le tampon RAM.
    do_search(relay.public_addr).await;
    wait_until(Duration::from_millis(500), || comparator.ring_len() == 1).await;
    let fp_before = comparator.ring_snapshot()[0].request_fp();

    // copy-stop acquitté : tampon purgé immédiatement (rotation de clé § 5.4).
    let stop_req = Request::builder()
        .method(Method::POST)
        .uri(format!("http://{admin_addr}/admin/copy-stop"))
        .header(http::header::AUTHORIZATION, concat!("Bearer ", "adm-secret-42"))
        .body(Full::new(Bytes::new()))
        .unwrap();
    let stop_resp = client.request(stop_req).await.unwrap();
    assert_eq!(stop_resp.status(), StatusCode::OK);
    let stop_json: serde_json::Value =
        serde_json::from_slice(&stop_resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let stopped_generation = stop_json["generation"].as_u64().unwrap();
    assert_eq!(comparator.ring_len(), 0, "copy_stop purge le tampon des divergences");

    // Reprise sur la génération courante, puis nouvelle divergence : empreinte
    // sous la clé tournée, différente de celle de l'ancienne génération.
    let resume_body = format!(r#"{{"percent":100,"generation":{stopped_generation}}}"#);
    let resume_req = Request::builder()
        .method(Method::POST)
        .uri(format!("http://{admin_addr}/admin/copy-resume"))
        .header(http::header::AUTHORIZATION, concat!("Bearer ", "adm-secret-42"))
        .header(http::header::CONTENT_TYPE, "application/json")
        .body(Full::new(Bytes::from(resume_body)))
        .unwrap();
    let resume_resp = client.request(resume_req).await.unwrap();
    assert_eq!(resume_resp.status(), StatusCode::OK);

    do_search(relay.public_addr).await;
    wait_until(Duration::from_millis(500), || comparator.ring_len() == 1).await;
    let fp_after = comparator.ring_snapshot()[0].request_fp();
    assert_ne!(fp_before, fp_after, "nouvelle génération = nouvelle clé");

    relay.shutdown();
}
