//! The user's own Hugging Face account.
//!
//! Sign-in is OAuth in the system browser (authorization code + PKCE with a
//! loopback redirect). Once signed in, every request the app makes to
//! huggingface.co is made as that user, which is what gives access to gated
//! models the user has been granted. Without an account, or with one Hugging
//! Face no longer accepts, the same request is made anonymously.
//!
//! The token lives in the OS keychain and in this process. It is never
//! returned to the frontend, logged, or put in an error message, and
//! [`http`] is the one place that decides whether a request carries it.

mod http;
mod sign_in;
#[cfg(test)]
pub(crate) mod test_support;

use std::sync::{Arc, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::Emitter;
use tauri_plugin_opener::OpenerExt;

use super::mcp_oauth::{now_unix_secs, OAuthTokens, TokenRequestError};

pub use http::is_hf_url;
pub(crate) use http::client_builder;

/// OAuth client ID of the Notesage application on Hugging Face. A public
/// identifier, not a secret: the app is a public client and proves itself
/// with PKCE.
///
/// Empty until the application is registered. What has to be registered, at
/// <https://huggingface.co/settings/applications/new>:
///
/// - a **public** app (no client secret);
/// - the redirect URIs `http://127.0.0.1/callback` and
///   `http://localhost/callback`, without a port (Hugging Face then accepts
///   any port on that loopback host, and the app listens on a free one);
/// - the scopes `openid`, `profile` and `gated-repos`.
///
/// [`HF_OAUTH_CLIENT_ID_ENV`] overrides this at run time.
pub const HF_OAUTH_CLIENT_ID: &str = "";

/// Environment variable holding a client ID to use instead of
/// [`HF_OAUTH_CLIENT_ID`]. It wins when it is set and not empty.
pub const HF_OAUTH_CLIENT_ID_ENV: &str = "NOTESAGE_HF_OAUTH_CLIENT_ID";

/// `gated-repos` reads public gated repositories the user has been granted
/// access to, which is all a model download needs. `read-repos` (the user's
/// private repositories) is deliberately not asked for.
const SCOPES: &str = "openid profile gated-repos";

/// Event emitted with an [`HfAccountStatus`] whenever the status changes.
pub const ACCOUNT_CHANGED_EVENT: &str = "hf-account-changed";

/// Keychain entry holding the account as JSON. It is on the credentials
/// module's backend-only list: the commands the app window can call refuse
/// it, and only the `*_backend_credential` functions reach it.
const KEYCHAIN_SERVICE: &str = "notesage:huggingface:oauth";

/// A token this close to its expiry is renewed before it is used.
const EXPIRY_SKEW_SECS: u64 = 60;

// Error codes the frontend matches on.
const NOT_CONFIGURED: &str = "hf:not-configured";
const SIGN_IN_IN_PROGRESS: &str = "hf:sign-in-in-progress";
const CANCELLED: &str = "hf:cancelled";
const TIMEOUT: &str = "hf:timeout";
const DENIED: &str = "hf:denied";

/// What the frontend is told about the account. Never the token.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HfAccountStatus {
    /// An OAuth client ID is available, so sign-in can be offered at all.
    pub configured: bool,
    pub signed_in: bool,
    /// Hugging Face username (`preferred_username`), kept after the token is
    /// rejected so the UI can say who needs to sign in again.
    pub username: Option<String>,
    /// Display name, when Hugging Face gave one.
    pub name: Option<String>,
    /// Was signed in, but Hugging Face rejected or expired the token and it
    /// could not be refreshed. `signed_in` is false when this is true.
    pub needs_sign_in: bool,
}

/// The account as stored in the keychain.
#[derive(Serialize, Deserialize, Clone, PartialEq)]
struct StoredAccount {
    tokens: OAuthTokens,
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    needs_sign_in: bool,
}

impl StoredAccount {
    /// The token is past its expiry and nothing can renew it.
    fn expired_for_good(&self) -> bool {
        self.tokens.refresh_token.is_none()
            && self.tokens.is_expired(now_unix_secs(), EXPIRY_SKEW_SECS)
    }
}

// Not derived: a derived `Debug` would print the tokens.
impl std::fmt::Debug for StoredAccount {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StoredAccount")
            .field("username", &self.username)
            .field("needs_sign_in", &self.needs_sign_in)
            .finish_non_exhaustive()
    }
}

/// Where the account is kept: the OS keychain in the app, memory in the unit
/// tests (which cannot reach a keychain).
enum Secrets {
    Keychain,
    #[cfg(test)]
    Memory(Arc<test_support::MemorySecrets>),
}

impl Secrets {
    async fn get(&self) -> Result<Option<String>, String> {
        match self {
            // Off the async workers: reading the keychain can wait on a
            // macOS permission prompt.
            Self::Keychain => tokio::task::spawn_blocking(|| {
                super::credentials::backend_credential(KEYCHAIN_SERVICE)
            })
            .await
            .map_err(|e| format!("Keychain task failed: {e}"))?,
            #[cfg(test)]
            Self::Memory(memory) => memory.get(),
        }
    }

    async fn set(&self, json: String) -> Result<(), String> {
        match self {
            Self::Keychain => tokio::task::spawn_blocking(move || {
                super::credentials::store_backend_credential(KEYCHAIN_SERVICE, &json)
            })
            .await
            .map_err(|e| format!("Keychain task failed: {e}"))?,
            #[cfg(test)]
            Self::Memory(memory) => memory.set(json),
        }
    }

    async fn delete(&self) -> Result<(), String> {
        match self {
            Self::Keychain => tokio::task::spawn_blocking(|| {
                super::credentials::delete_backend_credential(KEYCHAIN_SERVICE)
            })
            .await
            .map_err(|e| format!("Keychain task failed: {e}"))?,
            #[cfg(test)]
            Self::Memory(memory) => memory.delete(),
        }
    }
}

/// The three Hugging Face OAuth endpoints. Constants in the app, so they are
/// used as they are (nothing a server says can change where the token goes);
/// the tests point them at a local server.
#[derive(Clone, Debug)]
struct Endpoints {
    authorize: String,
    token: String,
    userinfo: String,
}

impl Default for Endpoints {
    fn default() -> Self {
        Self {
            authorize: "https://huggingface.co/oauth/authorize".into(),
            token: "https://huggingface.co/oauth/token".into(),
            userinfo: "https://huggingface.co/oauth/userinfo".into(),
        }
    }
}

type ChangeListener = Arc<dyn Fn(&HfAccountStatus) + Send + Sync>;

/// Why the stored account is being replaced.
///
/// `Rejected` and `Refreshed` are decided for one access token. They are
/// skipped when the account no longer has that token, so they cannot undo a
/// sign-in or sign-out that happened meanwhile, and they hold for this launch
/// even if the keychain write fails.
enum Change<'a> {
    /// The user signing in or out. Fails when the keychain cannot be
    /// written.
    ByUser,
    /// Hugging Face no longer accepts this access token.
    Rejected(&'a str),
    /// This access token was exchanged for a new one.
    Refreshed(&'a str),
}

/// The account, its storage and everything that uses it. One per process
/// ([`global`]); the tests build their own.
pub struct HfAccount {
    secrets: Secrets,
    /// `None` until the keychain has been read. It is read once per launch:
    /// a read can raise a macOS prompt, and every later change goes through
    /// this struct anyway.
    cache: tokio::sync::Mutex<Option<Option<StoredAccount>>>,
    /// One renewal at a time: a refresh token may be single-use, so two
    /// requests finding the token expired must not both spend it.
    renewing: tokio::sync::Mutex<()>,
    /// Set while a sign-in waits for the browser; notified to cancel it.
    pending_sign_in: std::sync::Mutex<Option<Arc<tokio::sync::Notify>>>,
    listener: std::sync::RwLock<Option<ChangeListener>>,
    endpoints: Endpoints,
    /// How long a sign-in waits for the browser to come back.
    callback_timeout: Duration,
    /// Client for the token and userinfo endpoints (the tests' one bypasses
    /// the system proxy to reach their local server).
    oauth_client: Option<reqwest::Client>,
    /// Client ID to use instead of the constant and the environment.
    #[cfg(test)]
    client_id: Option<String>,
    /// Origins (`http://127.0.0.1:<port>`) treated as Hugging Face, so the
    /// tests can stand a local server in for it.
    #[cfg(test)]
    hf_origins: Vec<String>,
}

/// The process-wide account.
pub fn global() -> &'static Arc<HfAccount> {
    static GLOBAL: OnceLock<Arc<HfAccount>> = OnceLock::new();
    GLOBAL.get_or_init(|| Arc::new(HfAccount::new(Secrets::Keychain)))
}

/// Forward account changes to the frontend. Called once at startup; until
/// then a change is recorded but nobody is told.
pub fn attach(app: &tauri::AppHandle) {
    let app = app.clone();
    global().on_change(move |status| {
        if let Err(e) = app.emit(ACCOUNT_CHANGED_EVENT, status) {
            log::warn!(target: "notesage::hf_account", "Failed to emit {ACCOUNT_CHANGED_EVENT}: {e}");
        }
    });
}

/// The client ID to sign in with, if there is one.
fn configured_client_id(from_env: Option<String>) -> Option<String> {
    from_env
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .or_else(|| Some(HF_OAUTH_CLIENT_ID.to_string()).filter(|v| !v.is_empty()))
}

impl HfAccount {
    fn new(secrets: Secrets) -> Self {
        Self {
            secrets,
            cache: tokio::sync::Mutex::new(None),
            renewing: tokio::sync::Mutex::new(()),
            pending_sign_in: std::sync::Mutex::new(None),
            listener: std::sync::RwLock::new(None),
            endpoints: Endpoints::default(),
            callback_timeout: Duration::from_secs(300),
            oauth_client: None,
            #[cfg(test)]
            client_id: None,
            #[cfg(test)]
            hf_origins: Vec::new(),
        }
    }

    /// Call `listener` with the new status whenever it changes.
    pub fn on_change(&self, listener: impl Fn(&HfAccountStatus) + Send + Sync + 'static) {
        *self.listener.write().unwrap_or_else(|e| e.into_inner()) = Some(Arc::new(listener));
    }

    fn notify(&self, status: &HfAccountStatus) {
        let listener = self.listener.read().unwrap_or_else(|e| e.into_inner()).clone();
        if let Some(listener) = listener {
            listener(status);
        }
    }

    fn client_id(&self) -> Option<String> {
        #[cfg(test)]
        if self.client_id.is_some() {
            return self.client_id.clone();
        }
        configured_client_id(std::env::var(HF_OAUTH_CLIENT_ID_ENV).ok())
    }

    fn oauth_client(&self) -> Result<reqwest::Client, String> {
        match &self.oauth_client {
            Some(client) => Ok(client.clone()),
            // 30 s timeout, and no redirects followed: a redirect from one of
            // these endpoints would carry the code or the token elsewhere.
            None => super::mcp_oauth::oauth_http_client(),
        }
    }

    fn status_of(&self, account: Option<&StoredAccount>) -> HfAccountStatus {
        let needs_sign_in = account.is_some_and(|a| a.needs_sign_in || a.expired_for_good());
        HfAccountStatus {
            configured: self.client_id().is_some(),
            signed_in: account.is_some() && !needs_sign_in,
            username: account.and_then(|a| a.username.clone()),
            name: account.and_then(|a| a.name.clone()),
            needs_sign_in,
        }
    }

    /// The cache, with the keychain read into it on first use.
    async fn loaded(&self) -> tokio::sync::MutexGuard<'_, Option<Option<StoredAccount>>> {
        let mut cache = self.cache.lock().await;
        if cache.is_none() {
            let account = match self.secrets.get().await {
                Ok(Some(json)) => match serde_json::from_str::<StoredAccount>(&json) {
                    Ok(account) => Some(account),
                    Err(_) => {
                        // The parse error is not logged: it can quote the JSON.
                        log::warn!(target: "notesage::hf_account", "The stored Hugging Face account could not be read; treating it as signed out");
                        None
                    }
                },
                Ok(None) => None,
                Err(e) => {
                    log::warn!(target: "notesage::hf_account", "Could not read the Hugging Face account from the keychain: {e}");
                    None
                }
            };
            *cache = Some(account);
        }
        cache
    }

    async fn account(&self) -> Option<StoredAccount> {
        self.loaded().await.clone().flatten()
    }

    /// The status, from memory (and the keychain on first use). No network.
    pub async fn status(&self) -> HfAccountStatus {
        let cache = self.loaded().await;
        self.status_of(cache.as_ref().and_then(|a| a.as_ref()))
    }

    /// Store `account`, or remove the stored one with `None`, and tell the
    /// listener. See [`Change`] for what differs between the reasons.
    async fn write(
        &self,
        account: Option<StoredAccount>,
        change: Change<'_>,
    ) -> Result<HfAccountStatus, String> {
        let mut cache = self.loaded().await;
        let current = cache.as_ref().and_then(|a| a.as_ref());
        let before = self.status_of(current);
        if let Change::Rejected(token) | Change::Refreshed(token) = change {
            if current.map(|a| a.tokens.access_token.as_str()) != Some(token) {
                return Ok(before);
            }
        }
        let saved = match &account {
            Some(account) => match serde_json::to_string(account) {
                Ok(json) => self.secrets.set(json).await,
                Err(_) => Err("Could not save the Hugging Face account.".to_string()),
            },
            None => self.secrets.delete().await,
        };
        if let Err(e) = saved {
            if matches!(change, Change::ByUser) {
                return Err(e);
            }
            log::warn!(target: "notesage::hf_account", "Could not save the Hugging Face account: {e}");
        }
        *cache = Some(account);
        let after = self.status_of(cache.as_ref().and_then(|a| a.as_ref()));
        drop(cache);
        // A refresh leaves the status as it was. A rejection is always
        // announced, even when the status had already worked it out from the
        // expiry date: nobody was told when that date passed.
        if !matches!(change, Change::Refreshed(_)) || after != before {
            self.notify(&after);
        }
        Ok(after)
    }

    /// Record that Hugging Face no longer accepts `token`. The profile is
    /// kept, so the UI can say who has to sign in again.
    async fn mark_needs_sign_in(&self, token: &str) {
        let Some(mut account) = self.account().await else { return };
        if account.needs_sign_in || account.tokens.access_token != token {
            return;
        }
        account.needs_sign_in = true;
        log::info!(target: "notesage::hf_account", "Hugging Face no longer accepts the stored sign-in");
        let _ = self.write(Some(account), Change::Rejected(token)).await;
    }

    /// The access token to send to Hugging Face right now, if the user is
    /// signed in with one that should work. An expired token is renewed
    /// first.
    async fn usable_token(&self) -> Option<String> {
        let account = self.account().await?;
        if account.needs_sign_in {
            return None;
        }
        if !account.tokens.is_expired(now_unix_secs(), EXPIRY_SKEW_SECS) {
            return Some(account.tokens.access_token);
        }
        self.renew(&account.tokens.access_token).await
    }

    /// Replace `stale` (expired, or rejected by Hugging Face) with a fresh
    /// access token. `None` when that is not possible: the account is then
    /// marked as needing sign-in, unless Hugging Face simply could not be
    /// asked, in which case it is left as it is.
    async fn renew(&self, stale: &str) -> Option<String> {
        let _one_at_a_time = self.renewing.lock().await;
        let account = self.account().await?;
        if account.needs_sign_in {
            return None;
        }
        if account.tokens.access_token != stale {
            // Renewed (or signed in again) while this call waited.
            return Some(account.tokens.access_token);
        }
        let Some(refresh_token) = account.tokens.refresh_token.clone() else {
            self.mark_needs_sign_in(stale).await;
            return None;
        };
        let client = match self.oauth_client() {
            Ok(client) => client,
            Err(e) => {
                log::warn!(target: "notesage::hf_account", "Could not refresh the Hugging Face sign-in: {e}");
                return None;
            }
        };
        // Always the app's own token endpoint, whatever the stored copy says.
        let mut current = account.tokens.clone();
        current.token_endpoint = self.endpoints.token.clone();
        match super::mcp_oauth::refresh_unchecked(&client, &current, &refresh_token).await {
            Ok(fresh) => {
                let token = fresh.access_token.clone();
                let renewed = StoredAccount { tokens: fresh, ..account };
                let _ = self.write(Some(renewed), Change::Refreshed(stale)).await;
                // Only if it is still the account: a sign-out during the
                // refresh wins.
                let now = self.account().await?;
                (now.tokens.access_token == token).then_some(token)
            }
            // The grant itself was refused. Other statuses (a rate limit, a
            // 5xx) say nothing about the sign-in.
            Err(TokenRequestError::Status(status, _)) if matches!(status.as_u16(), 400 | 401 | 403) => {
                log::info!(target: "notesage::hf_account", "Hugging Face refused to refresh the sign-in (HTTP {})", status.as_u16());
                self.mark_needs_sign_in(stale).await;
                None
            }
            Err(e) => {
                // The account is left alone and this request goes out
                // anonymously.
                let reason = match e {
                    TokenRequestError::Status(status, _) => format!("HTTP {}", status.as_u16()),
                    TokenRequestError::Transport(_) => "the request failed".to_string(),
                    TokenRequestError::Body(_) => "the answer was not understood".to_string(),
                };
                log::warn!(target: "notesage::hf_account", "Could not refresh the Hugging Face sign-in: {reason}");
                None
            }
        }
    }

    /// Forget the account on this machine. The token is not revoked at
    /// Hugging Face; the user can do that under Connected Apps.
    pub async fn sign_out(&self) -> Result<HfAccountStatus, String> {
        self.write(None, Change::ByUser).await
    }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/// Whether the user is signed in to Hugging Face, and as whom.
#[tauri::command]
pub async fn hf_account_status() -> Result<HfAccountStatus, String> {
    Ok(global().status().await)
}

/// Sign in to Hugging Face in the system browser.
#[tauri::command]
pub async fn hf_sign_in(app: tauri::AppHandle) -> Result<HfAccountStatus, String> {
    global()
        .sign_in(|url| {
            app.opener()
                .open_url(url, None::<String>)
                .map_err(|e| format!("Could not open the browser: {e}"))
        })
        .await
}

/// Stop waiting for a sign-in that is in the browser.
#[tauri::command]
pub async fn hf_sign_in_cancel() -> Result<(), String> {
    global().cancel_sign_in();
    Ok(())
}

/// Sign out of Hugging Face on this machine.
#[tauri::command]
pub async fn hf_sign_out() -> Result<HfAccountStatus, String> {
    global().sign_out().await
}

#[cfg(test)]
mod tests {
    use super::test_support::*;
    use super::*;

    #[test]
    fn the_status_serialises_in_camel_case_without_any_token() {
        let status = HfAccountStatus {
            configured: true,
            signed_in: false,
            username: Some("ada".into()),
            name: None,
            needs_sign_in: true,
        };
        assert_eq!(
            serde_json::to_value(&status).unwrap(),
            serde_json::json!({
                "configured": true,
                "signedIn": false,
                "username": "ada",
                "name": null,
                "needsSignIn": true
            })
        );
    }

    #[test]
    fn the_client_id_comes_from_the_environment_first_and_empty_means_none() {
        assert_eq!(configured_client_id(Some("from-env".into())).as_deref(), Some("from-env"));
        assert_eq!(configured_client_id(Some("  padded ".into())).as_deref(), Some("padded"));
        let fallback = Some(HF_OAUTH_CLIENT_ID.to_string()).filter(|v| !v.is_empty());
        assert_eq!(configured_client_id(Some(String::new())), fallback);
        assert_eq!(configured_client_id(Some("   ".into())), fallback);
        assert_eq!(configured_client_id(None), fallback);
    }

    #[tokio::test]
    async fn without_a_client_id_sign_in_is_not_offered() {
        let (mut account, _secrets) = account_with(None);
        account.client_id = None;
        if account.client_id().is_some() {
            // A client ID is compiled in or in the environment of this run.
            return;
        }
        assert!(!account.status().await.configured);
        let result = account.sign_in(|_| Ok(())).await;
        assert_eq!(result.unwrap_err(), "hf:not-configured");
    }

    #[tokio::test]
    async fn the_keychain_is_read_once_and_the_status_needs_no_network() {
        let (account, secrets) = account_with(Some(stored("tok-1", None, None)));
        for _ in 0..5 {
            let status = account.status().await;
            assert!(status.signed_in && !status.needs_sign_in);
            assert_eq!(status.username.as_deref(), Some("ada"));
            assert_eq!(status.name.as_deref(), Some("Ada Lovelace"));
        }
        assert_eq!(account.usable_token().await.as_deref(), Some("tok-1"));
        assert_eq!(secrets.reads(), 1);
    }

    #[tokio::test]
    async fn an_unreadable_keychain_entry_is_signed_out_not_an_error() {
        let (account, secrets) = account_with(None);
        secrets.set("{not json".to_string()).unwrap();
        let status = account.status().await;
        assert!(!status.signed_in && !status.needs_sign_in && status.username.is_none());

        let (account, secrets) = account_with(None);
        secrets.fail_reads();
        assert!(!account.status().await.signed_in);
        assert_eq!(account.usable_token().await, None);
    }

    #[tokio::test]
    async fn signing_out_removes_the_account_and_tells_the_listener() {
        let (account, secrets) = account_with(Some(stored("tok-1", None, None)));
        let seen = record_changes(&account);
        let status = account.sign_out().await.unwrap();
        assert_eq!(
            status,
            HfAccountStatus { configured: true, signed_in: false, username: None, name: None, needs_sign_in: false }
        );
        assert_eq!(secrets.value(), None);
        assert_eq!(account.usable_token().await, None);
        assert_eq!(*seen.lock().unwrap(), vec![status]);
    }

    #[tokio::test]
    async fn a_failed_sign_out_leaves_the_account_signed_in() {
        let (account, secrets) = account_with(Some(stored("tok-1", None, None)));
        assert!(account.status().await.signed_in);
        secrets.fail_writes();
        assert!(account.sign_out().await.is_err());
        assert!(account.status().await.signed_in);
    }

    #[tokio::test]
    async fn an_expired_token_without_a_refresh_token_needs_sign_in() {
        let expired = now_unix_secs() - 10;
        let (account, secrets) = account_with(Some(stored("tok-old", None, Some(expired))));
        let seen = record_changes(&account);

        // Known from the stored expiry alone, before anything is sent.
        let status = account.status().await;
        assert!(status.needs_sign_in && !status.signed_in);
        assert_eq!(status.username.as_deref(), Some("ada"));

        assert_eq!(account.usable_token().await, None);
        let saved: StoredAccount = serde_json::from_str(&secrets.value().unwrap()).unwrap();
        assert!(saved.needs_sign_in);
        // Announced when it is found out, though the status could already
        // tell: nobody was told when the expiry date passed.
        assert_eq!(*seen.lock().unwrap(), vec![status]);
        // Once.
        assert_eq!(account.usable_token().await, None);
        assert_eq!(seen.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn an_expired_token_is_refreshed_before_it_is_used() {
        let server = serve(|request| match request.path.as_str() {
            "/oauth/token" => MockResponse::json(
                200,
                r#"{"access_token":"tok-new","refresh_token":"ref-2","expires_in":3600,"token_type":"bearer"}"#,
            ),
            _ => MockResponse::status(404),
        });
        let expired = now_unix_secs() - 10;
        let (mut account, secrets) = account_with(Some(stored("tok-old", Some("ref-1"), Some(expired))));
        point_at(&mut account, &server);
        let seen = record_changes(&account);

        assert_eq!(account.usable_token().await.as_deref(), Some("tok-new"));

        let requests = server.requests();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].method, "POST");
        let form = requests[0].form();
        assert_eq!(form.get("grant_type").map(String::as_str), Some("refresh_token"));
        assert_eq!(form.get("refresh_token").map(String::as_str), Some("ref-1"));
        assert_eq!(form.get("client_id").map(String::as_str), Some("client-test"));
        assert!(!form.contains_key("client_secret"), "a public app has no secret");

        let saved: StoredAccount = serde_json::from_str(&secrets.value().unwrap()).unwrap();
        assert_eq!(saved.tokens.access_token, "tok-new");
        assert_eq!(saved.tokens.refresh_token.as_deref(), Some("ref-2"));
        assert_eq!(saved.username.as_deref(), Some("ada"));
        assert!(!saved.needs_sign_in);
        // Still the same signed-in user: nothing to announce, and the next
        // request does not refresh again.
        assert!(seen.lock().unwrap().is_empty());
        assert_eq!(account.usable_token().await.as_deref(), Some("tok-new"));
        assert_eq!(server.requests().len(), 1);
    }

    #[tokio::test]
    async fn a_refused_refresh_needs_sign_in() {
        let server = serve(|_| MockResponse::json(400, r#"{"error":"invalid_grant"}"#));
        let expired = now_unix_secs() - 10;
        let (mut account, secrets) = account_with(Some(stored("tok-old", Some("ref-1"), Some(expired))));
        point_at(&mut account, &server);
        let seen = record_changes(&account);

        assert_eq!(account.usable_token().await, None);

        let status = account.status().await;
        assert!(status.needs_sign_in && !status.signed_in);
        assert_eq!(status.username.as_deref(), Some("ada"));
        assert_eq!(*seen.lock().unwrap(), vec![status]);
        let saved: StoredAccount = serde_json::from_str(&secrets.value().unwrap()).unwrap();
        assert!(saved.needs_sign_in);
        // Not asked again on the next request.
        assert_eq!(account.usable_token().await, None);
        assert_eq!(server.requests().len(), 1);
    }

    #[tokio::test]
    async fn a_refresh_that_could_not_be_asked_leaves_the_account_alone() {
        let server = serve(|_| MockResponse::status(503));
        let expired = now_unix_secs() - 10;
        let (mut account, _secrets) = account_with(Some(stored("tok-old", Some("ref-1"), Some(expired))));
        point_at(&mut account, &server);

        assert_eq!(account.usable_token().await, None, "this request goes out anonymously");
        let status = account.status().await;
        assert!(status.signed_in && !status.needs_sign_in);
    }

    #[tokio::test]
    async fn concurrent_requests_refresh_once() {
        let server = serve(|_| {
            std::thread::sleep(Duration::from_millis(100));
            MockResponse::json(200, r#"{"access_token":"tok-new","expires_in":3600}"#)
        });
        let expired = now_unix_secs() - 10;
        let (mut account, _secrets) = account_with(Some(stored("tok-old", Some("ref-1"), Some(expired))));
        point_at(&mut account, &server);

        let (a, b, c) = tokio::join!(account.usable_token(), account.usable_token(), account.usable_token());
        assert_eq!(a.as_deref(), Some("tok-new"));
        assert_eq!(b.as_deref(), Some("tok-new"));
        assert_eq!(c.as_deref(), Some("tok-new"));
        assert_eq!(server.requests().len(), 1, "a refresh token may be single-use");
    }

    #[tokio::test]
    async fn a_refresh_does_not_bring_back_an_account_signed_out_meanwhile() {
        let server = serve(|_| {
            std::thread::sleep(Duration::from_millis(200));
            MockResponse::json(200, r#"{"access_token":"tok-new","expires_in":3600}"#)
        });
        let expired = now_unix_secs() - 10;
        let (mut account, secrets) = account_with(Some(stored("tok-old", Some("ref-1"), Some(expired))));
        point_at(&mut account, &server);
        let account = Arc::new(account);

        let refreshing = tokio::spawn({
            let account = account.clone();
            async move { account.usable_token().await }
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        account.sign_out().await.unwrap();

        assert_eq!(refreshing.await.unwrap(), None);
        assert_eq!(secrets.value(), None);
        assert!(!account.status().await.signed_in);
    }

    #[test]
    fn the_stored_account_does_not_print_its_tokens() {
        let account = stored("tok-secret", Some("ref-secret"), None);
        let printed = format!("{account:?}");
        assert!(!printed.contains("tok-secret") && !printed.contains("ref-secret"), "{printed}");
    }
}
