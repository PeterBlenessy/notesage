use serde::{Deserialize, Serialize};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, State};

use super::hf_account::{self, HfAccount};
use super::local_inference::LocalInferenceState;
use super::model_providers::llm_download::{self, is_gguf, partial_path};
use super::transcribe::model_download::Tuning;

// Re-export submodule types so existing `use super::model_management::*` paths keep working.
pub use super::model_providers::binary_resolution::{
    DiagnosticFile, LocalAIDiagnostics,
    find_available_port, resolve_llama_server_binary,
    collect_local_ai_diagnostics, check_llama_server_available,
};
pub use super::model_providers::hf_search::{
    extract_quantization, search_huggingface_models, fetch_hf_model_details,
};

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct LocalModelInfo {
    pub id: String,
    pub name: String,
    pub filename: String,
    pub size_bytes: u64,
    pub ram_required_bytes: u64,
    pub downloaded: bool,
    pub description: String,
    pub huggingface_url: String,
    #[serde(default)]
    pub is_custom: bool,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub supports_fim: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub organization: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub license: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parameters: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub architecture: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_length: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quantization: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hf_repo_id: Option<String>,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub supports_tool_calling: bool,
    #[serde(default)]
    pub supports_thinking: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking_tags: Option<ThinkingTags>,
    #[serde(default)]
    pub supports_vision: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mmproj_filename: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mmproj_url: Option<String>,
    #[serde(default)]
    pub mmproj_size_bytes: Option<u64>,
    #[serde(default)]
    pub multilingual: bool,
    #[serde(default)]
    pub recommended_for: Vec<String>,
    /// Optional ID of a smaller model in the same family that can serve as a
    /// speculative-decoding draft. See `CatalogEntry::draft_model_id`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draft_model_id: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct ThinkingTags {
    pub open: String,
    pub close: String,
}

/// A model entry in the catalog (curated or custom).
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct CatalogEntry {
    pub id: String,
    pub name: String,
    pub filename: String,
    pub size_bytes: u64,
    pub ram_required_bytes: u64,
    pub description: String,
    pub huggingface_url: String,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub supports_fim: bool,
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub organization: Option<String>,
    #[serde(default)]
    pub license: Option<String>,
    #[serde(default)]
    pub parameters: Option<String>,
    #[serde(default)]
    pub architecture: Option<String>,
    #[serde(default)]
    pub context_length: Option<u64>,
    #[serde(default)]
    pub quantization: Option<String>,
    #[serde(default)]
    pub hf_repo_id: Option<String>,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub supports_tool_calling: bool,
    #[serde(default)]
    pub supports_thinking: bool,
    #[serde(default)]
    pub thinking_tags: Option<ThinkingTags>,
    #[serde(default)]
    pub supports_vision: bool,
    #[serde(default)]
    pub mmproj_filename: Option<String>,
    #[serde(default)]
    pub mmproj_url: Option<String>,
    #[serde(default)]
    pub mmproj_size_bytes: Option<u64>,
    #[serde(default)]
    pub multilingual: bool,
    #[serde(default)]
    pub recommended_for: Vec<String>,
    /// Optional ID of a smaller model in the same family that can serve as a
    /// speculative-decoding draft (llama.cpp `--model-draft`). The draft model
    /// generates candidate tokens that the main model verifies in parallel,
    /// giving a 1.5-2x speedup on long outputs. The draft MUST share the same
    /// tokenizer as the main model (so practically: same family, same
    /// architecture). Only populated for pairings where the speedup is worth
    /// the extra RAM — typically main ≥ 7B paired with a ≤ 2B draft.
    #[serde(default)]
    pub draft_model_id: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct SystemMemoryInfo {
    pub total_bytes: u64,
    pub available_bytes: u64,
}

// ---------------------------------------------------------------------------
// Model registry — loaded from JSON catalog + user custom models
// ---------------------------------------------------------------------------

/// Bundled catalog embedded at compile time.
static BUNDLED_CATALOG: &str = include_str!("../../model-catalog.json");

/// Load the curated model catalog.
fn load_curated_catalog() -> Vec<CatalogEntry> {
    serde_json::from_str(BUNDLED_CATALOG).unwrap_or_default()
}

/// Load user custom models from `~/.notesage/models/llm/custom-models.json`.
fn load_custom_models(models_dir: &std::path::Path) -> Vec<CatalogEntry> {
    let path = models_dir.join("custom-models.json");
    if let Ok(content) = std::fs::read_to_string(&path) {
        serde_json::from_str(&content).unwrap_or_default()
    } else {
        Vec::new()
    }
}

/// Save user custom models.
fn save_custom_models(models_dir: &std::path::Path, models: &[CatalogEntry]) -> Result<(), String> {
    let path = models_dir.join("custom-models.json");
    let json = serde_json::to_string_pretty(models)
        .map_err(|e| format!("Failed to serialize custom models: {}", e))?;
    std::fs::write(&path, json)
        .map_err(|e| format!("Failed to write custom models: {}", e))?;
    Ok(())
}

/// Get all models (curated + custom), marking custom entries. Public for model_metadata module.
pub fn get_all_models_pub(models_dir: &std::path::Path) -> Vec<(CatalogEntry, bool)> {
    get_all_models(models_dir)
}

/// Get all models (curated + custom), marking custom entries.
fn get_all_models(models_dir: &std::path::Path) -> Vec<(CatalogEntry, bool)> {
    let mut all: Vec<(CatalogEntry, bool)> = load_curated_catalog()
        .into_iter()
        .map(|e| (e, false))
        .collect();
    let custom = load_custom_models(models_dir);
    for entry in custom {
        // Skip duplicates (custom with same id as curated)
        if all.iter().any(|(e, _)| e.id == entry.id) {
            continue;
        }
        all.push((entry, true));
    }
    all
}

/// Find a model entry by ID across curated + custom catalogs.
pub fn find_model_entry(models_dir: &std::path::Path, model_id: &str) -> Option<CatalogEntry> {
    get_all_models(models_dir)
        .into_iter()
        .find(|(e, _)| e.id == model_id)
        .map(|(e, _)| e)
}

// ---------------------------------------------------------------------------
// System memory
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn get_system_memory() -> Result<SystemMemoryInfo, String> {
    use sysinfo::System;
    let sys = System::new_with_specifics(
        sysinfo::RefreshKind::nothing().with_memory(sysinfo::MemoryRefreshKind::everything()),
    );
    Ok(SystemMemoryInfo {
        total_bytes: sys.total_memory(),
        available_bytes: sys.available_memory(),
    })
}

// ---------------------------------------------------------------------------
// Model listing
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn list_local_models(
    state: State<'_, LocalInferenceState>,
) -> Result<Vec<LocalModelInfo>, String> {
    let models_dir = state.models_dir();
    std::fs::create_dir_all(models_dir)
        .map_err(|e| format!("Failed to create models directory: {}", e))?;

    let models = get_all_models(models_dir)
        .into_iter()
        .map(|(entry, is_custom)| {
            let path = models_dir.join(&entry.filename);
            LocalModelInfo {
                id: entry.id,
                name: entry.name,
                filename: entry.filename,
                size_bytes: entry.size_bytes,
                ram_required_bytes: entry.ram_required_bytes,
                downloaded: path.exists(),
                description: entry.description,
                huggingface_url: entry.huggingface_url,
                is_custom,
                source: if is_custom { "Custom".to_string() } else { entry.source },
                supports_fim: entry.supports_fim,
                author: entry.author,
                organization: entry.organization,
                license: entry.license,
                parameters: entry.parameters,
                architecture: entry.architecture,
                context_length: entry.context_length,
                quantization: entry.quantization,
                hf_repo_id: entry.hf_repo_id,
                category: entry.category,
                supports_tool_calling: entry.supports_tool_calling,
                supports_thinking: entry.supports_thinking,
                thinking_tags: entry.thinking_tags,
                supports_vision: entry.supports_vision,
                mmproj_filename: entry.mmproj_filename,
                mmproj_url: entry.mmproj_url,
                mmproj_size_bytes: entry.mmproj_size_bytes,
                multilingual: entry.multilingual,
                recommended_for: entry.recommended_for,
                draft_model_id: entry.draft_model_id,
            }
        })
        .collect();

    Ok(models)
}

// ---------------------------------------------------------------------------
// Model download
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn download_local_model(
    app: AppHandle,
    state: State<'_, LocalInferenceState>,
    model_id: String,
) -> Result<(), String> {
    let models_dir = state.models_dir();
    let entry = find_model_entry(models_dir, &model_id)
        .ok_or_else(|| format!("Unknown model: {}", model_id))?;

    let cancel = Arc::new(AtomicBool::new(false));
    if !state.register_download(&model_id, cancel.clone()) {
        return Err(format!("Model '{}' is already being downloaded", model_id));
    }

    let result = download_model_inner(&app, models_dir, &entry, &cancel).await;

    state.unregister_download(&model_id);

    result
}

async fn download_model_inner(
    app: &AppHandle,
    models_dir: &std::path::Path,
    entry: &CatalogEntry,
    cancel: &Arc<AtomicBool>,
) -> Result<(), String> {
    // Throttled inside the download engine (about ten a second).
    let mut on_progress = |downloaded: u64, total: u64| {
        let _ = app.emit(
            "local-model-download-progress",
            serde_json::json!({
                "model": entry.id,
                "downloaded": downloaded,
                // The catalogue's size when the server announced none.
                "total": if total > 0 { total } else { entry.size_bytes }
            }),
        );
    };
    llm_download::download_model_files(
        models_dir,
        entry,
        cancel,
        hf_account::global(),
        Tuning::default(),
        &mut on_progress,
    )
    .await?;

    // Auto-parse GGUF header and cache metadata (Task 9)
    if is_gguf(&entry.filename) {
        super::model_metadata::parse_and_cache_gguf_for_model(&entry.id, &models_dir.join(&entry.filename));
    }
    Ok(())
}

/// Delete partial downloads nothing can continue: of a custom model that has
/// been removed, or of a file the catalogue no longer lists. The partial
/// download of a model that is still offered is kept, since continuing it is
/// the point. Run once at startup; returns the names removed.
pub fn remove_unresumable_partial_files(models_dir: &std::path::Path) -> Vec<String> {
    let mut filenames = Vec::new();
    for (entry, _) in get_all_models(models_dir) {
        filenames.push(entry.filename);
        filenames.extend(entry.mmproj_filename);
    }
    llm_download::remove_unresumable_partial_files(models_dir, &filenames)
}

/// Remove what a download of `filename` left unfinished. Not while that
/// download is running: it is still writing the file.
fn remove_partial_download(state: &LocalInferenceState, model_id: &str, filename: &str) {
    if !state.is_downloading(model_id) {
        let _ = crate::commands::transcribe::model_download::discard_partial_blocking(&partial_path(
            state.models_dir(),
            filename,
        ));
    }
}

#[tauri::command]
pub async fn cancel_local_model_download(
    state: State<'_, LocalInferenceState>,
    model_id: String,
) -> Result<(), String> {
    if state.cancel_download(&model_id) {
        Ok(())
    } else {
        Err(format!("No active download for model '{}'", model_id))
    }
}

#[tauri::command]
pub async fn delete_local_model(
    state: State<'_, LocalInferenceState>,
    model_id: String,
) -> Result<(), String> {
    if state.is_active_model(&model_id).await {
        return Err("Cannot delete the currently active model. Stop the server first.".to_string());
    }

    let models_dir = state.models_dir();
    let entry = find_model_entry(models_dir, &model_id)
        .ok_or_else(|| format!("Unknown model: {}", model_id))?;

    let path = models_dir.join(&entry.filename);
    if path.exists() {
        std::fs::remove_file(&path)
            .map_err(|e| format!("Failed to delete model: {}", e))?;
        log::info!(target: "notesage::local_ai", "Deleted model '{}'", model_id);
    }
    remove_partial_download(&state, &model_id, &entry.filename);

    Ok(())
}

// ---------------------------------------------------------------------------
// Custom model management
// ---------------------------------------------------------------------------

/// What a custom model URL must be, said to the user when it is not.
const CUSTOM_URL_HELP: &str = "Enter the https:// download URL of a .gguf file, for example https://huggingface.co/<owner>/<repo>/resolve/main/<file>.gguf";

/// Check a custom model URL and return the URL to download from and the
/// name of the file.
///
/// Any `https` host is allowed (only the Hugging Face token is restricted to
/// Hugging Face); the path has to name a `.gguf` file, whatever query
/// follows it. A Hugging Face link to the file's page (`/blob/`) is turned
/// into the link to the file (`/resolve/`): the page is HTML, which the
/// download would then reject as not being a model.
fn custom_model_url(raw: &str) -> Result<(String, String), String> {
    let help = || CUSTOM_URL_HELP.to_string();
    let mut url = url::Url::parse(raw.trim()).map_err(|_| help())?;
    if url.scheme() != "https" || url.host_str().is_none() {
        return Err(help());
    }
    if hf_account::is_hf_url(url.as_str()) {
        let segments: Vec<String> = url
            .path_segments()
            .map(|s| s.map(str::to_string).collect())
            .unwrap_or_default();
        if segments.get(2).map(String::as_str) == Some("blob") {
            let mut path = segments;
            path[2] = "resolve".to_string();
            url.set_path(&path.join("/"));
        }
    }
    let segment = url.path_segments().and_then(|mut s| s.next_back()).unwrap_or("");
    // Decoded, so the name on disk (and the id derived from it) is the
    // file's own name; a decoded separator must not get into a path.
    let filename = urlencoding::decode(segment)
        .map(|name| name.into_owned())
        .unwrap_or_else(|_| segment.to_string());
    let stem_len = filename.len().saturating_sub(".gguf".len());
    if !is_gguf(&filename)
        || stem_len == 0
        || filename.starts_with('.')
        || filename.contains(['/', '\\', '\0'])
    {
        return Err(help());
    }
    Ok((url.to_string(), filename))
}

/// The size of the file at `url`, from a HEAD request made as `account`
/// when the URL is a Hugging Face one. 0 when it cannot be told: the model
/// can still be added, and the download finds out.
async fn probe_size(account: &HfAccount, client: &reqwest::Client, url: &str) -> u64 {
    match account.send(client.head(url)).await {
        Ok(response) if response.status().is_success() => response
            .headers()
            .get(reqwest::header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.trim().parse::<u64>().ok())
            .or_else(|| response.content_length())
            .unwrap_or(0),
        _ => 0,
    }
}

#[tauri::command]
pub async fn add_custom_local_model(
    state: State<'_, LocalInferenceState>,
    name: String,
    url: String,
    supports_tool_calling: Option<bool>,
    supports_thinking: Option<bool>,
    supports_vision: Option<bool>,
    multilingual: Option<bool>,
    supports_fim: Option<bool>,
    author: Option<String>,
    architecture: Option<String>,
    context_length: Option<u64>,
    license: Option<String>,
    base_model: Option<String>,
) -> Result<LocalModelInfo, String> {
    let (url, filename) = custom_model_url(&url)?;

    // Derive ID from filename (lowercase, stripped of extension)
    let id = filename
        .replace(".gguf", "")
        .to_lowercase()
        .replace(' ', "-");

    let models_dir = state.models_dir();

    // Check for duplicate IDs
    if find_model_entry(models_dir, &id).is_some() {
        return Err(format!("A model with ID '{}' already exists", id));
    }

    std::fs::create_dir_all(models_dir)
        .map_err(|e| format!("Failed to create models directory: {}", e))?;

    // Probe the URL to get file size (HEAD request)
    let size_bytes = match hf_account::client_builder()
        .timeout(std::time::Duration::from_secs(15))
        .build()
    {
        Ok(client) => probe_size(hf_account::global(), &client, &url).await,
        Err(_) => 0,
    };

    // Try to derive hf_repo_id from URL
    let hf_repo_id = super::model_metadata::repo_id_from_url(&url);

    // Build a useful description from capabilities and metadata
    let mut desc_parts: Vec<&str> = Vec::new();
    if let Some(ref bm) = base_model {
        // Extract org from base_model like "google/gemma-4-E4B-it" → "Google"
        if let Some(org) = bm.split('/').next() {
            let capitalized = org.chars().next().map(|c| c.to_uppercase().to_string()).unwrap_or_default()
                + &org[1..];
            desc_parts.push(Box::leak(capitalized.into_boxed_str()));
        }
    } else if let Some(ref a) = author {
        desc_parts.push(Box::leak(a.clone().into_boxed_str()));
    }
    let mut caps: Vec<&str> = Vec::new();
    if supports_vision.unwrap_or(false) { caps.push("vision"); }
    if supports_thinking.unwrap_or(false) { caps.push("thinking"); }
    if supports_tool_calling.unwrap_or(false) { caps.push("tool calling"); }
    if supports_fim.unwrap_or(false) { caps.push("code completion"); }
    if !caps.is_empty() {
        let joined = caps.join(", ");
        desc_parts.push(Box::leak(format!("with {}", joined).into_boxed_str()));
    }
    let description = if desc_parts.is_empty() {
        "Custom model".to_string()
    } else {
        format!("{}.", desc_parts.join(". ").trim_end_matches('.'))
    };

    let quant = extract_quantization(&filename);

    let entry = CatalogEntry {
        id: id.clone(),
        name: name.clone(),
        filename: filename.clone(),
        size_bytes,
        ram_required_bytes: (size_bytes as f64 * 1.3) as u64,
        description,
        huggingface_url: url,
        source: "Custom".to_string(),
        supports_fim: supports_fim.unwrap_or(false),
        author,
        organization: base_model.as_ref().and_then(|bm| bm.split('/').next().map(|s| s.to_string())),
        license,
        parameters: None,
        architecture,
        context_length,
        quantization: if quant != "Unknown" { Some(quant) } else { None },
        hf_repo_id,
        category: None,
        supports_tool_calling: supports_tool_calling.unwrap_or(false),
        supports_thinking: supports_thinking.unwrap_or(false),
        thinking_tags: None,
        supports_vision: supports_vision.unwrap_or(false),
        mmproj_filename: None,
        mmproj_url: None,
        mmproj_size_bytes: None,
        multilingual: multilingual.unwrap_or(false),
        recommended_for: vec![],
        draft_model_id: None,
    };

    let mut custom = load_custom_models(models_dir);
    custom.push(entry.clone());
    save_custom_models(models_dir, &custom)?;

    log::info!(target: "notesage::local_ai", "Added custom model '{}' ({})", name, id);

    Ok(LocalModelInfo {
        id: entry.id,
        name: entry.name,
        filename: entry.filename,
        size_bytes: entry.size_bytes,
        ram_required_bytes: entry.ram_required_bytes,
        downloaded: false,
        description: entry.description,
        huggingface_url: entry.huggingface_url,
        is_custom: true,
        source: "Custom".to_string(),
        supports_fim: false,
        author: entry.author,
        organization: entry.organization,
        license: entry.license,
        parameters: entry.parameters,
        architecture: entry.architecture,
        context_length: entry.context_length,
        quantization: entry.quantization,
        hf_repo_id: entry.hf_repo_id,
        category: entry.category,
        supports_tool_calling: entry.supports_tool_calling,
        supports_thinking: entry.supports_thinking,
        thinking_tags: entry.thinking_tags,
        supports_vision: entry.supports_vision,
        mmproj_filename: entry.mmproj_filename,
        mmproj_url: entry.mmproj_url,
        mmproj_size_bytes: entry.mmproj_size_bytes,
        multilingual: entry.multilingual,
        recommended_for: entry.recommended_for,
        draft_model_id: entry.draft_model_id,
    })
}

#[tauri::command]
pub async fn remove_custom_local_model(
    state: State<'_, LocalInferenceState>,
    model_id: String,
) -> Result<(), String> {
    // Don't allow removing curated models
    let curated = load_curated_catalog();
    if curated.iter().any(|e| e.id == model_id) {
        return Err("Cannot remove a built-in model".to_string());
    }

    // Check if it's the active model
    if state.is_active_model(&model_id).await {
        return Err("Cannot remove the currently active model. Stop the server first.".to_string());
    }

    let models_dir = state.models_dir();

    // Delete the model file if downloaded
    if let Some(entry) = find_model_entry(models_dir, &model_id) {
        let path = models_dir.join(&entry.filename);
        if path.exists() {
            std::fs::remove_file(&path)
                .map_err(|e| format!("Failed to delete model file: {}", e))?;
        }
        remove_partial_download(&state, &model_id, &entry.filename);
    }

    // Remove from custom-models.json
    let mut custom = load_custom_models(models_dir);
    custom.retain(|e| e.id != model_id);
    save_custom_models(models_dir, &custom)?;

    log::info!(target: "notesage::local_ai", "Removed custom model '{}'", model_id);
    Ok(())
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_custom_model_url_must_be_https_and_name_a_gguf_file() {
        // What the app itself builds (`hf_search` download URLs), and what
        // Hugging Face's own "copy download link" gives.
        for (url, filename) in [
            (
                "https://huggingface.co/bartowski/google_gemma-4-E4B-it-GGUF/resolve/main/google_gemma-4-E4B-it-Q4_K_M.gguf",
                "google_gemma-4-E4B-it-Q4_K_M.gguf",
            ),
            (
                "https://huggingface.co/owner/repo/resolve/main/model-Q4_K_M.gguf?download=true",
                "model-Q4_K_M.gguf",
            ),
            ("https://huggingface.co/owner/repo/resolve/main/sub/dir/model.gguf", "model.gguf"),
            ("https://huggingface.co/owner/repo/resolve/main/MODEL.GGUF", "MODEL.GGUF"),
            // Any https host: only the token is restricted to Hugging Face.
            ("https://models.example.com/files/model-Q8_0.gguf", "model-Q8_0.gguf"),
            ("https://example.com:8443/m.gguf#fragment", "m.gguf"),
        ] {
            let (stored, name) = custom_model_url(url).unwrap_or_else(|e| panic!("{url}: {e}"));
            assert_eq!(name, filename, "{url}");
            assert_eq!(stored, url, "{url}");
        }

        // Pasted with whitespace around it.
        let (stored, _) = custom_model_url("  https://huggingface.co/o/r/resolve/main/m.gguf\n").unwrap();
        assert_eq!(stored, "https://huggingface.co/o/r/resolve/main/m.gguf");

        // A name with a space, as the search results give it and as a
        // browser encodes it: the same file name, and so the same model id.
        let (stored, name) = custom_model_url("https://huggingface.co/o/r/resolve/main/my model.gguf").unwrap();
        assert_eq!(name, "my model.gguf");
        assert_eq!(stored, "https://huggingface.co/o/r/resolve/main/my%20model.gguf");
        let (_, name) = custom_model_url("https://huggingface.co/o/r/resolve/main/my%20model.gguf").unwrap();
        assert_eq!(name, "my model.gguf");

        for bad in [
            "",
            "model.gguf",
            "not a url",
            // Not https.
            "http://huggingface.co/owner/repo/resolve/main/model.gguf",
            "ftp://example.com/model.gguf",
            "file:///Users/me/model.gguf",
            // Not a .gguf file (these used to pass for merely mentioning
            // Hugging Face).
            "https://huggingface.co/owner/repo",
            "https://huggingface.co/owner/repo/resolve/main/model.safetensors",
            "https://huggingface.co/owner/repo/resolve/main/model.bin?file=model.gguf",
            "https://example.com/huggingface.co",
            "https://example.com/.gguf",
            "https://example.com/dir.gguf/",
            // A separator smuggled into the file name.
            "https://example.com/..%2F..%2Fevil.gguf",
            "https://example.com/a%5Cb.gguf",
        ] {
            assert_eq!(custom_model_url(bad), Err(CUSTOM_URL_HELP.to_string()), "{bad}");
        }
    }

    #[test]
    fn a_hugging_face_page_link_becomes_the_file_link() {
        let (stored, name) =
            custom_model_url("https://huggingface.co/owner/repo/blob/main/model-Q4_K_M.gguf").unwrap();
        assert_eq!(stored, "https://huggingface.co/owner/repo/resolve/main/model-Q4_K_M.gguf");
        assert_eq!(name, "model-Q4_K_M.gguf");
        // Only on Hugging Face, and only in that position.
        let (stored, _) = custom_model_url("https://example.com/owner/repo/blob/main/model.gguf").unwrap();
        assert_eq!(stored, "https://example.com/owner/repo/blob/main/model.gguf");
        let (stored, _) = custom_model_url("https://huggingface.co/owner/repo/resolve/main/blob/model.gguf").unwrap();
        assert_eq!(stored, "https://huggingface.co/owner/repo/resolve/main/blob/model.gguf");
    }

    #[tokio::test]
    async fn the_size_probe_is_made_as_the_signed_in_user() {
        use super::super::hf_account::test_support::{account_for, serve, MockResponse};

        let server = serve(|request| {
            if request.header("authorization") == Some("Bearer good") {
                MockResponse::bytes(200, vec![0u8; 12_345])
            } else {
                MockResponse::status(401)
            }
        });
        let client = hf_account::client_builder().no_proxy().build().unwrap();
        let url = format!("{}/owner/gated/resolve/main/model.gguf", server.origin);

        let account = account_for(&server, Some("good"));
        assert_eq!(probe_size(&account, &client, &url).await, 12_345);
        let request = server.requests().pop().unwrap();
        assert_eq!(request.method, "HEAD");
        assert_eq!(request.header("authorization"), Some("Bearer good"));

        // Refused, or unreachable: unknown, and adding the model goes on.
        let anonymous = account_for(&server, None);
        assert_eq!(probe_size(&anonymous, &client, &url).await, 0);
        assert_eq!(probe_size(&account, &client, "http://127.0.0.1:1/model.gguf").await, 0);
    }

    #[test]
    fn partial_downloads_of_offered_models_survive_startup() {
        let dir = tempfile::tempdir().unwrap();
        let curated = load_curated_catalog();
        let offered = &curated[0];
        let with_mmproj = curated.iter().find(|e| e.mmproj_filename.is_some()).unwrap();
        let mmproj = with_mmproj.mmproj_filename.clone().unwrap();
        std::fs::write(
            dir.path().join("custom-models.json"),
            r#"[{"id":"mine","name":"Mine","filename":"mine-Q4_K_M.gguf","size_bytes":0,
                "ram_required_bytes":0,"description":"","huggingface_url":"https://example.com/mine-Q4_K_M.gguf"}]"#,
        )
        .unwrap();
        let keep = [
            format!("{}.downloading", offered.filename),
            format!("{mmproj}.downloading"),
            "mine-Q4_K_M.gguf.downloading".to_string(),
        ];
        for name in keep.iter().map(String::as_str).chain(["removed-model.gguf.downloading", "mine-Q4_K_M.gguf"]) {
            std::fs::write(dir.path().join(name), b"x").unwrap();
        }

        assert_eq!(remove_unresumable_partial_files(dir.path()), vec!["removed-model.gguf.downloading"]);
        for name in &keep {
            assert!(dir.path().join(name).exists(), "{name}");
        }
        assert!(dir.path().join("mine-Q4_K_M.gguf").exists());
    }

    #[test]
    fn test_jinja_flag_added_when_tool_calling_supported() {
        let args = super::super::local_inference::build_server_args(
            "/path/to/model.gguf", 8090, 4096, -1, true, None,
        );
        assert!(
            args.contains(&"--jinja".to_string()),
            "Args should contain --jinja when supports_tool_calling is true"
        );
    }

    #[test]
    fn test_jinja_flag_omitted_when_tool_calling_not_supported() {
        let args = super::super::local_inference::build_server_args(
            "/path/to/model.gguf", 8090, 4096, -1, false, None,
        );
        assert!(
            !args.contains(&"--jinja".to_string()),
            "Args should NOT contain --jinja when supports_tool_calling is false"
        );
    }

    #[test]
    fn test_build_server_args_base_always_present() {
        for supports_tc in [true, false] {
            let args = super::super::local_inference::build_server_args(
                "/model.gguf", 8091, 2048, 32, supports_tc, None,
            );
            assert!(args.contains(&"--model".to_string()));
            assert!(args.contains(&"/model.gguf".to_string()));
            assert!(args.contains(&"--port".to_string()));
            assert!(args.contains(&"8091".to_string()));
            assert!(args.contains(&"--ctx-size".to_string()));
            assert!(args.contains(&"2048".to_string()));
            assert!(args.contains(&"--n-gpu-layers".to_string()));
            assert!(args.contains(&"32".to_string()));
            assert!(args.contains(&"--host".to_string()));
            assert!(args.contains(&"127.0.0.1".to_string()));
        }
    }

    #[test]
    fn test_catalog_entry_supports_tool_calling_field() {
        // Verify that CatalogEntry correctly deserializes supports_tool_calling
        let json_with = r#"{
            "id": "test-model",
            "name": "Test Model",
            "filename": "test.gguf",
            "size_bytes": 1000,
            "ram_required_bytes": 2000,
            "description": "A test model",
            "huggingface_url": "https://example.com/test.gguf",
            "supports_tool_calling": true
        }"#;
        let entry: CatalogEntry = serde_json::from_str(json_with).unwrap();
        assert!(entry.supports_tool_calling);

        let json_without = r#"{
            "id": "test-model",
            "name": "Test Model",
            "filename": "test.gguf",
            "size_bytes": 1000,
            "ram_required_bytes": 2000,
            "description": "A test model",
            "huggingface_url": "https://example.com/test.gguf"
        }"#;
        let entry: CatalogEntry = serde_json::from_str(json_without).unwrap();
        assert!(!entry.supports_tool_calling, "supports_tool_calling should default to false");
    }

    #[test]
    fn test_gemma4_entries_in_catalog() {
        let catalog = load_curated_catalog();

        let e4b = catalog.iter().find(|e| e.id == "gemma-4-e4b");
        assert!(e4b.is_some(), "Gemma 4 E4B should exist in catalog");
        let e4b = e4b.unwrap();
        assert!(e4b.supports_tool_calling, "Gemma 4 should support tool calling");
        assert!(e4b.supports_thinking, "Gemma 4 should support thinking");
        assert!(e4b.supports_vision, "Gemma 4 should support vision");
        assert!(e4b.multilingual, "Gemma 4 should be multilingual");
        assert!(e4b.thinking_tags.is_some(), "Gemma 4 should have thinking tags");
        let tags = e4b.thinking_tags.as_ref().unwrap();
        assert!(tags.open.contains("channel"), "Gemma 4 uses channel-based thinking tags");

        let moe = catalog.iter().find(|e| e.id == "gemma-4-27b-a4b");
        assert!(moe.is_some(), "Gemma 4 27B MoE should exist in catalog");
        let moe = moe.unwrap();
        assert_eq!(moe.parameters.as_deref(), Some("27B"));
        assert_eq!(moe.context_length, Some(256000));
    }
}
