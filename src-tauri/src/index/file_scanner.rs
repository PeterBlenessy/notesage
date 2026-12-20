use std::collections::HashSet;
use std::path::{Path, PathBuf};

/// Extensions the app opens as markdown documents. The same three the
/// frontend maps to its `markdown` file type (`EXTENSION_MAP` in
/// `src/lib/file-utils.ts`); matched without regard to case, so `NOTE.MD` is
/// a markdown document like `note.md`.
const MARKDOWN_EXTENSIONS: &[&str] = &["md", "markdown", "mdx"];

/// Text file extensions for FTS-only indexing (non-markdown files).
const TEXT_EXTENSIONS: &[&str] = &[
    "txt", "text", "log", "json", "yaml", "yml", "toml", "xml", "html", "htm", "css", "js",
    "ts", "tsx", "jsx", "py", "rb", "rs", "go", "java", "c", "cpp", "h", "hpp", "swift",
    "kt", "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd", "sql", "r", "lua", "pl",
    "ini", "cfg", "conf", "env", "csv",
];

/// Directories that contain metadata, config, or non-user-content — never index.
pub(crate) const SKIP_DIRS: &[&str] = &[
    "node_modules", "target", "dist", "build",
    // Skill & agent directories (contain SKILL.md, agent .md, not user notes)
    "bundled-skills", "bundled-agents", "skills", "agents",
    // Source code / build artifacts
    "src-tauri", "src", "public",
    // Package manager / tooling
    ".cargo", ".rustup", "__pycache__", ".venv", "venv",
];

/// Returns true if any component of the path starts with '.' — indicating
/// the file lives inside a dotfolder (e.g. `.git/`, `.ssh/`, `.config/`).
///
/// `.notesage` is deliberately excluded from this check so that
/// `.notesage/research/` files remain indexable (both via `scan_files` and
/// via the watcher-triggered `reindex_file` path).
pub(crate) fn has_dotfolder_component(path: &str) -> bool {
    Path::new(path).components().any(|c| {
        if let std::path::Component::Normal(name) = c {
            let s = name.to_string_lossy();
            s.starts_with('.') && s != ".notesage"
        } else {
            false
        }
    })
}

/// True for a markdown document: indexed with its tags, mentions, headings
/// and tasks, and a source in the link graph.
pub(crate) fn is_markdown_path(path: &str) -> bool {
    Path::new(path).extension().is_some_and(|ext| {
        let ext = ext.to_string_lossy().to_lowercase();
        MARKDOWN_EXTENSIONS.contains(&ext.as_str())
    })
}

/// `file_name` without its markdown extension (whatever its case), or
/// unchanged when it has none. Used for the title a document without a
/// heading falls back to.
pub(crate) fn strip_markdown_extension(file_name: &str) -> &str {
    if !is_markdown_path(file_name) {
        return file_name;
    }
    match file_name.rfind('.') {
        Some(dot) => &file_name[..dot],
        None => file_name,
    }
}

/// Check if a file extension is indexable.
pub(crate) fn is_indexable(path: &str) -> bool {
    if is_markdown_path(path) {
        return true;
    }
    if let Some(ext) = Path::new(path).extension() {
        let ext_str = ext.to_string_lossy().to_lowercase();
        TEXT_EXTENSIONS.contains(&ext_str.as_str())
    } else {
        false
    }
}

/// Recursively scan a directory for indexable files.
/// Only indexes user content — skips metadata, config, skill/agent, and build directories.
///
/// A directory in `exclude` is not entered, at any depth and including `dir`
/// itself. The global pass passes the registered projects here: their files
/// belong to the projects' own databases.
///
/// Listing only: nothing is read, so an evicted iCloud file is listed like
/// any other and is not downloaded.
pub(crate) fn scan_files(dir: &Path, exclude: &HashSet<PathBuf>, files: &mut Vec<PathBuf>) {
    if exclude.contains(dir) {
        return;
    }
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return,
    };

    for entry in entries.flatten() {
        let path = entry.path();
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();

        // Skip hidden except .notesage
        if name.starts_with('.') && name != ".notesage" {
            continue;
        }

        if path.is_dir() {
            // Skip non-content directories
            if SKIP_DIRS.contains(&name.as_str()) {
                continue;
            }
            // For .notesage, only scan research/ subdirectory (user research notes)
            if name == ".notesage" {
                let research_dir = path.join("research");
                if research_dir.is_dir() {
                    scan_files(&research_dir, exclude, files);
                }
                continue;
            }
            scan_files(&path, exclude, files);
        } else if is_indexable(&path.to_string_lossy()) {
            files.push(path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn markdown_extensions_match_whatever_their_case() {
        for path in ["/l/a.md", "/l/A.MD", "/l/a.Md", "/l/a.markdown", "/l/a.MARKDOWN", "/l/a.mdx"] {
            assert!(is_markdown_path(path), "{}", path);
            assert!(is_indexable(path), "{}", path);
        }
        for path in ["/l/a.txt", "/l/md", "/l/a.md.bak", "/l/a.mdown", "/l/notes.md/a.png"] {
            assert!(!is_markdown_path(path), "{}", path);
        }
        // Other text stays indexable as text, and binaries stay out.
        assert!(is_indexable("/l/page.HTML"));
        assert!(!is_indexable("/l/photo.png"));
        assert!(!is_indexable("/l/paper.pdf"));
    }

    #[test]
    fn the_markdown_extension_is_stripped_for_the_fallback_title() {
        assert_eq!(strip_markdown_extension("note.md"), "note");
        assert_eq!(strip_markdown_extension("NOTE.MD"), "NOTE");
        assert_eq!(strip_markdown_extension("a.b.markdown"), "a.b");
        assert_eq!(strip_markdown_extension("page.mdx"), "page");
        assert_eq!(strip_markdown_extension("notes.txt"), "notes.txt");
        assert_eq!(strip_markdown_extension("README"), "README");
    }

    #[test]
    fn a_scan_does_not_enter_an_excluded_directory() {
        let tmp = tempfile::Builder::new().prefix("notesage_scan_").tempdir().unwrap();
        let root = tmp.path();
        for rel in ["loose.md", "Inbox/clip.md", "Work/a.md", "Work/sub/b.md", "Area/Deep/c.md", "Area/d.md"] {
            let path = root.join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, "x").unwrap();
        }
        let scan = |exclude: &[PathBuf]| -> Vec<String> {
            let exclude: HashSet<PathBuf> = exclude.iter().cloned().collect();
            let mut files = Vec::new();
            scan_files(root, &exclude, &mut files);
            let mut names: Vec<String> = files
                .iter()
                .map(|p| p.strip_prefix(root).unwrap().to_string_lossy().to_string())
                .collect();
            names.sort();
            names
        };

        assert_eq!(scan(&[]).len(), 6);
        // A project at the top level and one nested deeper are both skipped.
        assert_eq!(
            scan(&[root.join("Work"), root.join("Area/Deep")]),
            vec!["Area/d.md", "Inbox/clip.md", "loose.md"]
        );
        // The scanned directory itself being excluded yields nothing.
        assert!(scan(&[root.to_path_buf()]).is_empty());
    }
}
