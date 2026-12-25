//! iOS library access + share-capture Tauri commands (PRD
//! `docs/prds/2026-06-28-ios-mobile-app.md`, tasks #5/#6/#8).
//!
//! The Notesage library lives at a fixed location (`iCloud Drive/Notesage`),
//! but iOS sandboxing forbids opening a hardcoded path inside the generic
//! iCloud Drive (`com~apple~CloudDocs`). Apple's only supported route is a
//! user-granted, security-scoped folder access via the document picker; the
//! grant is persisted as a security-scoped bookmark in an App Group container
//! so the share extension can use it too. See `src-tauri/ios/README.md`.
//!
//! These commands are registered on every platform so the frontend surface is
//! uniform and the desktop build keeps compiling. The real work is iOS-only:
//! on non-iOS targets every command returns an error; on iOS it delegates to
//! [`ios_impl`], which the native wiring step (`tauri ios init` on a Mac, plus
//! the Swift sources under `src-tauri/ios/`) fills in. All read paths are
//! resolved **relative to the granted library root**; absolute paths and `..`
//! traversal are rejected.

use crate::commands::file::FileEntry;
use serde::{Deserialize, Serialize};

/// Defined HERE, above every use, because `macro_rules!` is only in scope
/// AFTER its definition point in the file. It used to sit two thirds of the
/// way down, next to the notification commands that first needed it, so a
/// command added higher up failed to compile with "cannot find macro
/// `ios_only` in this scope" — a puzzling error for code that is textually
/// identical to its working neighbours.
macro_rules! ios_only {
    ($name:literal, $app:ident, $body:expr) => {{
        #[cfg(target_os = "ios")]
        {
            $body
        }
        #[cfg(not(target_os = "ios"))]
        {
            let _ = &$app;
            Err(concat!($name, " is only available on iOS").into())
        }
    }};
}

/// Where the speech player is (#833).
///
/// Declared here rather than re-exported: `tauri-plugin-notesage-ios` is an
/// iOS-ONLY dependency, so a `pub use` of its types breaks the desktop build.
/// `ios_impl` maps the plugin's struct onto this one, exactly as `grant()`
/// already does for `LibraryGrant`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeechState {
    /// Paragraph index currently being spoken.
    pub index: u32,
    /// Total paragraphs as the native side split the article.
    pub total: u32,
    pub playing: bool,
}

/// What starting playback decided — the language the article is read in.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeechStarted {
    pub language: Option<String>,
}

/// One installed voice, as the picker shows it (#833).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeechVoice {
    pub id: String,
    pub name: String,
    pub language: String,
    pub quality: String,
}


/// How the phone resolves its library root (PRD
/// `docs/prds/2026-09-05-icloud-container-library.md`, Decision 4).
///
/// `container` — the app's own iCloud container (`iCloud.com.notesage.app`,
/// its `Documents/` folder); no grant, no picker. `picked` — a folder the
/// user chose, held as a security-scoped bookmark; the fallback when iCloud
/// is unavailable, and a choice otherwise. Wire strings match the Swift
/// `LibraryKind` raw values and the frontend's `IosLibraryKind`.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum LibraryKind {
    Container,
    Picked,
}

/// State of the library grant.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryGrant {
    /// User-facing name — `Notesage` in container mode, the chosen folder's
    /// name in picked mode. Empty when not granted.
    pub display_name: String,
    /// Whether a usable root is currently resolved.
    pub granted: bool,
    /// How the root was resolved. Absent when not granted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<LibraryKind>,
    /// Whether the app's iCloud container could be resolved at all — drives
    /// the onboarding fallback copy (picker vs. "reconnect your folder").
    #[serde(default)]
    pub icloud_available: bool,
}

/// iCloud download state for a file that may be a not-yet-downloaded placeholder.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum DownloadState {
    Ready,
    Downloading,
    Failed,
}

/// On-disk size of a library file, in bytes — a cheap metadata probe that
/// lets a caller decide whether a file is safe to read/render BEFORE paying
/// for the read. See `ios_stat_file` (issue #616).
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileStat {
    pub size_bytes: u64,
}

// ---------------------------------------------------------------------------
// Path safety (shared by all platforms — guards the iOS impl against traversal)
// ---------------------------------------------------------------------------

/// Reject absolute paths and any `..` component so a relative library path can
/// never escape the granted root. Returns the normalized relative path.
pub fn sanitize_rel_path(rel_path: &str) -> Result<String, String> {
    let trimmed = rel_path.trim_start_matches('/');
    if rel_path.starts_with('/') {
        return Err("Path must be relative to the library root".into());
    }
    let mut parts: Vec<&str> = Vec::new();
    for part in trimmed.split('/') {
        match part {
            "" | "." => continue,
            ".." => return Err("Path traversal is not allowed".into()),
            other => parts.push(other),
        }
    }
    Ok(parts.join("/"))
}

/// Validate a SINGLE filename segment (for rename): non-empty, no `/`, no
/// path dots, no leading dot (hidden files are invisible to the mobile
/// browser — a rename into one would look like deletion).
pub fn sanitize_file_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("File name is empty".into());
    }
    if trimmed.contains('/') || trimmed == "." || trimmed == ".." {
        return Err("File name must be a single path segment".into());
    }
    if trimmed.starts_with('.') {
        return Err("File name cannot start with a dot".into());
    }
    Ok(trimmed.to_string())
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/// Present the iOS folder picker (pre-pointed at `iCloud Drive/Notesage`) and
/// persist a security-scoped bookmark for the chosen folder.
#[tauri::command]
pub async fn ios_pick_library_folder(app: tauri::AppHandle) -> Result<LibraryGrant, String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::pick_library_folder(&app).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = &app;
        Err("ios_pick_library_folder is only available on iOS".into())
    }
}

/// Return the current grant (reconciling the library mode and resolving the
/// root), or `granted: false` when nothing resolves.
#[tauri::command]
pub async fn ios_get_library_grant(app: tauri::AppHandle) -> Result<LibraryGrant, String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::get_library_grant(&app).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = &app;
        Ok(LibraryGrant {
            display_name: String::new(),
            granted: false,
            kind: None,
            icloud_available: false,
        })
    }
}

/// Settle the library mode (`container` | `picked`) against iCloud and the
/// bookmark, then resolve the grant — `mobile-store.refreshGrant`'s call at
/// mount. The native side does the container resolution OFF the main thread
/// (the first call per process can block for seconds), which is why this is
/// its own command rather than a side effect of `ios_get_library_grant`.
#[tauri::command]
pub async fn ios_setup_library(app: tauri::AppHandle) -> Result<LibraryGrant, String> {
    ios_only!("ios_setup_library", app, ios_impl::setup_library(&app).await)
}

/// The library settings action: switch to the iCloud container ("Switch to
/// Notesage in iCloud") or back to the kept chosen folder. Switching to
/// `container` keeps the bookmark so "switch back" stays possible; a fresh
/// folder goes through `ios_pick_library_folder`, which sets `picked` itself.
#[tauri::command]
pub async fn ios_set_library_mode(app: tauri::AppHandle, mode: LibraryKind) -> Result<LibraryGrant, String> {
    ios_only!("ios_set_library_mode", app, ios_impl::set_library_mode(&app, mode).await)
}

/// Forget the persisted bookmark (used when the user re-grants or signs out).
#[tauri::command]
pub async fn ios_clear_library_grant(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::clear_library_grant(&app).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = &app;
        Ok(())
    }
}

/// List a directory relative to the granted library root. Carries the native
/// layer's Files-app row metadata (`modified`) through to the frontend (#588).
#[tauri::command]
pub async fn ios_list_directory(app: tauri::AppHandle, rel_path: String) -> Result<Vec<FileEntry>, String> {
    let rel = sanitize_rel_path(&rel_path)?;
    #[cfg(target_os = "ios")]
    {
        ios_impl::list_directory(&app, &rel).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = &app;
        let _ = rel;
        Err("ios_list_directory is only available on iOS".into())
    }
}

/// Read a UTF-8 file relative to the granted library root.
#[tauri::command]
pub async fn ios_read_file(app: tauri::AppHandle, rel_path: String) -> Result<String, String> {
    let rel = sanitize_rel_path(&rel_path)?;
    #[cfg(target_os = "ios")]
    {
        ios_impl::read_file(&app, &rel).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = &app;
        let _ = rel;
        Err("ios_read_file is only available on iOS".into())
    }
}

/// A list row's fields for a saved article (#836), read and parsed NATIVELY.
///
/// The whole file used to cross the bridge for this (`ios_read_file` then
/// `article_card_meta` in JS): captures are 200–800 KB of inlined images and
/// the header is in the first ~2 KB, so a 39-row Inbox marshalled ~15 MB of
/// UTF-8 to pull four short strings out. Now only those strings cross.
/// iOS-only in full (registered only in the iOS handler list): the capture
/// crate is an iOS dependency, so its `CardMeta` cannot appear in a desktop
/// signature — same rule as `article_card_meta` in `preview.rs`.
#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn ios_article_card_meta(
    app: tauri::AppHandle, rel_path: String,
) -> Result<Option<notesage_capture::CardMeta>, String> {
    let rel = sanitize_rel_path(&rel_path)?;
    let html = ios_impl::read_file(&app, &rel).await?;
    Ok(notesage_capture::article_card_meta(&html))
}

/// Read a binary file (PDF/EPUB/DOCX/image) relative to the granted library
/// root. Returns a RAW IPC response (`tauri::ipc::Response`), not JSON: a
/// `Vec<u8>` serializes as a JSON number array, and even base64-in-JSON makes
/// the WebView's main thread parse a payload-sized JSON string — for a large
/// PDF that froze the loading spinner for seconds. The Swift→Rust hop stays
/// base64 (the mobile plugin bridge is JSON-only), but that decode happens on
/// a Rust worker thread; the WebView receives bytes with zero JSON work.
#[tauri::command]
pub async fn ios_read_binary(
    app: tauri::AppHandle,
    rel_path: String,
) -> Result<tauri::ipc::Response, String> {
    let rel = sanitize_rel_path(&rel_path)?;
    #[cfg(target_os = "ios")]
    {
        use base64::Engine as _;
        let b64 = ios_impl::read_binary(&app, &rel).await?;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|e| format!("invalid base64 from native layer: {e}"))?;
        Ok(tauri::ipc::Response::new(bytes))
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = &app;
        let _ = rel;
        Err("ios_read_binary is only available on iOS".into())
    }
}

/// Overwrite (or create) a UTF-8 file relative to the granted library root —
/// the mobile editor's save path (#586). Atomic coordinated write natively.
#[tauri::command]
pub async fn ios_write_file(
    app: tauri::AppHandle,
    rel_path: String,
    content: String,
) -> Result<(), String> {
    let rel = sanitize_rel_path(&rel_path)?;
    if rel.is_empty() {
        return Err("Cannot write the library root".into());
    }
    #[cfg(target_os = "ios")]
    {
        ios_impl::write_file(&app, &rel, &content).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, rel, content);
        Err("ios_write_file is only available on iOS".into())
    }
}

/// Create a new UTF-8 file relative to the granted library root (#586). The
/// name is deduped natively (`note.md` → `note-1.md`) rather than
/// overwritten; returns the relative path actually created.
#[tauri::command]
pub async fn ios_create_file(
    app: tauri::AppHandle,
    rel_path: String,
    content: String,
) -> Result<String, String> {
    let rel = sanitize_rel_path(&rel_path)?;
    if rel.is_empty() {
        return Err("File name is empty".into());
    }
    #[cfg(target_os = "ios")]
    {
        ios_impl::create_file(&app, &rel, &content).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, rel, content);
        Err("ios_create_file is only available on iOS".into())
    }
}

/// Create a new folder relative to the granted library root (#586). The name
/// is deduped natively; returns the relative path actually created.
#[tauri::command]
pub async fn ios_create_directory(
    app: tauri::AppHandle,
    rel_path: String,
) -> Result<String, String> {
    let rel = sanitize_rel_path(&rel_path)?;
    if rel.is_empty() {
        return Err("Folder name is empty".into());
    }
    #[cfg(target_os = "ios")]
    {
        ios_impl::create_directory(&app, &rel).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, rel);
        Err("ios_create_directory is only available on iOS".into())
    }
}

/// The image a saved article should be recognised by, as raw bytes.
///
/// The gallery used to show captured articles as a page rendered into a
/// square: accurate, and useless. Nobody remembers a layout — what sticks is
/// the photo from the share sheet ("I am really not recognizing the docs in
/// the inbox compared to the share preview", Peter, build 6). Since the sweep
/// embeds that photo into the document, the recognisable thumbnail is already
/// in the file.
///
/// Errors when the article has no inline image, which is the caller's cue to
/// fall back to the system generator. RAW bytes, not JSON — same reasoning as
/// `ios_read_binary`: no payload-sized JSON parse on the WebView's main
/// thread.
#[tauri::command]
pub async fn ios_article_thumbnail(
    app: tauri::AppHandle,
    rel_path: String,
) -> Result<tauri::ipc::Response, String> {
    let rel = sanitize_rel_path(&rel_path)?;
    if rel.is_empty() {
        return Err("Cannot read the library root as an article".into());
    }
    #[cfg(target_os = "ios")]
    {
        let html = ios_impl::read_file(&app, &rel).await?;
        match notesage_capture::article_lead_image(&html) {
            Some(bytes) => Ok(tauri::ipc::Response::new(bytes)),
            None => Err("no inline image in this article".into()),
        }
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, rel);
        Err("ios_article_thumbnail is only available on iOS".into())
    }
}

/// What a retroactive sweep would do, without doing any of it (task #3.1).
///
/// Answers BEFORE acting, deliberately. A retroactive sweep rewrites documents
/// the user already owns, can multiply the size of their library, and makes
/// their device contact every site they ever saved from — long after they
/// saved it. Any one of those is a reason to show the cost first; together
/// they make an unprompted sweep indefensible.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpgradableArticles {
    /// Documents that still reference at least one remote image.
    pub documents: usize,
    /// Total remote images across them — the real driver of both time and size.
    pub images: usize,
    /// Their rel paths, so the caller can sweep exactly these rather than
    /// re-walking the library.
    pub paths: Vec<String>,
}

#[tauri::command]
pub async fn ios_find_upgradable_articles(
    app: tauri::AppHandle,
) -> Result<UpgradableArticles, String> {
    #[cfg(target_os = "ios")]
    {
        let mut out = UpgradableArticles { documents: 0, images: 0, paths: Vec::new() };
        // Iterative rather than recursive: a symlink loop or a pathologically
        // deep tree should degrade into slowness, not a blown stack.
        let mut queue = vec![String::new()];
        // A library is user data and can be any shape. Bound the walk so a
        // surprising one cannot hang the scan indefinitely.
        const MAX_DIRS: usize = 2000;
        let mut visited = 0usize;

        while let Some(dir) = queue.pop() {
            visited += 1;
            if visited > MAX_DIRS {
                break;
            }
            let Ok(entries) = ios_impl::list_directory(&app, &dir).await else {
                continue; // Unreadable subtree: skip it, do not fail the scan.
            };
            for entry in entries {
                if entry.hidden || entry.name.starts_with('.') {
                    continue;
                }
                if entry.is_directory {
                    queue.push(entry.path);
                    continue;
                }
                // Markdown counts too (#755) — the estimate has to describe the
                // sweep that will actually run, and that sweep now covers both.
                // Reporting only HTML would understate the work and the size
                // delta, which is the one thing this command exists to get
                // right before the user agrees to it.
                let lower = entry.name.to_ascii_lowercase();
                let is_markdown = lower.ends_with(".md");
                if !(lower.ends_with(".html") || lower.ends_with(".htm") || is_markdown) {
                    continue;
                }
                let Ok(source) = ios_impl::read_file(&app, &entry.path).await else {
                    continue;
                };
                let count = if is_markdown {
                    notesage_capture::markdown_image_urls(&source).len()
                } else {
                    notesage_capture::article_image_urls(&source).len()
                };
                if count > 0 {
                    out.documents += 1;
                    out.images += count;
                    out.paths.push(entry.path);
                }
            }
        }
        Ok(out)
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = &app;
        Err("ios_find_upgradable_articles is only available on iOS".into())
    }
}

/// Rewrite a captured article so its images are embedded rather than linked
/// (task #1.4 of `docs/prds/2026-08-21-self-contained-articles.md`).
///
/// A captured article keeps remote `https://` image URLs, which makes the file
/// a recipe for fetching the article rather than the article itself — it works
/// only while the network is up and the CDN still serves those paths.
///
/// Returns the number of images embedded. `Ok(0)` is the common, cheap case:
/// a document with nothing remote left is a no-op, so a sweep can call this
/// over a whole folder without special-casing already-done files.
///
/// **The image bytes never reach the WebView.** They are fetched natively,
/// spliced into the HTML here, and written straight back to disk. Passing
/// multi-MB base64 through IPC into JavaScript would jank the UI regardless of
/// how the work was scheduled — the same reasoning that put thumbnails on
/// `QLThumbnailGenerator` instead of reads over IPC.
#[tauri::command]
pub async fn ios_inline_article_images(
    app: tauri::AppHandle,
    rel_path: String,
    max_pixel: Option<u32>,
    jpeg_quality: Option<f64>,
) -> Result<usize, String> {
    let rel = sanitize_rel_path(&rel_path)?;
    if rel.is_empty() {
        return Err("Cannot inline images into the library root".into());
    }
    #[cfg(target_os = "ios")]
    {
        // 1600px is already 2x retina on a 390pt-wide phone, so the default
        // loses nothing visible while keeping a saved article's size — and the
        // iCloud bytes it syncs — proportionate.
        let max_pixel = max_pixel.unwrap_or(1600);
        let jpeg_quality = jpeg_quality.unwrap_or(0.8);

        // Markdown captures need inlining too, and in a DIFFERENT shape.
        //
        // Until now this handled `.html` only, so every markdown capture — X
        // posts, video notes, `Article (Markdown)` — kept remote image URLs.
        // They were not offline-safe, and the gallery could find no inline
        // image to use, so those cards fell back to a thumbnail of their own
        // rendered text (#755).
        //
        // The markdown rewrite is reference-style: the body keeps
        // `![alt][ns-img-1]` and the base64 collects at the end of the file,
        // because a 300 KB blob dropped mid-paragraph destroys the thing
        // markdown is for.
        let is_markdown = rel.to_ascii_lowercase().ends_with(".md");

        let source = ios_impl::read_file(&app, &rel).await?;
        let urls = if is_markdown {
            notesage_capture::markdown_image_urls(&source)
        } else {
            notesage_capture::article_image_urls(&source)
        };
        if urls.is_empty() {
            return Ok(0);
        }

        let map = ios_impl::inline_images(&app, &urls, max_pixel, jpeg_quality).await?;
        if map.is_empty() {
            // Every fetch failed (offline, all oversized). Leave the file
            // untouched rather than rewriting it to itself — an unchanged
            // mtime keeps iCloud from syncing a no-op edit.
            return Ok(0);
        }

        let rewritten = if is_markdown {
            notesage_capture::inline_markdown_images(&source, &map)
        } else {
            notesage_capture::inline_article_images(&source, &map)
        };
        ios_impl::write_file(&app, &rel, &rewritten).await?;
        Ok(map.len())
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, rel, max_pixel, jpeg_quality);
        Err("ios_inline_article_images is only available on iOS".into())
    }
}

/// System-generated thumbnail (QLThumbnailGenerator) for gallery cards —
/// PDFs, images, videos and office docs rendered by the OS, off the
/// webview thread. Returns RAW PNG bytes (same rationale as
/// `ios_read_binary`: no JSON work on the WebView main thread).
#[tauri::command]
pub async fn ios_thumbnail(
    app: tauri::AppHandle,
    rel_path: String,
    max_pixel: f64,
) -> Result<tauri::ipc::Response, String> {
    let rel = sanitize_rel_path(&rel_path)?;
    if rel.is_empty() {
        return Err("Cannot thumbnail the library root".into());
    }
    #[cfg(target_os = "ios")]
    {
        use base64::Engine as _;
        let b64 = ios_impl::thumbnail(&app, &rel, max_pixel).await?;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|e| format!("invalid base64 from native layer: {e}"))?;
        Ok(tauri::ipc::Response::new(bytes))
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, rel, max_pixel);
        Err("ios_thumbnail is only available on iOS".into())
    }
}

/// Present the system QuickLook preview for a library file — native
/// video/audio playback and document rendering for formats the web reader
/// does not handle. Reads a temp copy; writes nothing to the library.
#[tauri::command]
pub async fn ios_quick_look(app: tauri::AppHandle, rel_path: String) -> Result<(), String> {
    let rel = sanitize_rel_path(&rel_path)?;
    if rel.is_empty() {
        return Err("Cannot preview the library root".into());
    }
    #[cfg(target_os = "ios")]
    {
        ios_impl::quick_look(&app, &rel).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, rel);
        Err("ios_quick_look is only available on iOS".into())
    }
}

/// Delete a FILE relative to the granted library root (#618 swipe-delete).
/// Directories are refused natively; iCloud's "Recently Deleted" (30-day
/// recovery) is the safety net for the no-confirm swipe gesture.
#[tauri::command]
pub async fn ios_delete_file(app: tauri::AppHandle, rel_path: String) -> Result<(), String> {
    let rel = sanitize_rel_path(&rel_path)?;
    if rel.is_empty() {
        return Err("Cannot delete the library root".into());
    }
    #[cfg(target_os = "ios")]
    {
        ios_impl::delete_file(&app, &rel).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, rel);
        Err("ios_delete_file is only available on iOS".into())
    }
}

/// Rename a file WITHIN its directory (#586 — the title-becomes-filename
/// primitive, not a general move). `new_name` is a single validated path
/// segment; the native side dedupes on collision and returns the relative
/// path actually produced.
#[tauri::command]
pub async fn ios_rename_file(
    app: tauri::AppHandle,
    rel_path: String,
    new_name: String,
) -> Result<String, String> {
    let rel = sanitize_rel_path(&rel_path)?;
    if rel.is_empty() {
        return Err("Cannot rename the library root".into());
    }
    let name = sanitize_file_name(&new_name)?;
    #[cfg(target_os = "ios")]
    {
        ios_impl::rename_file(&app, &rel, &name).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, rel, name);
        Err("ios_rename_file is only available on iOS".into())
    }
}

/// Move a FILE into another folder under the granted library root (#754).
///
/// This WIDENS the mobile write surface, which was deliberately scoped in #586
/// to library-root-confined note editing with no delete and no move. Three
/// things keep the widening narrow:
///
/// - **Both** paths go through `sanitize_rel_path`, so neither the source nor
///   the destination can be absolute or escape the root with `..`.
/// - **Files only**, enforced natively, matching `ios_delete_file`. Moving a
///   directory would relocate an arbitrary subtree in one call — a far larger
///   blast radius than anything else here, and not what filing a capture out
///   of `Inbox/` needs.
/// - The destination must **already exist**. Creating it here would hide a
///   second operation behind one name; the picker calls `ios_create_directory`
///   explicitly when the user asks for a new folder.
///
/// `dest_dir` is `""` for the library root. Deduped natively on collision.
/// Returns the relative path actually produced.
#[tauri::command]
pub async fn ios_move_file(
    app: tauri::AppHandle,
    rel_path: String,
    dest_dir: String,
) -> Result<String, String> {
    let rel = sanitize_rel_path(&rel_path)?;
    if rel.is_empty() {
        return Err("Cannot move the library root".into());
    }
    let dest = sanitize_rel_path(&dest_dir)?;
    // Moving a file into its own subtree is impossible for a file, but a
    // destination that IS the source is a caller bug worth naming rather than
    // silently deduping to `name-1`.
    if dest == rel {
        return Err("Cannot move a file into itself".into());
    }
    #[cfg(target_os = "ios")]
    {
        ios_impl::move_file(&app, &rel, &dest).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, rel, dest);
        Err("ios_move_file is only available on iOS".into())
    }
}

/// Create a directory at an exact relative path if it does not exist yet —
/// unlike `ios_create_directory`, which dedupes and would turn a second call
/// into `.notesage-1`. Used before writing the shared pins file (#680).
#[tauri::command]
pub async fn ios_ensure_directory(app: tauri::AppHandle, rel_path: String) -> Result<(), String> {
    let rel = sanitize_rel_path(&rel_path)?;
    if rel.is_empty() {
        return Err("Refusing to operate on the library root".into());
    }
    #[cfg(target_os = "ios")]
    {
        ios_impl::ensure_directory(&app, &rel).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, &rel);
        Err("ios_ensure_directory is only available on iOS".into())
    }
}

/// Present the long-press preview + action menu (#680) and return the chosen
/// item id (`None` = dismissed). Pure UI — the caller performs the action.
#[tauri::command]
pub async fn ios_entry_menu(
    app: tauri::AppHandle,
    spec: serde_json::Value,
) -> Result<Option<String>, String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::entry_menu(&app, spec).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, spec);
        Err("ios_entry_menu is only available on iOS".into())
    }
}

/// One row of the native action sheet. Declared HERE rather than reused from
/// the plugin crate because that crate is an iOS-only dependency, while this
/// command's signature has to compile on every target.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct ContextMenuItemInput {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub destructive: bool,
}

/// Present a native action sheet for a long-pressed library item (#680) and
/// return the chosen item id (`None` = cancelled). Pure UI; the caller
/// performs whatever the choice means through the existing commands.
#[tauri::command]
pub async fn ios_context_menu(
    app: tauri::AppHandle,
    title: Option<String>,
    items: Vec<ContextMenuItemInput>,
    x: Option<f64>,
    y: Option<f64>,
    cancel_label: Option<String>,
) -> Result<Option<String>, String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::context_menu(&app, title, items, x, y, cancel_label).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, title, items, x, y, cancel_label);
        Err("ios_context_menu is only available on iOS".into())
    }
}

/// Signal that the webview has painted its first frame, so the native
/// launch cover can fade out (#675). Pure UI; no filesystem, no arguments.
#[tauri::command]
pub async fn ios_content_ready(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::content_ready(&app).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = &app;
        Err("ios_content_ready is only available on iOS".into())
    }
}

/// Present a native single-line text prompt (UIAlertController with a text
/// field) — the create flow's name entry (#586). `Ok(None)` = cancelled.
/// Pure UI: takes no path and touches no filesystem.
#[tauri::command]
pub async fn ios_text_prompt(
    app: tauri::AppHandle,
    title: String,
    placeholder: String,
    confirm_label: String,
    cancel_label: Option<String>,
    value: Option<String>,
    select_stem: Option<bool>,
) -> Result<Option<String>, String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::text_prompt(
            &app,
            &title,
            &placeholder,
            &confirm_label,
            cancel_label.as_deref(),
            value.as_deref(),
            select_stem.unwrap_or(false),
        )
        .await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, title, placeholder, confirm_label, cancel_label, value, select_stem);
        Err("ios_text_prompt is only available on iOS".into())
    }
}

/// Declare the native chrome overlay (Liquid Glass buttons over the
/// webview). Config is a `{ topLeft?: {id, icon}, topRight?: {id, icon} }`
/// JSON value; icons are SF Symbol names. Taps arrive in the page as
/// `notesage:chrome` CustomEvents.
#[tauri::command]
pub async fn ios_set_chrome(app: tauri::AppHandle, spec: serde_json::Value) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::set_chrome(&app, spec).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, spec);
        Err("ios_set_chrome is only available on iOS".into())
    }
}

/// Turn the native browsing surface on, and give it its section-header
/// strings (#1000). `args` is `{ enabled: bool, strings?: { key: value } }`.
#[tauri::command]
pub async fn ios_set_library_browsing(
    app: tauri::AppHandle,
    args: serde_json::Value,
) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::set_library_browsing(&app, args).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, args);
        Err("ios_set_library_browsing is only available on iOS".into())
    }
}

/// Tell the native rows what read-aloud is doing (#833, native rows).
/// `args` is `{ relPath: string|null, playing: bool, fraction: f64,
/// recording: bool }`. State flows one way: the web controller still owns
/// playback, the native row only draws it and reports taps.
#[tauri::command]
pub async fn ios_set_library_speech(
    app: tauri::AppHandle,
    args: serde_json::Value,
) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::set_library_speech(&app, args).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, args);
        Err("ios_set_library_speech is only available on iOS".into())
    }
}

/// How a folder is shown on the native browsing surface (#1000). `args` is
/// `{ relPath, layout, condensed, sort, group }`. Pushed because the "…" menu
/// that sets it is still declared by the web layer.
#[tauri::command]
pub async fn ios_set_library_view(
    app: tauri::AppHandle,
    args: serde_json::Value,
) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::set_library_view(&app, args).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, args);
        Err("ios_set_library_view is only available on iOS".into())
    }
}

/// Re-read every native folder screen, after the web layer changed the
/// library — a note or folder created, a row deleted or renamed, a sweep
/// finishing (#1000).
#[tauri::command]
pub async fn ios_reload_library_screens(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::reload_library_screens(&app).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = &app;
        Err("ios_reload_library_screens is only available on iOS".into())
    }
}

/// Filter-as-you-type for a native folder screen (#1000). `args` is
/// `{ relPath, query }`. The search island is native, but its text reaches
/// the web layer first, so the screen has to be told.
#[tauri::command]
pub async fn ios_set_library_filter(
    app: tauri::AppHandle,
    args: serde_json::Value,
) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::set_library_filter(&app, args).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, args);
        Err("ios_set_library_filter is only available on iOS".into())
    }
}

/// Native navigation shell (`native-shell` Labs flag) — the mobile shell as a
/// real `UINavigationController` rooted at Home. PRD:
/// `docs/prds/2026-09-06-ios-native-navigation.md`.
#[tauri::command]
pub async fn ios_nav_shell_present(
    app: tauri::AppHandle,
    root_title: Option<String>,
) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::nav_shell_present(&app, root_title.as_deref()).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, root_title);
        Err("ios_nav_shell_present is only available on iOS".into())
    }
}

/// Freeze the current screen before the web layer draws the next one.
#[tauri::command]
pub async fn ios_nav_shell_prepare(
    app: tauri::AppHandle,
) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::nav_shell_prepare(&app).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app);
        Err("ios_nav_shell_prepare is only available on iOS".into())
    }
}


#[tauri::command]
pub async fn ios_nav_shell_push(
    app: tauri::AppHandle,
    screen_id: String,
    title: Option<String>,
    animated: Option<bool>,
) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::nav_shell_push(&app, &screen_id, title.as_deref(), animated.unwrap_or(true)).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, screen_id, title, animated);
        Err("ios_nav_shell_push is only available on iOS".into())
    }
}


#[tauri::command]
pub async fn ios_nav_shell_pop(
    app: tauri::AppHandle,
    animated: Option<bool>,
) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::nav_shell_pop(&app, animated.unwrap_or(true)).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, animated);
        Err("ios_nav_shell_pop is only available on iOS".into())
    }
}


/// Collapse the stack to its root — recovery when the two sides disagree.
#[tauri::command]
pub async fn ios_nav_shell_pop_to_root(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::nav_shell_pop_to_root(&app).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = &app;
        Err("ios_nav_shell_pop_to_root is only available on iOS".into())
    }
}

#[tauri::command]
pub async fn ios_nav_shell_set_title(
    app: tauri::AppHandle,
    title: Option<String>,
) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::nav_shell_set_title(&app, title.as_deref()).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, title);
        Err("ios_nav_shell_set_title is only available on iOS".into())
    }
}

/// The web layer has drawn the screen it was told to draw.
#[tauri::command]
pub async fn ios_nav_shell_rendered(
    app: tauri::AppHandle,
    screen_id: String,
) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::nav_shell_rendered(&app, &screen_id).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, screen_id);
        Err("ios_nav_shell_rendered is only available on iOS".into())
    }
}

/// Mirror the chrome's top-right control onto the navigation bar.
#[tauri::command]
pub async fn ios_nav_shell_set_action(
    app: tauri::AppHandle,
    item: serde_json::Value,
) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::nav_shell_set_action(&app, &item).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, item);
        Err("ios_nav_shell_set_action is only available on iOS".into())
    }
}


#[tauri::command]
pub async fn ios_nav_shell_dismiss(
    app: tauri::AppHandle,
) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::nav_shell_dismiss(&app).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app);
        Err("ios_nav_shell_dismiss is only available on iOS".into())
    }
}

/// Show an exported HTML report in its own bridge-less WKWebView (#606,
/// ADR 0010) instead of the sandboxed `htmlpreview://` iframe.
///
/// The document travels as a STRING, already read and size-checked by the
/// reader — handing the native layer a path would give the report web view a
/// reason to touch the library, which is the reach this change removes.
///
/// Rejects on every non-iOS target, and that rejection is the contract: the
/// reader falls back to the iframe path on it.
#[tauri::command]
pub async fn ios_present_report(
    app: tauri::AppHandle,
    html: String,
    inset_top: Option<f64>,
    inset_bottom: Option<f64>,
) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::present_report(&app, &html, inset_top.unwrap_or(0.0), inset_bottom.unwrap_or(0.0))
            .await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, html, inset_top, inset_bottom);
        Err("ios_present_report is only available on iOS".into())
    }
}

/// Tear down the presented report. Idempotent.
#[tauri::command]
pub async fn ios_dismiss_report(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::dismiss_report(&app).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = &app;
        Err("ios_dismiss_report is only available on iOS".into())
    }
}

/// Start reading a saved article aloud (#833).
///
/// `text` is the article's plain prose; the native side splits it into
/// paragraph utterances, which is what makes skip-by-paragraph and a
/// kill-surviving resume position possible. `start_index` is a paragraph
/// index and is clamped natively, so a stored position from a since-edited
/// article cannot crash or silently restart from the top.
#[tauri::command]
pub async fn ios_speech_start(
    app: tauri::AppHandle,
    text: String,
    title: String,
    start_index: u32,
    rate: f32,
    voice_by_language: std::collections::HashMap<String, String>,
    // The article's lead image (base64) for the lock-screen player's artwork.
    artwork_base64: Option<String>,
) -> Result<SpeechStarted, String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::speech_start(
            &app, &text, &title, start_index, rate, &voice_by_language, artwork_base64.as_deref(),
        )
        .await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, &text, &title, start_index, rate, &voice_by_language, &artwork_base64);
        Err("ios_speech_start is only available on iOS".into())
    }
}

/// Installed voices for a language subtag, best first — the picker's list.
#[tauri::command]
pub async fn ios_speech_voices(app: tauri::AppHandle, language: String) -> Result<Vec<SpeechVoice>, String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::speech_voices(&app, &language).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, &language);
        Err("ios_speech_voices is only available on iOS".into())
    }
}

/// Switch voice mid-article; the current paragraph is re-spoken.
#[tauri::command]
pub async fn ios_speech_set_voice(app: tauri::AppHandle, voice_id: String) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::speech_set_voice(&app, &voice_id).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, &voice_id);
        Err("ios_speech_set_voice is only available on iOS".into())
    }
}

#[tauri::command]
pub async fn ios_speech_pause(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::speech_pause(&app).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = &app;
        Err("ios_speech_pause is only available on iOS".into())
    }
}

#[tauri::command]
pub async fn ios_speech_resume(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::speech_resume(&app).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = &app;
        Err("ios_speech_resume is only available on iOS".into())
    }
}

#[tauri::command]
pub async fn ios_speech_stop(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::speech_stop(&app).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = &app;
        Err("ios_speech_stop is only available on iOS".into())
    }
}

/// Move `delta` paragraphs. Negative goes back; skipping past the end stops.
#[tauri::command]
pub async fn ios_speech_skip(app: tauri::AppHandle, delta: i32) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::speech_skip(&app, delta).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, delta);
        Err("ios_speech_skip is only available on iOS".into())
    }
}

#[tauri::command]
pub async fn ios_speech_set_rate(app: tauri::AppHandle, rate: f32) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::speech_set_rate(&app, rate).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, rate);
        Err("ios_speech_set_rate is only available on iOS".into())
    }
}

/// Where the player is now.
///
/// NOT yet called by the frontend: position and playing state are pushed as
/// events instead, which is cheaper and covers the lock-screen case. This is
/// the reconciliation path a future library-level mini player needs — it can
/// ask what is already playing rather than assume nothing is.
#[tauri::command]
pub async fn ios_speech_state(app: tauri::AppHandle) -> Result<SpeechState, String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::speech_state(&app).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = &app;
        Err("ios_speech_state is only available on iOS".into())
    }
}

/// Notification and background-refresh state (badge and banner preferences,
/// authorization, Background App Refresh availability).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationStatus {
    pub authorization: String,
    pub background_refresh: String,
    pub badge: bool,
    pub new_items: bool,
}


/// Where a stopped recording landed (`rel_path` `None` when discarded).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingStopped {
    pub rel_path: Option<String>,
    pub manifest: Option<String>,
}

/// Start recording from the microphone into the app's own container (the
/// bundle reaches the library on stop). Errors: `microphone-denied`,
/// `low-disk-space`, `recording-in-progress`.
#[tauri::command]
pub async fn ios_recording_start(
    app: tauri::AppHandle,
    language: Option<String>,
    title: Option<String>,
    subtitle: Option<String>,
) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::recording_start(&app, language.as_deref(), title.as_deref(), subtitle.as_deref()).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, language);
        Err("ios_recording_start is only available on iOS".into())
    }
}

#[tauri::command]
pub async fn ios_recording_pause(app: tauri::AppHandle) -> Result<(), String> {
    ios_only!("ios_recording_pause", app, ios_impl::recording_pause(&app).await)
}

#[tauri::command]
pub async fn ios_recording_resume(app: tauri::AppHandle) -> Result<(), String> {
    ios_only!("ios_recording_resume", app, ios_impl::recording_resume(&app).await)
}

/// Stop; finalise into `Recordings/Recording <stamp>/` with its manifest,
/// or discard when the frontend says so (a tap under five seconds).
#[tauri::command]
pub async fn ios_recording_stop(app: tauri::AppHandle, discard: Option<bool>) -> Result<RecordingStopped, String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::recording_stop(&app, discard.unwrap_or(false)).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, discard);
        Err("ios_recording_stop is only available on iOS".into())
    }
}

/// `{ status, elapsedSecs, level, interrupted, micPermission, orphan? }`.
#[tauri::command]
pub async fn ios_recording_state(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    ios_only!("ios_recording_state", app, ios_impl::recording_state(&app).await)
}

/// Keep or discard a staging folder a force-quit left behind.
#[tauri::command]
pub async fn ios_recording_recover(app: tauri::AppHandle, action: String, dir: String) -> Result<Option<String>, String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::recording_recover(&app, &action, &dir).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, action, dir);
        Err("ios_recording_recover is only available on iOS".into())
    }
}

/// Play an audio file from the library — a recording's `audio.m4a`, or any
/// lone audio file — resuming at `start_secs`.
///
/// Resolves when the load is accepted. A file still in iCloud is downloaded
/// first; `downloading`, `playing`, `tick`, `paused`, `finished` and `error`
/// arrive as `notesage:audio` window events. Errors here: `recording-in-progress`.
#[tauri::command]
pub async fn ios_audio_play(
    app: tauri::AppHandle,
    rel_path: String,
    title: Option<String>,
    subtitle: Option<String>,
    start_secs: Option<f64>,
    rate: Option<f32>,
) -> Result<(), String> {
    let rel = sanitize_rel_path(&rel_path)?;
    // A folder is not audio, and the root least of all: the caller resolves a
    // recording to its file before asking.
    if rel.is_empty() {
        return Err("no audio file was named".into());
    }
    #[cfg(target_os = "ios")]
    {
        ios_impl::audio_play(
            &app,
            &rel,
            title.as_deref(),
            subtitle.as_deref(),
            start_secs.unwrap_or(0.0),
            rate.unwrap_or(1.0),
        )
        .await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, rel, title, subtitle, start_secs, rate);
        Err("ios_audio_play is only available on iOS".into())
    }
}

#[tauri::command]
pub async fn ios_audio_pause(app: tauri::AppHandle) -> Result<(), String> {
    ios_only!("ios_audio_pause", app, ios_impl::audio_pause(&app).await)
}

#[tauri::command]
pub async fn ios_audio_resume(app: tauri::AppHandle) -> Result<(), String> {
    ios_only!("ios_audio_resume", app, ios_impl::audio_resume(&app).await)
}

#[tauri::command]
pub async fn ios_audio_stop(app: tauri::AppHandle) -> Result<(), String> {
    ios_only!("ios_audio_stop", app, ios_impl::audio_stop(&app).await)
}

/// Move to an absolute position, in seconds. Clamped natively.
#[tauri::command]
pub async fn ios_audio_seek(app: tauri::AppHandle, position: f64) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::audio_seek(&app, position).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, position);
        Err("ios_audio_seek is only available on iOS".into())
    }
}

/// Move by `delta` seconds from where the player is NOW; negative goes back.
/// Relative, so the frontend's once-a-second mirror cannot make it land short.
#[tauri::command]
pub async fn ios_audio_skip(app: tauri::AppHandle, delta: f64) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::audio_skip(&app, delta).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, delta);
        Err("ios_audio_skip is only available on iOS".into())
    }
}

/// Playback speed as a plain multiplier (1.0, 1.25, 1.5, 2.0).
#[tauri::command]
pub async fn ios_audio_set_rate(app: tauri::AppHandle, rate: f32) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::audio_set_rate(&app, rate).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, rate);
        Err("ios_audio_set_rate is only available on iOS".into())
    }
}

/// `{ status, relPath, positionSecs, durationSecs, rate, playing }` — what
/// the player is doing, asked on launch and on a return to the foreground.
#[tauri::command]
pub async fn ios_audio_state(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    ios_only!("ios_audio_state", app, ios_impl::audio_state(&app).await)
}

#[tauri::command]
pub async fn ios_notification_status(app: tauri::AppHandle) -> Result<NotificationStatus, String> {
    ios_only!("ios_notification_status", app, ios_impl::notification_status(&app).await)
}

/// The one system prompt (badge and alert, no sound).
#[tauri::command]
pub async fn ios_notification_request(app: tauri::AppHandle) -> Result<NotificationStatus, String> {
    ios_only!("ios_notification_request", app, ios_impl::notification_request(&app).await)
}

/// Badge and banner preferences, plus the localised banner strings the
/// background task and the Share Extension post with — the frontend owns the
/// translation table, so it hands the strings over rather than the native
/// side carrying a resource bundle.
#[tauri::command]
pub async fn ios_notification_set_prefs(
    app: tauri::AppHandle,
    badge: Option<bool>,
    new_items: Option<bool>,
    templates: Option<std::collections::HashMap<String, String>>,
) -> Result<NotificationStatus, String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::notification_set_prefs(&app, badge, new_items, templates.as_ref()).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, badge, new_items, templates);
        Err("ios_notification_set_prefs is only available on iOS".into())
    }
}

/// A thumbnail the app rendered earlier, straight off disk.
///
/// The listing's thumbnails were cached only in the WebView's memory, so
/// every cold launch rebuilt every one of them — and rebuilding a saved
/// article's is a 200-800 KB read to find its lead image. RAW bytes on the
/// way back, like `ios_read_binary`, so a hit costs no JSON parse on the
/// main thread.
#[tauri::command]
pub async fn ios_thumb_cache_get(
    app: tauri::AppHandle,
    key: String,
) -> Result<tauri::ipc::Response, String> {
    #[cfg(target_os = "ios")]
    {
        let bytes = ios_impl::thumb_cache_get(&app, &key).await?;
        Ok(tauri::ipc::Response::new(bytes))
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, &key);
        Err("ios_thumb_cache_get is only available on iOS".into())
    }
}

/// Keep a rendered thumbnail for the next launch. Best effort by design:
/// the caller has the picture already, so a failed write costs a rebuild
/// later and nothing now.
#[tauri::command]
pub async fn ios_thumb_cache_put(
    app: tauri::AppHandle,
    key: String,
    base64: String,
) -> Result<(), String> {
    ios_only!("ios_thumb_cache_put", app, ios_impl::thumb_cache_put(&app, &key, &base64).await)
}

/// Recount the unread Inbox from disk and refresh the icon badge. With
/// `mark_seen` (the Inbox listing only), also record that the user has the
/// Inbox's items in front of them. Takes no path: the Inbox folder is fixed,
/// so the sanitizer list is unaffected.
#[tauri::command]
pub async fn ios_inbox_unread_count(app: tauri::AppHandle, mark_seen: Option<bool>) -> Result<u32, String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::inbox_unread_count(&app, mark_seen.unwrap_or(false)).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, mark_seen);
        Err("ios_inbox_unread_count is only available on iOS".into())
    }
}

/// Where a notification tap wants the app to land, once.
#[tauri::command]
pub async fn ios_consume_launch_route(app: tauri::AppHandle) -> Result<Option<String>, String> {
    ios_only!("ios_consume_launch_route", app, ios_impl::consume_launch_route(&app).await)
}

#[tauri::command]
pub async fn ios_open_settings(app: tauri::AppHandle) -> Result<(), String> {
    ios_only!("ios_open_settings", app, ios_impl::open_settings(&app).await)
}

/// Open WebKit's find bar over the presented report.
///
/// `false` means no report is on screen; the caller falls back to the web
/// search island rather than leaving the user with a dead button.
/// Hand a JSON message to the read-aloud agent inside the presented report
/// (#833 highlight): the paragraph texts once, then positions as the player
/// moves. `false` when no report is on screen (the iframe fallback posts to
/// its frame directly instead).
#[tauri::command]
pub async fn ios_post_to_report(app: tauri::AppHandle, message: String) -> Result<bool, String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::post_to_report(&app, &message).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, message);
        Err("ios_post_to_report is only available on iOS".into())
    }
}

#[tauri::command]
pub async fn ios_find_in_report(app: tauri::AppHandle) -> Result<bool, String> {
    #[cfg(target_os = "ios")]
    {
        ios_impl::find_in_report(&app).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = &app;
        Err("ios_find_in_report is only available on iOS".into())
    }
}

/// Present the iOS share sheet for a library file. The native layer copies
/// the file to temp first (share targets can't read through the
/// security-scoped grant) and presents a `UIActivityViewController`.
#[tauri::command]
pub async fn ios_share_file(app: tauri::AppHandle, rel_path: String) -> Result<(), String> {
    let rel = sanitize_rel_path(&rel_path)?;
    #[cfg(target_os = "ios")]
    {
        ios_impl::share_file(&app, &rel).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = &app;
        let _ = rel;
        Err("ios_share_file is only available on iOS".into())
    }
}

/// Ensure an iCloud item is downloaded; returns its current download state.
#[tauri::command]
pub async fn ios_ensure_downloaded(app: tauri::AppHandle, rel_path: String) -> Result<DownloadState, String> {
    let rel = sanitize_rel_path(&rel_path)?;
    #[cfg(target_os = "ios")]
    {
        ios_impl::ensure_downloaded(&app, &rel).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = &app;
        let _ = rel;
        Err("ios_ensure_downloaded is only available on iOS".into())
    }
}

/// Return the on-disk size of a library file, in bytes, without reading its
/// content. The mobile reader calls this before `ios_read_file` for
/// text/markdown/html so it can decline an oversized file instead of
/// attempting a read that would freeze the WebView (issue #616).
#[tauri::command]
pub async fn ios_stat_file(app: tauri::AppHandle, rel_path: String) -> Result<FileStat, String> {
    let rel = sanitize_rel_path(&rel_path)?;
    #[cfg(target_os = "ios")]
    {
        ios_impl::stat_file(&app, &rel).await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = &app;
        let _ = rel;
        Err("ios_stat_file is only available on iOS".into())
    }
}

// ---------------------------------------------------------------------------
// iOS-only implementation seam
// ---------------------------------------------------------------------------
//
// Backed by the `tauri-plugin-notesage-ios` crate, whose Swift Package Tauri
// wires into the generated Xcode project via `.ios_path()` in its build.rs.
// That is what makes the `@_cdecl` entry point resolve at link time — the
// earlier arrangement (loose .swift added to the target by hand) compiled the
// Swift but left the Rust link with an undefined `init_plugin_*`.

#[cfg(target_os = "ios")]
mod ios_impl {
    use super::{
        DownloadState, FileEntry, FileStat, LibraryGrant, LibraryKind, NotificationStatus, RecordingStopped,
        SpeechStarted, SpeechState, SpeechVoice,
    };
    use tauri::AppHandle;
    use tauri_plugin_notesage_ios::NotesageIosExt;

    /// Map the plugin's richer types onto this module's, which are what the
    /// frontend already consumes. An unknown `kind` string from a newer
    /// native side degrades to "unknown", never to an error.
    fn grant(g: tauri_plugin_notesage_ios::LibraryGrant) -> LibraryGrant {
        let kind = match g.kind.as_deref() {
            Some("container") => Some(LibraryKind::Container),
            Some("picked") => Some(LibraryKind::Picked),
            _ => None,
        };
        LibraryGrant {
            display_name: g.display_name,
            granted: g.granted,
            kind,
            icloud_available: g.icloud_available,
        }
    }

    fn kind_wire(kind: LibraryKind) -> &'static str {
        match kind {
            LibraryKind::Container => "container",
            LibraryKind::Picked => "picked",
        }
    }

    pub async fn pick_library_folder(app: &AppHandle) -> Result<LibraryGrant, String> {
        app.notesage_ios().pick_library_folder().map(grant).map_err(|e| e.to_string())
    }

    pub async fn get_library_grant(app: &AppHandle) -> Result<LibraryGrant, String> {
        app.notesage_ios().get_library_grant().map(grant).map_err(|e| e.to_string())
    }

    pub async fn setup_library(app: &AppHandle) -> Result<LibraryGrant, String> {
        app.notesage_ios().setup_library().map(grant).map_err(|e| e.to_string())
    }

    pub async fn set_library_mode(app: &AppHandle, mode: LibraryKind) -> Result<LibraryGrant, String> {
        app.notesage_ios()
            .set_library_mode(kind_wire(mode))
            .map(grant)
            .map_err(|e| e.to_string())
    }

    pub async fn clear_library_grant(app: &AppHandle) -> Result<(), String> {
        app.notesage_ios().clear_library_grant().map_err(|e| e.to_string())
    }

    fn entries(v: Vec<tauri_plugin_notesage_ios::FileEntry>) -> Vec<FileEntry> {
        v.into_iter()
            .map(|e| FileEntry {
                name: e.name,
                path: e.path,
                is_directory: e.is_directory,
                children: None,
                hidden: e.hidden,
                modified: e.modified,
                child_count: e.child_count,
                unreadable: false,
                truncated: false,
            })
            .collect()
    }

    pub async fn list_directory(app: &AppHandle, rel: &str) -> Result<Vec<FileEntry>, String> {
        app.notesage_ios().list_directory(rel).map(entries).map_err(|e| e.to_string())
    }

    pub async fn read_file(app: &AppHandle, rel: &str) -> Result<String, String> {
        app.notesage_ios().read_file(rel).map_err(|e| e.to_string())
    }

    pub async fn read_binary(app: &AppHandle, rel: &str) -> Result<String, String> {
        app.notesage_ios().read_binary(rel).map_err(|e| e.to_string())
    }

    pub async fn write_file(app: &AppHandle, rel: &str, content: &str) -> Result<(), String> {
        app.notesage_ios().write_file(rel, content).map_err(|e| e.to_string())
    }

    pub async fn create_file(app: &AppHandle, rel: &str, content: &str) -> Result<String, String> {
        app.notesage_ios().create_file(rel, content).map_err(|e| e.to_string())
    }

    pub async fn create_directory(app: &AppHandle, rel: &str) -> Result<String, String> {
        app.notesage_ios().create_directory(rel).map_err(|e| e.to_string())
    }

    pub async fn thumbnail(app: &AppHandle, rel: &str, max_pixel: f64) -> Result<String, String> {
        app.notesage_ios().thumbnail_file(rel, max_pixel).map_err(|e| e.to_string())
    }

    pub async fn inline_images(
        app: &AppHandle,
        urls: &[String],
        max_pixel: u32,
        jpeg_quality: f64,
    ) -> Result<Vec<(String, String)>, String> {
        app.notesage_ios()
            .inline_images(urls, max_pixel, jpeg_quality)
            .map_err(|e| e.to_string())
    }

    pub async fn quick_look(app: &AppHandle, rel: &str) -> Result<(), String> {
        app.notesage_ios().quick_look(rel).map_err(|e| e.to_string())
    }

    pub async fn delete_file(app: &AppHandle, rel: &str) -> Result<(), String> {
        app.notesage_ios().delete_file(rel).map_err(|e| e.to_string())
    }

    pub async fn rename_file(app: &AppHandle, rel: &str, new_name: &str) -> Result<String, String> {
        app.notesage_ios().rename_file(rel, new_name).map_err(|e| e.to_string())
    }

    pub async fn move_file(app: &AppHandle, rel: &str, dest_dir: &str) -> Result<String, String> {
        app.notesage_ios().move_file(rel, dest_dir).map_err(|e| e.to_string())
    }

    pub async fn ensure_directory(app: &AppHandle, rel: &str) -> Result<(), String> {
        app.notesage_ios().ensure_directory(rel).map_err(|e| e.to_string())
    }

    pub async fn entry_menu(
        app: &AppHandle,
        spec: serde_json::Value,
    ) -> Result<Option<String>, String> {
        app.notesage_ios().entry_menu(spec).map_err(|e| e.to_string())
    }

    pub async fn context_menu(
        app: &AppHandle,
        title: Option<String>,
        items: Vec<super::ContextMenuItemInput>,
        x: Option<f64>,
        y: Option<f64>,
        cancel_label: Option<String>,
    ) -> Result<Option<String>, String> {
        let items = items
            .into_iter()
            .map(|item| tauri_plugin_notesage_ios::ContextMenuItem {
                id: item.id,
                title: item.title,
                destructive: item.destructive,
            })
            .collect();
        app.notesage_ios()
            .context_menu(tauri_plugin_notesage_ios::ContextMenuArgs {
                title,
                items,
                x,
                y,
                cancel_label,
            })
            .map_err(|e| e.to_string())
    }

    pub async fn content_ready(app: &AppHandle) -> Result<(), String> {
        app.notesage_ios().content_ready().map_err(|e| e.to_string())
    }

    pub async fn text_prompt(
        app: &AppHandle,
        title: &str,
        placeholder: &str,
        confirm_label: &str,
        cancel_label: Option<&str>,
        value: Option<&str>,
        select_stem: bool,
    ) -> Result<Option<String>, String> {
        app.notesage_ios()
            .text_prompt(title, placeholder, confirm_label, cancel_label, value, select_stem)
            .map_err(|e| e.to_string())
    }

    pub async fn set_chrome(app: &AppHandle, spec: serde_json::Value) -> Result<(), String> {
        app.notesage_ios().set_chrome(spec).map_err(|e| e.to_string())
    }

    pub async fn set_library_browsing(
        app: &AppHandle, args: serde_json::Value,
    ) -> Result<(), String> {
        app.notesage_ios()
            .set_library_browsing(args)
            .map_err(|e| e.to_string())
    }

    pub async fn set_library_speech(
        app: &AppHandle, args: serde_json::Value,
    ) -> Result<(), String> {
        app.notesage_ios()
            .set_library_speech(args)
            .map_err(|e| e.to_string())
    }

    pub async fn set_library_view(
        app: &AppHandle, args: serde_json::Value,
    ) -> Result<(), String> {
        app.notesage_ios()
            .set_library_view(args)
            .map_err(|e| e.to_string())
    }

    pub async fn reload_library_screens(app: &AppHandle) -> Result<(), String> {
        app.notesage_ios()
            .reload_library_screens()
            .map_err(|e| e.to_string())
    }

    pub async fn set_library_filter(
        app: &AppHandle, args: serde_json::Value,
    ) -> Result<(), String> {
        app.notesage_ios()
            .set_library_filter(args)
            .map_err(|e| e.to_string())
    }

    pub async fn present_report(
        app: &AppHandle, html: &str, inset_top: f64, inset_bottom: f64,
    ) -> Result<(), String> {
        app.notesage_ios()
            .present_report(html, inset_top, inset_bottom)
            .map_err(|e| e.to_string())
    }

    pub async fn nav_shell_present(app: &AppHandle, root_title: Option<&str>) -> Result<(), String> {
        app.notesage_ios().nav_shell_present(root_title).map_err(|e| e.to_string())
    }
    pub async fn nav_shell_prepare(app: &AppHandle) -> Result<(), String> {
        app.notesage_ios().nav_shell_prepare().map_err(|e| e.to_string())
    }
    pub async fn nav_shell_push(
        app: &AppHandle, screen_id: &str, title: Option<&str>, animated: bool,
    ) -> Result<(), String> {
        app.notesage_ios().nav_shell_push(screen_id, title, animated).map_err(|e| e.to_string())
    }
    pub async fn nav_shell_pop(app: &AppHandle, animated: bool) -> Result<(), String> {
        app.notesage_ios().nav_shell_pop(animated).map_err(|e| e.to_string())
    }
    pub async fn nav_shell_pop_to_root(app: &AppHandle) -> Result<(), String> {
        app.notesage_ios().nav_shell_pop_to_root().map_err(|e| e.to_string())
    }
    pub async fn nav_shell_set_title(app: &AppHandle, title: Option<&str>) -> Result<(), String> {
        app.notesage_ios().nav_shell_set_title(title).map_err(|e| e.to_string())
    }
    pub async fn nav_shell_rendered(app: &AppHandle, screen_id: &str) -> Result<(), String> {
        app.notesage_ios().nav_shell_rendered(screen_id).map_err(|e| e.to_string())
    }
    pub async fn nav_shell_set_action(
        app: &AppHandle, item: &serde_json::Value,
    ) -> Result<(), String> {
        app.notesage_ios().nav_shell_set_action(item).map_err(|e| e.to_string())
    }
    pub async fn nav_shell_dismiss(app: &AppHandle) -> Result<(), String> {
        app.notesage_ios().nav_shell_dismiss().map_err(|e| e.to_string())
    }

    pub async fn speech_start(
        app: &AppHandle, text: &str, title: &str, start_index: u32, rate: f32,
        voice_by_language: &std::collections::HashMap<String, String>,
        artwork_base64: Option<&str>,
    ) -> Result<SpeechStarted, String> {
        app.notesage_ios()
            .speech_start(text, title, start_index, rate, voice_by_language, artwork_base64)
            .map(|s| SpeechStarted { language: s.language })
            .map_err(|e| e.to_string())
    }

    pub async fn speech_voices(app: &AppHandle, language: &str) -> Result<Vec<SpeechVoice>, String> {
        app.notesage_ios()
            .speech_voices(language)
            .map(|vs| {
                vs.into_iter()
                    .map(|v| SpeechVoice { id: v.id, name: v.name, language: v.language, quality: v.quality })
                    .collect()
            })
            .map_err(|e| e.to_string())
    }

    pub async fn speech_set_voice(app: &AppHandle, voice_id: &str) -> Result<(), String> {
        app.notesage_ios().speech_set_voice(voice_id).map_err(|e| e.to_string())
    }

    pub async fn speech_pause(app: &AppHandle) -> Result<(), String> {
        app.notesage_ios().speech_pause().map_err(|e| e.to_string())
    }

    pub async fn speech_resume(app: &AppHandle) -> Result<(), String> {
        app.notesage_ios().speech_resume().map_err(|e| e.to_string())
    }

    pub async fn speech_stop(app: &AppHandle) -> Result<(), String> {
        app.notesage_ios().speech_stop().map_err(|e| e.to_string())
    }

    pub async fn speech_skip(app: &AppHandle, delta: i32) -> Result<(), String> {
        app.notesage_ios().speech_skip(delta).map_err(|e| e.to_string())
    }

    pub async fn speech_set_rate(app: &AppHandle, rate: f32) -> Result<(), String> {
        app.notesage_ios().speech_set_rate(rate).map_err(|e| e.to_string())
    }

    pub async fn speech_state(app: &AppHandle) -> Result<SpeechState, String> {
        app.notesage_ios()
            .speech_state()
            .map(|s| SpeechState { index: s.index, total: s.total, playing: s.playing })
            .map_err(|e| e.to_string())
    }

    fn notification(s: tauri_plugin_notesage_ios::NotificationStatus) -> NotificationStatus {
        NotificationStatus {
            authorization: s.authorization,
            background_refresh: s.background_refresh,
            badge: s.badge,
            new_items: s.new_items,
        }
    }

    pub async fn thumb_cache_get(app: &AppHandle, key: &str) -> Result<Vec<u8>, String> {
        use base64::Engine as _;
        let hit = app.notesage_ios().thumb_cache_get(key).map_err(|e| e.to_string())?;
        // A miss is an EMPTY response, not an error: it is the ordinary case
        // the first time a folder is seen, and an error per row would make
        // the frontend's normal path an exception handler.
        let Some(b64) = hit else { return Ok(Vec::new()) };
        base64::engine::general_purpose::STANDARD
            .decode(b64.as_bytes())
            .map_err(|e| e.to_string())
    }

    pub async fn thumb_cache_put(app: &AppHandle, key: &str, base64: &str) -> Result<(), String> {
        app.notesage_ios().thumb_cache_put(key, base64).map_err(|e| e.to_string())
    }

    pub async fn recording_start(
        app: &AppHandle, language: Option<&str>, title: Option<&str>, subtitle: Option<&str>,
    ) -> Result<(), String> {
        app.notesage_ios()
            .recording_start(language, title, subtitle)
            .map_err(|e| e.to_string())
    }

    pub async fn recording_pause(app: &AppHandle) -> Result<(), String> {
        app.notesage_ios().recording_pause().map_err(|e| e.to_string())
    }

    pub async fn recording_resume(app: &AppHandle) -> Result<(), String> {
        app.notesage_ios().recording_resume().map_err(|e| e.to_string())
    }

    pub async fn recording_stop(app: &AppHandle, discard: bool) -> Result<RecordingStopped, String> {
        app.notesage_ios()
            .recording_stop(discard)
            .map(|r| RecordingStopped { rel_path: r.rel_path, manifest: r.manifest })
            .map_err(|e| e.to_string())
    }

    pub async fn recording_state(app: &AppHandle) -> Result<serde_json::Value, String> {
        app.notesage_ios().recording_state().map_err(|e| e.to_string())
    }

    pub async fn recording_recover(app: &AppHandle, action: &str, dir: &str) -> Result<Option<String>, String> {
        app.notesage_ios().recording_recover(action, dir).map(|r| r.rel_path).map_err(|e| e.to_string())
    }

    pub async fn audio_play(
        app: &AppHandle, rel: &str, title: Option<&str>, subtitle: Option<&str>, start_secs: f64,
        rate: f32,
    ) -> Result<(), String> {
        app.notesage_ios()
            .audio_play(rel, title, subtitle, start_secs, rate)
            .map_err(|e| e.to_string())
    }

    pub async fn audio_pause(app: &AppHandle) -> Result<(), String> {
        app.notesage_ios().audio_pause().map_err(|e| e.to_string())
    }

    pub async fn audio_resume(app: &AppHandle) -> Result<(), String> {
        app.notesage_ios().audio_resume().map_err(|e| e.to_string())
    }

    pub async fn audio_stop(app: &AppHandle) -> Result<(), String> {
        app.notesage_ios().audio_stop().map_err(|e| e.to_string())
    }

    pub async fn audio_seek(app: &AppHandle, position: f64) -> Result<(), String> {
        app.notesage_ios().audio_seek(position).map_err(|e| e.to_string())
    }

    pub async fn audio_skip(app: &AppHandle, delta: f64) -> Result<(), String> {
        app.notesage_ios().audio_skip(delta).map_err(|e| e.to_string())
    }

    pub async fn audio_set_rate(app: &AppHandle, rate: f32) -> Result<(), String> {
        app.notesage_ios().audio_set_rate(rate).map_err(|e| e.to_string())
    }

    pub async fn audio_state(app: &AppHandle) -> Result<serde_json::Value, String> {
        app.notesage_ios().audio_state().map_err(|e| e.to_string())
    }

    pub async fn notification_status(app: &AppHandle) -> Result<NotificationStatus, String> {
        app.notesage_ios().notification_status().map(notification).map_err(|e| e.to_string())
    }

    pub async fn notification_request(app: &AppHandle) -> Result<NotificationStatus, String> {
        app.notesage_ios().notification_request().map(notification).map_err(|e| e.to_string())
    }

    pub async fn notification_set_prefs(
        app: &AppHandle,
        badge: Option<bool>,
        new_items: Option<bool>,
        templates: Option<&std::collections::HashMap<String, String>>,
    ) -> Result<NotificationStatus, String> {
        app.notesage_ios()
            .notification_set_prefs(badge, new_items, templates)
            .map(notification)
            .map_err(|e| e.to_string())
    }

    pub async fn inbox_unread_count(app: &AppHandle, mark_seen: bool) -> Result<u32, String> {
        app.notesage_ios().inbox_unread_count(mark_seen).map_err(|e| e.to_string())
    }

    pub async fn consume_launch_route(app: &AppHandle) -> Result<Option<String>, String> {
        app.notesage_ios().consume_launch_route().map_err(|e| e.to_string())
    }

    pub async fn open_settings(app: &AppHandle) -> Result<(), String> {
        app.notesage_ios().open_settings().map_err(|e| e.to_string())
    }

    pub async fn dismiss_report(app: &AppHandle) -> Result<(), String> {
        app.notesage_ios().dismiss_report().map_err(|e| e.to_string())
    }

    pub async fn find_in_report(app: &AppHandle) -> Result<bool, String> {
        app.notesage_ios().find_in_report().map_err(|e| e.to_string())
    }

    pub async fn post_to_report(app: &AppHandle, message: &str) -> Result<bool, String> {
        app.notesage_ios().post_to_report(message).map_err(|e| e.to_string())
    }

    pub async fn share_file(app: &AppHandle, rel: &str) -> Result<(), String> {
        app.notesage_ios().share_file(rel).map_err(|e| e.to_string())
    }

    pub async fn ensure_downloaded(app: &AppHandle, rel: &str) -> Result<DownloadState, String> {
        app.notesage_ios()
            .ensure_downloaded(rel)
            .map(|s| match s {
                tauri_plugin_notesage_ios::DownloadState::Ready => DownloadState::Ready,
                tauri_plugin_notesage_ios::DownloadState::Downloading => DownloadState::Downloading,
                tauri_plugin_notesage_ios::DownloadState::Failed => DownloadState::Failed,
            })
            .map_err(|e| e.to_string())
    }

    pub async fn stat_file(app: &AppHandle, rel: &str) -> Result<FileStat, String> {
        app.notesage_ios()
            .stat_file(rel)
            .map(|size_bytes| FileStat { size_bytes })
            .map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    /// Tauri's notification plugin must never be registered on iOS: its Swift
    /// delegate (`NotificationHandler.toActiveNotification`) force-unwraps a
    /// map of the notifications it scheduled itself, so a banner posted by
    /// our background refresh or the Share Extension — or tapped after a
    /// relaunch — would crash the app inside it. The plugin's notifications
    /// are ours (`Notifier.swift`).
    #[test]
    fn tauri_notification_plugin_is_not_registered_on_ios() {
        let src = include_str!("../lib.rs");
        let lines: Vec<&str> = src.lines().collect();
        let idx = lines
            .iter()
            .position(|l| l.contains("tauri_plugin_notification::init()"))
            .expect("the notification plugin is still registered somewhere");
        let guard = lines[idx.saturating_sub(4)..idx].join("\n");
        assert!(
            guard.contains("not(target_os = \"ios\")"),
            "tauri_plugin_notification::init() must sit under #[cfg(not(target_os = \"ios\"))]; got:\n{guard}"
        );
    }

    use super::*;

    #[test]
    fn sanitize_strips_dot_segments() {
        assert_eq!(sanitize_rel_path("a/./b").unwrap(), "a/b");
        assert_eq!(sanitize_rel_path("a//b/").unwrap(), "a/b");
        assert_eq!(sanitize_rel_path("").unwrap(), "");
    }

    #[test]
    fn sanitize_rejects_absolute_and_traversal() {
        assert!(sanitize_rel_path("/etc/passwd").is_err());
        assert!(sanitize_rel_path("../secret").is_err());
        assert!(sanitize_rel_path("a/../../b").is_err());
    }

    #[test]
    fn every_read_command_path_goes_through_the_sanitizer() {
        // The guard only holds if it is actually on every path. This asserts
        // the source shape rather than behaviour because the commands
        // themselves are `#[cfg(target_os = "ios")]` seams that error off-iOS,
        // so a missing call could not otherwise be caught on a desktop build.
        let src = include_str!("ios_library.rs");
        for cmd in [
            "ios_list_directory",
            "ios_read_file",
            "ios_read_binary",
            "ios_share_file",
            "ios_ensure_downloaded",
            "ios_write_file",
            "ios_create_file",
            "ios_create_directory",
            "ios_rename_file",
            "ios_delete_file",
            "ios_move_file",
            "ios_stat_file",
        ] {
            let body_start = src
                .find(&format!("pub async fn {cmd}("))
                .unwrap_or_else(|| panic!("{cmd} not found"));
            let body = &src[body_start..body_start + 400];
            assert!(
                body.contains("sanitize_rel_path"),
                "{cmd} does not sanitize its path — it can escape the granted library root"
            );
        }
    }

    #[test]
    fn write_commands_refuse_the_empty_root_path() {
        // `sanitize_rel_path("")` is Ok("") — correct for reads (list the
        // root) but a write aimed at "" would target the library root itself.
        // Same source-shape idiom as the sanitizer test above, for the same
        // reason: the command bodies are iOS-only seams.
        let src = include_str!("ios_library.rs");
        for cmd in ["ios_write_file", "ios_create_file", "ios_create_directory", "ios_rename_file", "ios_delete_file", "ios_move_file"] {
            let body_start = src
                .find(&format!("pub async fn {cmd}("))
                .unwrap_or_else(|| panic!("{cmd} not found"));
            let body = &src[body_start..body_start + 500];
            assert!(
                body.contains("rel.is_empty()"),
                "{cmd} does not guard against the empty (library-root) path"
            );
        }
    }

    #[test]
    fn the_recording_commands_are_all_ios_only() {
        // Every recording command must route through `ios_only!`, whose
        // non-iOS arm returns `Err`. A new one written without it would
        // compile on the desktop and then do nothing at runtime with no error
        // — the failure mode this whole seam exists to prevent. Source-shape,
        // because the bodies are iOS-only and there is no `AppHandle` to call
        // them with in a unit test.
        let src = include_str!("ios_library.rs");
        for cmd in [
            "ios_recording_start", "ios_recording_pause", "ios_recording_resume",
            "ios_recording_stop", "ios_recording_state", "ios_recording_recover",
        ] {
            let at = src
                .find(&format!("pub async fn {cmd}("))
                .unwrap_or_else(|| panic!("{cmd} not found"));
            // The command's OWN body, up to its closing brace. A fixed window
            // used to run on into the next command, so a command without the
            // gate passed on the strength of its neighbour's.
            let end = src[at..].find("\n}\n").map_or(src.len(), |i| at + i);
            let body = &src[at..end];
            // Either the macro, or the same two arms written out by hand (the
            // shape a command with several arguments has to use).
            let gated = body.contains("ios_only!")
                || (body.contains("#[cfg(not(target_os = \"ios\"))]")
                    && body.contains("is only available on iOS"));
            assert!(
                gated,
                "{cmd} has no non-iOS arm returning Err, so the desktop build would silently no-op"
            );
        }
    }

    #[test]
    fn the_audio_arbiter_never_stops_speech_off_the_main_thread() {
        // The recorder's `prepare()` runs on a worker queue, so anything
        // `claim` calls runs there too. It used to call
        // `SpeechPlayer.shared.stop()` inline, which tore down the
        // synthesizer, its paragraph array and the now-playing entry from a
        // background thread while the main thread could be reading the same
        // state. Handing the session over is a main-thread step now, and this
        // keeps it that way. Source-shape: the repo has no XCTest harness.
        let src = include_str!(
            "../../crates/tauri-plugin-notesage-ios/ios/Sources/AudioOwner.swift"
        );
        let claim = &src[src.find("func claim(").expect("claim not found")..];
        let claim = &claim[..claim.find("\n    }").expect("claim body not closed")];
        assert!(
            !claim.contains("SpeechPlayer"),
            "AudioSessionArbiter.claim touches SpeechPlayer again; it runs on the recorder's worker queue"
        );
        assert!(
            src.contains("dispatchPrecondition(condition: .onQueue(.main))"),
            "the speech hand-over no longer asserts it is on the main thread"
        );
    }

    #[test]
    fn a_refused_audio_session_actually_stops_speech() {
        // `activateSession()` used to be `try?` with the result discarded, so
        // the arbiter's one refusal was swallowed and the synthesizer spoke
        // over a running recording anyway. The plugin's pre-check is not the
        // gate: an async language detection sits between it and playback.
        let src = include_str!(
            "../../crates/tauri-plugin-notesage-ios/ios/Sources/SpeechPlayer.swift"
        );
        assert!(
            !src.contains("try? AudioSessionArbiter"),
            "SpeechPlayer swallows the session refusal again"
        );
        assert!(
            src.contains("guard activateSession() else"),
            "SpeechPlayer no longer refuses to speak when the session is denied"
        );
    }

    const SWIFT_SOURCES: &str = "crates/tauri-plugin-notesage-ios/ios/Sources";

    /// The body of a Swift function, from its `func name(` to the first line
    /// that closes a member at this file's 4-space indentation.
    fn swift_body<'a>(src: &'a str, signature: &str) -> &'a str {
        let from = &src[src.find(signature).unwrap_or_else(|| panic!("{signature} not found"))..];
        &from[..from.find("\n    }").unwrap_or_else(|| panic!("{signature} is not closed"))]
    }

    #[test]
    fn a_finalised_recording_tells_the_folder_screens() {
        // The bug (v0.66.0, device): a recording was stopped and did not
        // appear in `Recordings/` until something else forced a reload. A
        // native folder screen re-reads itself when it appears, when it is
        // pulled, and when the web layer tells it to — and finalising a
        // recording is the one library write the NATIVE side performs, so
        // nobody told it. The announcement lives in the function that does
        // the write, so every route into the library is covered by
        // construction: stop from the browser, stop from the Reader, and
        // keeping a recording a force-quit interrupted.
        let src = include_str!(
            "../../crates/tauri-plugin-notesage-ios/ios/Sources/RecordingLibrary.swift"
        );
        let finalize = swift_body(src, "static func finalizeRecording(");
        let announced = finalize
            .find("announceLibraryChange()")
            .expect("finalizeRecording no longer announces the new recording");
        let manifest_written = finalize
            .find("json.write(to: url)")
            .expect("finalizeRecording no longer writes the manifest");
        assert!(
            announced > manifest_written,
            "the screens are told before the bundle is complete; they would list half of it"
        );
        let announce = swift_body(src, "static func announceLibraryChange(");
        assert!(
            announce.contains("LibraryBrowsing.shared.reloadScreens()"),
            "announceLibraryChange no longer re-reads the folder screens"
        );
        assert!(
            announce.contains("DispatchQueue.main.async"),
            "the folder screens are main-thread objects; finalizeRecording runs on a worker"
        );

        // Both routes into the library go through it; neither copies a bundle
        // by hand.
        let plugin = include_str!(
            "../../crates/tauri-plugin-notesage-ios/ios/Sources/NotesageIosPlugin.swift"
        );
        for command in ["func recordingStop(", "func recordingRecover("] {
            let body = swift_body(plugin, command);
            assert!(
                body.contains("LibraryAccess.finalizeRecording("),
                "{command} no longer finalises through LibraryAccess.finalizeRecording"
            );
        }
    }

    #[test]
    fn a_recording_stopped_by_the_system_is_left_recoverable() {
        // `Recorder.stop()` claims the staging folder for a finalise its
        // caller is about to run. The media-services-reset handler has no
        // caller behind it, so the claim was never dropped: the audio was
        // hidden from `orphans()` until the next launch and the recording
        // simply vanished from the screen.
        let src =
            include_str!("../../crates/tauri-plugin-notesage-ios/ios/Sources/Recorder.swift");
        let at = src
            .find("mediaServicesWereResetNotification")
            .expect("the recorder no longer observes a media-services reset");
        let handler = &src[at..at + 1400];
        assert!(
            handler.contains("Recorder.endFinalizing(staged.dir)"),
            "a recording stopped by a media-services reset stays claimed and cannot be recovered"
        );
    }

    #[test]
    fn a_recording_the_user_paused_is_not_resumed_when_an_interruption_ends() {
        // The bug: pause a recording on purpose, take a call, and when the
        // call ends the microphone is live again — the `.ended` handler
        // resumed ANY paused recording, never asking whether the interruption
        // was what paused it. The speech and audio players already guard this
        // with `interruptedWhilePlaying`; the recorder gets the same shape.
        let src =
            include_str!("../../crates/tauri-plugin-notesage-ios/ios/Sources/Recorder.swift");
        let at = src
            .find("AVAudioSession.interruptionNotification")
            .expect("the recorder no longer observes interruptions");
        let observer = &src[at..];
        let began_at = observer.find("case .began:").expect("no `.began` branch");
        let ended_at = observer.find("case .ended:").expect("no `.ended` branch");
        let unknown_at = observer.find("@unknown default").expect("no default branch");
        let began = &observer[began_at..ended_at];
        let ended = &observer[ended_at..unknown_at];

        // `.began` records whether THIS interruption is what paused it…
        let remembered = began
            .find("self.interruptedWhileRecording = ")
            .expect("`.began` no longer remembers whether it paused a running recording");
        // …after its own `pause()`, which clears the flag like any other pause.
        let paused = began.find("self.pause()").expect("`.began` no longer pauses the recording");
        assert!(
            remembered > paused,
            "`.began` sets the flag before `pause()`, which then clears it: nothing would ever resume"
        );

        // …and `.ended` resumes on that answer alone, never on `.paused` by
        // itself, and spends the answer so a LATER interruption cannot use it.
        let asked = ended.find("self.interruptedWhileRecording").expect(
            "the end of an interruption resumes a recording without asking whether the interruption paused it",
        );
        let resumed = ended.find("self.resume()").expect("`.ended` no longer resumes at all");
        assert!(asked < resumed, "`.ended` resumes before consulting the flag");
        let spent = ended
            .find("self.interruptedWhileRecording = false")
            .expect("`.ended` leaves the flag set; the next interruption would resume on it");
        assert!(spent < resumed, "the flag must be spent before `resume()` runs");
        assert!(
            !ended.contains(", self.state == .paused {"),
            "`.ended` still acts on any paused recording, including one the user paused"
        );

        // Every path that makes the answer stale clears it: the user pausing
        // (even while the interruption already has), resuming or stopping by
        // hand, and a new recording starting.
        for function in ["func pause(", "func resume(", "func stop(", "private func adopt("] {
            assert!(
                swift_body(src, function).contains("interruptedWhileRecording = false"),
                "{function} leaves a stale interruption flag behind"
            );
        }
        // A pause the user asks for counts even when the recording is already
        // paused by the interruption — so it is cleared ahead of the guard
        // that returns early in exactly that state.
        let pause = swift_body(src, "func pause(");
        assert!(
            pause.find("interruptedWhileRecording = false").unwrap()
                < pause.find("guard state == .recording").expect("pause() lost its guard"),
            "pause() clears the flag only when it was recording, which is when it is already clear"
        );
        // A resume that did not start leaves the recording paused by the
        // interruption, so it must not disarm the resume at its end.
        let resume = swift_body(src, "func resume(");
        assert!(
            resume.find("interruptedWhileRecording = false").unwrap()
                > resume.find("guard recorder.record() else").expect("resume() lost its guard"),
            "resume() clears the flag before knowing the recorder started"
        );
    }

    #[test]
    fn playback_takes_the_session_through_the_arbiter_and_honours_a_refusal() {
        // The same two rules as speech (see the two tests above), for the
        // third owner of the session.
        let src =
            include_str!("../../crates/tauri-plugin-notesage-ios/ios/Sources/AudioPlayer.swift");
        assert!(
            !src.contains("try? AudioSessionArbiter"),
            "AudioPlayer swallows the session refusal; it would play over a recording"
        );
        assert!(
            src.matches("guard activateSession() else").count() >= 2,
            "both the first play and a resume must stop when the session is refused"
        );
        assert!(
            !src.contains(".setCategory(") && !src.contains(".setActive("),
            "AudioPlayer configures the audio session itself instead of asking the arbiter"
        );
        // The hand-over from speech happens where the file is adopted, on
        // the main thread, and before the claim.
        let adopt = swift_body(src, "private func adopt(");
        let yielded = adopt
            .find("AudioSessionArbiter.shared.yieldSpeechForPlayback()")
            .expect("starting playback no longer stops read-aloud");
        let claimed = adopt
            .find("guard activateSession() else")
            .expect("adopt no longer claims the session");
        assert!(yielded < claimed, "the session is claimed before speech has let go of it");
        // Nothing that touches the file may run on the main thread: a
        // download from iCloud can take minutes.
        let start = swift_body(src, "func start(");
        assert!(
            start.contains("AudioPlayer.work.async"),
            "AudioPlayer.start no longer loads the file off the main thread"
        );
    }

    #[test]
    fn a_recording_and_read_aloud_both_stop_playback_on_the_main_thread() {
        let arbiter =
            include_str!("../../crates/tauri-plugin-notesage-ios/ios/Sources/AudioOwner.swift");
        let claim = swift_body(arbiter, "func claim(");
        assert!(
            !claim.contains("AudioPlayer"),
            "AudioSessionArbiter.claim touches AudioPlayer; it runs on the recorder's worker queue"
        );
        let for_recording = swift_body(arbiter, "func yieldSpeechForRecording(");
        assert!(
            for_recording.contains("yieldPlayback()"),
            "starting a recording no longer stops a recording being played back"
        );
        for function in ["func yieldPlayback(", "func yieldSpeechForPlayback("] {
            assert!(
                swift_body(arbiter, function)
                    .contains("dispatchPrecondition(condition: .onQueue(.main))"),
                "{function} no longer asserts it is on the main thread"
            );
        }
        let speech =
            include_str!("../../crates/tauri-plugin-notesage-ios/ios/Sources/SpeechPlayer.swift");
        let activate = swift_body(speech, "private func activateSession(");
        assert!(
            activate.contains("AudioSessionArbiter.shared.yieldPlayback()"),
            "read-aloud no longer stops a recording being played back before it speaks"
        );
    }

    #[test]
    fn playback_remote_commands_answer_only_for_playback() {
        // Targets accumulate on the shared command centre. A past bug had a
        // lock-screen Play during a RECORDING reach the speech player. These
        // handlers check the owner before acting, and are removed by token
        // so they can neither answer for another owner nor remove another
        // owner's handlers.
        let src =
            include_str!("../../crates/tauri-plugin-notesage-ios/ios/Sources/AudioPlayer.swift");
        assert!(
            src.contains("AudioSessionArbiter.shared.owner == .player"),
            "the playback remote commands act without checking that playback owns the session"
        );
        assert!(
            src.contains("command.removeTarget(token)"),
            "the playback remote commands are no longer removed by token"
        );
        assert!(
            !src.contains("removeTarget(nil)"),
            "removeTarget(nil) removes every owner's handlers, not only playback's"
        );
        for command in [
            "playCommand",
            "pauseCommand",
            "togglePlayPauseCommand",
            "skipForwardCommand",
            "skipBackwardCommand",
            "changePlaybackPositionCommand",
        ] {
            assert!(
                src.contains(&format!("addTarget(centre.{command})")),
                "{command} has no handler; the lock screen would show a dead control"
            );
        }
    }

    #[test]
    fn every_audio_command_is_wired_at_every_layer() {
        // A command exists in five places, and missing any one of them fails
        // differently: no Swift method is a runtime rejection on device, no
        // handler entry is "command not found", no desktop stub is a broken
        // desktop build. Source-shape, because nothing short of a device
        // exercises the whole path.
        let app = include_str!("ios_library.rs");
        let handlers = include_str!("../lib.rs");
        let plugin_rust = include_str!("../../crates/tauri-plugin-notesage-ios/src/lib.rs");
        let plugin_swift = include_str!(
            "../../crates/tauri-plugin-notesage-ios/ios/Sources/NotesageIosPlugin.swift"
        );
        let api = include_str!("../../../src/lib/ios-api.ts");
        for (command, rust, swift) in [
            ("ios_audio_play", "audio_play", "audioPlay"),
            ("ios_audio_pause", "audio_pause", "audioPause"),
            ("ios_audio_resume", "audio_resume", "audioResume"),
            ("ios_audio_stop", "audio_stop", "audioStop"),
            ("ios_audio_seek", "audio_seek", "audioSeek"),
            ("ios_audio_skip", "audio_skip", "audioSkip"),
            ("ios_audio_set_rate", "audio_set_rate", "audioSetRate"),
            ("ios_audio_state", "audio_state", "audioState"),
        ] {
            let at = app
                .find(&format!("pub async fn {command}("))
                .unwrap_or_else(|| panic!("{command} not found"));
            let body = &app[at..at + 1400];
            assert!(
                body.contains("ios_only!") || body.contains("is only available on iOS"),
                "{command} has no non-iOS arm, so the desktop build would silently no-op"
            );
            assert_eq!(
                handlers.matches(&format!("            {command},\n")).count(),
                2,
                "{command} must be in BOTH invoke_handler lists (iOS and desktop)"
            );
            assert_eq!(
                plugin_rust.matches(&format!("pub fn {rust}(")).count(),
                2,
                "{rust} needs its iOS implementation AND its desktop stub in the plugin crate"
            );
            assert!(
                plugin_rust.contains(&format!("\"{swift}\"")),
                "the plugin crate never calls the Swift method {swift}"
            );
            assert!(
                plugin_swift.contains(&format!("@objc public func {swift}(_ invoke: Invoke)")),
                "the Swift plugin has no {swift} method"
            );
            assert!(
                api.contains(&format!("\"{command}\"")),
                "src/lib/ios-api.ts has no wrapper for {command}"
            );
        }
        // The one command that takes a path must sanitise it before Swift
        // sees it, like every read.
        let play = &app[app.find("pub async fn ios_audio_play(").unwrap()..];
        assert!(
            play[..500].contains("sanitize_rel_path"),
            "ios_audio_play does not sanitize its path"
        );
    }

    #[test]
    fn every_native_swift_source_is_type_checked_in_ci() {
        // `iOS Native Checks` type-checks an explicit LIST of files. A new
        // source that is not on it is compiled by nothing until the
        // simulator build, and a file the others depend on (the audio player,
        // which the arbiter and the chrome both name) turns the whole step
        // red with "cannot find 'AudioPlayer' in scope".
        let workflow = include_str!("../../../.github/workflows/test.yml");
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(SWIFT_SOURCES);
        let mut checked = 0;
        for entry in std::fs::read_dir(&dir).expect("the plugin's Swift sources are missing") {
            let name = entry.unwrap().file_name().to_string_lossy().into_owned();
            if !name.ends_with(".swift") {
                continue;
            }
            assert!(
                workflow.contains(&format!("{SWIFT_SOURCES}/{name}")),
                "{name} is not in the Swift type-check list in .github/workflows/test.yml"
            );
            checked += 1;
        }
        assert!(checked > 20, "only {checked} Swift sources found; the path is wrong");
    }

    #[test]
    fn the_macos_share_extension_is_localized_too() {
        // The test above reads only the iOS file, so the macOS extension
        // shipped with EVERY string hardcoded English — 17 `L()` calls on
        // iOS, zero on macOS — while the app itself gained 295 translated
        // strings. Nothing caught it because nothing looked.
        //
        // Source-shape assertion for the same reason as its iOS sibling: no
        // XCTest harness exists in this repo (#590).
        let files: [(&str, &str); 3] = [
            ("ShareViewController", include_str!("../../macos/ShareViewController.swift")),
            ("ShareLibraryAccess", include_str!("../../macos/ShareLibraryAccess.swift")),
            ("ShareCapture", include_str!("../../macos/ShareCapture.swift")),
        ];
        // Count CALL SITES, not the helper.
        //
        // The first version of this asserted `src.contains("NSLocalizedString")`
        // — which the private `L()` helper's OWN body satisfies. It passed with
        // every call site removed, and did in fact pass while five failure
        // messages sat hardcoded in English. A test that cannot fail is worse
        // than no test: it is a false assurance someone will rely on.
        for (name, src, min_calls) in [
            (files[0].0, files[0].1, 18usize),
            (files[1].0, files[1].1, 5),
            (files[2].0, files[2].1, 3),
        ] {
            let calls = src.matches("L(\"share.").count();
            assert!(
                calls >= min_calls,
                "{name}.swift routes only {calls} strings through L() (expected >= {min_calls}).\n\
                 A UI string was probably hardcoded back to English."
            );
        }

        // No user-visible literal may be assigned straight to a label, and no
        // failure detail may bypass the table. These are the exact shapes that
        // slipped through: `fail("…")` and `stringValue = "…"`.
        let controller = files[0].1;
        assert!(
            !controller.contains("fail(\""),
            "ShareViewController.swift: a failure detail is hardcoded English.\n\
             Route it through L() and add the key to BOTH .lproj files."
        );
        // `stringValue = ""` CLEARS a label and carries no text, so it is
        // allowed; anything else assigned as a literal is user-visible English.
        for (i, line) in controller.lines().enumerate() {
            if let Some(rest) = line.split_once("stringValue = \"").map(|(_, r)| r) {
                assert!(
                    rest.starts_with('"'),
                    "ShareViewController.swift:{}: a label is assigned a hardcoded\n\
                     English literal. Route it through L() and add the key to BOTH\n\
                     .lproj files.\n  {}",
                    i + 1,
                    line.trim()
                );
            }
        }

        // Every key the macOS surfaces use must exist in BOTH strings files.
        // A key present in code but missing from the table renders as the raw
        // key name on screen, which is worse than English.
        let en = include_str!("../../ios/ShareResources/en.lproj/Localizable.strings");
        let sv = include_str!("../../ios/ShareResources/sv.lproj/Localizable.strings");
        // EVERY key the macOS files use, discovered from the source rather
        // than listed by hand. A hardcoded list only ever checks the keys
        // someone remembered to add to it, and the key added next is exactly
        // the one that will be missing a translation.
        let mut checked = 0usize;
        for (_, src) in files {
            let mut from = 0usize;
            while let Some(rel) = src[from..].find("L(\"share.") {
                let start = from + rel + 2; // past `L(`
                let Some(end_rel) = src[start + 1..].find('"') else { break };
                let key = &src[start..start + 1 + end_rel + 1]; // includes both quotes
                assert!(en.contains(key), "{key} is used in Swift but missing from en.lproj");
                assert!(
                    sv.contains(key),
                    "{key} is used in Swift but missing from sv.lproj — it would\n\
                     render in English inside an otherwise Swedish share sheet"
                );
                checked += 1;
                from = start + 1 + end_rel;
            }
        }
        assert!(checked >= 25, "only {checked} localized keys found — did the L() shape change?");

        // Format specifiers must AGREE between locales. A `%ld` that became
        // `%@` in translation is not a wrong word, it is a crash inside
        // `String(format:)` — and it would only fire for the one user whose
        // language hit that line.
        // Compare VALUE against VALUE. The first version sliced the English
        // value out but then matched it against the whole Swedish LINE — key,
        // quotes and all. It happened not to misfire only because no key
        // contains a `%`, which is luck, not construction, and exactly the
        // "passes for the wrong reason" shape this file keeps producing.
        let value_of = |line: &str| -> Option<String> {
            let (_, rest) = line.split_once("\" = \"")?;
            rest.rsplit_once("\";").map(|(v, _)| v.to_string())
        };
        let specifiers =
            |s: &str| (s.matches("%@").count(), s.matches("%ld").count(), s.matches("%d").count());

        let mut compared = 0usize;
        for line in en.lines() {
            if !line.trim_start().starts_with("\"share.") { continue }
            let Some((key, _)) = line.split_once("\" = \"") else { continue };
            let key = format!("{key}\"");
            let Some(sv_line) = sv.lines().find(|l| l.trim_start().starts_with(&key)) else {
                panic!("{key} is in en.lproj but absent from sv.lproj");
            };
            // PANIC on an unparseable line rather than skipping it.
            //
            // `else { continue }` here was mutation-proven to pass on the very
            // bug this loop exists to catch: drop the trailing `;` from the
            // English line and change the Swedish `%ld` to `%@`, and the pair
            // is silently exempted while 36 other pairs clear the `>= 20`
            // threshold. A malformed line is the MOST likely one to also have
            // a bad specifier — skipping it inverts the test's purpose.
            let (en_val, sv_val) = match (value_of(line), value_of(sv_line)) {
                (Some(a), Some(b)) => (a, b),
                _ => panic!(
                    "{key} could not be parsed as `\"key\" = \"value\";` in one or both\n\
                     locales — a malformed entry is exactly where a bad format\n\
                     specifier hides.\n  en: {line}\n  sv: {sv_line}"
                ),
            };
            assert_eq!(
                specifiers(&en_val),
                specifiers(&sv_val),
                "format specifiers differ between locales for {key}:\n  en: {en_val}\n  sv: {sv_val}\n\
                 String(format:) would crash for whichever language hits that line."
            );
            compared += 1;
        }
        assert!(compared >= 20, "only {compared} key pairs compared — did the .strings shape change?");

        // Declaring the strings is useless if the bundle never carries them.
        let build = include_str!("../../../scripts/build-macos-share-extension.sh");
        assert!(
            build.contains("lproj"),
            "the macOS build does not copy any .lproj into the extension bundle, so\n\
             NSLocalizedString would fall through to the raw key names"
        );
    }

    #[test]
    fn move_sanitizes_the_destination_as_well_as_the_source() {
        // `ios_move_file` is the ONLY command on this surface taking two
        // caller-supplied paths, and it is the one that widened the write
        // surface (#754). The generic sanitizer test above proves a
        // `sanitize_rel_path` call exists; it cannot tell one from two, so a
        // destination of `../../../Documents` would sail through it.
        let src = include_str!("ios_library.rs");
        let start = src.find("pub async fn ios_move_file(").expect("ios_move_file not found");
        let body = &src[start..start + 900];
        assert_eq!(
            body.matches("sanitize_rel_path").count(),
            2,
            "ios_move_file must sanitize BOTH rel_path and dest_dir:\n{body}"
        );
        assert!(
            body.contains("sanitize_rel_path(&dest_dir)"),
            "the destination directory is not sanitized — it could escape the granted root"
        );
    }

    #[test]
    fn move_is_files_only_on_the_native_side() {
        // Matching `ios_delete_file`'s stance. Moving a directory would
        // relocate an arbitrary subtree in one call — a far larger blast
        // radius than anything else on this surface. Rust cannot check the
        // filesystem here, so the guard lives in Swift and this asserts it
        // stayed there.
        let swift = include_str!(
            "../../crates/tauri-plugin-notesage-ios/ios/Sources/LibraryAccess.swift"
        );
        let start = swift.find("static func moveFile(").expect("moveFile not found");
        let body = &swift[start..start + 1400];
        assert!(
            body.contains("Only files can be moved"),
            "moveFile no longer refuses directories:\n{body}"
        );
        assert!(
            body.contains("Destination folder does not exist"),
            "moveFile no longer requires the destination to exist — it would\n\
             silently create one, hiding a second operation behind one name"
        );
    }

    #[test]
    fn file_name_validator_rejects_traversal_and_hidden_names() {
        assert!(sanitize_file_name("").is_err());
        assert!(sanitize_file_name("   ").is_err());
        assert!(sanitize_file_name("a/b").is_err());
        assert!(sanitize_file_name("..").is_err());
        assert!(sanitize_file_name(".").is_err());
        assert!(sanitize_file_name(".hidden.md").is_err());
        assert_eq!(sanitize_file_name("  Note.md  ").unwrap(), "Note.md");
        assert_eq!(sanitize_file_name("Meeting notes.md").unwrap(), "Meeting notes.md");
    }

    #[test]
    fn webcontent_process_crash_recovery_is_installed_on_the_webview() {
        // #587: iOS kills the WebContent process under memory pressure; with
        // no `webViewWebContentProcessDidTerminate` handler the app stays a
        // permanently blank screen that Apple's crash reporting never sees.
        // Same source-shape idiom as the sanitizer tests — no XCTest harness
        // exists in this repo (#590).
        let swift_src = include_str!(
            "../../crates/tauri-plugin-notesage-ios/ios/Sources/NotesageIosPlugin.swift"
        );
        assert!(
            swift_src.contains("webViewWebContentProcessDidTerminate"),
            "the content-process terminate handler is gone — a WebContent \
             kill leaves a permanently blank app"
        );
        assert!(
            swift_src.contains("ContentProcessRecovery.install(on: webView)"),
            "ContentProcessRecovery exists but is never installed on the webview"
        );
    }

    #[test]
    fn share_extension_ui_strings_are_localized() {
        // #653: every user-facing string in the Share Extension must go
        // through NSLocalizedString (the `L(...)` helper) and have a Swedish
        // translation — a hardcoded literal ships an English word into a
        // Swedish share sheet. Source-shape assertion for the same reason as
        // the sanitizer tests: no XCTest harness exists in this repo (#590).
        let swift = include_str!("../../ios/ShareViewController.swift");
        for key in [
            "share.save",
            "share.format",
            "share.savesToInbox",
            "share.nothingToSave",
            // The Document / Link picker for a URL that serves a file (#843).
            "share.formatDocument",
        ] {
            assert!(
                swift.contains(&format!("L(\"{key}\"")),
                "{key} is not used in ShareViewController — a UI string may have been hardcoded"
            );
        }
        let en = include_str!("../../ios/ShareResources/en.lproj/Localizable.strings");
        let sv = include_str!("../../ios/ShareResources/sv.lproj/Localizable.strings");
        let keys_of = |table: &str| -> Vec<String> {
            table
                .lines()
                .filter_map(|line| line.trim().strip_prefix('"'))
                .filter_map(|rest| rest.split('"').next().map(str::to_string))
                .collect()
        };
        let (en_keys, sv_keys) = (keys_of(en), keys_of(sv));
        assert!(!en_keys.is_empty(), "the English strings table failed to parse");
        for key in &en_keys {
            assert!(
                sv_keys.contains(key),
                "{key} has no Swedish translation — it would silently ship in English"
            );
        }
    }

    #[test]
    fn ensure_downloaded_swift_wires_up_the_failed_download_state() {
        // `LibraryAccess.ensureDownloaded` (Swift) can only ever return
        // `.ready`/`.downloading` or throw unless it explicitly reads the
        // iCloud download-error resource key — `DownloadState::Failed` is a
        // real wire value (see the match arms in ios_impl::ensure_downloaded
        // above and tauri_plugin_notesage_ios::DownloadState) that was never
        // actually produced. No XCTest harness exists anywhere in this repo
        // (confirmed by search, issue #590), so this locks the fix at the
        // source level — the same idiom
        // `every_read_command_path_goes_through_the_sanitizer` above already
        // uses for this file's own off-platform (iOS-only) code paths.
        let swift_src = include_str!(
            "../../crates/tauri-plugin-notesage-ios/ios/Sources/LibraryAccess.swift"
        );
        let body_start = swift_src
            .find("static func ensureDownloaded(")
            .expect("ensureDownloaded not found in LibraryAccess.swift");
        let body = &swift_src[body_start..(body_start + 1200).min(swift_src.len())];
        assert!(
            body.contains("ubiquitousItemDownloadingErrorKey") && body.contains(".failed"),
            "ensureDownloaded does not read the iCloud download-error resource key — \
             DownloadState::Failed can never be produced"
        );
    }

    #[test]
    fn stat_file_swift_reads_the_file_size_key() {
        // Locks the fix for issue #616 at the source level (same idiom as
        // `ensure_downloaded_swift_wires_up_the_failed_download_state` — no
        // XCTest harness exists in this repo). If `statFile` stopped reading
        // `.fileSizeKey`, the mobile reader's size guard would silently see
        // `nil`/an error on every call and fail open on every file,
        // regressing straight back to the hang this issue reports.
        let swift_src = include_str!(
            "../../crates/tauri-plugin-notesage-ios/ios/Sources/LibraryAccess.swift"
        );
        let body_start = swift_src
            .find("static func statFile(")
            .expect("statFile not found in LibraryAccess.swift");
        let body = &swift_src[body_start..(body_start + 600).min(swift_src.len())];
        assert!(
            body.contains(".fileSizeKey") && body.contains("fileSize"),
            "statFile does not read the file size resource key"
        );
    }

    #[test]
    fn stat_file_plugin_dispatch_is_wired_up() {
        // Pins the Swift plugin's method name to what the Rust bridge calls
        // (`NotesageIos::stat_file` invokes `"statFile"`) and the response key
        // (`sizeBytes`, decoded by `SizeResponse` in the plugin crate) — a
        // rename on either side would fail silently at runtime with no
        // XCTest harness to catch it.
        let plugin_src = include_str!(
            "../../crates/tauri-plugin-notesage-ios/ios/Sources/NotesageIosPlugin.swift"
        );
        let body_start = plugin_src
            .find("func statFile(")
            .expect("statFile dispatcher not found in NotesageIosPlugin.swift");
        let body = &plugin_src[body_start..(body_start + 300).min(plugin_src.len())];
        assert!(
            body.contains("LibraryAccess.statFile") && body.contains("\"sizeBytes\""),
            "statFile dispatcher does not call LibraryAccess.statFile or resolve a sizeBytes key"
        );
    }
}
