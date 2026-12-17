//! Sending a request to Hugging Face as the signed-in user.
//!
//! This is the one place that decides whether a request carries the token:
//! only an `https` request to Hugging Face's own host does. Everything that
//! talks to Hugging Face goes through [`HfAccount::send`].

use std::sync::Arc;

use reqwest::header::{HeaderMap, HeaderValue, AUTHORIZATION, RETRY_AFTER};
use reqwest::StatusCode;

use super::sign_in::TokenCheck;
use super::HfAccount;
use crate::commands::transcribe::model_download::SendRequest;

/// The host the API and the files are served from.
const CANONICAL_HOST: &str = "huggingface.co";
/// Hugging Face's short domain. It only redirects to [`CANONICAL_HOST`].
const SHORT_HOST: &str = "hf.co";

/// True for an `https` URL on Hugging Face's own host: the only kind of URL
/// the token is ever sent to. Exact host match, so neither a subdomain nor a
/// lookalike (`huggingface.co.evil.example`, `huggingface.co@evil.example`)
/// qualifies.
pub fn is_hf_url(url: &str) -> bool {
    url::Url::parse(url).map(|u| is_hf(&u)).unwrap_or(false)
}

fn is_hf(url: &url::Url) -> bool {
    url.scheme() == "https"
        && url.port_or_known_default() == Some(443)
        && url.username().is_empty()
        && url.password().is_none()
        && url.host_str().is_some_and(|host| {
            host.eq_ignore_ascii_case(CANONICAL_HOST) || host.eq_ignore_ascii_case(SHORT_HOST)
        })
}

/// Point a short-domain URL at the canonical host. `hf.co` answers with a
/// redirect to `huggingface.co`, and the token is dropped on a redirect to
/// another host (see [`client_builder`]), so the request would arrive
/// anonymous.
fn canonicalise(url: &mut url::Url) {
    if is_hf(url) && url.host_str().is_some_and(|h| h.eq_ignore_ascii_case(SHORT_HOST)) {
        let _ = url.set_host(Some(CANONICAL_HOST));
    }
}

/// Builder for every client that talks to Hugging Face.
///
/// A `/resolve/` URL answers with a redirect to a CDN host, and the token
/// must not go there. The choice made here is to keep reqwest's default
/// redirect policy, which removes `Authorization` from a request it redirects
/// to another host or port, rather than to follow redirects by hand. That is
/// a property of the library and not of this code, so the test
/// `the_token_does_not_follow_a_redirect_to_another_host` pins it for exactly
/// this builder: a reqwest upgrade that changed it would fail there. Do not
/// set a redirect policy on what this returns.
pub(crate) fn client_builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
}

/// Why a request sent through [`HfAccount::send`] gave no usable response.
#[derive(Debug)]
pub(crate) enum SendError {
    /// The request did not complete.
    Transport(reqwest::Error),
    /// Hugging Face refused it. One of the codes the frontend matches on:
    /// `hf:sign-in-required`, `hf:access-required <url>`,
    /// `hf:rate-limited <seconds>`.
    Refused(String),
}

impl SendError {
    /// The error to return to the frontend: the bare code for a refusal,
    /// `<context>: <cause>` when the request did not complete.
    pub(crate) fn message(self, context: &str) -> String {
        match self {
            Self::Transport(e) => format!("{context}: {e}"),
            Self::Refused(code) => code,
        }
    }
}

/// The page of the repository a Hugging Face URL belongs to
/// (`https://huggingface.co/<owner>/<repo>`), where the user can ask for
/// access. Works for file URLs (`/<owner>/<repo>/resolve/…`) and for API
/// URLs (`/api/models/<owner>/<repo>…`); the site itself when the URL names
/// no repository.
fn repo_page(url: &url::Url) -> String {
    // Path segments that follow a repository id.
    const AFTER_REPO: [&str; 6] = ["resolve", "blob", "raw", "tree", "revision", "commits"];
    let segments: Vec<&str> = url
        .path_segments()
        .map(|s| s.filter(|p| !p.is_empty()).collect())
        .unwrap_or_default();
    let repo: &[&str] = match segments.as_slice() {
        ["api", "models", rest @ ..] => rest,
        ["api", ..] | ["oauth", ..] => &[],
        rest => rest,
    };
    let len = repo
        .iter()
        .position(|s| AFTER_REPO.contains(s))
        .unwrap_or(repo.len())
        .min(2);
    if len == 0 {
        format!("https://{CANONICAL_HOST}")
    } else {
        format!("https://{CANONICAL_HOST}/{}", repo[..len].join("/"))
    }
}

/// Seconds until a rate limit resets: `t=` of the `RateLimit` header
/// (`"api";r=0;t=123`), else `Retry-After` in seconds, else 0.
fn rate_limit_seconds(headers: &HeaderMap) -> u64 {
    let from_rate_limit = headers
        .get("ratelimit")
        .and_then(|v| v.to_str().ok())
        .and_then(|value| {
            value
                .split([';', ','])
                .find_map(|part| part.trim().strip_prefix("t=")?.trim().parse::<u64>().ok())
        });
    let from_retry_after = || {
        headers
            .get(RETRY_AFTER)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.trim().parse::<u64>().ok())
    };
    from_rate_limit.or_else(from_retry_after).unwrap_or(0)
}

/// The error code for a response from Hugging Face, when the status is one
/// the account explains. `as_account`: the response answers a request that
/// carried a token Hugging Face accepts.
fn refusal(status: u16, headers: &HeaderMap, url: &url::Url, as_account: bool) -> Option<String> {
    match status {
        429 => Some(format!("hf:rate-limited {}", rate_limit_seconds(headers))),
        // Signed in and still refused: the user has not been granted access
        // to this gated repository.
        401 | 403 if as_account => Some(access_required(url)),
        401 | 403 => Some("hf:sign-in-required".to_string()),
        _ => None,
    }
}

fn access_required(url: &url::Url) -> String {
    format!("hf:access-required {}", repo_page(url))
}

/// `request` with the token on it; `None` if it cannot be copied (a streamed
/// body) or the token is not a valid header value.
fn with_bearer(request: &reqwest::Request, token: &str) -> Option<reqwest::Request> {
    let mut value = HeaderValue::from_str(&format!("Bearer {token}")).ok()?;
    value.set_sensitive(true);
    let mut authorised = request.try_clone()?;
    authorised.headers_mut().insert(AUTHORIZATION, value);
    Some(authorised)
}

impl HfAccount {
    fn treats_as_hf(&self, url: &url::Url) -> bool {
        #[cfg(test)]
        if self.hf_origins.contains(&url.origin().ascii_serialization()) {
            return true;
        }
        is_hf(url)
    }

    /// Send `request`, as the signed-in user when it goes to Hugging Face
    /// and there is one, anonymously otherwise.
    ///
    /// A request to any other host is sent exactly as it is. For Hugging
    /// Face: an expired token is refreshed first; a token Hugging Face
    /// rejects is refreshed once if that is possible, and otherwise the
    /// account is marked as needing sign-in and the request is repeated
    /// anonymously, so public files keep working. A 401, 403 or 429 that
    /// remains comes back as [`SendError::Refused`]; every other status is
    /// the caller's to handle.
    pub(crate) async fn send(
        &self,
        request: reqwest::RequestBuilder,
    ) -> Result<reqwest::Response, SendError> {
        let (client, request) = request.build_split();
        let mut request = request.map_err(SendError::Transport)?;
        if !self.treats_as_hf(request.url()) {
            return client.execute(request).await.map_err(SendError::Transport);
        }
        canonicalise(request.url_mut());

        let mut token = self.usable_token().await;
        let mut renewed = false;
        loop {
            let sent = token.take();
            let authorised = sent.as_deref().and_then(|t| with_bearer(&request, t));
            let (Some(authorised), Some(sent)) = (authorised, sent) else {
                let response = client.execute(request).await.map_err(SendError::Transport)?;
                return self.checked(response, false);
            };
            let response = client.execute(authorised).await.map_err(SendError::Transport)?;
            // A 401 from another host (the CDN behind a redirect) says
            // nothing about the token: it was not sent there.
            if response.status() != StatusCode::UNAUTHORIZED || !self.treats_as_hf(response.url()) {
                return self.checked(response, true);
            }
            // Hugging Face answers 401 both to a token it does not accept
            // and, for some resources, to a user it knows but will not serve.
            // Asking who the token belongs to tells the two apart, so a
            // refusal for one repository does not sign the user out.
            match self.check_token(&sent).await {
                TokenCheck::Accepted => {
                    return Err(SendError::Refused(access_required(response.url())));
                }
                TokenCheck::Rejected if !renewed => {
                    renewed = true;
                    token = self.renew(&sent).await;
                }
                TokenCheck::Rejected => self.mark_needs_sign_in(&sent).await,
                // Could not find out: the account is left alone, and this
                // request goes out again without the token.
                TokenCheck::Unknown => {}
            }
        }
    }

    fn checked(
        &self,
        response: reqwest::Response,
        as_account: bool,
    ) -> Result<reqwest::Response, SendError> {
        // Answered by another host after a redirect: not Hugging Face's
        // verdict on the account, and the caller reports the status.
        if !self.treats_as_hf(response.url()) {
            return Ok(response);
        }
        match refusal(response.status().as_u16(), response.headers(), response.url(), as_account) {
            Some(code) => Err(SendError::Refused(code)),
            None => Ok(response),
        }
    }

    /// [`HfAccount::send`] in the shape the download engine takes, so that
    /// every request of a download, a continued one included, is made as the
    /// user.
    pub(crate) fn sender(self: &Arc<Self>) -> SendRequest {
        let account = Arc::clone(self);
        Arc::new(move |request| {
            let account = Arc::clone(&account);
            Box::pin(async move {
                account.send(request).await.map_err(|e| e.message("Download failed"))
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::super::test_support::*;
    use super::super::StoredAccount;
    use super::*;

    fn url(s: &str) -> url::Url {
        url::Url::parse(s).unwrap()
    }

    fn client() -> reqwest::Client {
        // The builder the app uses, minus the system proxy (the servers are
        // on loopback).
        client_builder().no_proxy().build().unwrap()
    }

    #[test]
    fn only_https_on_the_hugging_face_host_is_a_hugging_face_url() {
        for yes in [
            "https://huggingface.co/owner/repo/resolve/main/model.gguf",
            "https://huggingface.co/api/models?search=x",
            "https://HuggingFace.CO/owner/repo",
            "https://huggingface.co:443/owner/repo",
            "https://hf.co/owner/repo",
            "https://HF.co/owner/repo",
        ] {
            assert!(is_hf_url(yes), "{yes}");
        }
        for no in [
            // Not https.
            "http://huggingface.co/owner/repo",
            "ftp://huggingface.co/owner/repo",
            "huggingface.co/owner/repo",
            // Another host, however much it looks like the real one.
            "https://huggingface.co.evil.example/owner/repo",
            "https://evil.example/huggingface.co/x",
            "https://evil.example/?u=https://huggingface.co/",
            "https://huggingface.co@evil.example/",
            "https://huggingface.co:pw@evil.example/",
            "https://nothuggingface.co/owner/repo",
            "https://xhf.co/owner/repo",
            "https://huggingface.com/owner/repo",
            "https://huggingface.co./owner/repo",
            "https://huggıngface.co/owner/repo",
            // Subdomains are other servers (the CDNs among them).
            "https://cdn-lfs.huggingface.co/repos/x",
            "https://cas-bridge.xethub.hf.co/x",
            "https://www.huggingface.co/owner/repo",
            // Credentials in the URL, or another port.
            "https://user@huggingface.co/owner/repo",
            "https://user:pw@huggingface.co/owner/repo",
            "https://huggingface.co:8443/owner/repo",
            "",
            "not a url",
        ] {
            assert!(!is_hf_url(no), "{no}");
        }
    }

    #[test]
    fn the_short_domain_is_sent_to_the_canonical_host() {
        let mut short = url("https://hf.co/owner/repo/resolve/main/m.gguf?download=true");
        canonicalise(&mut short);
        assert_eq!(short.as_str(), "https://huggingface.co/owner/repo/resolve/main/m.gguf?download=true");

        for untouched in ["https://huggingface.co/a/b", "https://example.com/hf.co", "http://hf.co/a/b"] {
            let mut u = url(untouched);
            canonicalise(&mut u);
            assert_eq!(u.as_str(), untouched);
        }
    }

    #[test]
    fn the_repository_page_is_derived_from_file_and_api_urls() {
        for (from, page) in [
            ("https://huggingface.co/meta-llama/Llama-3-GGUF/resolve/main/model.gguf", "https://huggingface.co/meta-llama/Llama-3-GGUF"),
            ("https://huggingface.co/meta-llama/Llama-3-GGUF/resolve/main/sub/dir/model.gguf?download=true", "https://huggingface.co/meta-llama/Llama-3-GGUF"),
            ("https://huggingface.co/meta-llama/Llama-3-GGUF/blob/main/model.gguf", "https://huggingface.co/meta-llama/Llama-3-GGUF"),
            ("https://huggingface.co/api/models/meta-llama/Llama-3-GGUF", "https://huggingface.co/meta-llama/Llama-3-GGUF"),
            ("https://huggingface.co/api/models/meta-llama/Llama-3-GGUF/tree/main", "https://huggingface.co/meta-llama/Llama-3-GGUF"),
            ("https://hf.co/meta-llama/Llama-3-GGUF/resolve/main/model.gguf", "https://huggingface.co/meta-llama/Llama-3-GGUF"),
            // A repository without an owner.
            ("https://huggingface.co/gpt2/resolve/main/model.gguf", "https://huggingface.co/gpt2"),
            // No repository in the URL.
            ("https://huggingface.co/api/models?search=llama", "https://huggingface.co"),
            ("https://huggingface.co/oauth/userinfo", "https://huggingface.co"),
            ("https://huggingface.co/", "https://huggingface.co"),
        ] {
            assert_eq!(repo_page(&url(from)), page, "{from}");
        }
    }

    fn headers(pairs: &[(&'static str, &str)]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (name, value) in pairs {
            map.insert(*name, HeaderValue::from_str(value).unwrap());
        }
        map
    }

    #[test]
    fn refusals_are_named_for_the_frontend() {
        let file = url("https://huggingface.co/owner/gated-model/resolve/main/model.gguf");
        let none = HeaderMap::new();

        // No usable account: sign in.
        assert_eq!(refusal(401, &none, &file, false).as_deref(), Some("hf:sign-in-required"));
        assert_eq!(refusal(403, &none, &file, false).as_deref(), Some("hf:sign-in-required"));
        // Signed in and still refused: ask for access, on the repository's page.
        let access = "hf:access-required https://huggingface.co/owner/gated-model";
        assert_eq!(refusal(403, &none, &file, true).as_deref(), Some(access));
        assert_eq!(refusal(401, &none, &file, true).as_deref(), Some(access));

        // Rate limits, with and without an account, and wherever the wait is given.
        let rate_limit = headers(&[("ratelimit", "\"api\";r=0;t=123")]);
        assert_eq!(refusal(429, &rate_limit, &file, false).as_deref(), Some("hf:rate-limited 123"));
        assert_eq!(refusal(429, &rate_limit, &file, true).as_deref(), Some("hf:rate-limited 123"));
        let retry_after = headers(&[("retry-after", "45")]);
        assert_eq!(refusal(429, &retry_after, &file, false).as_deref(), Some("hf:rate-limited 45"));
        let both = headers(&[("ratelimit", "\"api\";r=0;t=7"), ("retry-after", "45")]);
        assert_eq!(refusal(429, &both, &file, false).as_deref(), Some("hf:rate-limited 7"));
        assert_eq!(refusal(429, &none, &file, false).as_deref(), Some("hf:rate-limited 0"));
        // A date in Retry-After, or a header without `t`, gives no number.
        let date = headers(&[("retry-after", "Wed, 21 Oct 2026 07:28:00 GMT"), ("ratelimit", "\"api\";r=0")]);
        assert_eq!(refusal(429, &date, &file, false).as_deref(), Some("hf:rate-limited 0"));
        let policies = headers(&[("ratelimit", "\"pages\";r=4, \"api\";r=0;t=9")]);
        assert_eq!(rate_limit_seconds(&policies), 9);

        // Everything else keeps the caller's own message.
        for status in [200, 206, 302, 404, 416, 500, 503] {
            assert_eq!(refusal(status, &none, &file, true), None, "{status}");
            assert_eq!(refusal(status, &none, &file, false), None, "{status}");
        }
    }

    #[test]
    fn a_refusal_is_a_bare_code_and_a_failure_names_its_context() {
        assert_eq!(
            SendError::Refused("hf:sign-in-required".into()).message("Download failed"),
            "hf:sign-in-required"
        );
        let transport = reqwest::Client::new().get("not a url").build().unwrap_err();
        let message = SendError::Transport(transport).message("HF API request failed");
        assert!(message.starts_with("HF API request failed: "), "{message}");
    }

    /// A server standing in for Hugging Face: `/gated/…` needs `Bearer
    /// good`, `/forbidden/…` is refused to everybody, everything else is
    /// public unless it comes with a token other than `good`.
    fn hugging_face() -> MockServer {
        serve(|request| {
            let bearer = request.header("authorization");
            let known = bearer == Some("Bearer good");
            match request.path.as_str() {
                "/oauth/userinfo" if known => MockResponse::json(200, r#"{"preferred_username":"ada"}"#),
                "/oauth/userinfo" => MockResponse::status(401),
                _ if bearer.is_some() && !known => MockResponse::status(401),
                p if p.starts_with("/owner/forbidden/") && known => MockResponse::status(403),
                p if p.starts_with("/owner/forbidden/") => MockResponse::status(401),
                p if p.starts_with("/owner/gated/") && !known => MockResponse::status(401),
                p if p.contains("/owner/odd/") && known => MockResponse::status(401),
                p if p.starts_with("/owner/busy/") => {
                    MockResponse::status(429).header("RateLimit", "\"api\";r=0;t=30")
                }
                p if p.starts_with("/owner/missing/") => MockResponse::status(404),
                _ => MockResponse::bytes(200, b"file contents".to_vec()),
            }
        })
    }

    fn signed_in(server: &MockServer, token: &str, refresh: Option<&str>) -> (HfAccount, Arc<MemorySecrets>) {
        let (mut account, secrets) = account_with(Some(stored(token, refresh, None)));
        point_at(&mut account, server);
        (account, secrets)
    }

    fn authorizations(server: &MockServer, path_prefix: &str) -> Vec<Option<String>> {
        server
            .requests()
            .iter()
            .filter(|r| r.path.starts_with(path_prefix))
            .map(|r| r.header("authorization").map(str::to_string))
            .collect()
    }

    #[tokio::test]
    async fn the_token_goes_to_hugging_face() {
        let server = hugging_face();
        let (account, _) = signed_in(&server, "good", None);

        let response = account
            .send(client().get(format!("{}/owner/gated/resolve/main/m.gguf", server.origin)).header("Range", "bytes=5-"))
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(response.text().await.unwrap(), "file contents");

        let requests = server.requests();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].header("authorization"), Some("Bearer good"));
        assert_eq!(requests[0].header("range"), Some("bytes=5-"), "the request is otherwise sent as built");
    }

    #[tokio::test]
    async fn the_token_does_not_go_to_any_other_host() {
        let server = hugging_face();
        let (mut account, _) = signed_in(&server, "good", None);
        // The same server, no longer standing in for Hugging Face.
        account.hf_origins.clear();

        let response = account
            .send(client().get(format!("{}/owner/public/resolve/main/m.gguf", server.origin)))
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(authorizations(&server, "/owner"), vec![None]);

        // And its refusals are not the account's to explain.
        let response = account
            .send(client().get(format!("{}/owner/gated/resolve/main/m.gguf", server.origin)))
            .await
            .unwrap();
        assert_eq!(response.status(), 401);
        let response = account
            .send(client().get(format!("{}/owner/busy/resolve/main/m.gguf", server.origin)))
            .await
            .unwrap();
        assert_eq!(response.status(), 429);
        assert!(account.status().await.signed_in);
    }

    /// Pins what `client_builder` relies on: reqwest drops `Authorization`
    /// when it follows a redirect to another host or port. `/resolve/` URLs
    /// redirect to a CDN, which must never see the token.
    #[tokio::test]
    async fn the_token_does_not_follow_a_redirect_to_another_host() {
        let cdn = serve(|_| MockResponse::bytes(200, b"from the cdn".to_vec()));
        let cdn_url = format!("{}/signed/blob?sig=abc", cdn.origin);
        let server = serve(move |_| MockResponse::status(302).header("Location", &cdn_url));
        let (account, _) = signed_in(&server, "good", None);

        for method in [reqwest::Method::GET, reqwest::Method::HEAD] {
            let response = account
                .send(
                    client()
                        .request(method.clone(), format!("{}/owner/gated/resolve/main/m.gguf", server.origin))
                        .header("Range", "bytes=100-"),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), 200, "{method}");
            assert!(response.url().as_str().starts_with(&cdn.origin));
        }

        // Hugging Face saw the token on both requests ...
        assert_eq!(
            authorizations(&server, "/owner"),
            vec![Some("Bearer good".to_string()), Some("Bearer good".to_string())]
        );
        // ... the CDN on neither, though the rest of the request arrived.
        let at_cdn = cdn.requests();
        assert_eq!(at_cdn.len(), 2);
        for request in &at_cdn {
            assert_eq!(request.header("authorization"), None, "the token reached the CDN");
            assert_eq!(request.header("range"), Some("bytes=100-"));
        }
    }

    #[tokio::test]
    async fn a_refusal_from_the_cdn_is_not_blamed_on_the_account() {
        let cdn = serve(|_| MockResponse::status(403));
        let cdn_url = format!("{}/signed/blob", cdn.origin);
        let server = serve(move |_| MockResponse::status(302).header("Location", &cdn_url));
        let (account, _) = signed_in(&server, "good", None);

        let response = account
            .send(client().get(format!("{}/owner/gated/resolve/main/m.gguf", server.origin)))
            .await
            .unwrap();
        assert_eq!(response.status(), 403, "left for the caller to report");
        assert!(account.status().await.signed_in);
    }

    #[tokio::test]
    async fn a_rejected_token_needs_sign_in_and_the_request_is_repeated_anonymously() {
        let server = hugging_face();
        let (account, secrets) = signed_in(&server, "revoked", None);
        let seen = record_changes(&account);

        let response = account
            .send(client().get(format!("{}/owner/public/resolve/main/m.gguf", server.origin)))
            .await
            .unwrap();
        assert_eq!(response.status(), 200, "a public file still downloads");
        assert_eq!(response.text().await.unwrap(), "file contents");

        // With the token, then (after Hugging Face disowned it) without.
        assert_eq!(
            authorizations(&server, "/owner"),
            vec![Some("Bearer revoked".to_string()), None]
        );
        let status = account.status().await;
        assert!(status.needs_sign_in && !status.signed_in);
        assert_eq!(status.username.as_deref(), Some("ada"), "the UI can say who has to sign in again");
        assert_eq!(*seen.lock().unwrap(), vec![status]);
        let saved: StoredAccount = serde_json::from_str(&secrets.value().unwrap()).unwrap();
        assert!(saved.needs_sign_in);

        // From now on the token is not sent at all.
        let before = server.requests().len();
        let again = account
            .send(client().get(format!("{}/owner/public/resolve/main/m.gguf", server.origin)))
            .await
            .unwrap();
        assert_eq!(again.status(), 200);
        let requests = server.requests();
        assert_eq!(requests.len(), before + 1);
        assert_eq!(requests[before].header("authorization"), None);
    }

    #[tokio::test]
    async fn a_rejected_token_leaves_a_gated_file_asking_for_sign_in() {
        let server = hugging_face();
        let (account, _) = signed_in(&server, "revoked", None);

        let error = account
            .send(client().get(format!("{}/owner/gated/resolve/main/m.gguf", server.origin)))
            .await
            .unwrap_err();
        assert_eq!(error.message("Download failed"), "hf:sign-in-required");
        assert!(account.status().await.needs_sign_in);
    }

    #[tokio::test]
    async fn a_rejected_token_is_refreshed_when_that_is_possible() {
        // The stored expiry says the token is fine; Hugging Face disagrees.
        let server = serve(|request| {
            let bearer = request.header("authorization");
            match request.path.as_str() {
                "/oauth/token" => MockResponse::json(200, r#"{"access_token":"good","expires_in":3600}"#),
                "/oauth/userinfo" if bearer == Some("Bearer good") => MockResponse::json(200, "{}"),
                "/oauth/userinfo" => MockResponse::status(401),
                _ if bearer == Some("Bearer good") => MockResponse::bytes(200, b"gated contents".to_vec()),
                _ => MockResponse::status(401),
            }
        });
        let (account, secrets) = signed_in(&server, "stale", Some("ref-1"));

        let response = account
            .send(client().get(format!("{}/owner/gated/resolve/main/m.gguf", server.origin)))
            .await
            .unwrap();
        assert_eq!(response.text().await.unwrap(), "gated contents");
        assert_eq!(
            authorizations(&server, "/owner"),
            vec![Some("Bearer stale".to_string()), Some("Bearer good".to_string())]
        );
        let status = account.status().await;
        assert!(status.signed_in && !status.needs_sign_in);
        let saved: StoredAccount = serde_json::from_str(&secrets.value().unwrap()).unwrap();
        assert_eq!(saved.tokens.access_token, "good");
    }

    #[tokio::test]
    async fn a_refresh_that_yields_another_rejected_token_ends_in_sign_in() {
        let server = serve(|request| match request.path.as_str() {
            "/oauth/token" => MockResponse::json(200, r#"{"access_token":"also-bad","expires_in":3600}"#),
            _ if request.header("authorization").is_some() => MockResponse::status(401),
            _ => MockResponse::bytes(200, b"public".to_vec()),
        });
        let (account, _) = signed_in(&server, "stale", Some("ref-1"));

        let response = account
            .send(client().get(format!("{}/owner/public/resolve/main/m.gguf", server.origin)))
            .await
            .unwrap();
        assert_eq!(response.text().await.unwrap(), "public");
        assert_eq!(
            authorizations(&server, "/owner"),
            vec![Some("Bearer stale".to_string()), Some("Bearer also-bad".to_string()), None],
            "bounded: one refresh, then anonymous"
        );
        assert!(account.status().await.needs_sign_in);
    }

    #[tokio::test]
    async fn a_403_is_missing_access_when_signed_in_and_sign_in_when_not() {
        let server = hugging_face();
        let target = format!("{}/owner/forbidden/resolve/main/m.gguf", server.origin);

        let (account, _) = signed_in(&server, "good", None);
        let error = account.send(client().get(&target)).await.unwrap_err();
        assert_eq!(
            error.message("Download failed"),
            "hf:access-required https://huggingface.co/owner/forbidden"
        );
        assert!(account.status().await.signed_in, "the account itself is fine");

        let (mut anonymous, _) = account_with(None);
        point_at(&mut anonymous, &server);
        let error = anonymous.send(client().get(&target)).await.unwrap_err();
        assert_eq!(error.message("Download failed"), "hf:sign-in-required");
        assert_eq!(server.requests().last().unwrap().header("authorization"), None);

        let gated = format!("{}/owner/gated/resolve/main/m.gguf", server.origin);
        let error = anonymous.send(client().get(&gated)).await.unwrap_err();
        assert_eq!(error.message("Download failed"), "hf:sign-in-required");
    }

    /// A 401 for one repository, from a token Hugging Face accepts when
    /// asked whose it is, is missing access; the user stays signed in.
    #[tokio::test]
    async fn a_401_that_persists_with_an_accepted_token_is_missing_access() {
        let server = hugging_face();
        let (account, _) = signed_in(&server, "good", None);
        let seen = record_changes(&account);

        let error = account
            .send(client().get(format!("{}/api/models/owner/odd/tree/main", server.origin)))
            .await
            .unwrap_err();
        assert_eq!(error.message("HF API request failed"), "hf:access-required https://huggingface.co/owner/odd");
        assert!(account.status().await.signed_in);
        assert!(seen.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_401_whose_cause_cannot_be_checked_does_not_sign_the_user_out() {
        let server = serve(|request| match request.path.as_str() {
            "/oauth/userinfo" => MockResponse::status(503),
            _ if request.header("authorization").is_some() => MockResponse::status(401),
            _ => MockResponse::bytes(200, b"public".to_vec()),
        });
        let (account, _) = signed_in(&server, "good", None);

        let response = account
            .send(client().get(format!("{}/owner/public/resolve/main/m.gguf", server.origin)))
            .await
            .unwrap();
        assert_eq!(response.text().await.unwrap(), "public");
        let status = account.status().await;
        assert!(status.signed_in && !status.needs_sign_in);
    }

    #[tokio::test]
    async fn a_rate_limit_reports_the_wait_and_other_statuses_pass_through() {
        let server = hugging_face();
        for token in [Some("good"), None] {
            let (mut account, _) = account_with(token.map(|t| stored(t, None, None)));
            point_at(&mut account, &server);

            let error = account
                .send(client().get(format!("{}/owner/busy/resolve/main/m.gguf", server.origin)))
                .await
                .unwrap_err();
            assert_eq!(error.message("Download failed"), "hf:rate-limited 30");

            let response = account
                .send(client().get(format!("{}/owner/missing/resolve/main/m.gguf", server.origin)))
                .await
                .unwrap();
            assert_eq!(response.status(), 404);
        }
    }

    #[tokio::test]
    async fn the_download_sender_names_refusals_and_failures() {
        let server = hugging_face();
        let (account, _) = signed_in(&server, "good", None);
        let account = Arc::new(account);
        let send = account.sender();

        let ok = send(client().get(format!("{}/owner/gated/resolve/main/m.gguf", server.origin))).await;
        assert_eq!(ok.unwrap().status(), 200);
        let refused = send(client().get(format!("{}/owner/forbidden/resolve/main/m.gguf", server.origin))).await;
        assert_eq!(refused.unwrap_err(), "hf:access-required https://huggingface.co/owner/forbidden");
        // Nothing listens on port 1.
        let failed = send(client().get("http://127.0.0.1:1/x")).await;
        assert!(failed.unwrap_err().starts_with("Download failed: "));
    }
}
