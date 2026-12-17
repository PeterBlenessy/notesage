//! Test doubles for the Hugging Face account: an in-memory keychain and a
//! small local HTTP server that stands in for Hugging Face. Nothing here
//! touches the real keychain or the network.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::{HfAccount, HfAccountStatus, Secrets, StoredAccount};
use crate::commands::mcp_oauth::OAuthTokens;

// --- keychain ---------------------------------------------------------------

#[derive(Default)]
pub(crate) struct MemorySecrets {
    value: Mutex<Option<String>>,
    reads: AtomicUsize,
    fail_reads: AtomicBool,
    fail_writes: AtomicBool,
}

impl MemorySecrets {
    pub(super) fn get(&self) -> Result<Option<String>, String> {
        self.reads.fetch_add(1, Ordering::SeqCst);
        if self.fail_reads.load(Ordering::SeqCst) {
            return Err("keychain is locked".to_string());
        }
        Ok(self.value.lock().unwrap().clone())
    }

    pub(super) fn set(&self, json: String) -> Result<(), String> {
        if self.fail_writes.load(Ordering::SeqCst) {
            return Err("keychain is locked".to_string());
        }
        *self.value.lock().unwrap() = Some(json);
        Ok(())
    }

    pub(super) fn delete(&self) -> Result<(), String> {
        if self.fail_writes.load(Ordering::SeqCst) {
            return Err("keychain is locked".to_string());
        }
        *self.value.lock().unwrap() = None;
        Ok(())
    }

    /// What is stored right now.
    pub(crate) fn value(&self) -> Option<String> {
        self.value.lock().unwrap().clone()
    }

    /// How often the "keychain" was read.
    pub(crate) fn reads(&self) -> usize {
        self.reads.load(Ordering::SeqCst)
    }

    pub(crate) fn fail_reads(&self) {
        self.fail_reads.store(true, Ordering::SeqCst);
    }

    pub(crate) fn fail_writes(&self) {
        self.fail_writes.store(true, Ordering::SeqCst);
    }
}

// --- accounts ---------------------------------------------------------------

/// A stored account for user `ada`. `expires_at` in Unix seconds.
pub(super) fn stored(token: &str, refresh: Option<&str>, expires_at: Option<u64>) -> StoredAccount {
    StoredAccount {
        tokens: OAuthTokens {
            access_token: token.to_string(),
            refresh_token: refresh.map(str::to_string),
            token_type: Some("bearer".to_string()),
            expires_at,
            scope: Some("openid profile gated-repos".to_string()),
            token_endpoint: "https://huggingface.co/oauth/token".to_string(),
            client_id: "client-test".to_string(),
            client_secret: None,
        },
        username: Some("ada".to_string()),
        name: Some("Ada Lovelace".to_string()),
        needs_sign_in: false,
    }
}

/// An account over an in-memory keychain holding `initial`, with a client ID
/// and an OAuth client that reaches loopback.
pub(super) fn account_with(initial: Option<StoredAccount>) -> (HfAccount, Arc<MemorySecrets>) {
    let secrets = Arc::new(MemorySecrets::default());
    if let Some(account) = initial {
        *secrets.value.lock().unwrap() = Some(serde_json::to_string(&account).unwrap());
    }
    let mut account = HfAccount::new(Secrets::Memory(secrets.clone()));
    account.client_id = Some("client-test".to_string());
    account.callback_timeout = Duration::from_secs(5);
    account.oauth_client = Some(
        reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap(),
    );
    (account, secrets)
}

/// Make `server` stand in for Hugging Face: its OAuth endpoints, and the
/// host whose requests carry the token.
pub(super) fn point_at(account: &mut HfAccount, server: &MockServer) {
    account.endpoints.authorize = format!("{}/oauth/authorize", server.origin);
    account.endpoints.token = format!("{}/oauth/token", server.origin);
    account.endpoints.userinfo = format!("{}/oauth/userinfo", server.origin);
    account.hf_origins.push(server.origin.clone());
}

/// Every status the account announces from now on.
pub(super) fn record_changes(account: &HfAccount) -> Arc<Mutex<Vec<HfAccountStatus>>> {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let sink = seen.clone();
    account.on_change(move |status| sink.lock().unwrap().push(status.clone()));
    seen
}

/// For tests outside this module: an account that treats `server` as Hugging
/// Face, signed in with `token` (or signed out with `None`).
pub(crate) fn account_for(server: &MockServer, token: Option<&str>) -> Arc<HfAccount> {
    let (mut account, _) = account_with(token.map(|t| stored(t, None, None)));
    point_at(&mut account, server);
    Arc::new(account)
}

// --- a small HTTP server ----------------------------------------------------

#[derive(Clone, Debug)]
pub(crate) struct MockRequest {
    pub method: String,
    /// Path and query, as sent.
    pub path: String,
    /// Header names in lower case.
    pub headers: Vec<(String, String)>,
    pub body: String,
}

impl MockRequest {
    pub(crate) fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k == &name.to_ascii_lowercase())
            .map(|(_, v)| v.as_str())
    }

    /// The body as a URL-encoded form.
    pub(crate) fn form(&self) -> HashMap<String, String> {
        url::form_urlencoded::parse(self.body.as_bytes())
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect()
    }
}

pub(crate) struct MockResponse {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl MockResponse {
    pub(crate) fn status(status: u16) -> Self {
        Self { status, headers: Vec::new(), body: Vec::new() }
    }

    pub(crate) fn bytes(status: u16, body: Vec<u8>) -> Self {
        Self { status, headers: Vec::new(), body }
    }

    pub(crate) fn json(status: u16, body: &str) -> Self {
        Self::bytes(status, body.as_bytes().to_vec()).header("Content-Type", "application/json")
    }

    pub(crate) fn header(mut self, name: &str, value: &str) -> Self {
        self.headers.push((name.to_string(), value.to_string()));
        self
    }
}

pub(crate) struct MockServer {
    /// `http://127.0.0.1:<port>`.
    pub origin: String,
    requests: Arc<Mutex<Vec<MockRequest>>>,
}

impl MockServer {
    /// Every request received so far, in order.
    pub(crate) fn requests(&self) -> Vec<MockRequest> {
        self.requests.lock().unwrap().clone()
    }
}

/// Serve `handler` on a free loopback port for the rest of the test run.
pub(crate) fn serve(
    handler: impl Fn(&MockRequest) -> MockResponse + Send + Sync + 'static,
) -> MockServer {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let requests = Arc::new(Mutex::new(Vec::new()));
    let (log, handler) = (requests.clone(), Arc::new(handler));
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let (log, handler) = (log.clone(), handler.clone());
            std::thread::spawn(move || {
                let Some(request) = read_request(&stream) else { return };
                log.lock().unwrap().push(request.clone());
                let response = handler(&request);
                write_response(stream, &request, response);
            });
        }
    });
    MockServer { origin, requests }
}

fn read_request(mut stream: &TcpStream) -> Option<MockRequest> {
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        match stream.read(&mut byte) {
            Ok(1) => head.push(byte[0]),
            _ => return None,
        }
    }
    let head = String::from_utf8_lossy(&head).to_string();
    let mut lines = head.lines();
    let mut request_line = lines.next()?.split_whitespace();
    let method = request_line.next()?.to_string();
    let path = request_line.next()?.to_string();
    let headers: Vec<(String, String)> = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string()))
        .collect();
    let length = headers
        .iter()
        .find(|(k, _)| k == "content-length")
        .and_then(|(_, v)| v.parse::<usize>().ok())
        .unwrap_or(0);
    let mut body = vec![0u8; length];
    if length > 0 && stream.read_exact(&mut body).is_err() {
        return None;
    }
    Some(MockRequest { method, path, headers, body: String::from_utf8_lossy(&body).to_string() })
}

fn write_response(mut stream: TcpStream, request: &MockRequest, response: MockResponse) {
    let mut head = format!(
        "HTTP/1.1 {} Status\r\nContent-Length: {}\r\nConnection: close\r\n",
        response.status,
        response.body.len()
    );
    for (name, value) in &response.headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    let _ = stream.write_all(head.as_bytes());
    if request.method != "HEAD" {
        let _ = stream.write_all(&response.body);
    }
    let _ = stream.flush();
}
