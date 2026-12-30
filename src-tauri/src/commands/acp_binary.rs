use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Command;
use tauri::{AppHandle, Manager};

use super::constants;
use super::shell_path::get_shell_path;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone)]
pub struct AgentAvailability {
    pub installed: bool,
    pub path: Option<String>,
    pub version: Option<String>,
}

// ---------------------------------------------------------------------------
// Binary resolution
// ---------------------------------------------------------------------------

/// Validate an absolute path to an agent binary and return it verbatim.
///
/// Constraints: the path must point at an existing regular file, and on unix
/// it must carry at least one executable bit (`mode & 0o111`). No name-based
/// resolution (PATH, Homebrew, npm, bundled) is attempted for absolute inputs
/// — a failing absolute path must NOT be reinterpreted as an agent name.
pub fn resolve_absolute_binary(path: &str) -> Result<String, String> {
    let meta = std::fs::metadata(Path::new(path))
        .map_err(|_| format!("ACP agent binary not found at {}", path))?;
    if !meta.is_file() {
        return Err(format!("ACP agent binary not found at {}", path));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 == 0 {
            return Err(format!("ACP agent binary at {} is not executable", path));
        }
    }
    Ok(path.to_string())
}

/// Resolve the path to an ACP agent binary.
/// Checks: 1) system PATH via `which`, 2) common install locations
/// (Homebrew, npm global, pnpm, nvm, ~/.local/bin), 3) bundled node_modules/.bin/.
///
/// macOS GUI apps (launched from Finder/Dock) inherit a minimal PATH that does
/// not include user-installed directories, so we must check common locations
/// explicitly as fallback.
pub fn resolve_agent_binary(agent_id: &str, app: &AppHandle) -> Option<String> {
    // Absolute paths bypass name-based resolution entirely: used verbatim
    // after validation, never fed through PATH / install-location lookup.
    if Path::new(agent_id).is_absolute() {
        return resolve_absolute_binary(agent_id).ok();
    }

    // 0. Check managed install directory (~/.notesage/agents/bin/)
    let managed_bin = dirs::home_dir()
        .unwrap_or_default()
        .join(".notesage/agents/bin")
        .join(agent_id);
    if managed_bin.exists() {
        return Some(managed_bin.to_string_lossy().to_string());
    }

    // 1. Check PATH via `which` — use login shell PATH if available
    //    (macOS GUI apps have a minimal inherited PATH)
    let which_cmd = if cfg!(target_os = "windows") {
        "where"
    } else {
        "which"
    };

    let mut cmd = Command::new(which_cmd);
    cmd.arg(agent_id);
    if let Some(path) = get_shell_path() {
        cmd.env("PATH", path);
    }
    if let Ok(output) = cmd.output() {
        if output.status.success() {
            let p = String::from_utf8_lossy(&output.stdout).trim().to_string();
            if !p.is_empty() {
                return Some(p);
            }
        }
    }

    // 2. Check common install locations (needed for production macOS GUI apps)
    let home = dirs::home_dir().unwrap_or_default();
    let mut candidates: Vec<PathBuf> = vec![
        // ~/.local/bin (Claude Code, pipx, etc.)
        home.join(".local/bin").join(agent_id),
    ];
    // macOS Homebrew paths
    for path in constants::MACOS_FALLBACK_BIN_PATHS {
        candidates.push(PathBuf::from(path).join(agent_id));
    }
    candidates.extend([
        // npm global (default prefix)
        home.join(".npm-global/bin").join(agent_id),
        // pnpm global (macOS)
        home.join("Library/pnpm").join(agent_id),
        // pnpm global (Linux)
        home.join(".local/share/pnpm").join(agent_id),
        // Volta
        home.join(".volta/bin").join(agent_id),
        // Cargo
        home.join(".cargo/bin").join(agent_id),
    ]);

    // nvm: scan for node versions
    let nvm_dir = home.join(".nvm/versions/node");
    if nvm_dir.exists() {
        if let Ok(entries) = std::fs::read_dir(&nvm_dir) {
            for entry in entries.flatten() {
                candidates.push(entry.path().join("bin").join(agent_id));
            }
        }
    }

    // 3. Tauri resource path (for future sidecar bundling)
    candidates.push(
        app.path()
            .resource_dir()
            .unwrap_or_default()
            .join("node_modules/.bin")
            .join(agent_id),
    );

    // 4. npm global prefix paths (covers non-standard npm configurations)
    //    `npm root -g` typically resolves to <prefix>/lib/node_modules
    //    and binaries are linked in <prefix>/bin — already covered above,
    //    but some setups put bins directly in the node_modules/.bin.
    for path in constants::MACOS_FALLBACK_NODE_MODULE_PATHS {
        candidates.push(PathBuf::from(path).join(agent_id));
    }

    for candidate in &candidates {
        if candidate.exists() {
            return Some(candidate.to_string_lossy().to_string());
        }
    }

    None
}

/// The version of an installed agent.
///
/// For an agent the app installed itself (anything under `managed_dir`) this is
/// the version recorded at install: the check runs unsandboxed whenever the
/// connections screen opens, and starting a program is more than it needs. An
/// agent the user installed is asked with `--version`.
fn agent_version(binary: &Path, managed_dir: &Path, recorded: Option<String>) -> Option<String> {
    if binary.starts_with(managed_dir) {
        return recorded;
    }
    let output = Command::new(binary).arg("--version").output().ok()?;
    let version = String::from_utf8_lossy(&output.stdout).trim().to_string();
    (output.status.success() && !version.is_empty()).then_some(version)
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

/// Check whether an ACP agent binary is installed on the system.
///
/// Auth state is no longer pre-checked here — the frontend spawns the agent and
/// reads the `AuthMethod` list from the ACP `initialize` response. The
/// per-provider CLI probes (claude/codex/copilot `auth` subcommands) and the
/// Gemini settings-file inspector were deleted in favor of ACP-native auth
/// discovery (`unstable_auth_methods`).
#[tauri::command]
pub async fn acp_agent_check_availability(
    app: AppHandle,
    agent_id: String,
) -> Result<AgentAvailability, String> {
    let path = resolve_agent_binary(&agent_id, &app);

    if path.is_none() {
        return Ok(AgentAvailability {
            installed: false,
            path: None,
            version: None,
        });
    }

    let binary = path.as_deref().unwrap();
    let version = agent_version(
        Path::new(binary),
        &super::agent_manager::agents_base_dir(),
        super::agent_manager::recorded_version(&agent_id),
    );

    Ok(AgentAvailability {
        installed: true,
        path,
        version,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn a_managed_agent_is_not_started_to_learn_its_version() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let managed = dir.path().join("agents");
        std::fs::create_dir_all(managed.join("bin")).unwrap();
        // Prints a version and leaves a trace next to itself when it runs.
        let script = |path: &Path| {
            std::fs::write(path, "#!/bin/sh\ntouch \"$0.ran\"\necho 9.9.9\n").unwrap();
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
        };

        let own = managed.join("bin/codex-acp");
        script(&own);
        let recorded = Some("0.12.0".to_string());
        assert_eq!(agent_version(&own, &managed, recorded.clone()), recorded);
        assert_eq!(agent_version(&own, &managed, None), None);
        assert!(!managed.join("bin/codex-acp.ran").exists(), "the managed binary was started");

        let system = dir.path().join("codex-acp");
        script(&system);
        assert_eq!(agent_version(&system, &managed, recorded), Some("9.9.9".to_string()));
    }

    // -------------------------------------------------------------------------
    // Absolute-path resolution (resolve_absolute_binary)
    // -------------------------------------------------------------------------

    #[cfg(unix)]
    mod unix {
        use super::*;
        use std::os::unix::fs::PermissionsExt;

        fn set_mode(path: &Path, mode: u32) {
            let mut perms = std::fs::metadata(path).unwrap().permissions();
            perms.set_mode(mode);
            std::fs::set_permissions(path, perms).unwrap();
        }

        #[test]
        fn absolute_path_to_executable_resolves_verbatim() {
            let dir = tempfile::tempdir().unwrap();
            let bin = dir.path().join("fake-agent");
            std::fs::write(&bin, "#!/bin/sh\n").unwrap();
            set_mode(&bin, 0o755);

            let input = bin.to_string_lossy().to_string();
            assert_eq!(resolve_absolute_binary(&input), Ok(input.clone()));
        }

        #[test]
        fn absolute_path_to_missing_file_returns_not_found_error() {
            let dir = tempfile::tempdir().unwrap();
            let missing = dir.path().join("does-not-exist");

            let input = missing.to_string_lossy().to_string();
            let err = resolve_absolute_binary(&input).unwrap_err();
            assert_eq!(err, format!("ACP agent binary not found at {}", input));
        }

        #[test]
        fn absolute_path_to_non_executable_file_returns_not_executable_error() {
            let dir = tempfile::tempdir().unwrap();
            let bin = dir.path().join("not-executable");
            std::fs::write(&bin, "not a binary").unwrap();
            set_mode(&bin, 0o644);

            let input = bin.to_string_lossy().to_string();
            let err = resolve_absolute_binary(&input).unwrap_err();
            assert_eq!(
                err,
                format!("ACP agent binary at {} is not executable", input)
            );
        }
    }
}
