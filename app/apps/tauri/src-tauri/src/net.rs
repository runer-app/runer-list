//! The `net` commands: the `Transport`. All HTTP and
//! WebSocket traffic goes through here, which holds the session cookie (the
//! webview never sees it) and sends the one `Origin` the server accepts on
//! every request and the upgrade, with the protocol level the app speaks. The
//! login also says the app's version and system, and nothing else does.
//!
//! TLS is rustls with the aws-lc-rs provider, the same config for HTTP and the
//! WebSocket (`tls_config`): it offers the hybrid post-quantum key exchange
//! X25519MLKEM768 first and falls back to classical groups for a server that
//! doesn't support it.
//!
//! The cookie jar is our own, keyed by the server's origin: the server's
//! session cookie is `Secure` (server/README.md), and a browser-style jar
//! would never send it to an `http://` server the user chose, such as a
//! local one. Cookies go only back to the origin that set them.

use crate::wire::{Error, Result};
use futures_util::{SinkExt, Stream, StreamExt};
use reqwest::header::{CONTENT_TYPE, COOKIE, HeaderMap, HeaderValue, ORIGIN, SET_COOKIE, USER_AGENT};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;
use tauri::State;
use tauri::ipc::Channel;
use tokio::sync::{Notify, mpsc};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::{self, Message};
use url::Url;

/// The server's `ORIGIN` setting must equal this (server/README.md).
const APP_ORIGIN: &str = "tauri://localhost";

/// The protocol level this app speaks (API reference: Protocol level), as
/// `protocol/version.json` has it; client-core's `PROTOCOL_LEVEL` is the same.
const PROTOCOL_LEVEL: &str = "2";
const PROTOCOL_HEADER: &str = "runer-protocol";

/// The one request that carries `user_agent` (API reference: App version and system).
const LOGIN_PATH: &str = "/v1/auth/login";

/// The server pings every 30 s (sync protocol §2), so a socket quiet for this long is dead
/// even if nothing closed it: three pings are missing.
const SILENCE_LIMIT: Duration = Duration::from_secs(90);

/// A server that can't be reached is given up on after this long.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// How long a request may go without receiving anything, its answer's start included. Not a limit on the whole
/// request: a long log on a slow line still arrives.
const REQUEST_SILENCE: Duration = Duration::from_secs(30);

/// For the whole WebSocket handshake: name, TCP, TLS and upgrade.
const SOCKET_TIMEOUT: Duration = Duration::from_secs(15);

type Sockets = Arc<Mutex<HashMap<u32, mpsc::UnboundedSender<Message>>>>;

pub struct Net {
    client: reqwest::Client,
    tls: Arc<rustls::ClientConfig>,
    jar: Jar,
    sockets: Sockets,
    next: AtomicU32,
}

impl Net {
    pub fn new() -> Self {
        let tls = tls_config(rustls::RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() });
        let client = http_client(&tls, CONNECT_TIMEOUT, REQUEST_SILENCE);
        Self { client, tls, jar: Jar::default(), sockets: Arc::default(), next: AtomicU32::new(1) }
    }
}

fn http_client(tls: &rustls::ClientConfig, connect: Duration, silence: Duration) -> reqwest::Client {
    reqwest::Client::builder()
        .use_preconfigured_tls(tls.clone())
        .connect_timeout(connect)
        .read_timeout(silence)
        .build()
        .expect("HTTP client")
}

/// `connecting`, given up on after `limit`.
async fn within<T, E: std::fmt::Display>(
    limit: Duration,
    connecting: impl Future<Output = std::result::Result<T, E>>,
) -> Result<T> {
    tokio::time::timeout(limit, connecting).await.map_err(|_| network("timed out"))?.map_err(network)
}

/// aws-lc-rs, with the key exchange groups in order of preference: the hybrid
/// X25519MLKEM768 (RFC 10024) first, then the classical ones. A server that
/// doesn't offer the hybrid gets a classical handshake.
pub(crate) fn tls_provider() -> rustls::crypto::CryptoProvider {
    use rustls::crypto::aws_lc_rs::{self, kx_group};
    rustls::crypto::CryptoProvider {
        kx_groups: vec![kx_group::X25519MLKEM768, kx_group::X25519, kx_group::SECP256R1, kx_group::SECP384R1],
        ..aws_lc_rs::default_provider()
    }
}

/// The client config for every connection to a server: TLS 1.3 or 1.2, `roots` to verify the server.
fn tls_config(roots: rustls::RootCertStore) -> Arc<rustls::ClientConfig> {
    let config = rustls::ClientConfig::builder_with_provider(Arc::new(tls_provider()))
        .with_safe_default_protocol_versions()
        .expect("the provider supports TLS 1.3 and 1.2")
        .with_root_certificates(roots)
        .with_no_client_auth();
    Arc::new(config)
}

/// Cookies by server origin (scheme, host, port), then by name. In memory:
/// after a restart the client signs in again with the key in the vault.
#[derive(Default)]
struct Jar(Mutex<HashMap<String, HashMap<String, String>>>);

impl Jar {
    /// The `Cookie` header for `url`'s origin, if we hold any.
    fn header(&self, url: &Url) -> Option<HeaderValue> {
        let jar = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let cookies = jar.get(&url.origin().ascii_serialization()).filter(|c| !c.is_empty())?;
        let mut pairs: Vec<String> = cookies.iter().map(|(k, v)| format!("{k}={v}")).collect();
        pairs.sort();
        HeaderValue::from_str(&pairs.join("; ")).ok()
    }

    /// Keeps the response's `Set-Cookie`s; an empty value or `Max-Age` of zero or less deletes.
    fn keep(&self, url: &Url, headers: &HeaderMap) {
        let mut jar = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let cookies = jar.entry(url.origin().ascii_serialization()).or_default();
        for sc in headers.get_all(SET_COOKIE).iter().filter_map(|v| v.to_str().ok()) {
            let mut parts = sc.split(';');
            let Some((name, value)) = parts.next().and_then(|p| p.split_once('=')) else { continue };
            let (name, value) = (name.trim(), value.trim());
            let expired = parts.any(|a| {
                a.trim().split_once('=').is_some_and(|(k, v)| {
                    k.trim().eq_ignore_ascii_case("max-age") && v.trim().parse::<i64>().is_ok_and(|n| n <= 0)
                })
            });
            if value.is_empty() || expired {
                cookies.remove(name);
            } else {
                cookies.insert(name.to_owned(), value.to_owned());
            }
        }
    }
}

fn network(e: impl std::fmt::Display) -> Error {
    Error::new("network", e.to_string())
}

/// `server` + `path`, for an http(s) server URL with no query or fragment and a path starting with `/`.
fn endpoint(server: &str, path: &str) -> Result<Url> {
    let base = Url::parse(server).map_err(|e| Error::new("bad-request", format!("server URL: {e}")))?;
    if !matches!(base.scheme(), "http" | "https") || base.query().is_some() || base.fragment().is_some() {
        return Err(Error::new("bad-request", "the server URL must be plain http(s)"));
    }
    if !path.starts_with('/') {
        return Err(Error::new("bad-request", "path must start with /"));
    }
    Url::parse(&format!("{}{path}", server.trim_end_matches('/'))).map_err(|e| Error::new("bad-request", e.to_string()))
}

/// The app's version and system for a login, such as `Runer/0.5.5 (windows)`; none for any other request.
fn user_agent(path: &str) -> Option<String> {
    (path == LOGIN_PATH).then(|| format!("Runer/{} ({})", env!("CARGO_PKG_VERSION"), std::env::consts::OS))
}

#[derive(Serialize)]
pub struct HttpResponse {
    status: u16,
    headers: HashMap<String, String>,
    /// Parsed JSON, or absent when there is none.
    #[serde(skip_serializing_if = "Option::is_none")]
    body: Option<serde_json::Value>,
}

#[tauri::command]
pub async fn net_request(
    net: State<'_, Net>,
    server: String,
    method: String,
    path: String,
    body: Option<serde_json::Value>,
) -> Result<HttpResponse> {
    let url = endpoint(&server, &path)?;
    let method =
        reqwest::Method::from_bytes(method.as_bytes()).map_err(|e| Error::new("bad-request", e.to_string()))?;
    let mut req =
        net.client.request(method, url.clone()).header(ORIGIN, APP_ORIGIN).header(PROTOCOL_HEADER, PROTOCOL_LEVEL);
    if let Some(c) = net.jar.header(&url) {
        req = req.header(COOKIE, c);
    }
    if let Some(ua) = user_agent(&path) {
        req = req.header(USER_AGENT, ua);
    }
    if let Some(b) = body {
        req = req.json(&b);
    }
    let res = req.send().await.map_err(network)?;
    net.jar.keep(&url, res.headers());
    let status = res.status().as_u16();
    let headers: HashMap<String, String> =
        res.headers().iter().filter_map(|(k, v)| Some((k.as_str().to_owned(), v.to_str().ok()?.to_owned()))).collect();
    let json = headers.get(CONTENT_TYPE.as_str()).is_some_and(|t| t.contains("application/json"));
    let bytes = res.bytes().await.map_err(network)?;
    let body = if json && !bytes.is_empty() { Some(serde_json::from_slice(&bytes).map_err(network)?) } else { None };
    Ok(HttpResponse { status, headers, body })
}

/// What the webview hears about a socket: each text frame, then its close.
#[derive(Clone, Serialize)]
#[serde(tag = "t", rename_all = "lowercase")]
pub enum SocketEvent {
    Message { text: String },
    Close { code: u16, reason: String },
}

/// Opens a WebSocket with our cookie and `Origin`; resolves once the upgrade succeeded.
#[tauri::command]
pub async fn net_socket_open(
    net: State<'_, Net>,
    server: String,
    path: String,
    events: Channel<SocketEvent>,
) -> Result<u32> {
    let http = endpoint(&server, &path)?;
    let mut ws = http.clone();
    ws.set_scheme(if http.scheme() == "https" { "wss" } else { "ws" }).map_err(|()| network("bad scheme"))?;
    let mut req = ws.as_str().into_client_request().map_err(network)?;
    req.headers_mut().insert(ORIGIN, HeaderValue::from_static(APP_ORIGIN));
    req.headers_mut().insert(PROTOCOL_HEADER, HeaderValue::from_static(PROTOCOL_LEVEL));
    if let Some(c) = net.jar.header(&http) {
        req.headers_mut().insert(COOKIE, c);
    }
    let tls = Some(tokio_tungstenite::Connector::Rustls(net.tls.clone()));
    let connecting = tokio_tungstenite::connect_async_tls_with_config(req, None, false, tls);
    let (socket, _) = within(SOCKET_TIMEOUT, connecting).await?;
    let (mut sink, stream) = socket.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<Message>();
    let id = net.next.fetch_add(1, Ordering::Relaxed);
    net.sockets.lock().unwrap_or_else(PoisonError::into_inner).insert(id, tx);

    let write_failed = Arc::new(Notify::new());
    let tell_reader = write_failed.clone();
    // Writer: ends when `net_socket_close` drops the sender, closing the socket.
    tauri::async_runtime::spawn(async move {
        while let Some(m) = rx.recv().await {
            if sink.send(m).await.is_err() {
                return tell_reader.notify_one();
            }
        }
        let _ = sink.close().await;
    });
    let sockets = net.sockets.clone();
    tauri::async_runtime::spawn(async move {
        let (code, reason) = read_until_closed(stream, SILENCE_LIMIT, &write_failed, |text| {
            events.send(SocketEvent::Message { text }).is_ok()
        })
        .await;
        sockets.lock().unwrap_or_else(PoisonError::into_inner).remove(&id);
        let _ = events.send(SocketEvent::Close { code, reason });
    });
    Ok(id)
}

/// Hands text frames to `on_text` until the socket closes, fails or goes quiet, or the writer
/// fails; the code and reason are the close the client sees. Every frame counts as life,
/// pings included. Without the last two, a socket that died without a close would look open
/// forever: the app would stay online, and only a restart would bring it back.
async fn read_until_closed<S>(
    mut stream: S,
    silence: Duration,
    write_failed: &Notify,
    mut on_text: impl FnMut(String) -> bool,
) -> (u16, String)
where
    S: Stream<Item = tungstenite::Result<Message>> + Unpin,
{
    loop {
        let frame = tokio::select! {
            f = tokio::time::timeout(silence, stream.next()) => f,
            () = write_failed.notified() => return (1006, "write failed".to_owned()),
        };
        match frame {
            Err(_) => return (1006, "silent".to_owned()),
            Ok(Some(Ok(Message::Text(t)))) => {
                if !on_text(t.to_string()) {
                    return (1001, "webview gone".to_owned());
                }
            }
            Ok(Some(Ok(Message::Close(f)))) => {
                return f.map(|f| (u16::from(f.code), f.reason.to_string())).unwrap_or((1005, String::new()));
            }
            Ok(Some(Ok(_))) => {}
            Ok(Some(Err(e))) => return (1006, e.to_string()),
            Ok(None) => return (1006, String::new()),
        }
    }
}

#[tauri::command]
pub async fn net_socket_send(net: State<'_, Net>, id: u32, text: String) -> Result<()> {
    let sockets = net.sockets.lock().unwrap_or_else(PoisonError::into_inner);
    let tx = sockets.get(&id).ok_or_else(|| network("socket closed"))?;
    tx.send(Message::text(text)).map_err(|_| network("socket closed"))
}

#[tauri::command]
pub async fn net_socket_close(net: State<'_, Net>, id: u32) -> Result<()> {
    net.sockets.lock().unwrap_or_else(PoisonError::into_inner).remove(&id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::stream;

    type Frame = tungstenite::Result<Message>;

    /// One in-memory handshake between `tls_config` and a server with `kx_groups`; the group it agreed on.
    fn handshake(kx_groups: Vec<&'static dyn rustls::crypto::SupportedKxGroup>) -> rustls::NamedGroup {
        use rustls::pki_types::PrivateKeyDer;
        // A self-signed certificate for `localhost`, made for this test only.
        let rcgen::CertifiedKey { cert, key_pair } = rcgen::generate_simple_self_signed(["localhost".into()]).unwrap();
        let cert = cert.der().clone();
        let key = PrivateKeyDer::Pkcs8(key_pair.serialize_der().into());
        let mut roots = rustls::RootCertStore::empty();
        roots.add(cert.clone()).unwrap();
        let provider = rustls::crypto::CryptoProvider { kx_groups, ..rustls::crypto::aws_lc_rs::default_provider() };
        let server = rustls::ServerConfig::builder_with_provider(Arc::new(provider))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(vec![cert], key)
            .unwrap();
        let mut server = rustls::ServerConnection::new(Arc::new(server)).unwrap();
        let mut client = rustls::ClientConnection::new(tls_config(roots), "localhost".try_into().unwrap()).unwrap();
        while client.is_handshaking() || server.is_handshaking() {
            let mut buf = Vec::new();
            client.write_tls(&mut buf).unwrap();
            server.read_tls(&mut &buf[..]).unwrap();
            server.process_new_packets().unwrap();
            buf.clear();
            server.write_tls(&mut buf).unwrap();
            client.read_tls(&mut &buf[..]).unwrap();
            client.process_new_packets().unwrap();
        }
        assert_eq!(client.protocol_version(), Some(rustls::ProtocolVersion::TLSv1_3));
        let group = client.negotiated_key_exchange_group().unwrap().name();
        assert_eq!(server.negotiated_key_exchange_group().unwrap().name(), group);
        group
    }

    #[test]
    fn tls_agrees_on_the_hybrid_with_a_server_that_has_it() {
        let server = rustls::crypto::aws_lc_rs::default_provider().kx_groups;
        assert_eq!(handshake(server), rustls::NamedGroup::X25519MLKEM768);
    }

    #[test]
    fn tls_falls_back_to_a_classical_group_with_a_server_without_the_hybrid() {
        use rustls::crypto::aws_lc_rs::kx_group;
        assert_eq!(handshake(vec![kx_group::X25519]), rustls::NamedGroup::X25519);
        assert_eq!(handshake(vec![kx_group::SECP256R1]), rustls::NamedGroup::secp256r1);
    }

    #[test]
    fn the_protocol_level_is_the_one_in_the_version_file() {
        let file: serde_json::Value =
            serde_json::from_str(include_str!("../../../../../protocol/version.json")).expect("version.json");
        assert_eq!(file["app"].to_string(), PROTOCOL_LEVEL);
    }

    #[test]
    fn only_the_login_says_the_version_and_system() {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("tauri.conf.json");
        let version = conf["version"].as_str().unwrap();
        assert_eq!(user_agent("/v1/auth/login").unwrap(), format!("Runer/{version} ({})", std::env::consts::OS));
        // The server keeps no other system's name.
        assert!(["windows", "linux", "macos", "ios", "android"].contains(&std::env::consts::OS));
        for path in ["/v1/auth/challenge", "/v1/account", "/v1/sync"] {
            assert!(user_agent(path).is_none(), "{path}");
        }
    }

    fn read<S: Stream<Item = Frame> + Unpin>(frames: S, silence: Duration, write_failed: &Notify) -> (u16, String) {
        tauri::async_runtime::block_on(read_until_closed(frames, silence, write_failed, |_| true))
    }

    #[test]
    fn a_socket_that_goes_quiet_counts_as_closed() {
        let quiet = stream::pending::<Frame>();
        assert_eq!(read(quiet, Duration::from_millis(20), &Notify::new()), (1006, "silent".to_owned()));
    }

    #[test]
    fn a_failed_write_closes_a_socket_that_still_looks_open() {
        let failed = Notify::new();
        failed.notify_one();
        let quiet = stream::pending::<Frame>();
        assert_eq!(read(quiet, Duration::from_secs(60), &failed), (1006, "write failed".to_owned()));
    }

    #[test]
    fn pings_keep_a_socket_alive_past_the_silence_limit() {
        // Seven pings 100 ms apart outlast a 500 ms limit only if each one resets it.
        let frames = Box::pin(stream::unfold(0, |n| async move {
            tokio::time::sleep(Duration::from_millis(100)).await;
            let frame = if n < 7 { Message::Ping(Vec::new().into()) } else { Message::Close(None) };
            Some((Ok(frame), n + 1))
        }));
        assert_eq!(read(frames, Duration::from_millis(500), &Notify::new()), (1005, String::new()));
    }

    /// A local server that takes connections and runs `answer` on each; its address.
    fn listen(answer: fn(std::net::TcpStream)) -> String {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap().to_string();
        std::thread::spawn(move || {
            for s in l.incoming().flatten() {
                std::thread::spawn(move || answer(s));
            }
        });
        addr
    }

    fn quiet(s: std::net::TcpStream) {
        std::thread::sleep(Duration::from_secs(20));
        drop(s);
    }

    fn get(addr: &str, silence: Duration) -> reqwest::Result<String> {
        let tls = tls_config(rustls::RootCertStore::empty());
        let client = http_client(&tls, Duration::from_secs(5), silence);
        tauri::async_runtime::block_on(async { client.get(format!("http://{addr}/")).send().await?.text().await })
    }

    #[test]
    fn a_request_nobody_answers_times_out() {
        let started = std::time::Instant::now();
        assert!(get(&listen(quiet), Duration::from_millis(200)).unwrap_err().is_timeout());
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn a_slow_answer_that_keeps_moving_arrives() {
        use std::io::{Read, Write};
        // Eight bytes 150 ms apart take longer than the 600 ms limit, which each one resets.
        let addr = listen(|mut s| {
            let _ = s.read(&mut [0; 1024]);
            s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 8\r\n\r\n").unwrap();
            for _ in 0..8 {
                std::thread::sleep(Duration::from_millis(150));
                s.write_all(b"x").unwrap();
            }
        });
        assert_eq!(get(&addr, Duration::from_millis(600)).unwrap(), "xxxxxxxx");
    }

    #[test]
    fn a_websocket_upgrade_nobody_answers_times_out() {
        let url = format!("ws://{}/v1/sync", listen(quiet));
        let e = tauri::async_runtime::block_on(within(
            Duration::from_millis(200),
            tokio_tungstenite::connect_async_tls_with_config(url, None, false, None),
        ))
        .unwrap_err();
        assert_eq!(serde_json::to_value(&e).unwrap()["code"], "network");
    }

    #[test]
    fn the_jar_returns_secure_cookies_to_their_own_origin_only() {
        let jar = Jar::default();
        let server = Url::parse("http://localhost:8080/v1/auth/login").unwrap();
        let mut h = HeaderMap::new();
        h.append(SET_COOKIE, HeaderValue::from_static("session=abc; Path=/; HttpOnly; Secure; SameSite=Strict"));
        h.append(SET_COOKIE, HeaderValue::from_static("other=1"));
        jar.keep(&server, &h);
        let sync = Url::parse("http://localhost:8080/v1/sync").unwrap();
        assert_eq!(jar.header(&sync).unwrap(), "other=1; session=abc");
        assert!(jar.header(&Url::parse("http://localhost:9090/").unwrap()).is_none());
        assert!(jar.header(&Url::parse("https://localhost:8080/").unwrap()).is_none());

        let mut gone = HeaderMap::new();
        gone.append(SET_COOKIE, HeaderValue::from_static("session=; Max-Age=0"));
        gone.append(SET_COOKIE, HeaderValue::from_static("other=1; Max-Age=-1"));
        jar.keep(&server, &gone);
        assert!(jar.header(&sync).is_none());
    }

    #[test]
    fn endpoints_join_the_server_and_path_and_refuse_odd_urls() {
        assert_eq!(endpoint("http://localhost:8080", "/v1/sync").unwrap().as_str(), "http://localhost:8080/v1/sync");
        assert_eq!(endpoint("https://x.test/api/", "/v1/a?b=1").unwrap().as_str(), "https://x.test/api/v1/a?b=1");
        assert!(endpoint("file:///etc", "/x").is_err());
        assert!(endpoint("https://x.test#frag", "/x").is_err());
        assert!(endpoint("https://x.test", "x").is_err());
    }
}
