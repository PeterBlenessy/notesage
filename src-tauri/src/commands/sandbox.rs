use std::path::{Path, PathBuf};

use super::network_proxy::NetworkSandboxConfig;

/// Classify the relevant config subpaths for a given agent binary name.
///
/// Each supported ACP agent reads from a small, distinct set of paths under
/// `$HOME`. Task #24 narrows the sandbox profile to only emit the subpaths
/// relevant to the spawning agent so — for example — `claude-agent-acp`
/// can't read `~/.codex` or `~/.gemini` even though those dirs exist on
/// disk. The pre-#24 profile granted every agent writable access to every
/// provider's config dir.
///
/// Returned entries are [`SandboxEntry`] variants:
/// - `Subpath(rel)`: `$HOME/rel` and all descendants (recursive)
/// - `Literal(rel)`: `$HOME/rel` exactly (for sibling state files like
///   `~/.claude.json` and narrow keychain reads)
///
/// Accepts either the raw command name (`"codex-acp"`) or an absolute path
/// (`"/opt/homebrew/bin/copilot"`, `"/Users/peter/.notesage/agents/bin/codex-acp"`).
/// The basename is extracted before matching — callers don't need to normalize.
/// Adding a new agent requires extending this match plus adding a matching
/// Rust unit test.
///
/// POLICY — unknown/custom agent binaries get NOTHING by default. A basename
/// that doesn't match a known agent receives no Bucket C re-allow entries
/// (only the app's own `.notesage`); the deny-by-default `$HOME` read rule
/// and the deny-last sensitive entries apply in full. Users opt in to extra
/// paths via the connection's writable-paths UI, never via this table.
#[cfg(target_os = "macos")]
// PartialEq so the confinement regression locks can compare the exact grant
// set for a binary, rather than only counting entries.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum SandboxEntry {
    /// `$HOME`-relative path, allowed as `(subpath ...)` — recursive.
    Subpath(&'static str),
    /// `$HOME`-relative path, allowed as `(literal ...)` — exact match only.
    Literal(&'static str),
}

/// The command basename, so callers can pass either the raw name or a resolved
/// absolute path. Seatbelt spawns receive the resolved path (see
/// acp/agent_thread.rs) — matching on the full path would miss every per-agent
/// rule and silently strip Bucket C, denying ~/.codex, ~/.copilot, etc.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn agent_command_name(agent_binary: &str) -> &str {
    Path::new(agent_binary)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(agent_binary)
}

#[cfg(target_os = "macos")]
pub(crate) fn agent_config_entries(agent_binary: &str) -> Vec<SandboxEntry> {
    // Always include Notesage's own config dir — the app itself writes
    // bundled skills/agents and meta state there, and the agent process
    // may need to reach those regardless of provider.
    let mut entries = vec![SandboxEntry::Subpath(".notesage")];

    match agent_command_name(agent_binary) {
        // Anthropic Claude Code via claude-agent-acp. The agent also reads a
        // sibling FILE ~/.claude.json (project state, ~41KB) at session/new
        // time; missing the file causes its internal `query()` subprocess to
        // die silently. See task #6d research log.
        //
        // Also reads the macOS login keychain via node-keytar at session/prompt
        // time to resolve its OAuth token. Without keychain access, session/new
        // succeeds (file-based ~/.claude.json read works) but session/prompt
        // fails with code -32000 "Authentication required" — observed
        // 2026-04-19. Narrowed to the single keychain FILE so sibling entries
        // stay denied, same shape as the Copilot arm below.
        "claude-agent-acp" => {
            entries.push(SandboxEntry::Subpath(".claude"));
            entries.push(SandboxEntry::Literal(".claude.json"));
            entries.push(SandboxEntry::Literal(".claude.json.backup"));
            entries.push(SandboxEntry::Literal(
                "Library/Keychains/login.keychain-db",
            ));
        }
        // OpenAI Codex via codex-acp.
        "codex-acp" => {
            entries.push(SandboxEntry::Subpath(".codex"));
        }
        // GitHub Copilot CLI (`copilot --acp`) and Copilot Language Server.
        // Copilot reads the macOS login keychain via node-keytar to resolve
        // its OAuth token (service name `copilot-cli`). Narrowed to the
        // single keychain FILE so sibling entries (metadata.keychain-db,
        // per-user keychain subdirs) stay denied.
        "copilot" | "copilot-language-server" => {
            entries.push(SandboxEntry::Subpath(".copilot"));
            entries.push(SandboxEntry::Literal(
                "Library/Keychains/login.keychain-db",
            ));
        }
        // Google Gemini CLI via `gemini --acp`.
        "gemini" => {
            entries.push(SandboxEntry::Subpath(".gemini"));
        }
        // Goose (`goose acp`) — the Local Agent preset binary.
        //
        // The preset redirects Goose's XDG dirs into the Notesage-owned
        // ~/.notesage/agents/goose tree (already covered by the `.notesage`
        // grant above), so in the happy path no extra row is needed. These
        // conventional XDG dirs are a fallback for the case where Goose ignores
        // the XDG redirect on a given platform. Narrowed to Goose's own dirs —
        // do NOT broaden to all of `~/.config`.
        "goose" => {
            entries.push(SandboxEntry::Subpath(".config/goose"));
            entries.push(SandboxEntry::Subpath(".cache/goose"));
            entries.push(SandboxEntry::Subpath(".local/share/goose"));
            entries.push(SandboxEntry::Subpath(".local/state/goose"));
        }
        // Unknown / custom agent binaries get only `.notesage` — defense in
        // depth: no cross-agent config leakage by default.
        _ => {}
    }

    entries
}

/// `$HOME`-relative paths the UNSANDBOXED app later executes, lets git execute
/// or takes its own settings from. A sandboxed process that could write them
/// would turn "write a file" into "run code outside the sandbox":
///
/// - `.notesage/agents/{bin,lib,dist}`: managed agent binaries and their npm
///   trees, which the app spawns on connect.
/// - `.notesage/agents/versions.json`: which versions those are.
/// - `.notesage/agents/pids`: the processes the app ends at its next start.
/// - `.notesage/runtime`: the portable Node.js the app runs `node` / `npm` from.
/// - `.notesage/state`: the app's own settings, among them each connection's
///   sandbox switches and the "always allow" answers.
/// - `.notesage/mcp.json`: the commands of the global MCP servers, which run
///   outside the sandbox. A new entry starts disabled, but an entry the user
///   has enabled stays enabled when its command changes.
/// - `.notesage/automations`: the user's global automations. The app runs
///   their agent steps without the arming review a project automation gets,
///   with every tool request approved, so a file planted here is a prompt
///   that runs outside the sandbox on its schedule.
/// - `.config/git`: git's XDG global config (`core.fsmonitor`, pagers, textconv
///   drivers), read by the `git status` the app runs on every opened folder.
///   Only writable at all when the user adds `~/.config` to the writable paths.
///
/// Only the app itself (never sandboxed) writes the `.notesage` entries;
/// nothing sandboxed has a reason to write any of them.
pub(crate) const EXEC_PROTECTED_SUBPATHS: &[&str] = &[
    ".notesage/agents/bin",
    ".notesage/agents/lib",
    ".notesage/agents/dist",
    ".notesage/agents/versions.json",
    ".notesage/agents/pids",
    ".notesage/runtime",
    ".notesage/state",
    ".notesage/mcp.json",
    ".notesage/automations",
    ".config/git",
];

/// The directories above [`EXEC_PROTECTED_SUBPATHS`] and
/// [`PRIVATE_DATA_SUBPATHS`]. Their contents stay as writable as they were,
/// but the directories themselves cannot be moved, removed or replaced: a rule
/// on a path says nothing about a prepared tree put in the place of its parent.
pub(crate) const PROTECTED_ANCESTORS: &[&str] = &[".notesage", ".notesage/agents", ".config"];

/// The Seatbelt rule that makes [`EXEC_PROTECTED_SUBPATHS`] read-only and pins
/// [`PROTECTED_ANCESTORS`] in place.
///
/// Seatbelt applies the LAST matching rule, so this must be emitted after the
/// `(allow file-write* …)` block — the same ordering the `.git` write-deny
/// relies on.
///
/// Not `cfg(macos)`-gated so its text can be unit-tested on any host.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn exec_protected_write_deny(home: &str) -> String {
    let contents = EXEC_PROTECTED_SUBPATHS
        .iter()
        .map(|rel| format!("  (subpath \"{}/{}\")", home, rel));
    let ancestors = PROTECTED_ANCESTORS
        .iter()
        .map(|rel| format!("  (literal \"{}/{}\")", home, rel));
    let lines: Vec<String> = contents.chain(ancestors).collect();
    format!("(deny file-write*\n{})", lines.join("\n"))
}

/// `$HOME`-relative directories no sandboxed process may read or write.
///
/// `~/.notesage` as a whole is granted to every agent (their managed
/// binaries and state live there), and agents can reach the network. The
/// remembered voices of speaker identification are biometric data that must
/// not leave this Mac, so their folder is carved out of that grant.
///
/// `~/.notesage` itself is pinned in place by [`PROTECTED_ANCESTORS`].
pub(crate) const PRIVATE_DATA_SUBPATHS: &[&str] = &[".notesage/voice-profiles"];

/// The Seatbelt rules that close [`PRIVATE_DATA_SUBPATHS`]. Must be emitted
/// after every allow (Seatbelt applies the LAST matching rule).
///
/// Not `cfg(macos)`-gated so its text can be unit-tested on any host.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn private_data_deny(home: &str) -> String {
    let lines: Vec<String> = PRIVATE_DATA_SUBPATHS
        .iter()
        .map(|rel| format!("  (subpath \"{}/{}\")", home, rel))
        .collect();
    let lines = lines.join("\n");
    format!("(deny file-read*\n{lines})\n(deny file-write*\n{lines})")
}

/// `$HOME`-relative directories every sandboxed process may READ: language
/// runtimes, package managers and their caches ("Bucket B"). Reading only:
/// the file-write allow is a separate list, which holds none of these.
///
/// The Python and Ruby entries are for skill scripts, whose interpreter and
/// packages may be installed under the home directory (pyenv, conda, the
/// user site-packages, rbenv, `gem install --user-install`). Only
/// `.gem/ruby`, not `.gem`: `~/.gem/credentials` is the RubyGems API key.
/// `~/go` is left out because it holds source trees as well as a toolchain.
pub(crate) const TOOLING_READ_SUBPATHS: &[&str] = &[
    ".npm",
    ".npm-global",
    ".nvm",
    ".volta",
    ".fnm",
    ".asdf",
    ".yarn",
    ".pnpm",
    ".bun",
    ".deno",
    ".cargo",
    ".rustup",
    ".local",
    ".config",
    ".cache",
    "Library/Caches",
    "Library/Application Support",
    "Library/Preferences",
    ".pyenv",
    "miniconda3",
    "anaconda3",
    "miniforge3",
    "Library/Python",
    ".rbenv",
    ".gem/ruby",
];

/// The Seatbelt rule that re-allows reading [`TOOLING_READ_SUBPATHS`] and
/// git's two global config files, after the `$HOME` read deny.
///
/// Not `cfg(macos)`-gated so its text can be unit-tested on any host.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn tooling_read_allow(home: &str) -> String {
    let mut lines: Vec<String> = TOOLING_READ_SUBPATHS
        .iter()
        .map(|rel| format!("  (subpath \"{}/{}\")", home, rel))
        .collect();
    lines.push(format!("  (literal \"{}/.gitconfig\")", home));
    lines.push(format!("  (literal \"{}/.gitignore_global\")", home));
    format!("(allow file-read*\n{})", lines.join("\n"))
}

/// System services every sandboxed process may look up.
///
/// The list was measured, not guessed: each installed agent (Claude Code,
/// Codex, Copilot, Gemini, Goose, the pi bridge) and the tools they commonly
/// run (git, curl, node, python, a shell) were started with every lookup
/// logged, and what they do without is left out. Anything not listed is
/// refused by `(deny default)`. Left out on purpose:
///
/// - `com.apple.dnssd.service` and mDNSResponder's socket: name lookups. See
///   [`network_open_rules`] for the mode that has them.
/// - `com.apple.coreservices.launchservicesd`, `com.apple.lsd.*` and
///   `com.apple.CoreServices.coreservicesd`: starting apps, which then run
///   outside the sandbox.
/// - `com.apple.pasteboard.*`: the user's clipboard.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const BASE_MACH_SERVICES: &[&str] = &[
    // libc: change notifications (time zone, user database).
    "com.apple.system.notification_center",
    // libc: user name, home directory and group membership.
    "com.apple.system.opendirectoryd.libinfo",
    "com.apple.system.opendirectoryd.membership",
    // System log.
    "com.apple.logd",
    // Reading preferences. The service refuses a sandboxed caller's writes.
    "com.apple.cfprefsd.daemon",
    "com.apple.cfprefsd.agent",
    // Reading the network configuration (proxy and resolver settings). These
    // two hand out settings; neither looks a name up.
    "com.apple.SystemConfiguration.configd",
    "com.apple.SystemConfiguration.DNSConfiguration",
    // Node's recursive `fs.watch`.
    "com.apple.FSEvents",
];

/// The keychain service. Reaching it does not open a keychain: that also takes
/// read access to the keychain FILE, which only the agents that sign in from
/// it get (see [`agent_config_entries`]).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const KEYCHAIN_MACH_SERVICE: &str = "com.apple.SecurityServer";

/// The certificate check of Security.framework.
///
/// It runs outside the sandbox with network access of its own, which the
/// domain list does not cover. Under the kernel network rule it is therefore
/// given only to agents that cannot make a TLS connection without it.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const TRUST_MACH_SERVICE: &str = "com.apple.trustd.agent";

/// Refused like everything else that is not listed, but without a log entry:
/// Node looks the first three up in every start (setting the process title),
/// and each would show up as a sandbox violation in the agent's activity.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const QUIETLY_DENIED_MACH_SERVICES: &[&str] = &[
    "com.apple.coreservices.launchservicesd",
    "com.apple.lsd.modifydb",
    "com.apple.diagnosticd",
    "com.apple.analyticsd",
];

/// Whether the agent uses the keychain service: Claude Code and Copilot sign
/// in from the login keychain, Codex reads the trusted root certificates
/// through it and cannot make a TLS connection otherwise.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn agent_uses_keychain_service(agent_binary: &str) -> bool {
    matches!(
        agent_command_name(agent_binary),
        "claude-agent-acp" | "copilot" | "copilot-language-server" | "codex-acp"
    )
}

/// Whether the agent brings its own certificate check, so that it works
/// without [`TRUST_MACH_SERVICE`]: the agents that run on Node or Bun do.
/// Codex and Goose do not (measured: every TLS handshake fails), and a binary
/// this table does not know gets the benefit of the doubt.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn agent_checks_certificates_itself(agent_binary: &str) -> bool {
    matches!(
        agent_command_name(agent_binary),
        "claude-agent-acp"
            | "copilot"
            | "copilot-language-server"
            | "gemini"
            | "pi"
            | "notesage-acp-pi"
    )
}

/// The Seatbelt rules for looking up system services: a list of names, never
/// a bare `(allow mach-lookup)`.
///
/// `network_open` is true when the profile leaves the network open. Name
/// lookups and the certificate service are then no wider than the network
/// itself.
///
/// Not `cfg(macos)`-gated so its text can be unit-tested on any host.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn mach_lookup_rules(agent_binary: &str, network_open: bool) -> String {
    let mut services = BASE_MACH_SERVICES.to_vec();
    if agent_uses_keychain_service(agent_binary) {
        services.push(KEYCHAIN_MACH_SERVICE);
    }
    if network_open || !agent_checks_certificates_itself(agent_binary) {
        services.push(TRUST_MACH_SERVICE);
    }
    if network_open {
        services.push("com.apple.dnssd.service");
    }
    let names = |list: &[&str]| -> String {
        list.iter()
            .map(|name| format!("  (global-name \"{}\")", name))
            .collect::<Vec<_>>()
            .join("\n")
    };
    format!(
        "(allow mach-lookup\n{})\n(deny mach-lookup (with no-log)\n{})",
        names(&services),
        names(QUIETLY_DENIED_MACH_SERVICES)
    )
}

/// The network rules of a profile that does not enforce the network rule in
/// the kernel: every address is reachable, but of the system's own sockets in
/// `/var/run` only the resolver's. The others belong to services that act
/// outside the sandbox, such as the ssh-agent, whose keys `~/.ssh` is closed
/// to protect.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn network_open_rules() -> &'static str {
    r#"(allow network*)
(deny network-outbound (remote unix-socket (subpath "/private/var/run")))
(allow network-outbound (remote unix-socket (literal "/private/var/run/mDNSResponder")))"#
}

/// Generate a macOS Seatbelt (.sb) sandbox profile for an agent process.
///
/// The profile:
/// - Allows reading all files (agents need system libraries, binaries, configs)
/// - Allows writing only to the specified paths, /tmp, and /dev device nodes
/// - Denies reading sensitive directories (~/.ssh, ~/.aws, ~/.gnupg, .env files)
/// - Denies writing to .git/ directories (read-only access)
/// - Denies writing to code the unsandboxed app later runs
///   (see [`EXEC_PROTECTED_SUBPATHS`])
/// - Network: when `kernel_network_deny` is true and a proxy is configured,
///   (deny default) blocks all network and only the proxy port is allowed;
///   the resolver is out of reach too, so names are looked up by the proxy.
///   When false, all network is open (proxy env vars are the only enforcement).
/// - System services: only the named ones (see [`mach_lookup_rules`])
/// - Allows process execution (agents spawn git, grep, etc.)
///
/// `agent_binary` is the raw command name (e.g. `"claude-agent-acp"`,
/// `"codex-acp"`, `"copilot"`, `"gemini"`). It drives the Bucket C
/// (per-agent config) narrowing from task #24 — the profile emits only
/// the subpaths for this specific agent.
#[cfg(target_os = "macos")]
fn seatbelt_profile(
    agent_binary: &str,
    writable_paths: &[String],
    network_config: Option<&NetworkSandboxConfig>,
    kernel_network_deny: bool,
) -> Result<String, String> {
    let home = dirs::home_dir()
        .ok_or_else(|| "Cannot determine home directory".to_string())?;

    let home_str = home.to_string_lossy();

    // Task #24: agent-specific config re-allow list. Only the paths THIS
    // agent binary needs — not a blanket grant that leaks sibling agent
    // config state.
    let agent_entries = agent_config_entries(agent_binary);
    let agent_read_lines: Vec<String> = agent_entries
        .iter()
        .map(|e| match e {
            SandboxEntry::Subpath(rel) => {
                format!("  (subpath \"{}/{}\")", home_str, rel)
            }
            SandboxEntry::Literal(rel) => {
                format!("  (literal \"{}/{}\")", home_str, rel)
            }
        })
        .collect();
    let agent_config_read_allow = if agent_read_lines.is_empty() {
        String::new()
    } else {
        format!(
            ";; 4. Re-allow Bucket C — per-agent config dirs + adjacent state\n;;    files. Narrowed to the paths THIS agent_binary needs (task #24).\n;;    Sibling agents' config dirs stay denied by rule 2 above.\n(allow file-read*\n{})",
            agent_read_lines.join("\n")
        )
    };
    // Matching write-allow entries. Keychain literal is read-only for
    // Copilot — never grant write access to it.
    let agent_write_lines: Vec<String> = agent_entries
        .iter()
        .map(|e| match e {
            SandboxEntry::Subpath(rel) => {
                format!("  (subpath \"{}/{}\")", home_str, rel)
            }
            SandboxEntry::Literal(rel) => {
                format!("  (literal \"{}/{}\")", home_str, rel)
            }
        })
        .filter(|line| !line.contains("Library/Keychains/"))
        .collect();
    let agent_config_write_allow = if agent_write_lines.is_empty() {
        String::new()
    } else {
        agent_write_lines.join("\n")
    };

    // Build writable subpath entries (used by both file-write and file-read allow blocks)
    let writable_entries: Vec<String> = writable_paths
        .iter()
        .map(|p| format!("  (subpath \"{}\")", p))
        .collect();
    let writable_block = if writable_entries.is_empty() {
        String::new()
    } else {
        writable_entries.join("\n")
    };
    // The full file-read re-allow block for the selected project(s). Skipped
    // entirely when no writable_paths are configured (e.g. inline-action callers
    // that pass an empty list), so we don't emit an invalid `(allow file-read*\n)`.
    let writable_read_allow = if writable_entries.is_empty() {
        String::new()
    } else {
        format!("(allow file-read*\n{})", writable_entries.join("\n"))
    };

    // Ancestor literal-allow entries (task #6c).
    //
    // When a writable path is INSIDE a denied subpath (e.g. an iCloud project
    // under `~/Library/Mobile Documents`), the deny rule blocks reads on every
    // ancestor directory — including directories the agent needs to `stat` or
    // `fs.watch`. Node's fs.watch on a file inside the project traverses the
    // parent chain to register the watcher; if any ancestor is unreadable, the
    // watch syscall returns EPERM.
    //
    // `(literal "PATH")` matches the exact path only, NOT its descendants. So
    // allowing a literal ancestor lets the agent stat/readdir that directory
    // (filenames visible) without exposing sibling contents (which fall under
    // the original deny subpath).
    //
    // Stop walking at `$HOME`: paths outside $HOME are broadly readable
    // (covered by the top-level `(allow file-read*)` rule).
    let ancestor_literal_allow = {
        let home_path = home.clone();
        let mut ancestors: std::collections::BTreeSet<std::path::PathBuf> =
            std::collections::BTreeSet::new();
        for path in writable_paths {
            let p = std::path::Path::new(path);
            for ancestor in p.ancestors().skip(1) {
                let s = ancestor.to_string_lossy();
                // Stop at or above $HOME — everything outside is already allowed.
                if s.len() <= home_path.to_string_lossy().len() {
                    break;
                }
                ancestors.insert(ancestor.to_path_buf());
            }
        }
        if ancestors.is_empty() {
            String::new()
        } else {
            let entries: Vec<String> = ancestors
                .iter()
                .map(|p| format!("  (literal \"{}\")", p.display()))
                .collect();
            format!(
                ";; Ancestor directories of writable_paths — literal allow lets the\n;; agent stat/readdir each parent so `fs.watch` and workspace-marker\n;; traversal work, without re-exposing sibling contents.\n(allow file-read*\n{})",
                entries.join("\n")
            )
        }
    };

    // Network block: kernel-enforced deny or legacy allow-all.
    //
    // When kernel_network_deny is true and a proxy is configured:
    //   (deny default) at the top already blocks all network. We add targeted allows
    //   for the proxy port only. This is the Anthropic sandbox-runtime pattern —
    //   NO explicit (deny network*) rule, which would create precedence conflicts.
    //   That includes both ways to the resolver, its socket in /var/run and its
    //   Mach service (see `mach_lookup_rules`): the proxy looks names up.
    //
    // When kernel_network_deny is false or no proxy configured:
    //   `network_open_rules` permits all network. Proxy env vars are the only enforcement.
    let network_open = !kernel_network_deny || network_config.is_none();
    let network_block = if kernel_network_deny {
        if let Some(nc) = network_config {
            // Extra direct-localhost allows (e.g. the bundled llama-server port
            // for the Goose preset). Each is a loopback service the agent
            // reaches without the proxy; ordinary agents have none, so the
            // confinement to {proxy port} is unchanged for them.
            let extra_port_allows: String = nc
                .extra_localhost_ports
                .iter()
                .map(|p| format!("\n(allow network-outbound (remote ip \"localhost:{}\"))", p))
                .collect();
            format!(
                r#";; Network: kernel-enforced deny (deny default blocks all network)
;; Only the proxy port (+ any explicit extra localhost ports) is reachable.
;; No rule here or below reaches the resolver (its socket in /var/run, its Mach
;; service), so names are looked up by the proxy, outside the sandbox.

;; Allow connecting to the proxy port
(allow network-outbound (remote ip "localhost:{port}")){extra_port_allows}

;; Allow localhost bind + inbound for agent subprocess IPC
;; Uses "*:*" for IPv6 dual-stack compat (::ffff:127.0.0.1 vs 127.0.0.1)
(allow network-bind (local ip "*:*"))
(allow network-inbound (local ip "*:*"))

;; Unix domain sockets for the agent's own IPC. None of the system's sockets in
;; /var/run is allowed: the only one an agent was seen to use is the resolver's.
(allow system-socket (socket-domain AF_UNIX))
(allow network-bind (local unix-socket (subpath "/tmp")))
(allow network-bind (local unix-socket (subpath "/private/tmp")))

;; Kernel event socket (safe, non-network)
(allow system-socket (require-all (socket-domain AF_SYSTEM) (socket-protocol 2)))"#,
                port = nc.proxy_port
            )
        } else {
            // kernel_network_deny is true but no proxy configured — fall back to allow-all
            // (can't enforce deny without a proxy to route through)
            format!(";; Network: no proxy configured, allowing all network\n{}", network_open_rules())
        }
    } else {
        format!(
            ";; Network: legacy mode (proxy env vars provide domain filtering)\n{}",
            network_open_rules()
        )
    };

    Ok(format!(
        r#"(version 1)
(deny default)

;; --- READ POLICY (kernel-enforced project isolation, task #6d) ---
;;
;; Seatbelt evaluates rules in order; the LAST matching rule wins. The chain
;; below enforces full project isolation: agent can read system paths outside
;; $HOME, language tooling / runtime dirs, its own config, and the selected
;; project. Everything else under $HOME is denied — including sibling projects
;; at neutral paths (~/Code/A vs ~/Code/B), which #6c's TCC-enumeration shape
;; left open.
;;
;; Allow-list rationale (Bucket B: runtime, Bucket C: per-agent config):
;;
;;   Node runtime + package managers — agents are Node processes that read
;;   node_modules from wherever their install path lives. On most dev
;;   machines that's /opt/homebrew (outside $HOME, allowed at level 1) but
;;   some users install via nvm/volta/fnm/asdf (under $HOME).
;;
;;   ~/.npm, ~/.npm-global, ~/.nvm, ~/.volta, ~/.fnm, ~/.asdf
;;   ~/.yarn, ~/.pnpm, ~/.bun, ~/.deno
;;   ~/.cargo, ~/.rustup                (ripgrep etc. if built from source)
;;   ~/.pyenv, ~/miniconda3, ~/anaconda3, ~/miniforge3, ~/Library/Python,
;;   ~/.rbenv, ~/.gem/ruby              (Python / Ruby for skill scripts)
;;   ~/.local, ~/.config, ~/.cache      (XDG)
;;   ~/.gitconfig, ~/.ssh/known_hosts?  (git ops — note ~/.ssh is denied below,
;;                                      known_hosts reads handled by git-over-
;;                                      HTTPS, not SSH, so not re-allowed here)
;;
;;   Agent config dirs:
;;   ~/.claude, ~/.codex, ~/.copilot, ~/.gemini, ~/.notesage
;;
;;   macOS native caches and prefs that Node / GUI-adjacent tools hit:
;;   ~/Library/Caches, ~/Library/Application Support, ~/Library/Preferences
;;   (user-data subdirs like Messages/Mail/iCloud are denied by NOT re-allowing
;;   their specific subpaths; the broader Library allow covers only the
;;   general cache/prefs tier. Sensitive subdirs like Application Support/
;;   AddressBook are explicitly denied later.)
;;
;; Why we don't just allow $HOME broadly: sibling-path leak is the primary
;; threat. A deny-by-default rule on $HOME + a curated re-allow list is the
;; only shape that closes it. See #6c task entry for the failed enumeration
;; attempt and the research log explaining why this is the only viable model.

;; 1. Broad allow — covers /usr, /bin, /Library, /System, /opt, /Applications,
;;    /private/var, /tmp. Agents need system libraries; Homebrew node_modules
;;    (the most common install) live at /opt/homebrew/lib/node_modules.
(allow file-read*)

;; 2. Deny every read inside $HOME by default.
(deny file-read* (subpath "{home}"))

;; 3a. Allow stat/readdir on $HOME itself (literal — NOT subpath, so its
;;     children stay denied). Without this, fs.watch/kqueue on any allowed
;;     subpath (like ~/.claude or a writable_path) fails because the parent-
;;     chain traversal hits $HOME and gets EPERM. Verified 2026-04-19 via
;;     claude-agent-acp:stderr logs.
(allow file-read* (literal "{home}"))

;; 3b. Re-allow Bucket B (language tooling / Node runtime) under $HOME.
;;     Bucket C (per-agent config + Copilot keychain literal) is emitted
;;     separately below, driven by the agent_binary identifier (task #24)
;;     so each agent only gets its own config dir.
{tooling_read_allow}

{agent_config_read_allow}

;; 5. Re-allow the selected project(s) — writable_paths. Critical: this is
;;    the ONLY content under $HOME that's project-specific; everything else
;;    above is agent/runtime infrastructure.
{writable_read_allow}

;; 6. Re-allow ancestors of each writable path as a literal (the dir itself,
;;    not its children). Lets fs.watch's parent-chain check and workspace-
;;    marker discovery work when a project is nested deep. Children of the
;;    ancestor (sibling projects) remain denied because `(literal)` does not
;;    cover descendants — only the exact path matches.
{ancestor_literal_allow}

;; Allow writing to specified directories, temp, device nodes, and the
;; agent's OWN config dirs (narrowed by agent_binary — task #24). Keychain
;; is read-only; filtered out of the write-allow list in Rust.
(allow file-write*
{writable_block}
  (subpath "/tmp")
  (subpath "/private/tmp")
  (subpath "/private/var/folders")
{agent_config_write_allow}
  (literal "/dev/null")
  (literal "/dev/tty")
  (literal "/dev/zero")
  (literal "/dev/random")
  (literal "/dev/urandom"))

;; DENY reading sensitive directories (non-configurable; comes last so it
;; overrides every prior allow).
(deny file-read*
  (subpath "{home}/.ssh")
  (subpath "{home}/.aws")
  (subpath "{home}/.gnupg")
  (subpath "{home}/.config/gcloud")
  (regex #"\.env$")
  (regex #"\.env\..*$"))

;; Protect .git internals from writes (read-only access)
(deny file-write*
  (regex #".*\/\.git($|\/.*)"))

;; Protect what the UNSANDBOXED app later executes or takes its settings from
;; (see EXEC_PROTECTED_SUBPATHS). Comes after the file-write allow above so it
;; overrides the ~/.notesage grant and any writable path the user added.
{exec_protected_write_deny}

;; Remembered voices (speaker identification) are biometric data: no agent
;; reads or writes them, although ~/.notesage is otherwise granted.
{private_data_deny}

{network_block}

;; Allow process execution (agents spawn git, grep, etc.)
(allow process-exec*)
(allow process-fork)

;; Allow standard IPC and system info
(allow sysctl-read)
(allow signal)
(allow ipc-posix-shm*)

;; System services, by name. Everything else is refused, among it what starts
;; apps outside the sandbox.
{mach_lookup_rules}
"#,
        writable_block = writable_block,
        writable_read_allow = writable_read_allow,
        ancestor_literal_allow = ancestor_literal_allow,
        agent_config_read_allow = agent_config_read_allow,
        agent_config_write_allow = agent_config_write_allow,
        exec_protected_write_deny = exec_protected_write_deny(&home_str),
        private_data_deny = private_data_deny(&home_str),
        tooling_read_allow = tooling_read_allow(&home_str),
        home = home_str,
        network_block = network_block,
        mach_lookup_rules = mach_lookup_rules(agent_binary, network_open),
    ))
}

/// Write the profile [`sandboxed_command`] would use to a file in the temp
/// dir, for the tests that read it or run commands under it. The app does not
/// start anything from this file. Remove it with [`cleanup_profile`].
#[cfg(target_os = "macos")]
pub fn generate_seatbelt_profile(
    instance_id: &str,
    agent_binary: &str,
    writable_paths: &[String],
    network_config: Option<&NetworkSandboxConfig>,
    kernel_network_deny: bool,
) -> Result<PathBuf, String> {
    let profile = seatbelt_profile(agent_binary, writable_paths, network_config, kernel_network_deny)?;
    let profile_path = std::env::temp_dir().join(format!("notesage-sandbox-{}.sb", instance_id));
    std::fs::write(&profile_path, &profile)
        .map_err(|e| format!("Failed to write sandbox profile: {}", e))?;
    Ok(profile_path)
}

/// Build the command and args for a sandboxed agent spawn on macOS.
/// Returns (program, prefix_args) that should be prepended to the actual agent command.
///
/// `agent_binary` drives per-agent config subpath narrowing (task #24).
///
/// The profile is handed over as an argument, not as a file: the temp dir is
/// writable for every sandboxed process, so one that is already running could
/// swap the file before `sandbox-exec` reads it. `sandbox-exec` is named by its
/// full path because the spawn looks bare names up in the user's shell PATH.
#[cfg(target_os = "macos")]
pub fn sandboxed_command(
    instance_id: &str,
    agent_binary: &str,
    writable_paths: &[String],
    network_config: Option<&NetworkSandboxConfig>,
    kernel_network_deny: bool,
) -> Result<(String, Vec<String>), String> {
    let profile = seatbelt_profile(agent_binary, writable_paths, network_config, kernel_network_deny)?;
    log::info!(target: "notesage::sandbox",
        "Generated Seatbelt profile for {} (kernel_deny={})",
        instance_id, kernel_network_deny
    );
    Ok((
        "/usr/bin/sandbox-exec".to_string(),
        vec!["-p".to_string(), profile],
    ))
}

/// Delete a file written by `generate_seatbelt_profile`.
pub fn cleanup_profile(instance_id: &str) {
    let profile_path = std::env::temp_dir().join(format!("notesage-sandbox-{}.sb", instance_id));
    if profile_path.exists() {
        if let Err(e) = std::fs::remove_file(&profile_path) {
            log::warn!(target: "notesage::sandbox", "Failed to clean up profile {}: {}", profile_path.display(), e);
        }
    }
}

/// Remove the legacy ~/.notesage/sandbox/profiles/ directory (one-time startup cleanup).
/// Profiles are now passed to `sandbox-exec` as an argument.
pub fn cleanup_legacy_profiles() {
    if let Some(home) = dirs::home_dir() {
        let legacy_dir = home.join(".notesage/sandbox/profiles");
        if legacy_dir.is_dir() {
            match std::fs::remove_dir_all(&legacy_dir) {
                Ok(()) => log::info!(target: "notesage::sandbox", "Removed legacy profiles dir: {}", legacy_dir.display()),
                Err(e) => log::warn!(target: "notesage::sandbox", "Failed to remove legacy profiles dir: {}", e),
            }
            // Also remove the parent sandbox/ dir (may contain .DS_Store)
            let sandbox_dir = home.join(".notesage/sandbox");
            let _ = std::fs::remove_dir_all(&sandbox_dir);
        }
    }
}

/// Determine if sandbox should be enabled by default based on binary source.
/// Managed installs (downloaded by Notesage) are sandboxed by default.
/// System installs (the user's own KNOWN agent CLIs) are not sandboxed by default.
///
/// NOTE: this default only applies when the connection carries no explicit
/// `sandboxEnabled` value. `custom_acp` connections (arbitrary user-supplied
/// binaries at absolute paths) are registered with an explicit `true` by
/// `registerCustomAcpConnection` — relying on this source-based default for
/// them would leave arbitrary third-party binaries unsandboxed (locked by the
/// registration test in `useAcpLifecycle.custom-agent.test.ts`).
pub fn should_sandbox_by_default(binary_path: &str) -> bool {
    let managed_dir = dirs::home_dir()
        .unwrap_or_default()
        .join(".notesage/agents/bin");
    Path::new(binary_path).starts_with(&managed_dir)
}

/// No OS sandbox available on this target.
///
/// Reached only on iOS, which cannot spawn subprocesses at all — so the ACP
/// agent and skill-script paths that call this are unreachable there. Returns
/// an error rather than silently running unsandboxed: every caller already
/// documents a degradation path for "sandbox unavailable" (matching a Linux
/// box without `bwrap`), and the error keeps that behaviour explicit instead
/// of inventing a fourth, unsandboxed spawn mode.
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub fn sandboxed_command(
    _instance_id: &str,
    _agent_binary: &str,
    _writable_paths: &[String],
    _network_config: Option<&NetworkSandboxConfig>,
    _kernel_network_deny: bool,
) -> Result<(String, Vec<String>), String> {
    Err("OS sandboxing is not available on this platform".to_string())
}

/// Linux sandbox support via bubblewrap
#[cfg(target_os = "linux")]
pub fn sandboxed_command(
    _instance_id: &str,
    _agent_binary: &str, // Per-agent narrowing not yet implemented on Linux
    writable_paths: &[String],
    network_config: Option<&NetworkSandboxConfig>,
    _kernel_network_deny: bool, // Not implemented on Linux — ignored
) -> Result<(String, Vec<String>), String> {
    let bwrap = std::process::Command::new("which")
        .arg("bwrap")
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());

    if bwrap.is_none() {
        return Err("bubblewrap (bwrap) not found — install it for sandbox support".to_string());
    }

    let mut args = vec![
        "--ro-bind".to_string(), "/usr".to_string(), "/usr".to_string(),
        "--ro-bind".to_string(), "/lib".to_string(), "/lib".to_string(),
        "--ro-bind".to_string(), "/lib64".to_string(), "/lib64".to_string(),
        "--ro-bind".to_string(), "/bin".to_string(), "/bin".to_string(),
        "--ro-bind".to_string(), "/etc/resolv.conf".to_string(), "/etc/resolv.conf".to_string(),
    ];
    for path in writable_paths {
        args.extend(["--bind".to_string(), path.clone(), path.clone()]);
    }

    // Network sandboxing: isolate network namespace
    if network_config.is_some() {
        // Note: --unshare-net blocks all network including localhost.
        // We skip it for now since the proxy runs on localhost TCP.
        // The proxy env vars + Seatbelt (on macOS) enforce the policy.
        // On Linux, rely on proxy env vars as the enforcement mechanism.
        // Full Linux network isolation requires iptables rules or socat bridging (future work).
    }

    args.extend([
        "--bind".to_string(), "/tmp".to_string(), "/tmp".to_string(),
        "--dev".to_string(), "/dev".to_string(),
        "--proc".to_string(), "/proc".to_string(),
        "--".to_string(),
    ]);

    Ok(("bwrap".to_string(), args))
}

#[cfg(test)]
mod tests {
    use super::*;

    // -------------------------------------------------------------------------
    // Exec-protected paths (host-independent: checks the rule text only)
    // -------------------------------------------------------------------------

    #[test]
    fn voice_profiles_are_closed_to_sandboxed_agents_for_reading_and_writing() {
        let rule = private_data_deny("/Users/t");
        assert_eq!(
            rule,
            "(deny file-read*\n  (subpath \"/Users/t/.notesage/voice-profiles\"))\n\
             (deny file-write*\n  (subpath \"/Users/t/.notesage/voice-profiles\"))"
        );
        // The folder named here is the one the profile store uses.
        #[cfg(desktop)]
        {
            let dir = crate::commands::speakers::profiles::default_profiles_dir();
            let home = dirs::home_dir().unwrap();
            assert_eq!(dir, home.join(PRIVATE_DATA_SUBPATHS[0]));
        }
    }

    // -------------------------------------------------------------------------
    // System services (host-independent: checks the rule text only)
    // -------------------------------------------------------------------------

    const EVERY_AGENT: &[&str] = &[
        "claude-agent-acp",
        "codex-acp",
        "copilot",
        "copilot-language-server",
        "gemini",
        "goose",
        "notesage-acp-pi",
        "skill-script",
        "/opt/tools/some-custom-agent",
    ];

    /// The `(allow mach-lookup …)` half of the rules, up to the silent deny.
    fn allowed_services(agent: &str, network_open: bool) -> String {
        let rules = mach_lookup_rules(agent, network_open);
        let (allow, deny) = rules
            .split_once("(deny mach-lookup (with no-log)")
            .expect("an allow block followed by a deny block");
        assert!(!deny.contains("(allow"), "nothing is allowed after the deny:\n{}", rules);
        allow.to_string()
    }

    #[test]
    fn mach_lookup_is_a_list_of_names_for_every_agent() {
        for agent in EVERY_AGENT {
            for open in [true, false] {
                let allow = allowed_services(agent, open);
                assert!(
                    allow.starts_with("(allow mach-lookup\n  (global-name \"com.apple."),
                    "{} got a lookup rule without names:\n{}",
                    agent, allow
                );
                assert_eq!(allow.matches("(allow").count(), 1);
                for service in BASE_MACH_SERVICES {
                    assert!(allow.contains(&format!("\"{}\"", service)), "{} lost {}", agent, service);
                }
            }
        }
    }

    #[test]
    fn mach_lookup_never_reaches_what_starts_apps_or_reads_the_clipboard() {
        for agent in EVERY_AGENT {
            for open in [true, false] {
                let allow = allowed_services(agent, open);
                for refused in [
                    "launchservicesd",
                    "com.apple.lsd",
                    "coreservicesd",
                    "appleevents",
                    "pasteboard",
                    // Looks names up for whoever asks.
                    "SCNetworkReachability",
                ] {
                    assert!(!allow.contains(refused), "{} may look up {}:\n{}", agent, refused, allow);
                }
            }
        }
    }

    #[test]
    fn name_lookup_service_only_comes_with_an_open_network() {
        for agent in EVERY_AGENT {
            assert!(allowed_services(agent, true).contains("com.apple.dnssd.service"));
            assert!(!allowed_services(agent, false).contains("dnssd"), "{}", agent);
        }
    }

    #[test]
    fn certificate_service_under_the_network_rule_is_limited_to_agents_that_need_it() {
        for agent in ["claude-agent-acp", "copilot", "copilot-language-server", "gemini", "notesage-acp-pi"] {
            assert!(!allowed_services(agent, false).contains("trustd"), "{}", agent);
        }
        // Without it every TLS handshake of these two fails; an unknown agent
        // may be built the same way.
        for agent in ["codex-acp", "goose", "/opt/tools/some-custom-agent"] {
            assert!(allowed_services(agent, false).contains(TRUST_MACH_SERVICE), "{}", agent);
        }
        for agent in EVERY_AGENT {
            assert!(allowed_services(agent, true).contains(TRUST_MACH_SERVICE), "{}", agent);
        }
    }

    #[test]
    fn keychain_service_is_limited_to_agents_that_use_it() {
        // A resolved absolute path must match as the bare name does.
        for agent in ["claude-agent-acp", "/opt/homebrew/bin/copilot", "/Users/t/.notesage/agents/bin/codex-acp"] {
            assert!(allowed_services(agent, false).contains(KEYCHAIN_MACH_SERVICE), "{}", agent);
        }
        for agent in ["gemini", "goose", "notesage-acp-pi", "skill-script", "/opt/tools/some-custom-agent"] {
            assert!(!allowed_services(agent, true).contains(KEYCHAIN_MACH_SERVICE), "{}", agent);
        }
    }

    #[test]
    fn exec_protected_deny_covers_every_path_the_app_later_executes() {
        let rule = exec_protected_write_deny("/Users/t");
        assert!(rule.starts_with("(deny file-write*\n"), "got: {}", rule);
        assert!(rule.ends_with(')'));
        for needle in [
            "(subpath \"/Users/t/.notesage/agents/bin\")",
            "(subpath \"/Users/t/.notesage/agents/lib\")",
            "(subpath \"/Users/t/.notesage/agents/dist\")",
            "(subpath \"/Users/t/.notesage/agents/versions.json\")",
            "(subpath \"/Users/t/.notesage/agents/pids\")",
            "(subpath \"/Users/t/.notesage/runtime\")",
            "(subpath \"/Users/t/.notesage/state\")",
            "(subpath \"/Users/t/.notesage/mcp.json\")",
            "(subpath \"/Users/t/.config/git\")",
        ] {
            assert!(rule.contains(needle), "missing `{}` in:\n{}", needle, rule);
        }
    }

    #[test]
    fn exec_protected_deny_leaves_the_rest_of_notesage_and_config_writable() {
        let rule = exec_protected_write_deny("/Users/t");
        // Blanket denies here would break skills, agent state and Goose, which
        // keeps its settings under ~/.config.
        for too_broad in [
            "(subpath \"/Users/t/.notesage\")",
            "(subpath \"/Users/t/.notesage/agents\")",
            "(subpath \"/Users/t/.config\")",
        ] {
            assert!(!rule.contains(too_broad), "`{}` is too broad:\n{}", too_broad, rule);
        }
    }

    /// A rule on `~/.notesage/state` says nothing about a prepared
    /// `~/.notesage` moved into the place of the real one.
    #[test]
    fn every_parent_of_a_protected_path_is_pinned_in_place() {
        let rule = exec_protected_write_deny("/Users/t");
        for rel in EXEC_PROTECTED_SUBPATHS.iter().chain(PRIVATE_DATA_SUBPATHS) {
            for parent in Path::new(rel).ancestors().skip(1) {
                let parent = parent.to_string_lossy();
                if parent.is_empty() {
                    continue; // $HOME itself is not writable.
                }
                let needle = format!("(literal \"/Users/t/{}\")", parent);
                assert!(rule.contains(&needle), "`{}` is not pinned:\n{}", parent, rule);
            }
        }
    }

    #[test]
    fn global_automations_are_closed_to_sandboxed_writes() {
        // An automation in the global folder runs its agent steps without the
        // arming review, with every tool approved.
        let rule = exec_protected_write_deny("/Users/t");
        assert!(
            rule.contains("(subpath \"/Users/t/.notesage/automations\")"),
            "missing the automations folder in:\n{}",
            rule
        );
    }

    #[test]
    fn tooling_read_allow_keeps_the_runtime_and_package_manager_dirs() {
        let rule = tooling_read_allow("/Users/t");
        assert!(rule.starts_with("(allow file-read*\n"), "got: {}", rule);
        assert!(rule.ends_with(')'));
        for rel in [
            ".npm", ".npm-global", ".nvm", ".volta", ".fnm", ".asdf", ".yarn", ".pnpm", ".bun",
            ".deno", ".cargo", ".rustup", ".local", ".config", ".cache", "Library/Caches",
            "Library/Application Support", "Library/Preferences",
        ] {
            let needle = format!("(subpath \"/Users/t/{}\")", rel);
            assert!(rule.contains(&needle), "missing `{}` in:\n{}", needle, rule);
        }
        assert!(rule.contains("(literal \"/Users/t/.gitconfig\")"));
        assert!(rule.contains("(literal \"/Users/t/.gitignore_global\")"));
    }

    #[test]
    fn tooling_read_allow_covers_python_and_ruby_installed_under_home() {
        // A skill script's `python3` or `ruby` may live under the home
        // directory, which is otherwise unreadable inside the sandbox.
        let rule = tooling_read_allow("/Users/t");
        for rel in [
            ".pyenv", "miniconda3", "anaconda3", "miniforge3", "Library/Python", ".rbenv",
            ".gem/ruby",
        ] {
            let needle = format!("(subpath \"/Users/t/{}\")", rel);
            assert!(rule.contains(&needle), "missing `{}` in:\n{}", needle, rule);
        }
        // Not the whole of `~/.gem`: `~/.gem/credentials` is the RubyGems API key.
        assert!(!rule.contains("(subpath \"/Users/t/.gem\")"));
        // Not `~/go`: it holds source trees, not only a toolchain.
        assert!(!rule.contains("/Users/t/go\""));
    }

    // -------------------------------------------------------------------------
    // macOS-only tests (Seatbelt profile generation)
    // -------------------------------------------------------------------------

    #[cfg(target_os = "macos")]
    mod macos {
        use super::*;
        use crate::commands::network_proxy::NetworkSandboxConfig;

        /// Seatbelt is last-match-wins: the deny only takes effect if it comes
        /// after the allow that grants ~/.notesage and ~/.config.
        #[test]
        fn exec_protected_deny_comes_after_the_write_allow() {
            let home = dirs::home_dir().unwrap();
            let home = home.to_string_lossy();
            // Known agent, unknown agent and the skill-script profile all get it.
            for (id, binary) in [
                ("test-exec-deny-claude", "claude-agent-acp"),
                ("test-exec-deny-custom", "/opt/custom/my-agent"),
                ("test-exec-deny-skill", "skill-script"),
            ] {
                let path = generate_seatbelt_profile(id, binary, &[], None, false)
                    .expect("should generate profile");
                let content = std::fs::read_to_string(&path).unwrap();
                cleanup_profile(id);

                let deny = exec_protected_write_deny(&home);
                let deny_at = content
                    .find(&deny)
                    .unwrap_or_else(|| panic!("{}: exec-protected deny missing in:\n{}", binary, content));
                let allow_at = content
                    .find("(allow file-write*")
                    .expect("profile has a file-write allow block");
                assert!(
                    deny_at > allow_at,
                    "{}: deny must follow the file-write allow to override it",
                    binary
                );
                // And nothing re-allows writes afterwards.
                assert!(
                    !content[deny_at..].contains("(allow file-write"),
                    "{}: a later file-write allow would override the deny",
                    binary
                );
            }
        }

        /// The interpreter directories are re-allowed for reading, after the
        /// `$HOME` read deny, and are in no file-write allow.
        #[test]
        fn tooling_dirs_are_readable_and_not_writable() {
            let home = dirs::home_dir().unwrap();
            let home = home.to_string_lossy();
            let id = "test-tooling-read";
            let path = generate_seatbelt_profile(id, "skill-script", &[], None, false)
                .expect("should generate profile");
            let content = std::fs::read_to_string(&path).unwrap();
            cleanup_profile(id);

            let allow = tooling_read_allow(&home);
            let allow_at = content.find(&allow).expect("tooling read allow present");
            let deny_at = content
                .find(&format!("(deny file-read* (subpath \"{}\"))", home))
                .expect("profile denies reading $HOME");
            assert!(allow_at > deny_at, "the re-allow must follow the $HOME read deny");

            let write_at = content.find("(allow file-write*").unwrap();
            let write_block = &content[write_at..content[write_at..].find("(deny file-read*").unwrap() + write_at];
            for rel in [".pyenv", "miniconda3", "anaconda3", "miniforge3", "Library/Python", ".rbenv", ".gem"] {
                assert!(
                    !write_block.contains(&format!("{}/{}", home, rel)),
                    "{} must not be writable:\n{}",
                    rel,
                    write_block
                );
            }
        }

        /// A project folder the user made writable stays writable; only the
        /// protected trees are carved out.
        #[test]
        fn exec_protected_deny_does_not_touch_writable_projects() {
            let id = "test-exec-deny-project";
            let project = "/Users/test/Code/project";
            let path = generate_seatbelt_profile(id, "claude-agent-acp", &[project.to_string()], None, false)
                .expect("should generate profile");
            let content = std::fs::read_to_string(&path).unwrap();
            cleanup_profile(id);

            let deny = exec_protected_write_deny(&dirs::home_dir().unwrap().to_string_lossy());
            assert!(content.contains(&deny), "deny present");
            assert!(!deny.contains(project));
            // The project is still in the write-allow block.
            let allow_at = content.find("(allow file-write*").unwrap();
            let allow_block = &content[allow_at..content.find(&deny).unwrap()];
            assert!(allow_block.contains(&format!("(subpath \"{}\")", project)));
        }

        fn make_network_config(port: u16) -> NetworkSandboxConfig {
            NetworkSandboxConfig {
                proxy_addr: format!("127.0.0.1:{}", port),
                proxy_port: port,
                extra_localhost_ports: Vec::new(),
            }
        }

        fn make_network_config_with_extra(port: u16, extra: Vec<u16>) -> NetworkSandboxConfig {
            NetworkSandboxConfig {
                proxy_addr: format!("127.0.0.1:{}", port),
                proxy_port: port,
                extra_localhost_ports: extra,
            }
        }

        /// Count of `(allow network-outbound (remote ip "localhost:N"))` lines.
        fn localhost_allow_count(content: &str) -> usize {
            content
                .matches(r#"(allow network-outbound (remote ip "localhost:"#)
                .count()
        }

        // Task #9 regression lock: the Local Agent preset profile must allow
        // EXACTLY {proxy port, llama-server port} on localhost — no more.
        #[test]
        fn preset_profile_allows_exactly_proxy_and_llama_ports() {
            let id = "test-preset-ports";
            let nc = make_network_config_with_extra(12345, vec![8137]);
            let result =
                generate_seatbelt_profile(id, "goose", &[], Some(&nc), true);
            let path = result.expect("should generate profile");
            let content = std::fs::read_to_string(&path).unwrap();
            cleanup_profile(id);

            assert!(
                content.contains(r#"(allow network-outbound (remote ip "localhost:12345"))"#),
                "preset profile must allow the proxy port:\n{}",
                content
            );
            assert!(
                content.contains(r#"(allow network-outbound (remote ip "localhost:8137"))"#),
                "preset profile must allow the llama-server port:\n{}",
                content
            );
            assert_eq!(
                localhost_allow_count(&content),
                2,
                "preset profile must allow EXACTLY 2 localhost ports (proxy + llama), got:\n{}",
                content
            );
        }

        // An ordinary agent (no extra ports) stays confined to the proxy port only.
        #[test]
        fn ordinary_agent_allows_only_proxy_port() {
            let id = "test-ordinary-ports";
            let nc = make_network_config(12345);
            let result =
                generate_seatbelt_profile(id, "claude-agent-acp", &[], Some(&nc), true);
            let path = result.expect("should generate profile");
            let content = std::fs::read_to_string(&path).unwrap();
            cleanup_profile(id);

            assert_eq!(
                localhost_allow_count(&content),
                1,
                "ordinary agent must allow EXACTLY the proxy port on localhost, got:\n{}",
                content
            );
        }

        // Goose's Bucket C row: its own config/cache/data/state dirs re-allowed,
        // sibling agent dirs still denied.
        #[test]
        fn goose_bucket_c_grants_own_dirs_only() {
            let id = "test-goose-bucket-c";
            let result = generate_seatbelt_profile(id, "goose", &[], None, false);
            let path = result.expect("should generate profile");
            let content = std::fs::read_to_string(&path).unwrap();
            cleanup_profile(id);

            // Goose's own conventional XDG dirs are the only Bucket C grants.
            for own in [".config/goose", ".cache/goose", ".local/share/goose", ".local/state/goose"] {
                assert!(
                    content.contains(&home_subpath_needle(own)),
                    "Goose profile must re-allow ~/{} — got:\n{}",
                    own,
                    content
                );
            }
            // Sibling agent config dirs stay denied.
            for sibling in [".claude", ".codex", ".gemini", ".copilot"] {
                assert!(
                    !content.contains(&home_subpath_needle(sibling)),
                    "Goose profile must NOT re-allow sibling {} — got:\n{}",
                    sibling,
                    content
                );
            }
        }

        #[test]
        fn profile_contains_deny_default() {
            let id = "test-deny-default";
            let result = generate_seatbelt_profile(id, "claude-agent-acp", &[], None, false);
            let path = result.expect("should generate profile");
            let content = std::fs::read_to_string(&path).unwrap();
            cleanup_profile(id);

            assert!(
                content.contains("(deny default)"),
                "Profile must contain (deny default)"
            );
        }

        #[test]
        fn writable_paths_correctly_allowed() {
            let id = "test-writable-paths";
            let paths = vec![
                "/tmp/mydir".to_string(),
                "/home/test".to_string(),
            ];
            let result = generate_seatbelt_profile(id, "claude-agent-acp", &paths, None, false);
            let path = result.expect("should generate profile");
            let content = std::fs::read_to_string(&path).unwrap();
            cleanup_profile(id);

            assert!(
                content.contains(r#"(subpath "/tmp/mydir")"#),
                "Profile must allow /tmp/mydir"
            );
            assert!(
                content.contains(r#"(subpath "/home/test")"#),
                "Profile must allow /home/test"
            );
        }

        #[test]
        fn read_policy_denies_home_by_default() {
            // Task #6d: the profile must deny all reads inside $HOME by
            // default. This is the rule that closes the sibling-path leak
            // (~/Code/A vs ~/Code/B) that #6c's enumeration shape left open.
            // Without this rule, ANY path in $HOME not explicitly denied was
            // broadly readable — an agent scoped to Project A could still
            // `cat` files in every other user directory outside the curated
            // deny list.
            let id = "test-home-deny";
            let result = generate_seatbelt_profile(id, "claude-agent-acp", &[], None, false);
            let path = result.expect("should generate profile");
            let content = std::fs::read_to_string(&path).unwrap();
            cleanup_profile(id);

            let home = dirs::home_dir().unwrap();
            let expected = format!("(deny file-read* (subpath \"{}\"))", home.display());
            assert!(
                content.contains(&expected),
                "Profile must deny reads inside $HOME by default; expected `{}` in:\n{}",
                expected, content,
            );
        }

        #[test]
        fn read_policy_reallows_runtime_and_agent_configs() {
            // After the deny-by-default on $HOME, the profile MUST re-allow
            // everything an ACP Node agent needs at init: language tooling
            // (~/.npm, ~/.nvm, ~/.yarn, ~/.volta, ~/.cargo, ~/.local, …),
            // XDG dirs (~/.config, ~/.cache), macOS native caches and prefs
            // (~/Library/Caches, ~/Library/Preferences, ~/Library/Application
            // Support), and each supported agent's config dir. Missing any
            // of these will deadlock agent init — the failure mode we saw
            // on 2026-04-19 when deny-by-default was tried without a
            // complete allow list.
            let id = "test-runtime-reallow";
            let result = generate_seatbelt_profile(id, "claude-agent-acp", &[], None, false);
            let path = result.expect("should generate profile");
            let content = std::fs::read_to_string(&path).unwrap();
            cleanup_profile(id);

            let home = dirs::home_dir().unwrap();
            let home_str = home.to_string_lossy();
            for dir in [
                // Bucket B — language tooling
                ".npm", ".npm-global", ".nvm", ".volta", ".fnm", ".asdf",
                ".yarn", ".pnpm", ".bun", ".deno", ".cargo", ".rustup",
                // XDG
                ".local", ".config", ".cache",
                // macOS native caches / prefs
                "Library/Caches", "Library/Application Support", "Library/Preferences",
                // Bucket C — this profile is for claude-agent-acp, so only
                // ~/.claude (plus the app's own ~/.notesage) is re-allowed.
                // Sibling agent dirs (.codex/.copilot/.gemini) are asserted
                // absent by `profile_does_not_leak_sibling_agent_configs`
                // below (task #24).
                ".claude", ".notesage",
            ] {
                let needle = format!("(subpath \"{}/{}\")", home_str, dir);
                assert!(
                    content.contains(&needle),
                    "Profile must re-allow reads in {}; expected `{}` in:\n{}",
                    dir, needle, content,
                );
            }
        }

        #[test]
        fn read_policy_narrows_keychain_to_login_db_only() {
            // Task #6d + #24: GitHub Copilot CLI reads
            // `~/Library/Keychains/login.keychain-db` to resolve its OAuth
            // token from the macOS Keychain (service name `copilot-cli`).
            // The FILE is encrypted at rest — reading it alone exposes
            // ciphertext; decryption still requires securityd + TCC.
            //
            // Two invariants:
            // 1. Copilot profile MUST allow the single keychain file by
            //    (literal), NOT the whole Keychains/ subpath.
            // 2. Non-Copilot agents MUST NOT get the keychain literal at
            //    all — they have no reason to touch node-keytar state.
            let id = "test-keychain-narrow";
            let result = generate_seatbelt_profile(id, "copilot", &[], None, false);
            let path = result.expect("should generate profile");
            let content = std::fs::read_to_string(&path).unwrap();
            cleanup_profile(id);

            let home = dirs::home_dir().unwrap();
            let home_str = home.to_string_lossy();
            let expected_literal = format!(
                "(literal \"{}/Library/Keychains/login.keychain-db\")",
                home_str
            );
            assert!(
                content.contains(&expected_literal),
                "Copilot profile must allow login.keychain-db by literal; expected `{}` in:\n{}",
                expected_literal, content,
            );

            let forbidden_subpath = format!("(subpath \"{}/Library/Keychains\")", home_str);
            assert!(
                !content.contains(&forbidden_subpath),
                "Profile must NOT allow the whole Keychains/ dir via subpath — use the narrow literal instead. Found: `{}`",
                forbidden_subpath,
            );
        }

        #[test]
        fn read_policy_keeps_broad_allow_for_system_paths() {
            // The broad `(allow file-read*)` rule must remain the FIRST read
            // rule — it covers everything outside $HOME (system libs, Homebrew,
            // /Applications, /usr, /private). The $HOME deny that follows
            // narrows the scope without blocking system access.
            let id = "test-broad-allow";
            let result = generate_seatbelt_profile(id, "claude-agent-acp", &[], None, false);
            let path = result.expect("should generate profile");
            let content = std::fs::read_to_string(&path).unwrap();
            cleanup_profile(id);

            assert!(
                content.contains("(allow file-read*)"),
                "Profile must keep broad `(allow file-read*)`; without it /usr, /opt/homebrew, /Applications become unreadable. Profile:\n{}",
                content,
            );
        }

        #[test]
        fn writable_paths_appear_in_both_read_and_write_allows() {
            // Same path list must be allowed for BOTH file-read and file-write.
            // Closing only writes (the pre-#6c behaviour) leaves the read leak
            // open — agent can read every file but only write to the project.
            let id = "test-writable-read-allow";
            let project = "/tmp/notesage-test-project";
            let result = generate_seatbelt_profile(id, "claude-agent-acp", &[project.to_string()], None, false);
            let path = result.expect("should generate profile");
            let content = std::fs::read_to_string(&path).unwrap();
            cleanup_profile(id);

            // Two `(subpath "$project")` occurrences expected: one in the
            // file-read re-allow, one in the file-write allow.
            let count = content.matches(&format!(r#"(subpath "{}")"#, project)).count();
            assert!(
                count >= 2,
                "Project path must appear in both read and write allow blocks (found {} occurrences)",
                count,
            );
        }

        #[test]
        fn sensitive_directories_denied() {
            let id = "test-sensitive-deny";
            let result = generate_seatbelt_profile(id, "claude-agent-acp", &[], None, false);
            let path = result.expect("should generate profile");
            let content = std::fs::read_to_string(&path).unwrap();
            cleanup_profile(id);

            assert!(content.contains(".ssh"), "Profile must deny .ssh");
            assert!(content.contains(".aws"), "Profile must deny .aws");
            assert!(content.contains(".gnupg"), "Profile must deny .gnupg");
            assert!(
                content.contains(".config/gcloud"),
                "Profile must deny .config/gcloud"
            );
            assert!(
                content.contains(r#"(regex #"\.env$")"#),
                "Profile must deny .env files"
            );
            assert!(
                content.contains(r#"(regex #"\.env\..*$")"#),
                "Profile must deny .env.* files"
            );
        }

        #[test]
        fn network_proxy_only_when_kernel_deny_true() {
            let id = "test-proxy-only";
            let nc = make_network_config(8080);
            let result = generate_seatbelt_profile(id, "claude-agent-acp", &[], Some(&nc), true);
            let path = result.expect("should generate profile");
            let content = std::fs::read_to_string(&path).unwrap();
            cleanup_profile(id);

            assert!(
                content.contains(r#"(allow network-outbound (remote ip "localhost:8080"))"#),
                "Profile must allow proxy port outbound"
            );
            assert!(
                !content.contains("(allow network*)"),
                "Profile must NOT contain allow-all network when kernel deny is true with proxy"
            );
        }

        #[test]
        fn network_rule_profile_has_no_way_to_the_resolver() {
            let id = "test-no-resolver";
            let nc = make_network_config(8080);
            let path = generate_seatbelt_profile(id, "claude-agent-acp", &[], Some(&nc), true)
                .expect("should generate profile");
            let content = std::fs::read_to_string(&path).unwrap();
            cleanup_profile(id);

            for line in content.lines().filter(|l| !l.trim_start().starts_with(";;")) {
                assert!(!line.contains("/var/run"), "a system socket is reachable: {}", line);
                assert!(!line.contains("dnssd"), "the resolver's service is reachable: {}", line);
            }
            assert!(!content.contains("(allow mach-lookup)"), "every service is reachable");
        }

        #[test]
        fn open_network_profile_reaches_only_the_resolver_socket_in_var_run() {
            let content = profile_contents("test-var-run", "claude-agent-acp");
            let sockets: Vec<&str> = content.lines().filter(|l| l.contains("unix-socket")).collect();
            assert_eq!(
                sockets,
                [
                    r#"(deny network-outbound (remote unix-socket (subpath "/private/var/run")))"#,
                    r#"(allow network-outbound (remote unix-socket (literal "/private/var/run/mDNSResponder")))"#,
                ]
            );
            // The last matching rule wins, so the deny must follow the allow-all.
            assert!(content.find("(allow network*)").unwrap() < content.find(sockets[0]).unwrap());
            assert!(!content.contains("(allow mach-lookup)"), "every service is reachable");
        }

        #[test]
        fn network_allow_all_when_kernel_deny_false() {
            let id = "test-allow-all-net";
            let nc = make_network_config(9999);
            let result = generate_seatbelt_profile(id, "claude-agent-acp", &[], Some(&nc), false);
            let path = result.expect("should generate profile");
            let content = std::fs::read_to_string(&path).unwrap();
            cleanup_profile(id);

            assert!(
                content.contains("(allow network*)"),
                "Profile must allow all network when kernel_network_deny is false"
            );
        }

        #[test]
        fn network_allow_all_fallback_no_proxy() {
            let id = "test-no-proxy-fallback";
            let result = generate_seatbelt_profile(id, "claude-agent-acp", &[], None, true);
            let path = result.expect("should generate profile");
            let content = std::fs::read_to_string(&path).unwrap();
            cleanup_profile(id);

            assert!(
                content.contains("(allow network*)"),
                "Profile must fallback to allow-all when kernel deny is true but no proxy configured"
            );
        }

        #[test]
        fn profile_path_in_temp_dir_with_correct_name() {
            let id = "test-path-pattern";
            let result = generate_seatbelt_profile(id, "claude-agent-acp", &[], None, false);
            let path = result.expect("should generate profile");
            cleanup_profile(id);

            let expected_name = format!("notesage-sandbox-{}.sb", id);
            assert!(
                path.file_name().unwrap().to_string_lossy() == expected_name,
                "Profile filename must be notesage-sandbox-{{}}.sb, got {:?}",
                path.file_name()
            );
            assert!(
                path.starts_with(std::env::temp_dir()),
                "Profile must be inside temp dir, got {:?}",
                path
            );
        }

        #[test]
        fn cleanup_profile_removes_file() {
            let id = "test-cleanup";
            let result = generate_seatbelt_profile(id, "claude-agent-acp", &[], None, false);
            let path = result.expect("should generate profile");

            assert!(path.exists(), "Profile file must exist after generation");
            cleanup_profile(id);
            assert!(!path.exists(), "Profile file must be gone after cleanup");
        }

        #[test]
        fn sandboxed_command_returns_sandbox_exec() {
            let id = "test-cmd";
            let (program, args) = sandboxed_command(id, "claude-agent-acp", &[], None, false)
                .expect("sandboxed_command should succeed");
            cleanup_profile(id);

            // A bare name would be looked up in the user's shell PATH.
            assert_eq!(program, "/usr/bin/sandbox-exec");
            // The rules themselves, not the name of a file in the temp dir,
            // which every sandboxed process may write.
            assert_eq!(args.len(), 2);
            assert_eq!(args[0], "-p");
            assert!(args[1].starts_with("(version 1)"), "got: {}", args[1]);
            assert!(!std::env::temp_dir().join(format!("notesage-sandbox-{}.sb", id)).exists());
        }

        /// `~/.config` holds settings of programs that run outside the sandbox
        /// (a login shell, git, editors). Goose gets its own folder there.
        #[test]
        fn dot_config_is_not_writable_as_a_whole() {
            let home = dirs::home_dir().unwrap();
            let home = home.to_string_lossy();
            for agent in ["claude-agent-acp", "codex-acp", "gemini", "goose", "skill-script"] {
                let content = profile_contents("test-dot-config", agent);
                let from = content.find("(allow file-write*").unwrap();
                let to = content.find(&exec_protected_write_deny(&home)).unwrap();
                let allow = &content[from..to];
                assert!(!allow.contains(&format!("(subpath \"{}/.config\")", home)), "{}", agent);
                assert_eq!(
                    allow.contains(&format!("(subpath \"{}/.config/goose\")", home)),
                    agent == "goose",
                    "{}", agent
                );
            }
        }

        // ---------------------------------------------------------------------
        // Task #24 — per-agent writable config subpath
        //
        // The pre-#24 profile granted every agent writable access to every
        // supported agent's config dir (~/.claude, ~/.codex, ~/.copilot,
        // ~/.gemini). A claude-agent-acp instance could therefore read (and
        // write to) ~/.codex/ — leaking another provider's state. These tests
        // lock in the narrowing: each profile only emits the config
        // directories + adjacent state files for its own agent_binary.
        // ---------------------------------------------------------------------

        /// Helper: generate profile, read it, clean up, return contents.
        fn profile_contents(id: &str, agent_binary: &str) -> String {
            let result = generate_seatbelt_profile(id, agent_binary, &[], None, false);
            let path = result.expect("should generate profile");
            let content = std::fs::read_to_string(&path).unwrap();
            cleanup_profile(id);
            content
        }

        /// Helper: build a `(subpath "$HOME/<rel>")` needle.
        fn home_subpath_needle(rel: &str) -> String {
            let home = dirs::home_dir().unwrap();
            format!("(subpath \"{}/{}\")", home.to_string_lossy(), rel)
        }

        /// Helper: build a `(literal "$HOME/<rel>")` needle.
        fn home_literal_needle(rel: &str) -> String {
            let home = dirs::home_dir().unwrap();
            format!("(literal \"{}/{}\")", home.to_string_lossy(), rel)
        }

        #[test]
        fn claude_profile_does_not_leak_sibling_agent_configs() {
            let content = profile_contents("task24-claude", "claude-agent-acp");

            // Own config present (subpath for the dir + literal for the
            // sibling state file).
            assert!(
                content.contains(&home_subpath_needle(".claude")),
                "Claude profile must re-allow ~/.claude — got:\n{}",
                content,
            );
            assert!(
                content.contains(&home_literal_needle(".claude.json")),
                "Claude profile must re-allow ~/.claude.json literal — got:\n{}",
                content,
            );

            // Sibling agent dirs MUST be absent.
            for sibling in [".codex", ".copilot", ".gemini"] {
                assert!(
                    !content.contains(&home_subpath_needle(sibling)),
                    "Claude profile must NOT contain ~{}— leak of sibling agent config:\n{}",
                    sibling, content,
                );
            }

            // Keychain literal IS present — Claude's SDK reads OAuth tokens
            // via node-keytar at session/prompt time (same shape as Copilot).
            // Narrowed to the single login.keychain-db file so metadata /
            // per-user keychains stay denied.
            assert!(
                content.contains("Library/Keychains/login.keychain-db"),
                "Claude profile must allow login.keychain-db literal — required for session/prompt OAuth:\n{}",
                content,
            );
        }

        #[test]
        fn codex_profile_does_not_leak_sibling_agent_configs() {
            let content = profile_contents("task24-codex", "codex-acp");

            assert!(
                content.contains(&home_subpath_needle(".codex")),
                "Codex profile must re-allow ~/.codex — got:\n{}",
                content,
            );

            for sibling in [".claude", ".copilot", ".gemini"] {
                assert!(
                    !content.contains(&home_subpath_needle(sibling)),
                    "Codex profile must NOT contain ~{} — leak of sibling agent config:\n{}",
                    sibling, content,
                );
            }
            assert!(
                !content.contains(".claude.json"),
                "Codex profile must NOT contain .claude.json literal:\n{}",
                content,
            );
            assert!(
                !content.contains("Library/Keychains/login.keychain-db"),
                "Codex profile must NOT allow login.keychain-db — Copilot-specific:\n{}",
                content,
            );
        }

        #[test]
        fn copilot_profile_does_not_leak_sibling_agent_configs() {
            let content = profile_contents("task24-copilot", "copilot");

            assert!(
                content.contains(&home_subpath_needle(".copilot")),
                "Copilot profile must re-allow ~/.copilot — got:\n{}",
                content,
            );
            // Copilot-specific: narrow keychain literal IS allowed.
            assert!(
                content.contains("Library/Keychains/login.keychain-db"),
                "Copilot profile must allow login.keychain-db (node-keytar OAuth):\n{}",
                content,
            );

            for sibling in [".claude", ".codex", ".gemini"] {
                assert!(
                    !content.contains(&home_subpath_needle(sibling)),
                    "Copilot profile must NOT contain ~{} — leak of sibling agent config:\n{}",
                    sibling, content,
                );
            }
            assert!(
                !content.contains(".claude.json"),
                "Copilot profile must NOT contain .claude.json literal:\n{}",
                content,
            );
        }

        #[test]
        fn copilot_lsp_binary_also_gets_copilot_config() {
            // Both `copilot` (CLI) and `copilot-language-server` (LSP) map
            // to the same Copilot config narrowing.
            let content = profile_contents("task24-copilot-lsp", "copilot-language-server");
            assert!(
                content.contains(&home_subpath_needle(".copilot")),
                "copilot-language-server must re-allow ~/.copilot:\n{}",
                content,
            );
            assert!(
                content.contains("Library/Keychains/login.keychain-db"),
                "copilot-language-server must allow login.keychain-db:\n{}",
                content,
            );
        }

        #[test]
        fn gemini_profile_does_not_leak_sibling_agent_configs() {
            let content = profile_contents("task24-gemini", "gemini");

            assert!(
                content.contains(&home_subpath_needle(".gemini")),
                "Gemini profile must re-allow ~/.gemini — got:\n{}",
                content,
            );

            for sibling in [".claude", ".codex", ".copilot"] {
                assert!(
                    !content.contains(&home_subpath_needle(sibling)),
                    "Gemini profile must NOT contain ~{} — leak of sibling agent config:\n{}",
                    sibling, content,
                );
            }
            assert!(
                !content.contains(".claude.json"),
                "Gemini profile must NOT contain .claude.json literal:\n{}",
                content,
            );
            assert!(
                !content.contains("Library/Keychains/login.keychain-db"),
                "Gemini profile must NOT allow login.keychain-db — Copilot-specific:\n{}",
                content,
            );
        }

        #[test]
        fn unknown_agent_binary_gets_only_notesage_config() {
            // Defensive default: if an unknown/custom agent binary is
            // spawned under the sandbox, we don't leak any provider's
            // config dir. Only Notesage's own ~/.notesage remains so the
            // app itself can read bundled skills/meta.
            let content = profile_contents("task24-unknown", "some-random-agent");

            assert!(
                content.contains(&home_subpath_needle(".notesage")),
                "Unknown-agent profile must still re-allow ~/.notesage:\n{}",
                content,
            );
            for sibling in [".claude", ".codex", ".copilot", ".gemini"] {
                assert!(
                    !content.contains(&home_subpath_needle(sibling)),
                    "Unknown-agent profile must NOT contain ~{} — defense in depth:\n{}",
                    sibling, content,
                );
            }
            assert!(
                !content.contains(".claude.json"),
                "Unknown-agent profile must NOT contain .claude.json literal:\n{}",
                content,
            );
            assert!(
                !content.contains("Library/Keychains/login.keychain-db"),
                "Unknown-agent profile must NOT allow login.keychain-db:\n{}",
                content,
            );
        }

        // ---------------------------------------------------------------------
        // Local-AI-agents task #3 — conservative defaults for unknown/custom
        // agent binaries.
        //
        // Custom ACP agents (any binary the user registers) must start
        // maximally confined: no Bucket C re-allow entries, deny-by-default
        // $HOME reads, and the deny-last sensitive entries intact. The `_`
        // arm in `agent_config_entries` grants nothing — these tests lock
        // that in so a future Bucket C edit can't accidentally widen the
        // unknown-basename profile.
        // ---------------------------------------------------------------------

        #[test]
        fn unknown_basenames_get_no_bucket_c_entries() {
            // Bare names AND absolute paths (basename extraction must not
            // accidentally match a known agent for custom binaries).
            for (id, binary) in [
                ("task3-goose-custom", "goose-custom"),
                ("task3-my-agent", "my-agent"),
                ("task3-abs-custom", "/Users/peter/.notesage/agents/bin/my-agent"),
            ] {
                let content = profile_contents(id, binary);

                for bucket_c in [".claude", ".codex", ".copilot", ".gemini"] {
                    assert!(
                        !content.contains(&home_subpath_needle(bucket_c)),
                        "Unknown binary {binary} must NOT get ~{bucket_c} — Bucket C is opt-in via writable-paths UI:\n{content}",
                    );
                }
                assert!(
                    !content.contains(".claude.json"),
                    "Unknown binary {binary} must NOT get the .claude.json literal:\n{content}",
                );
                assert!(
                    !content.contains("Library/Keychains/login.keychain-db"),
                    "Unknown binary {binary} must NOT get the keychain literal:\n{content}",
                );
            }
        }

        #[test]
        fn known_basenames_keep_bucket_c_grants() {
            // One assertion per known agent — a future refactor of the
            // Bucket C table can't silently drop a grant without failing here.
            for (id, binary, expected) in [
                ("task3-keep-claude", "claude-agent-acp", ".claude"),
                ("task3-keep-codex", "codex-acp", ".codex"),
                ("task3-keep-copilot", "copilot", ".copilot"),
                ("task3-keep-copilot-lsp", "copilot-language-server", ".copilot"),
                ("task3-keep-gemini", "gemini", ".gemini"),
            ] {
                let content = profile_contents(id, binary);
                assert!(
                    content.contains(&home_subpath_needle(expected)),
                    "{binary} profile must keep its ~{expected} Bucket C grant:\n{content}",
                );
            }
        }

        #[test]
        fn unknown_basename_profile_keeps_home_deny_and_deny_last() {
            // Maximal confinement: the unknown-basename profile must keep the
            // deny-by-default $HOME read rule AND the explicit deny-last
            // sensitive entries — Bucket C narrowing must not perturb either.
            let content = profile_contents("task3-unknown-denies", "my-agent");

            let home = dirs::home_dir().unwrap();
            let home_deny = format!("(deny file-read* (subpath \"{}\"))", home.display());
            assert!(
                content.contains(&home_deny),
                "Unknown-agent profile must deny $HOME reads by default; expected `{}` in:\n{}",
                home_deny, content,
            );

            for sensitive in [".ssh", ".aws", ".gnupg"] {
                let needle = home_subpath_needle(sensitive);
                assert!(
                    content.contains(&needle),
                    "Unknown-agent profile must keep the ~{} deny-last entry; expected `{}` in:\n{}",
                    sensitive, needle, content,
                );
            }
            assert!(
                content.contains(r#"(regex #"\.env$")"#),
                "Unknown-agent profile must keep the .env deny regex:\n{}",
                content,
            );
            assert!(
                content.contains(r#"(regex #"\.env\..*$")"#),
                "Unknown-agent profile must keep the .env.* deny regex:\n{}",
                content,
            );
        }

        #[test]
        fn writable_block_narrowed_to_own_agent() {
            // Task #24 also narrows the file-write* block — a Claude profile
            // must NOT permit writes to ~/.codex, ~/.copilot, ~/.gemini.
            // Writes to the agent's OWN config dir remain allowed so it can
            // update its own state.
            let content = profile_contents("task24-write-claude", "claude-agent-acp");

            // The file-write* block is the one that appears AFTER the
            // `(allow file-write*` opening. A simple substring check on
            // the sibling path is sufficient — if any section contains it,
            // the profile leaks write access.
            for sibling in [".codex", ".copilot", ".gemini"] {
                assert!(
                    !content.contains(&home_subpath_needle(sibling)),
                    "Claude profile must NOT grant any access (read or write) to ~{}:\n{}",
                    sibling, content,
                );
            }
        }

        #[test]
        fn agent_config_entries_claude() {
            // Direct coverage of the mapping helper — locks in the exact
            // entry shape so future regressions surface here, not only in
            // the full-profile integration tests.
            let entries = agent_config_entries("claude-agent-acp");
            let has_claude_subpath = entries.iter().any(|e| matches!(e, SandboxEntry::Subpath(".claude")));
            let has_claude_json = entries.iter().any(|e| matches!(e, SandboxEntry::Literal(".claude.json")));
            let has_claude_json_backup = entries.iter().any(|e| matches!(e, SandboxEntry::Literal(".claude.json.backup")));
            let has_notesage = entries.iter().any(|e| matches!(e, SandboxEntry::Subpath(".notesage")));
            assert!(has_claude_subpath, "Missing .claude subpath entry");
            assert!(has_claude_json, "Missing .claude.json literal entry");
            assert!(has_claude_json_backup, "Missing .claude.json.backup literal entry");
            assert!(has_notesage, "Missing .notesage subpath entry");
            // No cross-agent contamination
            for rel in [".codex", ".copilot", ".gemini"] {
                assert!(
                    !entries.iter().any(|e| matches!(e, SandboxEntry::Subpath(r) if *r == rel)),
                    "claude mapping must not include {rel}"
                );
            }
        }

        #[test]
        fn agent_config_entries_copilot_includes_keychain() {
            let entries = agent_config_entries("copilot");
            let has_keychain = entries.iter().any(|e| matches!(
                e,
                SandboxEntry::Literal("Library/Keychains/login.keychain-db")
            ));
            assert!(
                has_keychain,
                "Copilot mapping must include login.keychain-db literal (node-keytar OAuth)"
            );
        }

        #[test]
        fn agent_config_entries_codex_gemini_exclude_keychain() {
            // Codex and Gemini don't use the macOS keychain — their OAuth
            // state lives in ~/.codex and ~/.gemini respectively. Claude
            // and Copilot both use node-keytar and need login.keychain-db
            // (covered by dedicated tests below).
            for binary in ["codex-acp", "gemini", "random-agent"] {
                let entries = agent_config_entries(binary);
                let has_keychain = entries.iter().any(|e| matches!(
                    e,
                    SandboxEntry::Literal("Library/Keychains/login.keychain-db")
                ));
                assert!(
                    !has_keychain,
                    "{binary} mapping must NOT include login.keychain-db"
                );
            }
        }

        #[test]
        fn agent_config_entries_claude_includes_keychain() {
            // Regression lock: Claude Code's SDK reads OAuth tokens from the
            // macOS keychain via node-keytar at session/prompt time. Without
            // it, session/new succeeds but session/prompt returns -32000
            // "Authentication required" — observed 2026-04-19.
            let entries = agent_config_entries("claude-agent-acp");
            let has_keychain = entries.iter().any(|e| matches!(
                e,
                SandboxEntry::Literal("Library/Keychains/login.keychain-db")
            ));
            assert!(
                has_keychain,
                "Claude mapping must include login.keychain-db literal (node-keytar OAuth token)"
            );
        }

        // Regression lock: acp.rs passes the RESOLVED absolute path to
        // sandboxed_command, not the raw command name. Before the basename
        // extraction in agent_config_entries, every absolute-path caller
        // fell into the `_` arm, silently stripping Bucket C and denying
        // ~/.codex, ~/.copilot, etc. — reproduced 2026-04-19 in user testing:
        // all three of Claude/Codex/Copilot failed at session/new because
        // config reads returned EPERM. Gemini worked because its OAuth
        // cache lives outside ~/.gemini.
        #[test]
        fn agent_config_entries_resolves_absolute_paths() {
            let cases = [
                ("/opt/homebrew/bin/claude-agent-acp", ".claude"),
                ("/Users/peter/.notesage/agents/bin/codex-acp", ".codex"),
                ("/opt/homebrew/bin/copilot", ".copilot"),
                ("/opt/homebrew/bin/gemini", ".gemini"),
            ];
            for (full_path, expected_subpath) in cases {
                let entries = agent_config_entries(full_path);
                let has_expected = entries.iter().any(|e|
                    matches!(e, SandboxEntry::Subpath(r) if *r == expected_subpath)
                );
                assert!(
                    has_expected,
                    "Absolute path {full_path} must resolve to {expected_subpath} (basename extraction); got {entries:?}"
                );
            }
        }

        // Task #17 (PRD 2026-07-29-pi-local-agent-preset) regression lock:
        // the pi preset's processes get NO Bucket C $HOME grants — the whole
        // footprint (PI_CODING_AGENT_DIR, sessions, extensions) lives under
        // the `.notesage` write-allow, so any future "helpful" grant for the
        // `pi` or `notesage-acp-pi` basenames would silently widen the
        // maximal-confinement guarantee. The network side is covered by the
        // existing exact-{proxy, llama} port lock, which is agent-agnostic.
        #[test]
        fn pi_preset_binaries_get_no_bucket_c_home_grants() {
            // `agent_config_entries` always includes `.notesage` — the app's own
            // config dir, granted to every agent regardless of provider. That is
            // NOT a Bucket C grant, so asserting the result is empty could never
            // hold; the property being locked is that the pi binaries add
            // nothing on top of it.
            for binary in [
                "pi",
                "notesage-acp-pi",
                "/Users/peter/.notesage/agents/bin/pi",
                "/Users/peter/.notesage/agents/bin/notesage-acp-pi",
            ] {
                let entries = agent_config_entries(binary);
                assert_eq!(
                    entries,
                    vec![SandboxEntry::Subpath(".notesage")],
                    "{binary} must add ZERO Bucket C entries beyond the shared \
                     .notesage grant (maximal confinement); got {entries:?}"
                );
            }
        }

        #[test]
        fn bucket_c_lock_would_catch_a_new_grant() {
            // Guards the guard: the assertion above is only meaningful if a
            // per-agent grant would actually show up in the comparison. An agent
            // that HAS Bucket C entries must not match the pi shape.
            let claude = agent_config_entries("claude-agent-acp");
            assert_ne!(
                claude,
                vec![SandboxEntry::Subpath(".notesage")],
                "an agent with Bucket C grants must differ from the pi baseline, \
                 otherwise the pi lock proves nothing"
            );
            assert!(claude.contains(&SandboxEntry::Subpath(".claude")));
        }
    }

    // -------------------------------------------------------------------------
    // Cross-platform tests
    // -------------------------------------------------------------------------

    #[test]
    fn should_sandbox_managed_install() {
        let home = dirs::home_dir().unwrap_or_default();
        let managed = home.join(".notesage/agents/bin/claude-agent");
        assert!(
            should_sandbox_by_default(&managed.to_string_lossy()),
            "Managed install path should be sandboxed by default"
        );
    }

    #[test]
    fn should_not_sandbox_system_install() {
        assert!(
            !should_sandbox_by_default("/usr/local/bin/agent"),
            "System install path should NOT be sandboxed by default"
        );
    }
}
