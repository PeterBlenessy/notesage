//! Downloading a local LLM model: a GGUF file, plus the vision projector
//! (`mmproj`) of a model that has one.
//!
//! The work is done by the resumable engine in `transcribe::model_download`.
//! This file says what a model download is: where the partial file lives,
//! what is verified, who the request is made as, and what a cancel leaves
//! behind.

use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use crate::commands::hf_account::{self, HfAccount};
use crate::commands::model_management::CatalogEntry;
use crate::commands::transcribe::model_download::{
    discard_partial, download_with_resume, remove_temp_files_except, DownloadSpec, Tuning, CANCELLED, GGUF_MAGIC,
};

/// Where the download of `filename` is kept until it is complete. A failed
/// or interrupted download is continued from this file the next time.
pub fn partial_path(models_dir: &Path, filename: &str) -> PathBuf {
    models_dir.join(format!("{filename}.downloading"))
}

pub fn is_gguf(filename: &str) -> bool {
    filename.to_ascii_lowercase().ends_with(".gguf")
}

fn client() -> Result<reqwest::Client, String> {
    // No timeout on the whole request: a model can take hours (the one-hour
    // limit there used to be aborted every larger download on a slow line).
    // A connection that stops sending is caught by the engine's stall
    // timeout instead.
    hf_account::client_builder()
        .connect_timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| format!("Failed to create HTTP client: {e}"))
}

/// What downloading `url` to `models_dir/filename` means: made as `account`
/// when the URL is a Hugging Face one, and checked to be GGUF.
fn spec(models_dir: &Path, filename: &str, url: &str, account: &Arc<HfAccount>) -> DownloadSpec {
    DownloadSpec {
        url: url.to_string(),
        final_path: models_dir.join(filename),
        temp_path: partial_path(models_dir, filename),
        // The catalogue's sizes are rounded and a custom model's can be 0,
        // and there is no hash to enforce a size with. The engine checks the
        // disk against the length the server announces, and the download
        // against that same length.
        catalogue_size: None,
        sha256: None,
        magic: is_gguf(filename).then_some(GGUF_MAGIC),
        send: Some(account.sender()),
    }
}

/// Run one download. Returns the size of the file.
async fn download_file(
    client: &reqwest::Client,
    spec: &DownloadSpec,
    cancel: &AtomicBool,
    tuning: Tuning,
    on_progress: &mut (dyn FnMut(u64, u64) + Send),
) -> Result<u64, String> {
    match download_with_resume(client, spec, cancel, tuning, on_progress).await {
        Ok(bytes) => Ok(bytes),
        Err(e) => {
            // The same rule as for the Whisper models. A cancel is the user
            // saying "not this", so nothing is left on disk (a hidden partial
            // file of several GB would have no way to be removed). Any other
            // failure keeps the partial file, and the next attempt continues
            // from it.
            if e == CANCELLED {
                discard_partial(&spec.temp_path).await;
            }
            Err(e)
        }
    }
}

/// Download a model's GGUF file and, for a vision model, its projector.
///
/// `on_progress(downloaded, total)` reports the model file only; `total` is
/// 0 when the server did not announce a length. A failure of the projector
/// is not a failure of the download: the model works without vision, and
/// starting the server tries the projector again.
pub async fn download_model_files(
    models_dir: &Path,
    entry: &CatalogEntry,
    cancel: &AtomicBool,
    account: &Arc<HfAccount>,
    tuning: Tuning,
    on_progress: &mut (dyn FnMut(u64, u64) + Send),
) -> Result<(), String> {
    let client = client()?;
    let model = spec(models_dir, &entry.filename, &entry.huggingface_url, account);
    let bytes = download_file(&client, &model, cancel, tuning, on_progress).await?;
    log::info!(target: "notesage::local_ai", "Downloaded model '{}' ({} bytes)", entry.id, bytes);

    if let (Some(mmproj_filename), Some(mmproj_url)) = (&entry.mmproj_filename, &entry.mmproj_url) {
        if !models_dir.join(mmproj_filename).exists() {
            log::info!(target: "notesage::local_ai", "Downloading mmproj for '{}': {}", entry.id, mmproj_filename);
            let mmproj = spec(models_dir, mmproj_filename, mmproj_url, account);
            match download_file(&client, &mmproj, cancel, tuning, &mut |_, _| {}).await {
                Ok(_) => log::info!(target: "notesage::local_ai", "Downloaded mmproj '{}'", mmproj_filename),
                Err(e) => log::warn!(target: "notesage::local_ai", "mmproj download failed: {} — vision will not work until it is downloaded", e),
            }
        }
    }
    Ok(())
}

/// Download a vision projector on its own (a model downloaded before it had
/// one, or whose projector failed at the time).
pub async fn download_mmproj(models_dir: &Path, filename: &str, url: &str) -> Result<(), String> {
    let never_cancelled = AtomicBool::new(false);
    let spec = spec(models_dir, filename, url, hf_account::global());
    download_file(&client()?, &spec, &never_cancelled, Tuning::default(), &mut |_, _| {})
        .await
        .map(|_| ())
}

/// Delete the partial downloads in `models_dir` that nothing can continue:
/// every `.downloading` file that is not the partial file of one of
/// `filenames` (the files of the models currently offered). Returns the
/// names removed.
pub fn remove_unresumable_partial_files(models_dir: &Path, filenames: &[String]) -> Vec<String> {
    let keep: Vec<String> = filenames.iter().map(|f| format!("{f}.downloading")).collect();
    remove_temp_files_except(models_dir, &keep)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::hf_account::test_support::{account_for, serve, MockRequest, MockResponse, MockServer};
    use crate::commands::transcribe::model_download::validator_path;
    use std::sync::atomic::Ordering;
    use std::time::Duration;

    fn gguf(len: usize) -> Vec<u8> {
        let mut body: Vec<u8> = (0..len).map(|i| (i * 31 % 251) as u8).collect();
        body[..4].copy_from_slice(&GGUF_MAGIC);
        body
    }

    /// One file, with `Range` honoured as Hugging Face's CDN does.
    fn ranged(request: &MockRequest, body: &[u8]) -> MockResponse {
        let from = request
            .header("range")
            .and_then(|r| r.strip_prefix("bytes="))
            .and_then(|r| r.split('-').next())
            .and_then(|s| s.parse::<usize>().ok());
        match from {
            Some(from) if from >= body.len() => MockResponse::status(416)
                .header("Content-Range", &format!("bytes */{}", body.len())),
            Some(from) => MockResponse::bytes(206, body[from..].to_vec()).header(
                "Content-Range",
                &format!("bytes {from}-{}/{}", body.len() - 1, body.len()),
            ),
            None => MockResponse::bytes(200, body.to_vec()),
        }
    }

    /// Hugging Face with one gated repository: its files need `Bearer good`.
    /// `/owner/model/…/mmproj.gguf` serves `mmproj` (404 when `None`),
    /// every other path of the repository serves `model`.
    fn gated_repo(model: Vec<u8>, mmproj: Option<Vec<u8>>) -> MockServer {
        serve(move |request| {
            if request.header("authorization") != Some("Bearer good") {
                return MockResponse::status(401);
            }
            if request.path.ends_with("/mmproj.gguf") {
                return match &mmproj {
                    Some(body) => ranged(request, body),
                    None => MockResponse::status(404),
                };
            }
            ranged(request, &model)
        })
    }

    fn catalog_entry(server: &MockServer, with_mmproj: bool) -> CatalogEntry {
        let mut entry: CatalogEntry = serde_json::from_value(serde_json::json!({
            "id": "test-model",
            "name": "Test Model",
            "filename": "test-model-Q4_K_M.gguf",
            // Rounded, as in the catalogue: must not be enforced.
            "size_bytes": 1_000_000,
            "ram_required_bytes": 2_000_000,
            "description": "A test model",
            "huggingface_url": format!("{}/owner/model/resolve/main/test-model-Q4_K_M.gguf", server.origin),
        }))
        .unwrap();
        if with_mmproj {
            entry.mmproj_filename = Some("mmproj-test.gguf".to_string());
            entry.mmproj_url = Some(format!("{}/owner/model/resolve/main/mmproj.gguf", server.origin));
        }
        entry
    }

    fn quick() -> Tuning {
        Tuning {
            stall_timeout: Duration::from_secs(5),
            poll: Duration::from_millis(20),
            progress_interval: Duration::ZERO,
        }
    }

    async fn run(
        dir: &Path,
        entry: &CatalogEntry,
        account: &Arc<HfAccount>,
        cancel: &AtomicBool,
    ) -> (Result<(), String>, Vec<(u64, u64)>) {
        let mut seen = Vec::new();
        let result =
            download_model_files(dir, entry, cancel, account, quick(), &mut |d, t| seen.push((d, t))).await;
        (result, seen)
    }

    #[tokio::test]
    async fn a_model_is_downloaded_as_the_signed_in_user() {
        let body = gguf(300_000);
        let server = gated_repo(body.clone(), None);
        let account = account_for(&server, Some("good"));
        let dir = tempfile::tempdir().unwrap();
        let entry = catalog_entry(&server, false);

        let (result, seen) = run(dir.path(), &entry, &account, &AtomicBool::new(false)).await;
        assert_eq!(result, Ok(()));
        assert_eq!(std::fs::read(dir.path().join(&entry.filename)).unwrap(), body);
        assert!(!partial_path(dir.path(), &entry.filename).exists());
        // The total is the announced length, not the catalogue's round number.
        assert_eq!(seen.first(), Some(&(0, 300_000)));
        assert_eq!(seen.last(), Some(&(300_000, 300_000)));

        let requests = server.requests();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].header("authorization"), Some("Bearer good"));
        assert_eq!(requests[0].header("range"), None);
    }

    /// A partial file from an earlier attempt is continued, and the request
    /// that continues it is authorised like the first one was.
    #[tokio::test]
    async fn a_partial_download_is_resumed_with_the_token_on_the_range_request() {
        let body = gguf(400_000);
        let server = gated_repo(body.clone(), None);
        let account = account_for(&server, Some("good"));
        let dir = tempfile::tempdir().unwrap();
        let entry = catalog_entry(&server, false);
        std::fs::write(partial_path(dir.path(), &entry.filename), &body[..150_000]).unwrap();

        let (result, seen) = run(dir.path(), &entry, &account, &AtomicBool::new(false)).await;
        assert_eq!(result, Ok(()));
        assert_eq!(std::fs::read(dir.path().join(&entry.filename)).unwrap(), body);
        assert!(!partial_path(dir.path(), &entry.filename).exists());
        assert_eq!(seen.first(), Some(&(150_000, 400_000)), "progress starts at what was already there");

        let requests = server.requests();
        assert_eq!(requests.len(), 1, "only the missing part is fetched");
        assert_eq!(requests[0].header("range"), Some("bytes=150000-"));
        assert_eq!(requests[0].header("authorization"), Some("Bearer good"));
    }

    #[tokio::test]
    async fn a_body_that_is_not_gguf_is_rejected_and_removed() {
        let page = b"<html><body>Sign in to the hotel Wi-Fi</body></html>".to_vec();
        let server = gated_repo(page, None);
        let account = account_for(&server, Some("good"));
        let dir = tempfile::tempdir().unwrap();
        let entry = catalog_entry(&server, false);

        let (result, _) = run(dir.path(), &entry, &account, &AtomicBool::new(false)).await;
        assert_eq!(
            result.unwrap_err(),
            "Downloaded file failed verification (not a GGUF model file). It was removed; try again."
        );
        assert!(!dir.path().join(&entry.filename).exists());
        assert!(!partial_path(dir.path(), &entry.filename).exists());
    }

    #[tokio::test]
    async fn a_gated_model_without_an_account_asks_for_sign_in_and_keeps_the_partial_file() {
        let body = gguf(100_000);
        let server = gated_repo(body.clone(), None);
        let anonymous = account_for(&server, None);
        let dir = tempfile::tempdir().unwrap();
        let entry = catalog_entry(&server, false);
        let partial = partial_path(dir.path(), &entry.filename);
        std::fs::write(&partial, &body[..40_000]).unwrap();

        let (result, _) = run(dir.path(), &entry, &anonymous, &AtomicBool::new(false)).await;
        assert_eq!(result.unwrap_err(), "hf:sign-in-required");
        assert_eq!(std::fs::metadata(&partial).unwrap().len(), 40_000, "signing in continues from here");

        // Signed in, the same download carries on.
        let account = account_for(&server, Some("good"));
        let (result, _) = run(dir.path(), &entry, &account, &AtomicBool::new(false)).await;
        assert_eq!(result, Ok(()));
        assert_eq!(std::fs::read(dir.path().join(&entry.filename)).unwrap(), body);
        assert_eq!(server.requests().last().unwrap().header("range"), Some("bytes=40000-"));
    }

    #[tokio::test]
    async fn a_failure_keeps_the_partial_file_and_a_cancel_removes_it() {
        let body = gguf(100_000);
        let server = serve(|_| MockResponse::status(503));
        let account = account_for(&server, Some("good"));
        let dir = tempfile::tempdir().unwrap();
        let entry = catalog_entry(&server, false);
        let partial = partial_path(dir.path(), &entry.filename);
        std::fs::write(&partial, &body[..40_000]).unwrap();
        // The record of which version those bytes are.
        let record = validator_path(&partial);
        std::fs::write(&record, "etag \"v1\"").unwrap();

        let (result, _) = run(dir.path(), &entry, &account, &AtomicBool::new(false)).await;
        assert_eq!(result.unwrap_err(), "Download failed with status: 503");
        assert_eq!(std::fs::metadata(&partial).unwrap().len(), 40_000);
        assert!(record.exists(), "a kept partial file keeps the record of its version");

        // A server that accepts the connection and never answers, so the
        // download is still waiting when the cancel arrives.
        let silent = serve(|_| {
            std::thread::sleep(Duration::from_secs(10));
            MockResponse::status(503)
        });
        let account = account_for(&silent, Some("good"));
        let entry = catalog_entry(&silent, false);
        let cancel = Arc::new(AtomicBool::new(false));
        let flag = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(150)).await;
            flag.store(true, Ordering::Relaxed);
        });
        let started = std::time::Instant::now();
        let (result, _) = run(dir.path(), &entry, &account, &cancel).await;
        assert_eq!(result.unwrap_err(), "Download cancelled");
        assert!(started.elapsed() < Duration::from_secs(4), "cancel waited for the server");
        assert!(!partial.exists(), "a cancelled download leaves nothing behind");
        assert!(!record.exists(), "nor the record of the version it held");
    }

    /// The repository's file was replaced between two attempts (a re-upload
    /// of the same quantisation is routine). Nothing pins a GGUF by hash, so
    /// before versions were recorded the new file's tail went after the old
    /// file's head, and the result still began with "GGUF".
    #[tokio::test]
    async fn a_model_replaced_on_the_hub_is_fetched_again_not_spliced_onto_the_old_one() {
        let old = gguf(400_000);
        let new: Vec<u8> = {
            let mut body: Vec<u8> = old.iter().map(|b| b ^ 0x5a).collect();
            body[..4].copy_from_slice(&GGUF_MAGIC);
            body
        };
        let serving = new.clone();
        let server = serve(move |request| {
            if request.header("authorization") != Some("Bearer good") {
                return MockResponse::status(401);
            }
            // As a CDN does: a conditional range for another version of the
            // file is answered with the whole of this one.
            let stale = request.header("if-range").is_some_and(|tag| tag != "\"new\"");
            let response = if stale { MockResponse::bytes(200, serving.clone()) } else { ranged(request, &serving) };
            response.header("ETag", "\"new\"")
        });
        let account = account_for(&server, Some("good"));
        let dir = tempfile::tempdir().unwrap();
        let entry = catalog_entry(&server, false);
        let partial = partial_path(dir.path(), &entry.filename);
        std::fs::write(&partial, &old[..150_000]).unwrap();
        std::fs::write(validator_path(&partial), "etag \"old\"").unwrap();

        let (result, seen) = run(dir.path(), &entry, &account, &AtomicBool::new(false)).await;
        assert_eq!(result, Ok(()));
        assert_eq!(std::fs::read(dir.path().join(&entry.filename)).unwrap(), new);
        assert_eq!(seen.first(), Some(&(0, 400_000)), "the download starts again from nothing");
        assert!(!partial.exists() && !validator_path(&partial).exists());

        // The condition travels with the token, on the one request made.
        let requests = server.requests();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].header("range"), Some("bytes=150000-"));
        assert_eq!(requests[0].header("if-range"), Some("\"old\""));
        assert_eq!(requests[0].header("authorization"), Some("Bearer good"));
    }

    /// The same file, continued: the record is what makes the request
    /// conditional, and an unchanged file is not downloaded twice.
    #[tokio::test]
    async fn an_unchanged_model_is_continued_under_the_condition_that_it_is_unchanged() {
        let body = gguf(400_000);
        let serving = body.clone();
        let server = serve(move |request| ranged(request, &serving).header("ETag", "\"v1\""));
        let account = account_for(&server, Some("good"));
        let dir = tempfile::tempdir().unwrap();
        let entry = catalog_entry(&server, false);
        let partial = partial_path(dir.path(), &entry.filename);
        std::fs::write(&partial, &body[..150_000]).unwrap();
        std::fs::write(validator_path(&partial), "etag \"v1\"").unwrap();

        let (result, seen) = run(dir.path(), &entry, &account, &AtomicBool::new(false)).await;
        assert_eq!(result, Ok(()));
        assert_eq!(std::fs::read(dir.path().join(&entry.filename)).unwrap(), body);
        assert_eq!(seen.first(), Some(&(150_000, 400_000)));
        let requests = server.requests();
        assert_eq!(requests.len(), 1, "only the missing part is fetched");
        assert_eq!(requests[0].header("if-range"), Some("\"v1\""));
    }

    #[tokio::test]
    async fn the_projector_of_a_vision_model_is_downloaded_too() {
        let (model, mmproj) = (gguf(50_000), gguf(20_000));
        let server = gated_repo(model.clone(), Some(mmproj.clone()));
        let account = account_for(&server, Some("good"));
        let dir = tempfile::tempdir().unwrap();
        let entry = catalog_entry(&server, true);

        let (result, seen) = run(dir.path(), &entry, &account, &AtomicBool::new(false)).await;
        assert_eq!(result, Ok(()));
        assert_eq!(std::fs::read(dir.path().join("test-model-Q4_K_M.gguf")).unwrap(), model);
        assert_eq!(std::fs::read(dir.path().join("mmproj-test.gguf")).unwrap(), mmproj);
        assert!(seen.iter().all(|(_, total)| *total == 50_000), "progress is the model's alone");
        let requests = server.requests();
        assert_eq!(requests.len(), 2);
        assert!(requests.iter().all(|r| r.header("authorization") == Some("Bearer good")));

        // Already there: not fetched again.
        let (result, _) = run(dir.path(), &entry, &account, &AtomicBool::new(false)).await;
        assert_eq!(result, Ok(()));
        let requests = server.requests();
        assert_eq!(requests.len(), 3);
        assert!(!requests[2].path.ends_with("/mmproj.gguf"));
    }

    #[tokio::test]
    async fn a_projector_that_fails_does_not_fail_the_model() {
        let model = gguf(50_000);
        let server = gated_repo(model.clone(), None);
        let account = account_for(&server, Some("good"));
        let dir = tempfile::tempdir().unwrap();
        let entry = catalog_entry(&server, true);

        let (result, _) = run(dir.path(), &entry, &account, &AtomicBool::new(false)).await;
        assert_eq!(result, Ok(()), "the model is usable without vision");
        assert_eq!(std::fs::read(dir.path().join("test-model-Q4_K_M.gguf")).unwrap(), model);
        assert!(!dir.path().join("mmproj-test.gguf").exists());
    }

    #[tokio::test]
    async fn a_file_from_another_host_gets_no_token() {
        let body = gguf(30_000);
        let elsewhere = serve({
            let body = body.clone();
            move |request| ranged(request, &body)
        });
        // The account's Hugging Face is a different server.
        let hugging_face = serve(|_| MockResponse::status(500));
        let account = account_for(&hugging_face, Some("good"));
        let dir = tempfile::tempdir().unwrap();
        let entry = catalog_entry(&elsewhere, false);

        let (result, _) = run(dir.path(), &entry, &account, &AtomicBool::new(false)).await;
        assert_eq!(result, Ok(()));
        assert_eq!(std::fs::read(dir.path().join(&entry.filename)).unwrap(), body);
        assert_eq!(elsewhere.requests()[0].header("authorization"), None);
        assert!(hugging_face.requests().is_empty());
    }

    #[test]
    fn only_partial_files_nothing_can_continue_are_removed() {
        let dir = tempfile::tempdir().unwrap();
        for name in [
            "offered-Q4_K_M.gguf.downloading",
            "mmproj-offered.gguf.downloading",
            "removed-custom-model.gguf.downloading",
            "offered-Q4_K_M.gguf",
            "custom-models.json",
        ] {
            std::fs::write(dir.path().join(name), b"x").unwrap();
        }
        let offered = vec!["offered-Q4_K_M.gguf".to_string(), "mmproj-offered.gguf".to_string()];
        let removed = remove_unresumable_partial_files(dir.path(), &offered);
        assert_eq!(removed, vec!["removed-custom-model.gguf.downloading"]);
        for kept in [
            "offered-Q4_K_M.gguf.downloading",
            "mmproj-offered.gguf.downloading",
            "offered-Q4_K_M.gguf",
            "custom-models.json",
        ] {
            assert!(dir.path().join(kept).exists(), "{kept}");
        }
    }

    #[test]
    fn gguf_files_are_recognised_by_extension() {
        assert!(is_gguf("model-Q4_K_M.gguf"));
        assert!(is_gguf("MODEL.GGUF"));
        assert!(!is_gguf("model.bin"));
        assert!(!is_gguf("model.gguf.downloading"));
    }
}
