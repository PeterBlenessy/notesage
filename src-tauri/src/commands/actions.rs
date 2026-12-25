use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;

/// Convert millisecond timestamp to ISO 8601 string.
fn millis_to_iso(ms: i64) -> String {
    let secs = ms / 1000;
    let nanos = ((ms % 1000) * 1_000_000) as u32;
    if let Some(dt) = chrono::DateTime::from_timestamp(secs, nanos) {
        dt.to_rfc3339()
    } else {
        String::new()
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "lowercase")]
pub enum ActionSourceType {
    Task,
    Comment,
    Agent,
    Goal,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "lowercase")]
pub enum ActionStatus {
    Open,
    Done,
    Delegated,
    Pending,
    Running,
    Completed,
    Error,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct ActionItem {
    pub id: String,
    pub source_type: ActionSourceType,
    pub status: ActionStatus,
    pub text: String,
    pub file_path: String,
    pub line_number: Option<u32>,
    pub project_name: Option<String>,
    pub project_root: Option<String>,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
    pub metadata: Option<serde_json::Value>,
}

/// Scan for action items. Currently only scans comments (JSON sidecar files).
/// Task and goal scanning is handled by the SQLite document index
/// (index_tasks, index_goals commands).
#[tauri::command]
pub async fn scan_actions(
    paths: Vec<String>,
    #[allow(unused)] since: Option<u64>,
) -> Result<Vec<ActionItem>, String> {
    let mut items: Vec<ActionItem> = Vec::new();

    for root_path in &paths {
        let root = Path::new(root_path);
        if !root.is_dir() {
            continue;
        }

        let project_name = read_project_name(root);
        scan_comments(root, root_path, &project_name, &mut items);
    }

    Ok(items)
}

fn read_project_name(root: &Path) -> Option<String> {
    let meta_path = root.join(".notesage/project.json");
    if let Ok(content) = fs::read_to_string(&meta_path) {
        if let Ok(json) = serde_json::from_str::<serde_json::Value>(&content) {
            return json.get("name").and_then(|v| v.as_str()).map(|s| s.to_string());
        }
    }
    None
}

/// Load the doc-index.json for a project root, returning UUID → file path map.
fn load_doc_index(root: &Path) -> std::collections::HashMap<String, String> {
    let index_path = root.join(".notesage/doc-index.json");
    if let Ok(content) = fs::read_to_string(&index_path) {
        if let Ok(json) = serde_json::from_str::<serde_json::Value>(&content) {
            if let Some(entries) = json.get("entries").and_then(|v| v.as_object()) {
                return entries.iter()
                    .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                    .collect();
            }
        }
    }
    std::collections::HashMap::new()
}

fn scan_comments(
    root: &Path,
    project_root: &str,
    project_name: &Option<String>,
    items: &mut Vec<ActionItem>,
) {
    let comments_dir = root.join(".notesage/comments");
    if !comments_dir.is_dir() {
        return;
    }

    let entries = match fs::read_dir(&comments_dir) {
        Ok(e) => e,
        Err(_) => return,
    };

    // Load document index to resolve UUIDs → file paths
    let doc_index = load_doc_index(root);

    for entry in entries.flatten() {
        let path = entry.path();
        let name_str = entry.file_name().to_string_lossy().to_string();

        if !name_str.ends_with(".json") {
            continue;
        }

        let content = match fs::read_to_string(&path) {
            Ok(c) => c,
            Err(_) => continue,
        };

        let comments: Vec<serde_json::Value> = match serde_json::from_str(&content) {
            Ok(c) => c,
            Err(_) => continue,
        };

        let document_id = name_str.trim_end_matches(".json");

        // Resolve the document's actual file path from the index
        let resolved_file_path = doc_index.get(document_id).cloned();

        // A scan only reads. It used to delete a sidecar whose indexed
        // document was missing, and to drop comments whose anchor text was
        // not a substring of the raw Markdown. Both destroyed live comments:
        // doc-index.json goes stale when a document is renamed or moved, and
        // an anchor is the editor's plain text, which differs from the file
        // wherever it crosses formatting, an escape or a paragraph break.
        if let Some(ref resolved) = resolved_file_path {
            if !Path::new(resolved).exists() {
                // Leave the entries out: the only path known for them cannot
                // be opened. They are listed again once the index is rebuilt.
                continue;
            }
        }

        for comment in &comments {
            let status_str = comment.get("status")
                .and_then(|v| v.as_str())
                .unwrap_or("open");

            // Skip resolved comments
            if status_str == "resolved" {
                continue;
            }

            let comment_id = comment.get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("");

            let body = comment.get("body")
                .and_then(|v| v.as_str())
                .unwrap_or("");

            let anchor_text = comment.get("anchorText")
                .and_then(|v| v.as_str())
                .unwrap_or("");

            let display_text = if !body.is_empty() {
                body.chars().take(120).collect::<String>()
            } else {
                anchor_text.chars().take(120).collect::<String>()
            };

            let reply_count = comment.get("replies")
                .and_then(|v| v.as_array())
                .map(|a| a.len())
                .unwrap_or(0);

            let created_at = comment.get("createdAt")
                .and_then(|v| v.as_i64())
                .map(millis_to_iso);

            let mapped_status = match status_str {
                "delegated" => ActionStatus::Delegated,
                "done" => ActionStatus::Done,
                _ => ActionStatus::Open,
            };

            let mut metadata = serde_json::Map::new();
            metadata.insert("commentId".to_string(), serde_json::Value::String(comment_id.to_string()));
            metadata.insert("documentId".to_string(), serde_json::Value::String(document_id.to_string()));
            if reply_count > 0 {
                metadata.insert("replyCount".to_string(), serde_json::Value::Number(serde_json::Number::from(reply_count)));
            }

            // Use the resolved file path (from doc-index.json) instead of the JSON sidecar path
            let file_path = resolved_file_path.clone()
                .unwrap_or_else(|| path.to_string_lossy().to_string());

            items.push(ActionItem {
                id: format!("comment:{}:{}", document_id, comment_id),
                source_type: ActionSourceType::Comment,
                status: mapped_status,
                text: display_text,
                file_path,
                line_number: None,
                project_name: project_name.clone(),
                project_root: Some(project_root.to_string()),
                created_at,
                updated_at: None,
                metadata: Some(serde_json::Value::Object(metadata)),
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    const DOC_ID: &str = "11111111-2222-3333-4444-555555555555";

    /// A project with one document, its comment sidecar and a doc-index entry
    /// that points `DOC_ID` at `indexed_path`. Returns the sidecar path.
    fn project_with_comments(
        root: &Path,
        doc_name: &str,
        doc_content: &str,
        indexed_path: &Path,
        comments: &serde_json::Value,
    ) -> std::path::PathBuf {
        fs::create_dir_all(root.join(".notesage/comments")).unwrap();
        fs::write(root.join(doc_name), doc_content).unwrap();
        let index = serde_json::json!({
            "entries": { DOC_ID: indexed_path.to_string_lossy() }
        });
        fs::write(root.join(".notesage/doc-index.json"), index.to_string()).unwrap();
        let sidecar = root.join(".notesage/comments").join(format!("{DOC_ID}.json"));
        fs::write(&sidecar, serde_json::to_string_pretty(comments).unwrap()).unwrap();
        sidecar
    }

    fn comment(id: &str, anchor: &str, status: &str) -> serde_json::Value {
        serde_json::json!({
            "id": id,
            "anchorText": anchor,
            "body": format!("body of {id}"),
            "status": status,
            "createdAt": 1_700_000_000_000_i64,
            "replies": [],
        })
    }

    async fn scan(root: &Path) -> Vec<ActionItem> {
        scan_actions(vec![root.to_string_lossy().to_string()], None)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn scan_keeps_a_comment_whose_anchor_is_not_in_the_raw_markdown() {
        // The anchor is the editor's plain text; on disk the same words carry
        // Markdown syntax, so the anchor is not a substring of the file.
        let tmp = TempDir::new().unwrap();
        let doc = tmp.path().join("a.md");
        let comments = serde_json::json!([comment("c1", "The quick brown", "open")]);
        let sidecar =
            project_with_comments(tmp.path(), "a.md", "The **quick** brown fox\n", &doc, &comments);
        let before = fs::read_to_string(&sidecar).unwrap();

        let items = scan(tmp.path()).await;

        assert_eq!(fs::read_to_string(&sidecar).unwrap(), before, "sidecar must be untouched");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].id, format!("comment:{DOC_ID}:c1"));
        assert_eq!(items[0].file_path, doc.to_string_lossy());
    }

    #[tokio::test]
    async fn scan_does_not_rewrite_a_sidecar_to_drop_some_of_its_comments() {
        // One anchor is in the raw file, two are not (a paragraph break, and a
        // resolved comment on formatted text): the sidecar used to be
        // rewritten with only the first.
        let tmp = TempDir::new().unwrap();
        let doc = tmp.path().join("a.md");
        let comments = serde_json::json!([
            comment("c1", "plain words", "open"),
            comment("c2", "first\nsecond", "open"),
            comment("c3", "a link", "resolved"),
        ]);
        let sidecar = project_with_comments(
            tmp.path(),
            "a.md",
            "plain words\n\nfirst\n\nsecond\n\n[a](http://x) link\n",
            &doc,
            &comments,
        );
        let before = fs::read_to_string(&sidecar).unwrap();

        let items = scan(tmp.path()).await;

        assert_eq!(fs::read_to_string(&sidecar).unwrap(), before, "sidecar must be untouched");
        let ids: Vec<String> = items.iter().map(|i| i.id.clone()).collect();
        assert_eq!(
            ids,
            vec![format!("comment:{DOC_ID}:c1"), format!("comment:{DOC_ID}:c2")],
            "open comments are listed, the resolved one is not"
        );
    }

    #[tokio::test]
    async fn scan_keeps_the_sidecar_of_a_document_the_index_no_longer_finds() {
        // The document was renamed; doc-index.json still names the old path.
        let tmp = TempDir::new().unwrap();
        let stale = tmp.path().join("a.md");
        let comments = serde_json::json!([comment("c1", "words", "open")]);
        let sidecar = project_with_comments(tmp.path(), "b.md", "words\n", &stale, &comments);
        let before = fs::read_to_string(&sidecar).unwrap();

        let items = scan(tmp.path()).await;

        assert!(sidecar.exists(), "a scan must never delete a comment sidecar");
        assert_eq!(fs::read_to_string(&sidecar).unwrap(), before);
        // Its entries are left out: the only path known for them cannot be opened.
        assert!(items.is_empty());
    }
}
