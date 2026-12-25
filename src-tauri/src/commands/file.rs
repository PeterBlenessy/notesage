use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use tauri::Manager;
use tauri_plugin_opener::OpenerExt;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_directory: bool,
    pub children: Option<Vec<FileEntry>>,
    pub hidden: bool,
    /// Files-app-style row metadata (seconds since 1970). Populated by the
    /// iOS library listing (#588) and by the desktop's shallow listing (the
    /// Inbox groups by it); absent on the recursive desktop listing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modified: Option<f64>,
    /// Number of visible children, for DIRECTORIES only. Populated by the iOS
    /// library listing (#684) so folder rows can show a count without one IPC
    /// round trip per row; absent on every desktop path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_count: Option<u32>,
    /// A DIRECTORY the recursive listing could not read (permissions, an
    /// evicted iCloud folder, a vanished mount). Its `children` are empty
    /// because they are unknown, not because the folder is empty; the tree
    /// marks the row so the two do not look alike.
    #[serde(default, skip_serializing_if = "is_false")]
    pub unreadable: bool,
    /// A DIRECTORY the recursive listing did not descend into because it sits
    /// at the depth limit. As with `unreadable`, its empty `children` say
    /// nothing about what is inside.
    #[serde(default, skip_serializing_if = "is_false")]
    pub truncated: bool,
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[tauri::command]
pub async fn read_file(path: String) -> Result<String, String> {
    // Off the async runtime: reading an evicted iCloud file blocks until it
    // has downloaded, and a handful of those at once parked every worker.
    tokio::task::spawn_blocking(move || {
        fs::read_to_string(&path).map_err(|e| format!("Failed to read file {}: {}", path, e))
    })
    .await
    .map_err(|e| format!("Read task failed: {e}"))?
}

#[tauri::command]
pub async fn read_binary_file(path: String) -> Result<Vec<u8>, String> {
    fs::read(&path).map_err(|e| format!("Failed to read file {}: {}", path, e))
}

#[tauri::command]
pub async fn write_file(app: tauri::AppHandle, path: String, content: String) -> Result<(), String> {
    use tauri::Manager;
    let write = || fs::write(&path, &content).map_err(|e| format!("Failed to write file {}: {}", path, e));
    // A save of the open document makes the unsaved text held for the exit
    // older than the file: let the holder know (see `commands::unsaved`).
    // Absent only where the app is built without it (some test harnesses).
    match app.try_state::<super::unsaved::UnsavedDocumentState>() {
        Some(unsaved) => unsaved.write_through(&path, write),
        None => write(),
    }
}

const MAX_DIRECTORY_DEPTH: usize = 50;

/// Subdirectories of `.git/` that are always excluded even when `show_hidden` is true,
/// to prevent performance degradation from thousands of pack/object files.
const GIT_ALWAYS_HIDDEN_CHILDREN: &[&str] = &["objects", "pack", "logs"];

#[tauri::command]
pub async fn list_directory(
    path: String,
    show_hidden: Option<bool>,
    max_depth: Option<usize>,
) -> Result<Vec<FileEntry>, String> {
    // `max_depth` lets a caller that only needs the top level (which folders
    // does the library hold?) ask for exactly that: `0` lists the directory
    // itself and marks each subfolder `truncated` instead of walking it.
    let max_depth = max_depth.unwrap_or(MAX_DIRECTORY_DEPTH).min(MAX_DIRECTORY_DEPTH);
    // A recursive walk of a whole project — off the async runtime.
    tokio::task::spawn_blocking(move || {
        list_directory_recursive(&path, 0, max_depth, show_hidden.unwrap_or(false), false)
    })
    .await
    .map_err(|e| format!("Directory listing task failed: {e}"))?
}

/// Whether a directory entry is a directory, following symlinks (a link to a
/// folder is listed, and descended into, as a folder — as `Path::is_dir`
/// always did here). The entry's own file type comes with the directory read
/// on macOS and Linux, so only a symlink (or an unknown type) costs a `stat`.
fn entry_is_directory(entry: &fs::DirEntry, entry_path: &Path) -> bool {
    match entry.file_type() {
        Ok(file_type) if !file_type.is_symlink() => file_type.is_dir(),
        _ => entry_path.is_dir(),
    }
}

fn list_directory_recursive(
    path: &str,
    depth: usize,
    max_depth: usize,
    show_hidden: bool,
    inside_git: bool,
) -> Result<Vec<FileEntry>, String> {
    let dir_path = Path::new(path);

    if !dir_path.is_dir() {
        return Err(format!("Path is not a directory: {}", path));
    }

    let mut entries = Vec::new();
    let read_dir = fs::read_dir(dir_path)
        .map_err(|e| format!("Failed to read directory {}: {}", path, e))?;

    for entry in read_dir {
        let entry = entry.map_err(|e| format!("Failed to read entry in {}: {}", path, e))?;
        let entry_path = entry.path();
        let file_name = entry.file_name().to_string_lossy().to_string();
        let is_hidden = file_name.starts_with('.');

        // Always exclude .DS_Store
        if file_name == ".DS_Store" {
            continue;
        }

        // Skip hidden files unless show_hidden is enabled
        if is_hidden && !show_hidden {
            continue;
        }

        // Inside .git/, exclude bulk subdirectories (objects, pack, logs)
        if inside_git && GIT_ALWAYS_HIDDEN_CHILDREN.contains(&file_name.as_str()) {
            continue;
        }

        let is_directory = entry_is_directory(&entry, &entry_path);
        let path_str = entry_path.to_string_lossy().to_string();

        let child_inside_git = inside_git || (is_hidden && file_name == ".git");

        let mut unreadable = false;
        let mut truncated = false;
        let children = if is_directory && depth < max_depth {
            match list_directory_recursive(&path_str, depth + 1, max_depth, show_hidden, child_inside_git) {
                Ok(children) => Some(children),
                Err(e) => {
                    log::warn!(target: "notesage::file", "Unreadable directory {}: {}", path_str, e);
                    unreadable = true;
                    Some(Vec::new())
                }
            }
        } else if is_directory {
            // Depth limit reached: the children are not listed, and the entry says so.
            truncated = true;
            Some(Vec::new())
        } else {
            None
        };

        entries.push(FileEntry {
            name: file_name,
            path: path_str,
            is_directory,
            hidden: is_hidden,
            children,
            modified: None,
            child_count: None,
            unreadable,
            truncated,
        });
    }

    // Sort: directories first, then hidden last within each group, then alphabetically
    entries.sort_by(|a, b| {
        match (a.is_directory, b.is_directory) {
            (true, false) => std::cmp::Ordering::Less,
            (false, true) => std::cmp::Ordering::Greater,
            _ => match (a.hidden, b.hidden) {
                (false, true) => std::cmp::Ordering::Less,
                (true, false) => std::cmp::Ordering::Greater,
                _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
            },
        }
    });

    Ok(entries)
}

/// List only files (not directories) at the top level of a directory.
/// No recursive descent — much faster than list_directory for flat file listings.
#[tauri::command]
pub async fn list_files_shallow(path: String, show_hidden: Option<bool>) -> Result<Vec<FileEntry>, String> {
    let dir_path = Path::new(&path);
    let show_hidden = show_hidden.unwrap_or(false);

    let mut entries = Vec::new();
    let read_dir = fs::read_dir(dir_path).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => format!("Path does not exist: {}", path),
        std::io::ErrorKind::NotADirectory => format!("Path is not a directory: {}", path),
        _ => format!("Failed to read directory {}: {}", path, e),
    })?;

    for entry in read_dir {
        let entry = entry.map_err(|e| format!("Failed to read entry in {}: {e}", path))?;
        let entry_path = entry.path();
        let file_name = entry.file_name().to_string_lossy().to_string();
        let is_hidden = file_name.starts_with('.');

        // Always exclude .DS_Store
        if file_name == ".DS_Store" {
            continue;
        }

        // Skip hidden files unless show_hidden is enabled
        if is_hidden && !show_hidden {
            continue;
        }

        // Skip directories entirely
        if entry_path.is_dir() {
            continue;
        }

        entries.push(FileEntry {
            name: file_name,
            path: entry_path.to_string_lossy().to_string(),
            is_directory: false,
            hidden: is_hidden,
            children: None,
            // The desktop Inbox groups its rows by date (Today · Yesterday · …)
            // and keys its header cache on the mtime, so the shallow listing
            // carries it. One `stat` per entry; the recursive listing still
            // leaves it out — a tree of thousands of files would pay for a
            // field nothing there reads.
            modified: entry
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs() as f64),
            child_count: None,
            unreadable: false,
            truncated: false,
        });
    }

    // Sort: hidden last, then alphabetically
    entries.sort_by(|a, b| {
        match (a.hidden, b.hidden) {
            (false, true) => std::cmp::Ordering::Less,
            (true, false) => std::cmp::Ordering::Greater,
            _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
        }
    });

    Ok(entries)
}

#[tauri::command]
pub async fn create_file(path: String) -> Result<(), String> {
    // `create_new`: fail if the path exists. `fs::write` would truncate it,
    // emptying a note that happens to carry the name the user typed.
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .map(|_| ())
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::AlreadyExists => format!("File already exists: {}", path),
            _ => format!("Failed to create file {}: {}", path, e),
        })
}

#[tauri::command]
pub async fn create_directory(path: String) -> Result<(), String> {
    fs::create_dir_all(&path).map_err(|e| format!("Failed to create directory {}: {}", path, e))
}

#[tauri::command]
pub async fn rename_path(old_path: String, new_path: String) -> Result<(), String> {
    // Avoid TOCTOU: instead of checking exists() then renaming, use hard_link which
    // atomically fails if the destination already exists. Fall back to rename for
    // cross-device moves (hard_link doesn't work across filesystems).
    match fs::hard_link(&old_path, &new_path) {
        Ok(()) => {
            // Link created — remove the original
            fs::remove_file(&old_path).map_err(|e| {
                // Clean up the new link on failure
                let _ = fs::remove_file(&new_path);
                format!("Failed to remove original {}: {}", old_path, e)
            })?;
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            Err(format!("Destination already exists: {}", new_path))
        }
        Err(e) if e.kind() == std::io::ErrorKind::CrossesDevices
            || e.raw_os_error() == Some(18) /* EXDEV */ =>
        {
            // Cross-device: hard_link won't work. Check destination via metadata,
            // then rename (which will move across devices on some systems).
            if Path::new(&new_path).exists() {
                return Err(format!("Destination already exists: {}", new_path));
            }
            fs::rename(&old_path, &new_path)
                .map_err(|e| format!("Failed to rename {} to {}: {}", old_path, new_path, e))
        }
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied
            && Path::new(&old_path).is_dir() =>
        {
            // Directories can't be hard-linked. For directories, the exists() check
            // is acceptable since rename won't overwrite a non-empty directory anyway.
            if Path::new(&new_path).exists() {
                return Err(format!("Destination already exists: {}", new_path));
            }
            fs::rename(&old_path, &new_path)
                .map_err(|e| format!("Failed to rename {} to {}: {}", old_path, new_path, e))
        }
        Err(e) => Err(format!("Failed to rename {} to {}: {}", old_path, new_path, e)),
    }
}

/// Move a file or folder to the Trash — recoverable, where `delete_path` is
/// not. The Inbox uses this: throwing away a read-later item should be as
/// safe as it is in Mail. Desktop-only, like the `trash` crate behind it.
#[cfg(not(target_os = "ios"))]
#[tauri::command]
pub async fn trash_path(path: String) -> Result<(), String> {
    // Finder does the work on macOS, and the Inbox usually sits on an iCloud
    // volume — off the async runtime, like the other slow file paths.
    tokio::task::spawn_blocking(move || {
        trash::delete(&path).map_err(|e| format!("Failed to move {path} to the Trash: {e}"))
    })
    .await
    .map_err(|e| format!("Trash task failed: {e}"))?
}

/// Which of `paths` did NOT reach the Trash.
///
/// `delete_all` is tried first: one hop for the whole batch. It fails as a
/// whole (it resolves every path before moving any, so one missing file
/// refuses the lot) and does not say which path was at fault, so on failure
/// each path is retried alone. A path that is no longer there by then was
/// moved by the failed batch call, or was never there; either way there is
/// nothing left for the caller to show, so it does not count as a failure.
#[cfg(not(target_os = "ios"))]
fn trash_many(
    paths: &[String],
    delete_all: impl Fn(&[String]) -> Result<(), String>,
    delete_one: impl Fn(&str) -> Result<(), String>,
    exists: impl Fn(&str) -> bool,
) -> Vec<String> {
    if paths.is_empty() || delete_all(paths).is_ok() {
        return Vec::new();
    }
    let mut failed = Vec::new();
    for path in paths {
        if !exists(path) {
            continue;
        }
        if let Err(e) = delete_one(path) {
            log::warn!("Failed to move {path} to the Trash: {e}");
            failed.push(path.clone());
        }
    }
    failed
}

/// Move several files or folders to the Trash in ONE call, and answer with
/// the paths that could not be moved (empty = all of them went).
///
/// `trash_path` per file meant one blocking round trip to Finder per file,
/// awaited in sequence by the Inbox: trashing a selection of forty took forty
/// of them. Desktop-only, like `trash_path`.
#[cfg(not(target_os = "ios"))]
#[tauri::command]
pub async fn trash_paths(paths: Vec<String>) -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(move || {
        let started = std::time::Instant::now();
        let failed = trash_many(
            &paths,
            |all| trash::delete_all(all).map_err(|e| e.to_string()),
            |one| trash::delete(one).map_err(|e| e.to_string()),
            |one| Path::new(one).symlink_metadata().is_ok(),
        );
        log::info!(
            "[perf:inbox] trash: paths={} failed={} ms={}",
            paths.len(),
            failed.len(),
            started.elapsed().as_millis()
        );
        failed
    })
    .await
    .map_err(|e| format!("Trash task failed: {e}"))
}

#[cfg(all(test, not(target_os = "ios")))]
mod trash_many_tests {
    use super::trash_many;
    use std::cell::RefCell;

    fn paths(names: &[&str]) -> Vec<String> {
        names.iter().map(|n| (*n).to_string()).collect()
    }

    #[test]
    fn a_batch_that_succeeds_is_one_call_and_no_failures() {
        let batch_calls = RefCell::new(0);
        let single_calls = RefCell::new(0);
        let failed = trash_many(
            &paths(&["/a", "/b", "/c"]),
            |all| {
                *batch_calls.borrow_mut() += 1;
                assert_eq!(all.len(), 3);
                Ok(())
            },
            |_| {
                *single_calls.borrow_mut() += 1;
                Ok(())
            },
            |_| true,
        );
        assert!(failed.is_empty());
        assert_eq!(*batch_calls.borrow(), 1);
        assert_eq!(*single_calls.borrow(), 0, "no per-file call when the batch went through");
    }

    #[test]
    fn a_failed_batch_is_retried_per_path_and_reports_only_what_stayed() {
        let tried = RefCell::new(Vec::<String>::new());
        let failed = trash_many(
            &paths(&["/gone-already", "/ok", "/locked"]),
            |_| Err("one of them is missing".to_string()),
            |one| {
                tried.borrow_mut().push(one.to_string());
                if one == "/locked" {
                    Err("permission denied".to_string())
                } else {
                    Ok(())
                }
            },
            |one| one != "/gone-already",
        );
        assert_eq!(failed, paths(&["/locked"]));
        // The path that is no longer there is neither retried nor reported.
        assert_eq!(*tried.borrow(), paths(&["/ok", "/locked"]));
    }

    #[test]
    fn nothing_to_trash_calls_nothing() {
        let failed = trash_many(
            &[],
            |_| panic!("no batch call for an empty list"),
            |_| panic!("no single call for an empty list"),
            |_| true,
        );
        assert!(failed.is_empty());
    }
}

#[tauri::command]
pub async fn delete_path(path: String) -> Result<(), String> {
    let file_path = Path::new(&path);

    if file_path.is_dir() {
        fs::remove_dir_all(&path).map_err(|e| format!("Failed to delete directory {}: {}", path, e))
    } else {
        fs::remove_file(&path).map_err(|e| format!("Failed to delete file {}: {}", path, e))
    }
}

#[tauri::command]
pub async fn path_exists(path: String) -> Result<bool, String> {
    Ok(Path::new(&path).exists())
}

/// On-disk size of a file in bytes, without reading it.
///
/// The recordings scanner's partial-download gate (PRD
/// `2026-09-05-ios-recordings`): iCloud delivers a bundle's manifest and its
/// audio separately, and a truncated `.m4a` decodes silently to a truncated
/// transcript, so the Mac transcribes only once the size on disk equals the
/// byte count the phone wrote at stop time. An evicted iCloud placeholder
/// (`.audio.m4a.icloud` beside a missing `audio.m4a`) is an error here — the
/// caller then asks `icloud_ensure_downloaded` for it.
///
/// So is a DATALESS file, the way current macOS evicts: it exists and reports
/// its full length, so the size gate would pass, but its content is in iCloud
/// and reading it blocks until it has been downloaded again.
#[tauri::command]
pub async fn file_size(path: String) -> Result<u64, String> {
    let meta = fs::metadata(&path).map_err(|e| format!("Failed to stat {path}: {e}"))?;
    if !meta.is_file() {
        return Err(format!("Not a file: {path}"));
    }
    if super::sync::is_dataless(&meta) {
        return Err(format!("File is not downloaded from iCloud: {path}"));
    }
    Ok(meta.len())
}

/// Whether an audio file is there, how big it is, and whether its content is
/// on this machine. Returned by `audio_file_status`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
pub struct AudioFileStatus {
    pub exists: bool,
    pub size: u64,
    /// False for a file evicted to iCloud, in either shape: dataless (exists,
    /// full size, no content) or a `.name.icloud` placeholder beside a
    /// missing file.
    pub local: bool,
}

/// Pure half of `audio_file_status`. `file` is `(size, dataless)` for a
/// regular file that exists.
pub fn classify_audio_file(file: Option<(u64, bool)>) -> AudioFileStatus {
    match file {
        Some((size, dataless)) => AudioFileStatus { exists: true, size, local: !dataless },
        None => AudioFileStatus { exists: false, size: 0, local: false },
    }
}

/// Status of an audio file without reading it (so it never triggers an
/// iCloud download). A missing file is a status, not an error: the frontend
/// asks this to decide between "Downloading from iCloud…" and "ready".
#[tauri::command]
pub async fn audio_file_status(path: String) -> Result<AudioFileStatus, String> {
    let file = fs::metadata(&path)
        .ok()
        .filter(|m| m.is_file())
        .map(|m| (m.len(), super::sync::is_dataless(&m)));
    Ok(classify_audio_file(file))
}

#[tauri::command]
pub async fn copy_file(source: String, destination: String) -> Result<(), String> {
    // Ensure destination parent directory exists (create_dir_all is a no-op if it exists)
    if let Some(parent) = Path::new(&destination).parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create parent directory {}: {}", parent.display(), e))?;
    }
    fs::copy(&source, &destination)
        .map(|_| ())
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => format!("Source file does not exist: {}", source),
            _ => format!("Failed to copy file {} → {}: {}", source, destination, e),
        })
}

#[tauri::command]
pub async fn copy_directory(source: String, destination: String) -> Result<(), String> {
    let src = Path::new(&source);
    let dst = Path::new(&destination);
    // Use create_dir (not create_dir_all) so it fails with AlreadyExists if destination exists
    fs::create_dir(dst).map_err(|e| match e.kind() {
        std::io::ErrorKind::AlreadyExists => format!("Destination already exists: {}", destination),
        _ => format!("Failed to create destination directory {}: {}", destination, e),
    })?;
    copy_dir_recursive(src, dst).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => format!("Source directory does not exist: {}", source),
        std::io::ErrorKind::NotADirectory => format!("Source is not a directory: {}", source),
        _ => format!("Failed to copy directory {} → {}: {}", source, destination, e),
    })
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let entry_type = entry.file_type()?;
        let dest_path = dst.join(entry.file_name());
        if entry_type.is_dir() {
            copy_dir_recursive(&entry.path(), &dest_path)?;
        } else {
            fs::copy(entry.path(), &dest_path)?;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn get_home_dir() -> Result<String, String> {
    dirs::home_dir()
        .map(|p| p.to_string_lossy().to_string())
        .ok_or_else(|| "Could not determine home directory".to_string())
}

/// The user-facing name of this machine — `"Peter's MacBook Pro"` — the label
/// the Mac writes into a recording manifest when it claims or finishes a
/// transcription, so the phone can say *Transcribing on Peter's Mac…*.
///
/// macOS: the computer name from System Settings > General > About (the one
/// Finder and AirDrop show), read with `scutil --get ComputerName` — `NSHost`
/// would give the same string but is deprecated, and the SystemConfiguration
/// call behind `scutil` is not worth a crate for one label. Elsewhere: the
/// hostname with any domain suffix dropped. Never empty — a machine without a
/// name is called "Mac" / "Desktop" rather than "".
#[tauri::command]
pub async fn get_device_name() -> Result<String, String> {
    // A subprocess on macOS; keep it off the IPC thread.
    tokio::task::spawn_blocking(device_name_blocking)
        .await
        .map_err(|e| format!("device name task failed: {e}"))
}

fn device_name_blocking() -> String {
    #[cfg(target_os = "macos")]
    {
        let name = std::process::Command::new("/usr/sbin/scutil")
            .args(["--get", "ComputerName"])
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .filter(|n| !n.is_empty());
        if let Some(name) = name {
            return name;
        }
    }
    hostname_label().unwrap_or_else(|| {
        if cfg!(target_os = "macos") { "Mac" } else { "Desktop" }.to_string()
    })
}

/// `gethostname` with the domain suffix removed (`Peters-MacBook-Pro.local`
/// → `Peters-MacBook-Pro`). `None` when the OS reports nothing usable.
fn hostname_label() -> Option<String> {
    #[cfg(unix)]
    {
        let mut buf = [0u8; 256];
        // SAFETY: the buffer outlives the call and its length is passed
        // alongside it; gethostname NUL-terminates on success.
        let rc = unsafe { libc::gethostname(buf.as_mut_ptr() as *mut libc::c_char, buf.len()) };
        if rc != 0 {
            return None;
        }
        let end = buf.iter().position(|b| *b == 0).unwrap_or(buf.len());
        let raw = String::from_utf8_lossy(&buf[..end]).to_string();
        return strip_domain(&raw);
    }
    #[cfg(not(unix))]
    {
        std::env::var("COMPUTERNAME").ok().and_then(|h| strip_domain(&h))
    }
}

fn strip_domain(hostname: &str) -> Option<String> {
    let label = hostname.split('.').next().unwrap_or("").trim();
    if label.is_empty() { None } else { Some(label.to_string()) }
}

#[tauri::command]
pub async fn reveal_in_finder(app: tauri::AppHandle, path: String) -> Result<(), String> {
    app.opener()
        .reveal_item_in_dir(&path)
        .map_err(|e| format!("Failed to reveal {}: {e}", path))
}

/// Grant the WebView asset-protocol read access to a user-opened workspace root.
///
/// Replaces the old blanket `$HOME/**` static asset scope (audit security H1).
/// The static scope in `tauri.conf.json` now covers only the app's own dirs
/// (`$APPDATA`, `$APPCACHE`, `$RESOURCE`, `$TEMP`, ...); every *user content*
/// root — the Notesage library, opened projects, explorer folders — is granted
/// here at runtime as it is opened (see `useStartWatchers`). Net effect:
/// agent-authored markdown can no longer point an `<img>` at `~/.ssh/id_rsa`
/// (or any home-dir file outside an opened root) and have the WebView fetch it
/// through the `asset:` protocol — the asset reads are NOT covered by the agent
/// Seatbelt profile, which only constrains the agent subprocess.
///
/// Idempotent and recursive: re-granting an already-allowed directory is a
/// no-op (mirrors the watcher's dedup), and nested images / drawing SVGs /
/// viewer files under the root resolve.
#[tauri::command]
pub fn allow_asset_dir(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let dir = Path::new(&path);
    let home = dirs::home_dir();
    validate_asset_dir(dir, home.as_deref())?;
    app.asset_protocol_scope()
        .allow_directory(dir, true)
        .map_err(|e| format!("Failed to allow asset dir '{}': {}", path, e))
}

/// Guard `allow_asset_dir` against re-opening the H1 exfil surface at runtime
/// (security audit MEDIUM). The static `tauri.conf.json` scope is locked down
/// and regression-tested, but `allow_asset_dir` widens the asset-protocol scope
/// at runtime — an unvalidated grant of `/` or `$HOME` would make every file
/// (`.ssh`, `.aws`, browser profiles, sibling projects) `convertFileSrc`-able
/// again. Legitimate callers only ever grant a *content root* (an opened
/// project, the Notesage library, an explorer folder), so we reject:
///   - relative paths and paths containing `..` traversal components
///   - the filesystem root and any ancestor of `$HOME` (incl. `$HOME` itself)
///   - known-sensitive subtrees under `$HOME` (`.ssh`, `.aws`, `.gnupg`,
///     `.config/gcloud`, `Library/Keychains`)
fn validate_asset_dir(dir: &Path, home: Option<&Path>) -> Result<(), String> {
    if !dir.is_absolute() {
        return Err(format!("asset dir must be an absolute path: {}", dir.display()));
    }
    if dir
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(format!("asset dir must not contain '..': {}", dir.display()));
    }
    // Reject the filesystem root outright.
    if dir.parent().is_none() {
        return Err("Refusing to grant the filesystem root as an asset dir".to_string());
    }

    if let Some(home) = home {
        // Reject $HOME itself and any ANCESTOR of $HOME (`/`, `/Users`,
        // `/Users/<me>`) — granting those exposes the whole home dir.
        if home.starts_with(dir) {
            return Err(format!(
                "Refusing to grant '{}' as an asset dir — it is the home directory or an ancestor of it",
                dir.display()
            ));
        }
        // Reject known-sensitive subtrees under $HOME.
        for sensitive in [
            ".ssh",
            ".aws",
            ".gnupg",
            ".config/gcloud",
            "Library/Keychains",
        ] {
            if dir.starts_with(home.join(sensitive)) {
                return Err(format!(
                    "Refusing to grant '{}' as an asset dir — it is a sensitive directory",
                    dir.display()
                ));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    #[tokio::test]
    async fn file_size_reports_the_byte_count_of_a_regular_file() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("audio.m4a");
        fs::write(&path, vec![0u8; 14_703]).unwrap();
        assert_eq!(file_size(path.to_string_lossy().to_string()).await.unwrap(), 14_703);
    }

    #[tokio::test]
    async fn file_size_errors_for_a_missing_file_and_for_a_directory() {
        let dir = TempDir::new().unwrap();
        let missing = dir.path().join("audio.m4a");
        // The iCloud-evicted shape: only the placeholder is on disk.
        fs::write(dir.path().join(".audio.m4a.icloud"), b"plist").unwrap();
        assert!(file_size(missing.to_string_lossy().to_string()).await.is_err());
        assert!(file_size(dir.path().to_string_lossy().to_string()).await.is_err());
    }

    /// A dataless file exists at full size; it must still read as not local,
    /// or the UI offers to transcribe audio that is not on this Mac.
    #[test]
    fn audio_status_reports_an_evicted_file_as_not_local() {
        assert_eq!(
            classify_audio_file(Some((30_000_000, true))),
            AudioFileStatus { exists: true, size: 30_000_000, local: false }
        );
        assert_eq!(
            classify_audio_file(Some((30_000_000, false))),
            AudioFileStatus { exists: true, size: 30_000_000, local: true }
        );
        assert_eq!(classify_audio_file(None), AudioFileStatus { exists: false, size: 0, local: false });
    }

    #[tokio::test]
    async fn audio_file_status_is_a_status_for_missing_files_and_directories_too() {
        let dir = TempDir::new().unwrap();
        let audio = dir.path().join("audio.m4a");
        fs::write(&audio, vec![0u8; 1234]).unwrap();
        let status = audio_file_status(audio.to_string_lossy().to_string()).await.unwrap();
        assert_eq!(status, AudioFileStatus { exists: true, size: 1234, local: true });

        // Only a placeholder on disk: not there, not local, and not an error.
        fs::write(dir.path().join(".gone.m4a.icloud"), b"plist").unwrap();
        let gone = dir.path().join("gone.m4a").to_string_lossy().to_string();
        assert_eq!(
            audio_file_status(gone).await.unwrap(),
            AudioFileStatus { exists: false, size: 0, local: false }
        );
        let as_dir = audio_file_status(dir.path().to_string_lossy().to_string()).await.unwrap();
        assert!(!as_dir.exists);

        // The serialised field names are the contract.
        let json = serde_json::to_value(status).unwrap();
        assert_eq!(json, serde_json::json!({ "exists": true, "size": 1234, "local": true }));
    }

    #[test]
    fn strip_domain_keeps_the_first_label_only() {
        assert_eq!(strip_domain("Peters-MacBook-Pro.local"), Some("Peters-MacBook-Pro".into()));
        assert_eq!(strip_domain("studio"), Some("studio".into()));
        assert_eq!(strip_domain(""), None);
        assert_eq!(strip_domain(".local"), None);
    }

    #[test]
    fn device_name_is_never_empty() {
        assert!(!device_name_blocking().trim().is_empty());
    }

    #[tokio::test]
    async fn list_files_shallow_returns_error_for_nonexistent_path() {
        let result = list_files_shallow("/nonexistent/path/abc123".to_string(), None).await;
        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(err.contains("/nonexistent/path/abc123"), "Error should contain the path: {}", err);
    }

    // --- validate_asset_dir (security audit MEDIUM) ---

    #[test]
    fn validate_asset_dir_allows_content_roots() {
        let home = Path::new("/Users/me");
        // Opened project / library / explorer-folder roots are fine.
        assert!(validate_asset_dir(Path::new("/Users/me/Notesage/projectA"), Some(home)).is_ok());
        assert!(validate_asset_dir(Path::new("/Users/me/Documents/notes"), Some(home)).is_ok());
        assert!(validate_asset_dir(Path::new("/Volumes/ext/stuff"), Some(home)).is_ok());
    }

    #[test]
    fn validate_asset_dir_rejects_home_and_ancestors() {
        let home = Path::new("/Users/me");
        assert!(validate_asset_dir(Path::new("/"), Some(home)).is_err());
        assert!(validate_asset_dir(Path::new("/Users"), Some(home)).is_err());
        assert!(validate_asset_dir(Path::new("/Users/me"), Some(home)).is_err());
    }

    #[test]
    fn validate_asset_dir_rejects_sensitive_subtrees() {
        let home = Path::new("/Users/me");
        for sensitive in [
            "/Users/me/.ssh",
            "/Users/me/.ssh/keys",
            "/Users/me/.aws",
            "/Users/me/.gnupg",
            "/Users/me/.config/gcloud",
            "/Users/me/Library/Keychains",
        ] {
            assert!(
                validate_asset_dir(Path::new(sensitive), Some(home)).is_err(),
                "{} should be rejected",
                sensitive
            );
        }
    }

    #[test]
    fn validate_asset_dir_rejects_relative_and_traversal() {
        let home = Path::new("/Users/me");
        assert!(validate_asset_dir(Path::new("relative/path"), Some(home)).is_err());
        assert!(validate_asset_dir(Path::new("/Users/me/../../etc"), Some(home)).is_err());
    }

    #[tokio::test]
    async fn rename_path_rejects_when_destination_exists() {
        let tmp = TempDir::new().unwrap();
        let src = tmp.path().join("source.txt");
        let dst = tmp.path().join("dest.txt");
        fs::write(&src, "source content").unwrap();
        fs::write(&dst, "dest content").unwrap();

        let result = rename_path(
            src.to_string_lossy().to_string(),
            dst.to_string_lossy().to_string(),
        ).await;

        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(err.contains("already exists"), "Error should mention 'already exists': {}", err);
        // Verify destination was NOT overwritten
        assert_eq!(fs::read_to_string(&dst).unwrap(), "dest content");
    }

    #[tokio::test]
    async fn rename_path_succeeds_for_valid_rename() {
        let tmp = TempDir::new().unwrap();
        let src = tmp.path().join("source.txt");
        let dst = tmp.path().join("renamed.txt");
        fs::write(&src, "hello").unwrap();

        let result = rename_path(
            src.to_string_lossy().to_string(),
            dst.to_string_lossy().to_string(),
        ).await;

        assert!(result.is_ok());
        assert!(!src.exists());
        assert_eq!(fs::read_to_string(&dst).unwrap(), "hello");
    }

    #[tokio::test]
    async fn rename_path_works_for_directories() {
        let tmp = TempDir::new().unwrap();
        let src = tmp.path().join("srcdir");
        let dst = tmp.path().join("dstdir");
        fs::create_dir(&src).unwrap();
        fs::write(src.join("file.txt"), "content").unwrap();

        let result = rename_path(
            src.to_string_lossy().to_string(),
            dst.to_string_lossy().to_string(),
        ).await;

        assert!(result.is_ok());
        assert!(!src.exists());
        assert_eq!(fs::read_to_string(dst.join("file.txt")).unwrap(), "content");
    }

    #[tokio::test]
    async fn copy_directory_rejects_when_destination_exists() {
        let tmp = TempDir::new().unwrap();
        let src = tmp.path().join("src");
        let dst = tmp.path().join("dst");
        fs::create_dir(&src).unwrap();
        fs::create_dir(&dst).unwrap();

        let result = copy_directory(
            src.to_string_lossy().to_string(),
            dst.to_string_lossy().to_string(),
        ).await;

        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(err.contains("already exists"), "Error should mention 'already exists': {}", err);
    }

    #[tokio::test]
    async fn copy_file_returns_error_for_nonexistent_source() {
        let tmp = TempDir::new().unwrap();
        let src = tmp.path().join("nonexistent.txt");
        let dst = tmp.path().join("dest.txt");

        let result = copy_file(
            src.to_string_lossy().to_string(),
            dst.to_string_lossy().to_string(),
        ).await;

        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(err.contains(&src.to_string_lossy().to_string()), "Error should contain source path: {}", err);
    }

    #[tokio::test]
    async fn create_file_error_includes_path() {
        // Try to create a file in a nonexistent directory
        let result = create_file("/nonexistent/dir/file.txt".to_string()).await;
        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(err.contains("/nonexistent/dir/file.txt"), "Error should contain the path: {}", err);
    }

    #[tokio::test]
    async fn create_file_refuses_to_replace_an_existing_file() {
        // `fs::write` truncates: creating a note under the name of one that
        // already exists used to empty the existing note.
        let tmp = TempDir::new().unwrap();
        let existing = tmp.path().join("ideas.md");
        fs::write(&existing, "my notes").unwrap();

        let result = create_file(existing.to_string_lossy().to_string()).await;

        assert_eq!(fs::read_to_string(&existing).unwrap(), "my notes");
        let err = result.expect_err("creating over an existing file must fail");
        assert!(err.starts_with("File already exists:"), "unexpected error: {}", err);
    }

    #[tokio::test]
    async fn create_file_creates_an_empty_file() {
        let tmp = TempDir::new().unwrap();
        let path = tmp.path().join("new.md");

        create_file(path.to_string_lossy().to_string()).await.unwrap();

        assert_eq!(fs::read_to_string(&path).unwrap(), "");
    }

    // --- Hidden file visibility tests ---

    fn create_test_tree(tmp: &TempDir) {
        // Regular files/dirs
        fs::write(tmp.path().join("readme.md"), "hello").unwrap();
        fs::write(tmp.path().join("notes.txt"), "world").unwrap();
        fs::create_dir(tmp.path().join("docs")).unwrap();
        fs::write(tmp.path().join("docs/guide.md"), "guide").unwrap();

        // Hidden files/dirs
        fs::write(tmp.path().join(".gitignore"), "node_modules").unwrap();
        fs::write(tmp.path().join(".DS_Store"), "junk").unwrap();
        fs::create_dir_all(tmp.path().join(".git/objects")).unwrap();
        fs::create_dir_all(tmp.path().join(".git/pack")).unwrap();
        fs::create_dir_all(tmp.path().join(".git/logs")).unwrap();
        fs::create_dir_all(tmp.path().join(".git/refs")).unwrap();
        fs::write(tmp.path().join(".git/config"), "[core]").unwrap();
        fs::write(tmp.path().join(".git/HEAD"), "ref: refs/heads/main").unwrap();
        fs::create_dir(tmp.path().join(".notesage")).unwrap();
        fs::write(tmp.path().join(".notesage/project.json"), "{}").unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn list_directory_marks_an_unreadable_subfolder() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = TempDir::new().unwrap();
        let locked = tmp.path().join("locked");
        fs::create_dir(&locked).unwrap();
        fs::write(locked.join("secret.md"), "x").unwrap();
        fs::create_dir(tmp.path().join("empty")).unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        // root reads through the mode bits; nothing to assert in that case.
        let enforced = fs::read_dir(&locked).is_err();

        let entries = list_directory(tmp.path().to_string_lossy().to_string(), None, None).await;
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
        let entries = entries.unwrap();
        if !enforced {
            return;
        }

        let locked_entry = entries.iter().find(|e| e.name == "locked").unwrap();
        assert!(locked_entry.unreadable, "an unreadable folder must be marked");
        assert!(!locked_entry.truncated);
        assert_eq!(locked_entry.children.as_ref().map(Vec::len), Some(0));
        // A folder that really is empty stays unmarked.
        let empty_entry = entries.iter().find(|e| e.name == "empty").unwrap();
        assert!(!empty_entry.unreadable);
        assert!(!empty_entry.truncated);
    }

    /// The whole listing, serialized, for a tree with every kind of entry the
    /// walk treats specially: a symlink to a folder (listed and descended into
    /// as a folder), a symlink to a file, a dangling symlink (a file), and a
    /// folder that cannot be read. Pins the output shape across the move to a
    /// blocking task and the switch from `is_dir()` to the entry's file type.
    #[cfg(unix)]
    #[tokio::test]
    async fn list_directory_output_is_unchanged_for_symlinks_and_unreadable_folders() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let tmp = TempDir::new().unwrap();
        let root = tmp.path();
        fs::write(root.join("a.md"), "a").unwrap();
        fs::create_dir(root.join("docs")).unwrap();
        fs::write(root.join("docs/guide.md"), "guide").unwrap();
        symlink(root.join("docs"), root.join("link-dir")).unwrap();
        symlink(root.join("a.md"), root.join("link-file")).unwrap();
        symlink(root.join("missing"), root.join("broken")).unwrap();
        let locked = root.join("locked");
        fs::create_dir(&locked).unwrap();
        fs::write(locked.join("secret.md"), "x").unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        // root reads through the mode bits; the expectation follows suit.
        let enforced = fs::read_dir(&locked).is_err();

        let entries = list_directory(root.to_string_lossy().to_string(), None, None).await;
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
        let actual = serde_json::to_value(entries.unwrap()).unwrap();

        let p = |rel: &str| root.join(rel).to_string_lossy().to_string();
        let file = |name: &str, rel: &str| {
            serde_json::json!({
                "name": name, "path": p(rel), "is_directory": false, "children": null, "hidden": false
            })
        };
        let locked_entry = if enforced {
            serde_json::json!({
                "name": "locked", "path": p("locked"), "is_directory": true,
                "children": [], "hidden": false, "unreadable": true
            })
        } else {
            serde_json::json!({
                "name": "locked", "path": p("locked"), "is_directory": true,
                "children": [file("secret.md", "locked/secret.md")], "hidden": false
            })
        };
        let expected = serde_json::json!([
            {
                "name": "docs", "path": p("docs"), "is_directory": true,
                "children": [file("guide.md", "docs/guide.md")], "hidden": false
            },
            {
                "name": "link-dir", "path": p("link-dir"), "is_directory": true,
                "children": [file("guide.md", "link-dir/guide.md")], "hidden": false
            },
            locked_entry,
            file("a.md", "a.md"),
            file("broken", "broken"),
            file("link-file", "link-file"),
        ]);
        assert_eq!(actual, expected);
    }

    #[cfg(unix)]
    #[test]
    fn entry_is_directory_follows_symlinks_like_path_is_dir() {
        use std::os::unix::fs::symlink;
        let tmp = TempDir::new().unwrap();
        let root = tmp.path();
        fs::write(root.join("file.md"), "a").unwrap();
        fs::create_dir(root.join("dir")).unwrap();
        symlink(root.join("dir"), root.join("to-dir")).unwrap();
        symlink(root.join("file.md"), root.join("to-file")).unwrap();
        symlink(root.join("nowhere"), root.join("dangling")).unwrap();

        let mut seen = 0;
        for entry in fs::read_dir(root).unwrap() {
            let entry = entry.unwrap();
            let path = entry.path();
            assert_eq!(entry_is_directory(&entry, &path), path.is_dir(), "{}", path.display());
            seen += 1;
        }
        assert_eq!(seen, 5);
    }

    /// `read_file` must not block the async worker it was called on. A FIFO
    /// stands in for an evicted iCloud file: opening it blocks until a writer
    /// appears. On a single-threaded runtime the writer is only released once
    /// this task gets to run again — which it cannot while the read is parked
    /// on the worker itself.
    #[cfg(unix)]
    #[tokio::test]
    async fn read_file_does_not_block_the_async_worker() {
        use std::os::unix::ffi::OsStrExt;
        use std::time::Duration;
        let tmp = TempDir::new().unwrap();
        let fifo = tmp.path().join("slow.md");
        let c_path = std::ffi::CString::new(fifo.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(c_path.as_ptr(), 0o600) }, 0);

        let (go_tx, go_rx) = std::sync::mpsc::channel::<()>();
        let writer_path = fifo.clone();
        let writer = std::thread::spawn(move || {
            // Without the fix the signal never comes; write anyway after the
            // timeout so the test fails instead of hanging.
            let released = go_rx.recv_timeout(Duration::from_secs(3)).is_ok();
            fs::write(&writer_path, "arrived").unwrap();
            released
        });

        let read = tokio::spawn(read_file(fifo.to_string_lossy().to_string()));
        for _ in 0..5 {
            tokio::task::yield_now().await;
        }
        let _ = go_tx.send(());

        assert_eq!(read.await.unwrap().unwrap(), "arrived");
        assert!(writer.join().unwrap(), "the worker was parked inside read_file");
    }

    #[tokio::test]
    async fn read_file_keeps_its_error_message() {
        let err = read_file("/definitely/not/here.md".to_string()).await.unwrap_err();
        assert!(err.starts_with("Failed to read file /definitely/not/here.md: "), "{err}");
    }

    #[tokio::test]
    async fn list_directory_with_depth_zero_lists_the_top_level_without_walking_it() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join("Project/deep/deeper")).unwrap();
        std::fs::write(tmp.path().join("Project/deep/deeper/a.md"), "x").unwrap();
        std::fs::write(tmp.path().join("note.md"), "x").unwrap();

        let entries = list_directory(tmp.path().to_string_lossy().to_string(), None, Some(0))
            .await
            .unwrap();

        let project = entries.iter().find(|e| e.name == "Project").expect("the folder is listed");
        assert!(project.is_directory);
        assert!(project.truncated, "a folder that was not walked says so");
        assert_eq!(project.children.as_ref().map(|c| c.len()), Some(0));
        assert!(entries.iter().any(|e| e.name == "note.md" && !e.is_directory));
    }

    #[tokio::test]
    async fn list_directory_marks_folders_cut_off_by_the_depth_limit() {
        let tmp = TempDir::new().unwrap();
        fs::create_dir_all(tmp.path().join("a/b/c")).unwrap();
        fs::write(tmp.path().join("a/b/c/deep.md"), "x").unwrap();

        let root = tmp.path().to_string_lossy().to_string();
        let entries = list_directory_recursive(&root, 0, 1, false, false).unwrap();
        let a = entries.iter().find(|e| e.name == "a").unwrap();
        assert!(!a.truncated, "a was listed");
        let b = a.children.as_ref().unwrap().iter().find(|e| e.name == "b").unwrap();
        assert!(b.truncated, "b sits at the depth limit and was not listed");
        assert!(!b.unreadable);
        assert_eq!(b.children.as_ref().map(Vec::len), Some(0));
    }

    #[test]
    fn file_entry_omits_the_markers_unless_set() {
        let mut entry = FileEntry {
            name: "docs".to_string(),
            path: "/p/docs".to_string(),
            is_directory: true,
            children: Some(Vec::new()),
            hidden: false,
            modified: None,
            child_count: None,
            unreadable: false,
            truncated: false,
        };
        let plain = serde_json::to_value(&entry).unwrap();
        assert!(plain.get("unreadable").is_none());
        assert!(plain.get("truncated").is_none());

        entry.unreadable = true;
        let marked = serde_json::to_value(&entry).unwrap();
        assert_eq!(marked["unreadable"], serde_json::json!(true));
    }

    #[tokio::test]
    async fn list_directory_hides_dotfiles_by_default() {
        let tmp = TempDir::new().unwrap();
        create_test_tree(&tmp);

        let entries = list_directory(tmp.path().to_string_lossy().to_string(), None, None).await.unwrap();
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();

        assert!(names.contains(&"readme.md"));
        assert!(names.contains(&"notes.txt"));
        assert!(names.contains(&"docs"));
        assert!(!names.contains(&".gitignore"), "dotfiles should be hidden by default");
        assert!(!names.contains(&".git"), "dot-directories should be hidden by default");
        assert!(!names.contains(&".DS_Store"), ".DS_Store should always be hidden");
    }

    #[tokio::test]
    async fn list_directory_shows_dotfiles_when_enabled() {
        let tmp = TempDir::new().unwrap();
        create_test_tree(&tmp);

        let entries = list_directory(tmp.path().to_string_lossy().to_string(), Some(true), None).await.unwrap();
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();

        assert!(names.contains(&"readme.md"));
        assert!(names.contains(&".gitignore"), "dotfiles should be visible when show_hidden=true");
        assert!(names.contains(&".git"), ".git dir should be visible");
        assert!(names.contains(&".notesage"), ".notesage dir should be visible");
        assert!(!names.contains(&".DS_Store"), ".DS_Store should always be excluded");
    }

    #[tokio::test]
    async fn list_directory_excludes_git_bulk_subdirs() {
        let tmp = TempDir::new().unwrap();
        create_test_tree(&tmp);

        let entries = list_directory(tmp.path().to_string_lossy().to_string(), Some(true), None).await.unwrap();
        let git_entry = entries.iter().find(|e| e.name == ".git").unwrap();
        let git_children: Vec<&str> = git_entry.children.as_ref().unwrap().iter().map(|e| e.name.as_str()).collect();

        assert!(git_children.contains(&"config"), ".git/config should be visible");
        assert!(git_children.contains(&"HEAD"), ".git/HEAD should be visible");
        assert!(git_children.contains(&"refs"), ".git/refs should be visible");
        assert!(!git_children.contains(&"objects"), ".git/objects should be excluded");
        assert!(!git_children.contains(&"pack"), ".git/pack should be excluded");
        assert!(!git_children.contains(&"logs"), ".git/logs should be excluded");
    }

    #[tokio::test]
    async fn file_entry_hidden_flag_is_set_correctly() {
        let tmp = TempDir::new().unwrap();
        create_test_tree(&tmp);

        let entries = list_directory(tmp.path().to_string_lossy().to_string(), Some(true), None).await.unwrap();

        for entry in &entries {
            if entry.name.starts_with('.') {
                assert!(entry.hidden, "{} should have hidden=true", entry.name);
            } else {
                assert!(!entry.hidden, "{} should have hidden=false", entry.name);
            }
        }
    }

    #[tokio::test]
    async fn hidden_entries_sorted_after_regular_entries() {
        let tmp = TempDir::new().unwrap();
        create_test_tree(&tmp);

        let entries = list_directory(tmp.path().to_string_lossy().to_string(), Some(true), None).await.unwrap();

        // Find the boundary between regular and hidden entries (within each group: dirs then files)
        let dirs: Vec<&FileEntry> = entries.iter().filter(|e| e.is_directory).collect();
        let files: Vec<&FileEntry> = entries.iter().filter(|e| !e.is_directory).collect();

        // Within directories: regular dirs before hidden dirs
        let first_hidden_dir = dirs.iter().position(|e| e.hidden);
        if let Some(pos) = first_hidden_dir {
            for d in &dirs[..pos] {
                assert!(!d.hidden, "regular dirs should come before hidden dirs");
            }
            for d in &dirs[pos..] {
                assert!(d.hidden, "hidden dirs should come after regular dirs");
            }
        }

        // Within files: regular files before hidden files
        let first_hidden_file = files.iter().position(|e| e.hidden);
        if let Some(pos) = first_hidden_file {
            for f in &files[..pos] {
                assert!(!f.hidden, "regular files should come before hidden files");
            }
            for f in &files[pos..] {
                assert!(f.hidden, "hidden files should come after regular files");
            }
        }
    }

    #[tokio::test]
    async fn list_files_shallow_respects_show_hidden() {
        let tmp = TempDir::new().unwrap();
        create_test_tree(&tmp);

        // Default: no hidden files
        let entries = list_files_shallow(tmp.path().to_string_lossy().to_string(), None).await.unwrap();
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        assert!(names.contains(&"readme.md"));
        assert!(!names.contains(&".gitignore"));
        assert!(!names.contains(&".DS_Store"));

        // With show_hidden: includes dotfiles (except .DS_Store)
        let entries = list_files_shallow(tmp.path().to_string_lossy().to_string(), Some(true)).await.unwrap();
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        assert!(names.contains(&"readme.md"));
        assert!(names.contains(&".gitignore"));
        assert!(!names.contains(&".DS_Store"), ".DS_Store should always be excluded");
    }
}
