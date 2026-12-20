//! Signing in: authorization code + PKCE in the system browser, with the
//! redirect caught on a loopback port.

use std::sync::Arc;

use futures::stream::{FuturesUnordered, StreamExt};
use reqwest::header::AUTHORIZATION;
use serde::Deserialize;
use tokio::net::TcpListener;
use tokio::sync::Notify;

use super::{
    Change, HfAccount, HfAccountStatus, StoredAccount, CANCELLED, DENIED, NOT_CONFIGURED, SCOPES,
    SIGN_IN_IN_PROGRESS, TIMEOUT,
};
use crate::commands::mcp_oauth::{
    bind_loopback, build_authorize_url, exchange_code_unchecked, generate_pkce, now_unix_secs,
    read_callback, CallbackParams, OAuthTokens, TokenRequestError,
};

/// What `/oauth/userinfo` says about the user.
#[derive(Deserialize, Debug, Default)]
pub(super) struct Profile {
    #[serde(default)]
    preferred_username: Option<String>,
    #[serde(default)]
    name: Option<String>,
}

/// What Hugging Face says about a token when asked whose it is.
#[derive(Debug, PartialEq)]
pub(super) enum TokenCheck {
    Accepted,
    Rejected,
    /// Hugging Face could not be asked, or gave no clear answer.
    Unknown,
}

/// Holds the sign-in slot; releasing it (on every way out) lets the next
/// sign-in start.
struct Pending<'a> {
    slot: &'a std::sync::Mutex<Option<Arc<Notify>>>,
    cancel: Arc<Notify>,
}

impl<'a> Pending<'a> {
    fn begin(slot: &'a std::sync::Mutex<Option<Arc<Notify>>>) -> Result<Self, String> {
        let mut pending = slot.lock().unwrap_or_else(|e| e.into_inner());
        if pending.is_some() {
            return Err(SIGN_IN_IN_PROGRESS.to_string());
        }
        let cancel = Arc::new(Notify::new());
        *pending = Some(cancel.clone());
        Ok(Self { slot, cancel })
    }
}

impl Drop for Pending<'_> {
    fn drop(&mut self) {
        *self.slot.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
}

/// How long one connection to the redirect port may take to send its
/// request before it is given up on. The sign-in as a whole has its own,
/// much longer, limit.
const CONNECTION_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// Wait for the browser to arrive at the redirect URI.
///
/// Connections are read side by side, not one after the other. A browser
/// opens connections it has nothing to say on yet (a speculative preconnect),
/// and reading them in turn would leave the real redirect, on the next
/// connection, unanswered until the sign-in timed out. One that carries
/// neither a code nor an error (the preconnect, a request for the favicon)
/// is answered and ignored.
///
/// `state` is the one this sign-in sent out. Here it only chooses the page
/// the browser is shown; the caller is the one that refuses a wrong one.
async fn redirect(listener: &TcpListener, state: &str) -> Result<CallbackParams, String> {
    redirect_within(listener, state, CONNECTION_TIMEOUT).await
}

async fn redirect_within(
    listener: &TcpListener,
    state: &str,
    per_connection: std::time::Duration,
) -> Result<CallbackParams, String> {
    let mut reading = FuturesUnordered::new();
    loop {
        tokio::select! {
            accepted = listener.accept() => {
                let (stream, _) = accepted.map_err(|e| format!("Callback accept failed: {e}"))?;
                reading.push(async move {
                    tokio::time::timeout(per_connection, read_callback(stream, state)).await
                });
            }
            Some(read) = reading.next(), if !reading.is_empty() => {
                // Timed out, or could not be read: not the redirect.
                if let Ok(Ok(params)) = read {
                    if params.code.is_some() || params.error.is_some() {
                        return Ok(params);
                    }
                }
            }
        }
    }
}

/// The message for a failed code exchange. Nothing from the response or the
/// request is quoted: either could repeat the code.
fn exchange_failure(error: TokenRequestError) -> String {
    match error {
        TokenRequestError::Transport(_) => {
            "Could not reach Hugging Face to finish signing in. Check your connection and try again.".to_string()
        }
        TokenRequestError::Status(status, _) => format!(
            "Hugging Face refused to finish signing in (HTTP {}). Please try again.",
            status.as_u16()
        ),
        TokenRequestError::Body(_) => {
            "Hugging Face sent an answer that could not be understood. Please try again.".to_string()
        }
    }
}

/// The message for an `error` in the redirect other than the user declining.
fn authorization_failure(code: &str) -> String {
    // The code comes from a URL: only quote it if it looks like an OAuth
    // error code.
    let plain = !code.is_empty()
        && code.len() <= 40
        && code.chars().all(|c| c.is_ascii_lowercase() || c == '_');
    if plain {
        format!("Hugging Face could not complete the sign-in ({code}).")
    } else {
        "Hugging Face could not complete the sign-in.".to_string()
    }
}

impl HfAccount {
    /// Sign in through the browser `open_browser` opens on the authorize
    /// URL, and store the account. One at a time; [`HfAccount::cancel_sign_in`]
    /// ends the wait.
    pub(crate) async fn sign_in<F>(&self, open_browser: F) -> Result<HfAccountStatus, String>
    where
        F: FnOnce(&str) -> Result<(), String> + Send,
    {
        let client_id = self.client_id().ok_or_else(|| NOT_CONFIGURED.to_string())?;
        let pending = Pending::begin(&self.pending_sign_in)?;
        // Dropping the flow on cancel closes the loopback listener with it.
        let outcome = tokio::select! {
            biased;
            _ = pending.cancel.notified() => Err(CANCELLED.to_string()),
            account = self.authorise(&client_id, open_browser) => account,
        };
        drop(pending);
        self.write(Some(outcome?), Change::ByUser).await
    }

    /// Make a pending [`HfAccount::sign_in`] return `hf:cancelled`. Nothing
    /// happens when none is pending.
    pub(crate) fn cancel_sign_in(&self) {
        let pending = self.pending_sign_in.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cancel) = pending.as_ref() {
            // `notify_one` keeps the wake-up for a waiter that is not yet
            // waiting, so a cancel right after the start is not lost.
            cancel.notify_one();
        }
    }

    async fn authorise<F>(&self, client_id: &str, open_browser: F) -> Result<StoredAccount, String>
    where
        F: FnOnce(&str) -> Result<(), String> + Send,
    {
        let (redirect_uri, listener) = bind_loopback().await?;
        let (verifier, challenge) = generate_pkce();
        let state = uuid::Uuid::new_v4().simple().to_string();
        let authorize_url = build_authorize_url(
            &self.endpoints.authorize,
            client_id,
            &redirect_uri,
            &challenge,
            &state,
            Some(SCOPES),
        )?;
        open_browser(&authorize_url)?;

        let params = match tokio::time::timeout(self.callback_timeout, redirect(&listener, &state)).await {
            Ok(params) => params?,
            Err(_) => return Err(TIMEOUT.to_string()),
        };
        drop(listener);

        if let Some(error) = params.error.as_deref() {
            return Err(if error == "access_denied" {
                DENIED.to_string()
            } else {
                authorization_failure(error)
            });
        }
        if params.state.as_deref() != Some(state.as_str()) {
            return Err(
                "The sign-in could not be verified (the answer did not match the request). Please try again."
                    .to_string(),
            );
        }
        let code = params
            .code
            .ok_or("Hugging Face did not return an authorization code. Please try again.")?;

        let client = self.oauth_client()?;
        let token = exchange_code_unchecked(
            &client,
            &self.endpoints.token,
            client_id,
            None,
            &code,
            &verifier,
            &redirect_uri,
        )
        .await
        .map_err(exchange_failure)?;

        let profile = self.profile(&token.access_token).await.map_err(|_| {
            "Signed in, but Hugging Face did not return the account details. Please try again."
                .to_string()
        })?;

        Ok(StoredAccount {
            tokens: OAuthTokens {
                access_token: token.access_token,
                refresh_token: token.refresh_token,
                token_type: token.token_type,
                expires_at: token.expires_in.map(|s| now_unix_secs().saturating_add(s)),
                scope: token.scope,
                token_endpoint: self.endpoints.token.clone(),
                client_id: client_id.to_string(),
                client_secret: None,
            },
            username: profile.preferred_username.filter(|s| !s.is_empty()),
            name: profile.name.filter(|s| !s.is_empty()),
            needs_sign_in: false,
        })
    }

    /// Ask Hugging Face whose `token` is. `Err` carries the verdict on the
    /// token when there is no profile.
    async fn profile(&self, token: &str) -> Result<Profile, TokenCheck> {
        let client = self.oauth_client().map_err(|_| TokenCheck::Unknown)?;
        let response = client
            .get(&self.endpoints.userinfo)
            .header(AUTHORIZATION, format!("Bearer {token}"))
            .send()
            .await
            .map_err(|_| TokenCheck::Unknown)?;
        match response.status().as_u16() {
            200 => response.json::<Profile>().await.map_err(|_| TokenCheck::Unknown),
            401 | 403 => Err(TokenCheck::Rejected),
            _ => Err(TokenCheck::Unknown),
        }
    }

    /// Whether Hugging Face accepts `token` at all, as opposed to refusing
    /// one particular request made with it.
    pub(super) async fn check_token(&self, token: &str) -> TokenCheck {
        match self.profile(token).await {
            Ok(_) => TokenCheck::Accepted,
            Err(verdict) => verdict,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::test_support::*;
    use super::*;
    use sha2::{Digest, Sha256};
    use std::sync::Mutex;
    use std::time::Duration;

    const TOKEN_JSON: &str = r#"{"access_token":"tok-1","refresh_token":"ref-1","expires_in":3600,"token_type":"bearer","scope":"openid profile gated-repos","id_token":"ignored"}"#;

    /// Hugging Face's token and userinfo endpoints.
    fn authorization_server() -> MockServer {
        serve(|request| match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/oauth/token") => MockResponse::json(200, TOKEN_JSON),
            ("GET", "/oauth/userinfo") if request.header("authorization") == Some("Bearer tok-1") => {
                MockResponse::json(
                    200,
                    r#"{"sub":"42","preferred_username":"ada","name":"Ada Lovelace","picture":"https://example.com/a.png"}"#,
                )
            }
            ("GET", "/oauth/userinfo") => MockResponse::status(401),
            _ => MockResponse::status(404),
        })
    }

    fn param(url: &url::Url, name: &str) -> String {
        url.query_pairs()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.into_owned())
            .unwrap_or_default()
    }

    /// Stands in for the browser: records the authorize URL it was opened
    /// on and, like the consent page would, comes back to the redirect URI
    /// with each of the queries `answer` returns, in order.
    fn browser(
        answer: impl FnOnce(&url::Url) -> Vec<String> + Send + 'static,
    ) -> (impl FnOnce(&str) -> Result<(), String> + Send, Arc<Mutex<Option<url::Url>>>) {
        let opened = Arc::new(Mutex::new(None));
        let record = opened.clone();
        let open = move |authorize_url: &str| {
            let authorize_url = url::Url::parse(authorize_url).map_err(|e| e.to_string())?;
            *record.lock().unwrap() = Some(authorize_url.clone());
            let redirect_uri = param(&authorize_url, "redirect_uri");
            let visits = answer(&authorize_url);
            tokio::spawn(async move {
                let client = reqwest::Client::builder().no_proxy().build().unwrap();
                for visit in visits {
                    let target = if visit.starts_with('/') {
                        // Another path on the same loopback port.
                        redirect_uri.replace("/callback", &visit)
                    } else {
                        format!("{redirect_uri}?{visit}")
                    };
                    let _ = client.get(target).send().await;
                }
            });
            Ok(())
        };
        (open, opened)
    }

    fn approving() -> (impl FnOnce(&str) -> Result<(), String> + Send, Arc<Mutex<Option<url::Url>>>) {
        browser(|authorize_url| vec![format!("code=the-code&state={}", param(authorize_url, "state"))])
    }

    fn signed_out(server: &MockServer) -> (HfAccount, Arc<MemorySecrets>) {
        let (mut account, secrets) = account_with(None);
        point_at(&mut account, server);
        (account, secrets)
    }

    async fn until_pending(account: &HfAccount) {
        for _ in 0..500 {
            if account.pending_sign_in.lock().unwrap().is_some() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("the sign-in never started");
    }

    async fn until_opened(opened: &Mutex<Option<url::Url>>) -> url::Url {
        for _ in 0..500 {
            if let Some(url) = opened.lock().unwrap().clone() {
                return url;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("the browser was never opened");
    }

    #[tokio::test]
    async fn signing_in_exchanges_the_code_and_stores_the_account() {
        let server = authorization_server();
        let (account, secrets) = signed_out(&server);
        let seen = record_changes(&account);
        let (open, opened) = approving();

        let status = account.sign_in(open).await.unwrap();
        assert_eq!(
            status,
            HfAccountStatus {
                configured: true,
                signed_in: true,
                username: Some("ada".into()),
                name: Some("Ada Lovelace".into()),
                needs_sign_in: false,
            }
        );
        assert_eq!(*seen.lock().unwrap(), vec![status.clone()]);
        assert_eq!(account.status().await, status);
        assert_eq!(account.usable_token().await.as_deref(), Some("tok-1"));

        // What the browser was sent to.
        let authorize_url = opened.lock().unwrap().clone().unwrap();
        assert!(authorize_url.as_str().starts_with(&format!("{}/oauth/authorize?", server.origin)));
        assert_eq!(param(&authorize_url, "response_type"), "code");
        assert_eq!(param(&authorize_url, "client_id"), "client-test");
        assert_eq!(param(&authorize_url, "code_challenge_method"), "S256");
        assert_eq!(param(&authorize_url, "scope"), "openid profile gated-repos");
        let redirect_uri = param(&authorize_url, "redirect_uri");
        let port = redirect_uri
            .strip_prefix("http://127.0.0.1:")
            .and_then(|rest| rest.strip_suffix("/callback"))
            .expect("the redirect URI Hugging Face has registered, on some port");
        assert!(port.parse::<u16>().is_ok(), "{redirect_uri}");
        assert!(param(&authorize_url, "state").len() >= 32);

        // The code exchange: a public client proving itself with PKCE.
        let requests = server.requests();
        let exchange = requests.iter().find(|r| r.path == "/oauth/token").unwrap();
        let form = exchange.form();
        assert_eq!(form.get("grant_type").map(String::as_str), Some("authorization_code"));
        assert_eq!(form.get("code").map(String::as_str), Some("the-code"));
        assert_eq!(form.get("client_id").map(String::as_str), Some("client-test"));
        assert_eq!(form.get("redirect_uri"), Some(&redirect_uri));
        assert!(!form.contains_key("client_secret"));
        let verifier = form.get("code_verifier").expect("a PKCE verifier");
        let challenge = crate::commands::mcp_oauth::base64url_nopad(Sha256::digest(verifier.as_bytes()).as_slice());
        assert_eq!(param(&authorize_url, "code_challenge"), challenge);

        // What is kept: the tokens and the profile, in the keychain only.
        let saved: StoredAccount = serde_json::from_str(&secrets.value().unwrap()).unwrap();
        assert_eq!(saved.tokens.access_token, "tok-1");
        assert_eq!(saved.tokens.refresh_token.as_deref(), Some("ref-1"));
        assert_eq!(saved.tokens.client_id, "client-test");
        assert_eq!(saved.tokens.client_secret, None);
        let expires_in = saved.tokens.expires_at.unwrap() - now_unix_secs();
        assert!((3500..=3600).contains(&expires_in), "{expires_in}");
        assert_eq!(saved.username.as_deref(), Some("ada"));
        assert!(!saved.needs_sign_in);
        let to_frontend = serde_json::to_string(&status).unwrap();
        assert!(!to_frontend.contains("tok-1") && !to_frontend.contains("ref-1"));
    }

    #[tokio::test]
    async fn signing_in_again_replaces_an_account_that_needed_it() {
        let server = authorization_server();
        let mut old = stored("tok-dead", None, None);
        old.needs_sign_in = true;
        let (mut account, _) = account_with(Some(old));
        point_at(&mut account, &server);
        assert!(account.status().await.needs_sign_in);

        let (open, _) = approving();
        let status = account.sign_in(open).await.unwrap();
        assert!(status.signed_in && !status.needs_sign_in);
        assert_eq!(account.usable_token().await.as_deref(), Some("tok-1"));
    }

    #[tokio::test]
    async fn a_connection_that_is_not_the_redirect_is_ignored() {
        let server = authorization_server();
        let (account, _) = signed_out(&server);
        let (open, _) = browser(|authorize_url| {
            vec![
                "/favicon.ico".to_string(),
                format!("code=the-code&state={}", param(authorize_url, "state")),
            ]
        });
        assert!(account.sign_in(open).await.unwrap().signed_in);
    }

    /// A browser's speculative connection: open, and silent. Read in turn,
    /// it would hold the real redirect behind it until the sign-in timed out.
    #[tokio::test]
    async fn a_silent_connection_does_not_hold_up_the_redirect() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        // Longer than the test may take: the silent connection must be
        // overtaken, not waited out.
        let waiting = tokio::spawn(async move {
            redirect_within(&listener, "s", Duration::from_secs(60)).await
        });

        let silent = tokio::net::TcpStream::connect(address).await.unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        let mut real = tokio::net::TcpStream::connect(address).await.unwrap();
        real.write_all(b"GET /callback?code=the-code&state=s HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
            .await
            .unwrap();

        let params = tokio::time::timeout(Duration::from_secs(5), waiting)
            .await
            .expect("the redirect was held up by the silent connection")
            .unwrap()
            .unwrap();
        assert_eq!(params.code.as_deref(), Some("the-code"));
        // And the browser got its page.
        let mut page = String::new();
        real.read_to_string(&mut page).await.unwrap();
        assert!(page.starts_with("HTTP/1.1 200 OK"), "{page}");
        drop(silent);
    }

    #[tokio::test]
    async fn a_connection_that_never_speaks_is_given_up_on() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let waiting = tokio::spawn(async move {
            redirect_within(&listener, "s", Duration::from_millis(50)).await
        });
        let _silent = tokio::net::TcpStream::connect(address).await.unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        // Still waiting for a redirect, and still accepting.
        assert!(!waiting.is_finished());
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        client.get(format!("http://{address}/callback?error=access_denied")).send().await.unwrap();
        let params = tokio::time::timeout(Duration::from_secs(5), waiting).await.unwrap().unwrap().unwrap();
        assert_eq!(params.error.as_deref(), Some("access_denied"));
    }

    #[tokio::test]
    async fn an_answer_with_the_wrong_state_is_rejected() {
        let server = authorization_server();
        let (account, secrets) = signed_out(&server);
        let seen = record_changes(&account);
        let (open, _) = browser(|_| vec!["code=the-code&state=someone-elses".to_string()]);

        let error = account.sign_in(open).await.unwrap_err();
        assert!(error.contains("could not be verified"), "{error}");
        assert!(!error.contains("the-code"));
        assert!(server.requests().is_empty(), "the code must not be exchanged");
        assert_eq!(secrets.value(), None);
        assert!(seen.lock().unwrap().is_empty());
        assert!(!account.status().await.signed_in);

        // The same without any state at all.
        let (open, _) = browser(|_| vec!["code=the-code".to_string()]);
        assert!(account.sign_in(open).await.unwrap_err().contains("could not be verified"));
    }

    #[tokio::test]
    async fn declining_on_the_consent_screen_is_reported_as_denied() {
        let server = authorization_server();
        let (account, secrets) = signed_out(&server);
        let (open, _) = browser(|authorize_url| {
            vec![format!("error=access_denied&state={}", param(authorize_url, "state"))]
        });
        assert_eq!(account.sign_in(open).await.unwrap_err(), "hf:denied");
        assert!(server.requests().is_empty());
        assert_eq!(secrets.value(), None);

        // Any other error is a sentence, quoting only a plain error code.
        let (open, _) = browser(|_| vec!["error=invalid_scope".to_string()]);
        assert_eq!(
            account.sign_in(open).await.unwrap_err(),
            "Hugging Face could not complete the sign-in (invalid_scope)."
        );
        let (open, _) = browser(|_| vec!["error=%3Cscript%3E".to_string()]);
        assert_eq!(
            account.sign_in(open).await.unwrap_err(),
            "Hugging Face could not complete the sign-in."
        );
    }

    #[tokio::test]
    async fn cancelling_ends_the_wait_and_frees_the_port() {
        let server = authorization_server();
        let (account, secrets) = signed_out(&server);
        let account = Arc::new(account);
        // A browser that is opened and never comes back.
        let (open, opened) = browser(|_| Vec::new());

        let waiting = tokio::spawn({
            let account = account.clone();
            async move { account.sign_in(open).await }
        });
        let authorize_url = until_opened(&opened).await;
        let started = std::time::Instant::now();
        account.cancel_sign_in();
        assert_eq!(waiting.await.unwrap().unwrap_err(), "hf:cancelled");
        assert!(started.elapsed() < Duration::from_secs(2), "cancel was not prompt");
        assert_eq!(secrets.value(), None);

        // Nothing listens on the redirect port any more.
        let redirect_uri = url::Url::parse(&param(&authorize_url, "redirect_uri")).unwrap();
        let port = redirect_uri.port().unwrap();
        assert!(std::net::TcpListener::bind(("127.0.0.1", port)).is_ok(), "the loopback port is still held");

        // Cancelling with nothing pending does nothing, and leaves nothing
        // behind that would cancel the next sign-in.
        account.cancel_sign_in();
        let (open, _) = approving();
        assert!(account.sign_in(open).await.unwrap().signed_in);
    }

    #[tokio::test]
    async fn a_cancel_before_the_browser_opens_is_not_lost() {
        let server = authorization_server();
        let (account, _) = signed_out(&server);
        let account = Arc::new(account);
        let canceller = account.clone();
        // Cancels from inside the "open the browser" step, before the flow
        // has started waiting.
        let open = move |_: &str| {
            canceller.cancel_sign_in();
            Ok(())
        };
        assert_eq!(account.sign_in(open).await.unwrap_err(), "hf:cancelled");
    }

    #[tokio::test]
    async fn only_one_sign_in_runs_at_a_time() {
        let server = authorization_server();
        let (account, _) = signed_out(&server);
        let account = Arc::new(account);
        let (open, opened) = browser(|_| Vec::new());
        let first = tokio::spawn({
            let account = account.clone();
            async move { account.sign_in(open).await }
        });
        until_pending(&account).await;

        let second = account
            .sign_in(|_| panic!("a second browser window must not be opened"))
            .await;
        assert_eq!(second.unwrap_err(), "hf:sign-in-in-progress");

        // The first is still waiting, and still cancellable.
        until_opened(&opened).await;
        account.cancel_sign_in();
        assert_eq!(first.await.unwrap().unwrap_err(), "hf:cancelled");
    }

    #[tokio::test]
    async fn a_browser_that_never_comes_back_times_out() {
        let server = authorization_server();
        let (mut account, _) = signed_out(&server);
        account.callback_timeout = Duration::from_millis(150);
        let (open, _) = browser(|_| Vec::new());
        assert_eq!(account.sign_in(open).await.unwrap_err(), "hf:timeout");
        // The slot is free again.
        account.callback_timeout = Duration::from_secs(5);
        let (open, _) = approving();
        assert!(account.sign_in(open).await.unwrap().signed_in);
    }

    #[tokio::test]
    async fn a_browser_that_cannot_be_opened_fails_the_sign_in() {
        let server = authorization_server();
        let (account, _) = signed_out(&server);
        let error = account
            .sign_in(|_| Err("Could not open the browser: no handler".to_string()))
            .await
            .unwrap_err();
        assert_eq!(error, "Could not open the browser: no handler");
        assert!(account.pending_sign_in.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn a_failed_exchange_is_a_sentence_without_the_code() {
        // An endpoint that repeats what it was sent, as some do.
        let server = serve(|request| MockResponse::json(400, &format!(r#"{{"error":"invalid_grant","sent":"{}"}}"#, request.body)));
        let (account, secrets) = signed_out(&server);
        let (open, _) = approving();

        let error = account.sign_in(open).await.unwrap_err();
        assert_eq!(error, "Hugging Face refused to finish signing in (HTTP 400). Please try again.");
        assert!(!error.contains("the-code"));
        assert_eq!(secrets.value(), None);
    }

    #[tokio::test]
    async fn a_token_without_a_profile_is_not_kept() {
        let server = serve(|request| match request.path.as_str() {
            "/oauth/token" => MockResponse::json(200, TOKEN_JSON),
            _ => MockResponse::status(500),
        });
        let (account, secrets) = signed_out(&server);
        let (open, _) = approving();

        let error = account.sign_in(open).await.unwrap_err();
        assert!(error.starts_with("Signed in, but Hugging Face did not return the account details"), "{error}");
        assert!(!error.contains("tok-1"));
        assert_eq!(secrets.value(), None);
        assert!(!account.status().await.signed_in);
    }

    #[tokio::test]
    async fn a_keychain_that_cannot_be_written_fails_the_sign_in() {
        let server = authorization_server();
        let (account, secrets) = signed_out(&server);
        secrets.fail_writes();
        let (open, _) = approving();
        let error = account.sign_in(open).await.unwrap_err();
        assert!(!error.contains("tok-1"), "{error}");
        assert!(!account.status().await.signed_in);
    }

    #[tokio::test]
    async fn a_token_is_checked_against_userinfo() {
        let server = authorization_server();
        let (account, _) = signed_out(&server);
        assert_eq!(account.check_token("tok-1").await, TokenCheck::Accepted);
        assert_eq!(account.check_token("something-else").await, TokenCheck::Rejected);

        let down = serve(|_| MockResponse::status(502));
        let (account, _) = signed_out(&down);
        assert_eq!(account.check_token("tok-1").await, TokenCheck::Unknown);
    }
}
