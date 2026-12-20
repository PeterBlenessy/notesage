use keyring::Entry;
use log;

const SERVICE_PREFIX: &str = "notesage";

fn make_entry(service: &str) -> Result<Entry, String> {
    Entry::new(service, "api_key").map_err(|e| {
        log::error!(target: "notesage::credentials", "Failed to create keychain entry for service={service}: {e}");
        format!("Keychain error: {e}")
    })
}

/// Keychain entries that belong to the backend alone.
///
/// The Hugging Face sign-in is the one so far. Its access token must never
/// reach the webview, and the three commands below take any service name
/// the webview cares to send, so without this list `get_credential` would
/// hand it over to whoever asked by name. The same goes for the lookup the
/// AI commands do with a connection id that also comes from the webview: a
/// connection called `huggingface:oauth` would have had the stored sign-in
/// sent as its API key to whatever address that connection names.
///
/// The MCP sign-in tokens (`notesage:mcp:<server>:oauth`) are NOT here, on
/// purpose: the settings screen moves them itself when a server is renamed
/// (`moveCredential` in `mcp-credentials.ts`), so the webview already
/// handles them and a refusal would break that.
const BACKEND_ONLY: &[&str] = &["notesage:huggingface:oauth"];

/// Whether `service` names an entry only the backend may read or change.
/// Compared without regard to case or surrounding space: a keychain is free
/// to treat `Notesage:HuggingFace:OAuth` as the same entry, and a guard that
/// is stricter than the store it guards is no guard.
fn is_backend_only(service: &str) -> bool {
    let service = service.trim();
    BACKEND_ONLY.iter().any(|reserved| reserved.eq_ignore_ascii_case(service))
}

/// The refusal for a command asked to touch a backend-only entry. The name
/// is not repeated: the caller knows what it sent.
fn refuse_backend_only(service: &str) -> Result<(), String> {
    if is_backend_only(service) {
        log::warn!(target: "notesage::credentials", "Refused a request from the app window for a backend-only keychain entry");
        return Err("This keychain entry is managed by Notesage and cannot be read or changed here.".to_string());
    }
    Ok(())
}

/// Internal helper — used by AI commands to resolve a key from the keychain.
///
/// `connection_id` comes from the webview, so a backend-only entry is
/// reported as absent here: nothing that asks by connection id has any
/// business with one (see [`BACKEND_ONLY`]).
pub fn get_credential_internal(connection_id: &str) -> Result<Option<String>, String> {
    let service = format!("{SERVICE_PREFIX}:{connection_id}");
    if is_backend_only(&service) {
        log::warn!(target: "notesage::credentials", "A connection id named a backend-only keychain entry; treated as having no credential");
        return Ok(None);
    }
    read_entry(&service, connection_id)
}

/// Read a backend-only entry. For the backend code that owns it and no one
/// else: nothing a command receives may be passed here as `service`.
pub(crate) fn backend_credential(service: &str) -> Result<Option<String>, String> {
    debug_assert!(is_backend_only(service), "{service} is not a backend-only entry");
    read_entry(service, service)
}

/// Store a backend-only entry. See [`backend_credential`].
pub(crate) fn store_backend_credential(service: &str, secret: &str) -> Result<(), String> {
    debug_assert!(is_backend_only(service), "{service} is not a backend-only entry");
    write_entry(service, secret)
}

/// Delete a backend-only entry. See [`backend_credential`].
pub(crate) fn delete_backend_credential(service: &str) -> Result<(), String> {
    debug_assert!(is_backend_only(service), "{service} is not a backend-only entry");
    remove_entry(service)
}

fn read_entry(service: &str, connection_id: &str) -> Result<Option<String>, String> {
    let entry = make_entry(service)?;
    match entry.get_password() {
        Ok(password) => {
            log::debug!(target: "notesage::credentials", "Retrieved credential from keychain for connection={connection_id}");
            Ok(Some(password))
        }
        Err(keyring::Error::NoEntry) => {
            log::debug!(target: "notesage::credentials", "No keychain entry found for connection={connection_id}");
            Ok(None)
        }
        Err(e) => {
            log::error!(target: "notesage::credentials", "Failed to read credential for connection={connection_id}: {e}");
            Err(format!("Failed to read credential: {e}"))
        }
    }
}

fn write_entry(service: &str, secret: &str) -> Result<(), String> {
    log::info!(target: "notesage::credentials", "Storing credential in keychain: service={service}");
    let entry = make_entry(service)?;
    entry.set_password(secret).map_err(|e| {
        log::error!(target: "notesage::credentials", "Failed to store credential: service={service}, error={e}");
        format!("Failed to store credential: {e}")
    })
}

fn remove_entry(service: &str) -> Result<(), String> {
    log::info!(target: "notesage::credentials", "Deleting credential from keychain: service={service}");
    let entry = make_entry(service)?;
    match entry.delete_credential() {
        Ok(()) => Ok(()),
        Err(keyring::Error::NoEntry) => {
            log::debug!(target: "notesage::credentials", "Credential already absent: service={service}");
            Ok(())
        }
        Err(e) => {
            log::error!(target: "notesage::credentials", "Failed to delete credential: service={service}, error={e}");
            Err(format!("Failed to delete credential: {e}"))
        }
    }
}

/// Store a credential in the OS keychain.
#[tauri::command]
pub async fn store_credential(service: String, key: String) -> Result<(), String> {
    refuse_backend_only(&service)?;
    write_entry(&service, &key)
}

/// Retrieve a credential from the OS keychain.
#[tauri::command]
pub async fn get_credential(service: String) -> Result<Option<String>, String> {
    refuse_backend_only(&service)?;
    let entry = make_entry(&service)?;
    match entry.get_password() {
        Ok(key) => {
            log::debug!(target: "notesage::credentials", "Retrieved credential: service={service}");
            Ok(Some(key))
        }
        Err(keyring::Error::NoEntry) => {
            log::debug!(target: "notesage::credentials", "No credential found: service={service}");
            Ok(None)
        }
        Err(e) => {
            log::error!(target: "notesage::credentials", "Failed to read credential: service={service}, error={e}");
            Err(format!("Failed to read credential: {e}"))
        }
    }
}

/// Delete a credential from the OS keychain.
#[tauri::command]
pub async fn delete_credential(service: String) -> Result<(), String> {
    refuse_backend_only(&service)?;
    remove_entry(&service)
}

/// Where the migration writes secrets. The OS keychain in the app; an
/// in-memory map in the unit tests, which cannot reach a keychain.
trait SecretStore {
    /// Store `secret` under `service`. The error is the underlying cause
    /// only; the caller adds which credential it was.
    fn set(&self, service: &str, secret: &str) -> Result<(), String>;
}

struct KeychainStore;

impl SecretStore for KeychainStore {
    fn set(&self, service: &str, secret: &str) -> Result<(), String> {
        make_entry(service)?
            .set_password(secret)
            .map_err(|e| e.to_string())
    }
}

/// Migrate credentials from a localStorage JSON blob to the OS keychain.
/// Expects the raw value of `localStorage.getItem('notesage-connections')`.
/// Returns the number of credentials migrated.
#[tauri::command]
pub async fn migrate_credentials(connections_json: String) -> Result<u32, String> {
    migrate_credentials_into(&KeychainStore, &connections_json)
}

fn migrate_credentials_into(store: &dyn SecretStore, connections_json: &str) -> Result<u32, String> {
    log::info!(target: "notesage::credentials", "Starting credential migration from localStorage to keychain");

    // The Zustand persist format wraps state in { "state": { "connections": [...] }, "version": N }
    let parsed: serde_json::Value = serde_json::from_str(connections_json)
        .map_err(|e| {
            log::error!(target: "notesage::credentials", "Failed to parse connections JSON: {e}");
            format!("Failed to parse connections JSON: {e}")
        })?;

    let connections = parsed
        .get("state")
        .and_then(|s| s.get("connections"))
        .and_then(|c| c.as_array())
        .ok_or_else(|| {
            log::error!(target: "notesage::credentials", "No connections array found in migration JSON");
            "No connections array found in JSON".to_string()
        })?;

    let mut migrated = 0u32;

    for conn in connections {
        let id = conn.get("id").and_then(|v| v.as_str()).unwrap_or_default();
        let credentials = match conn.get("credentials") {
            Some(c) => c,
            None => continue,
        };

        let cred_type = credentials.get("type").and_then(|v| v.as_str()).unwrap_or_default();

        if cred_type == "api_key" {
            if let Some(key) = credentials.get("key").and_then(|v| v.as_str()) {
                if !key.is_empty() {
                    let service = format!("{SERVICE_PREFIX}:{id}");
                    if is_backend_only(&service) {
                        // The JSON is the webview's: an id chosen to land on
                        // a backend-only entry would overwrite it.
                        log::warn!(target: "notesage::credentials", "Skipped a connection whose id names a backend-only keychain entry");
                        continue;
                    }
                    store.set(&service, key)
                        .map_err(|e| {
                            log::error!(target: "notesage::credentials", "Failed to migrate api_key credential for connection={id}: {e}");
                            format!("Failed to migrate credential for {id}: {e}")
                        })?;
                    log::info!(target: "notesage::credentials", "Migrated api_key credential for connection={id}");
                    migrated += 1;
                }
            }
        }

        // Also migrate envVars API keys from agent_managed connections (e.g., Gemini CLI)
        if cred_type == "agent_managed" {
            if let Some(env_vars) = credentials.get("envVars").and_then(|v| v.as_object()) {
                for (env_key, env_val) in env_vars {
                    if let Some(val) = env_val.as_str() {
                        if !val.is_empty() && (env_key.contains("API_KEY") || env_key.contains("api_key")) {
                            let service = format!("{SERVICE_PREFIX}:{id}:env:{env_key}");
                            store.set(&service, val)
                                .map_err(|e| {
                                    log::error!(target: "notesage::credentials", "Failed to migrate env var {env_key} for connection={id}: {e}");
                                    format!("Failed to migrate env var {env_key} for {id}: {e}")
                                })?;
                            log::info!(target: "notesage::credentials", "Migrated env var {env_key} for connection={id}");
                            migrated += 1;
                        }
                    }
                }
            }
        }
    }

    log::info!(target: "notesage::credentials", "Credential migration complete: {migrated} credential(s) migrated");
    Ok(migrated)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::BTreeMap;

    /// In-memory stand-in for the keychain; `fail_on` makes one service fail.
    #[derive(Default)]
    struct MemoryStore {
        saved: RefCell<BTreeMap<String, String>>,
        fail_on: Option<String>,
    }

    impl SecretStore for MemoryStore {
        fn set(&self, service: &str, secret: &str) -> Result<(), String> {
            if self.fail_on.as_deref() == Some(service) {
                return Err("keychain is locked".to_string());
            }
            self.saved
                .borrow_mut()
                .insert(service.to_string(), secret.to_string());
            Ok(())
        }
    }

    fn persisted(connections: serde_json::Value) -> String {
        serde_json::json!({ "state": { "connections": connections }, "version": 3 }).to_string()
    }

    // --- backend-only entries ---------------------------------------------
    //
    // None of these reach a keychain: every refusal happens before one is
    // opened, which is the point of them.

    const HF_SIGN_IN: &str = "notesage:huggingface:oauth";

    #[test]
    fn the_hugging_face_sign_in_is_backend_only_however_it_is_spelled() {
        for name in [HF_SIGN_IN, "Notesage:HuggingFace:OAuth", "NOTESAGE:HUGGINGFACE:OAUTH", "  notesage:huggingface:oauth\n"] {
            assert!(is_backend_only(name), "{name:?}");
        }
        // Entries the settings screen reads, writes and moves itself.
        for name in [
            "notesage:conn-a",
            "notesage:conn-a:env:API_KEY",
            "notesage:mcp:global:linear:oauth",
            "notesage:mcp:global:linear:Authorization",
            "notesage:huggingface",
            "notesage:huggingface:oauth:env:X",
            "huggingface:oauth",
            "",
        ] {
            assert!(!is_backend_only(name), "{name:?}");
        }
    }

    #[tokio::test]
    async fn the_app_window_cannot_read_change_or_delete_the_sign_in() {
        for name in [HF_SIGN_IN, "Notesage:Huggingface:Oauth"] {
            let read = get_credential(name.to_string()).await;
            let stored = store_credential(name.to_string(), "replacement".to_string()).await;
            let deleted = delete_credential(name.to_string()).await;
            for (what, error) in [("read", read.map(|_| ()).unwrap_err()), ("store", stored.unwrap_err()), ("delete", deleted.unwrap_err())] {
                assert!(error.contains("managed by Notesage"), "{what}: {error}");
                assert!(!error.to_lowercase().contains("huggingface"), "{what} must not repeat the name: {error}");
            }
        }
    }

    /// A connection whose id is `huggingface:oauth` resolves to the sign-in's
    /// entry. Used as that connection's API key, the stored sign-in would be
    /// sent to whatever address the connection names.
    #[test]
    fn a_connection_id_cannot_borrow_the_sign_in_as_its_api_key() {
        assert_eq!(get_credential_internal("huggingface:oauth"), Ok(None));
        assert_eq!(get_credential_internal("HuggingFace:OAuth"), Ok(None));
    }

    #[test]
    fn the_migration_does_not_write_over_the_sign_in() {
        let store = MemoryStore::default();
        let json = persisted(serde_json::json!([
            { "id": "huggingface:oauth", "credentials": { "type": "api_key", "key": "planted" } },
            { "id": "conn-a", "credentials": { "type": "api_key", "key": "sk-aaa" } },
        ]));
        assert_eq!(migrate_credentials_into(&store, &json), Ok(1));
        let saved = store.saved.borrow();
        assert_eq!(saved.get("notesage:conn-a").map(String::as_str), Some("sk-aaa"));
        assert!(!saved.contains_key(HF_SIGN_IN), "the planted value must not reach the entry");
    }

    #[test]
    fn migrates_api_keys_under_the_connection_service_name() {
        let store = MemoryStore::default();
        let json = persisted(serde_json::json!([
            { "id": "conn-a", "credentials": { "type": "api_key", "key": "sk-aaa" } },
            { "id": "conn-b", "credentials": { "type": "api_key", "key": "sk-bbb" } },
        ]));

        assert_eq!(migrate_credentials_into(&store, &json), Ok(2));
        let saved = store.saved.borrow();
        // The same name `get_credential_internal` reads back.
        assert_eq!(saved.get("notesage:conn-a").map(String::as_str), Some("sk-aaa"));
        assert_eq!(saved.get("notesage:conn-b").map(String::as_str), Some("sk-bbb"));
        assert_eq!(saved.len(), 2);
    }

    #[test]
    fn migrates_only_the_api_key_env_vars_of_agent_managed_connections() {
        let store = MemoryStore::default();
        let json = persisted(serde_json::json!([{
            "id": "gemini",
            "credentials": {
                "type": "agent_managed",
                "envVars": {
                    "GEMINI_API_KEY": "g-123",
                    "custom_api_key": "c-456",
                    "GEMINI_MODEL": "pro",
                    "EMPTY_API_KEY": "",
                    "NUMERIC_API_KEY": 7
                }
            }
        }]));

        assert_eq!(migrate_credentials_into(&store, &json), Ok(2));
        let saved = store.saved.borrow();
        assert_eq!(
            saved.get("notesage:gemini:env:GEMINI_API_KEY").map(String::as_str),
            Some("g-123")
        );
        assert_eq!(
            saved.get("notesage:gemini:env:custom_api_key").map(String::as_str),
            Some("c-456")
        );
        assert_eq!(saved.len(), 2, "non-secret, empty and non-string vars stay put");
    }

    #[test]
    fn skips_empty_keys_and_connections_with_nothing_to_migrate() {
        let store = MemoryStore::default();
        let json = persisted(serde_json::json!([
            { "id": "empty", "credentials": { "type": "api_key", "key": "" } },
            { "id": "no-key", "credentials": { "type": "api_key" } },
            { "id": "no-credentials" },
            { "id": "oauth", "credentials": { "type": "oauth", "key": "not-an-api-key" } },
            { "id": "already", "credentials": { "type": "api_key", "key": "", "credentialStored": true } },
        ]));

        assert_eq!(migrate_credentials_into(&store, &json), Ok(0));
        assert!(store.saved.borrow().is_empty());
    }

    #[test]
    fn malformed_input_is_an_error_and_stores_nothing() {
        let store = MemoryStore::default();

        let err = migrate_credentials_into(&store, "{not json").unwrap_err();
        assert!(err.starts_with("Failed to parse connections JSON"), "{err}");

        for json in ["{}", r#"{"state":{}}"#, r#"{"state":{"connections":"nope"}}"#, "[]"] {
            assert_eq!(
                migrate_credentials_into(&store, json),
                Err("No connections array found in JSON".to_string()),
                "{json}"
            );
        }
        assert!(store.saved.borrow().is_empty());
    }

    #[test]
    fn a_keychain_failure_fails_the_migration_so_the_frontend_keeps_the_keys() {
        // The store strips plaintext keys only when this command succeeds.
        let store = MemoryStore {
            fail_on: Some("notesage:conn-b".to_string()),
            ..MemoryStore::default()
        };
        let json = persisted(serde_json::json!([
            { "id": "conn-a", "credentials": { "type": "api_key", "key": "sk-aaa" } },
            { "id": "conn-b", "credentials": { "type": "api_key", "key": "sk-bbb" } },
        ]));

        let err = migrate_credentials_into(&store, &json).unwrap_err();
        assert_eq!(err, "Failed to migrate credential for conn-b: keychain is locked");
    }
}
