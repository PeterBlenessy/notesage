# Tauri Commands

All frontend-to-backend communication uses Tauri IPC commands. These are defined in `src-tauri/src/commands/` and invoked from the frontend via `@tauri-apps/api/core`.

> **Note:** This document covers a subset of commonly used commands. See `docs/architecture.md` for the full command module inventory.

## File Operations

Located in `src-tauri/src/commands/file.rs`

### read_file

Reads a file from the filesystem.

```rust
#[tauri::command]
async fn read_file(path: String) -> Result<String, String>
```

**Parameters:**

- `path`: Absolute path to the file

**Returns:**

- `Ok(String)`: File contents as UTF-8 string
- `Err(String)`: Error message if file cannot be read

**Frontend usage:**

```typescript
import { invoke } from '@tauri-apps/api/core';

const content = await invoke<string>('read_file', { path: '/path/to/file.md' });
```

### write_file

Writes content to a file.

```rust
#[tauri::command]
async fn write_file(path: String, content: String) -> Result<(), String>
```

**Parameters:**

- `path`: Absolute path to the file
- `content`: File contents to write

**Returns:**

- `Ok(())`: Success
- `Err(String)`: Error message if file cannot be written

A successful write of the open document's path also drops the unsaved text the backend was holding for it from before the write (see `stash_unsaved_document` below), so a quit right after a save cannot put older text back.

**Frontend usage:**

```typescript
await invoke('write_file', { path: '/path/to/file.md', content: '# Hello' });
```

### stash_unsaved_document / clear_unsaved_document / recover_unsaved_document

Hold the open document's unsaved text in the backend so it can be written when the app exits. Quitting (⌘Q, the Dock, logging out) terminates the app without giving the WebView a turn to save, and auto-save runs a second after the last keystroke; `RunEvent::Exit` writes whatever is still held. Desktop only.

```rust
#[tauri::command]
async fn stash_unsaved_document(path: String, content: String, seq: u64) -> Result<(), String>

#[tauri::command]
async fn clear_unsaved_document(seq: u64) -> Result<(), String>

#[tauri::command]
async fn recover_unsaved_document() -> Result<Option<String>, String>
```

**Parameters:**

- `path`: Absolute path of the document with unsaved changes
- `content`: The whole file as a save would write it (frontmatter included)
- `seq`: A number that grows with every call to either command. Commands may be handled out of order; a message with a lower number than one already applied is ignored, so a late "stash" cannot bring back text that a later "clear" (the document was saved or deleted) took back.

There is one slot: a stash replaces the previous one. The exit write goes into the file itself, as `write_file` does: it follows a symlink, keeps the file's attributes, fails on a read-only note, and does not re-create a folder that no longer exists.

The held text is never allowed to be older than the file. `write_file` runs through the same state: when a write of the held path succeeds, text held since before that write started is dropped (text stashed while it was in flight is kept), and the exit write waits up to 750 ms for a write of the same path that is still in flight.

`recover_unsaved_document` is for a WebView that starts over without the process exiting (the reload after sleep). It writes whatever is held, returns the path written (`None` on a fresh launch) and lets the sequence numbers start over. It must be awaited before any document is read from disk.

**Frontend usage:** only through `src/lib/unsaved-stash.ts`: `startUnsavedStash()`, which `useAppLifecycle` starts once, and `recoverUnsavedFromBeforeReload()`, which the start-up document restore awaits.

### list_directory

Lists all files and folders in a directory, recursively.

```rust
#[tauri::command]
async fn list_directory(path: String, show_hidden: Option<bool>, max_depth: Option<usize>) -> Result<Vec<FileEntry>, String>
```

**Parameters:**

- `path`: Absolute path to the directory
- `show_hidden`: Optional. When `true`, includes dotfiles and dot-directories. Default `false` (hides entries starting with `.`). Even when `true`, `.DS_Store` and `.git/objects|pack|logs` are always excluded.

**Returns:**

- `Ok(Vec<FileEntry>)`: Array of file entries with nested children. Hidden entries sorted after regular entries within each directory level.
- `Err(String)`: Error message if directory cannot be read

**Frontend usage:**

```typescript
const entries = await invoke<FileEntry[]>('list_directory', { path: '/path/to/project', showHidden: true });
```

`max_depth: 0` lists only the directory itself: each subfolder comes back with `truncated: true` and empty `children`, without being walked. The library's top-level project scan uses this; the default is the full depth-limited walk. Runs on a blocking thread.

### trash_path

```rust
async fn trash_path(path: String) -> Result<(), String>
```

Moves one file or folder to the system Trash, where it can be put back. The sidebar's "Move to trash" (`useFileOperations().deletePath`), the Inbox and Recordings use it; none of them call the permanent `delete_path`. Desktop only.

### trash_paths

```rust
async fn trash_paths(paths: Vec<String>) -> Result<Vec<String>, String>
```

Moves several paths to the system Trash in one call and returns the paths that could not be trashed. The Inbox uses it for multi-select delete instead of one `trash_path` call per file.

### index_open

```rust
async fn index_open(project_paths: Vec<String>) -> Result<(), String>
```

Opens the global index database and each given project's database without indexing anything. Startup calls it before the file watchers start, because the index pass itself now runs in the background: a watcher event for a project whose database is not registered yet would otherwise be indexed into the global database and counted twice.

### index_set_library_roots

```rust
async fn index_set_library_roots(roots: Vec<String>) -> Result<(), String>
```

Tells the index where the library is. `roots` are absolute paths: the synced (iCloud) library when there is one, then the notes root (`libraryIndexRoots` in `src/lib/library-index-roots.ts` builds the list from `settings.icloudNotesagePath`, `settings.notesRootPath` and the home directory). They decide two things: what the global pass of `index_init` walks, and which folders besides the projects are in scope for the link graph. Nothing is indexed by this command.

The roots live in `IndexState` for the session and are not persisted; until the command is called, and when it is given no usable root, both fall back to `~/Notesage`. The backend drops a root that is not absolute (an unexpanded `~/…`), the home directory or anything above it (the pass is recursive), and a root that lies inside another root.

**Callers:** `reloadTreesBody` at startup, before `index_open` and so before the watchers start; `useProjectIndexSync` when the roots change while the app is running (the library is moved to or from iCloud, the notes root is changed), followed by `index_open` for the current projects and a global `index_init`.

Desktop only, like every other `index_*` command (none of them is in the iOS handler list).

### index_init

```rust
async fn index_init(project_path: Option<String>) -> Result<IndexStats, String>
```

Opens one scope's index database and brings it up to date with the files on disk: the project at `project_path`, or the global scope when it is `None`. Startup runs it once for the global scope and then once per project, in the background and in parallel; `useProjectIndexSync` runs it for a project that joins the workspace later, and runs the global pass again when the library root changes.

**The global scope** is everything in the library root(s) (see `index_set_library_roots`) that belongs to no project: the Inbox, the recordings' transcripts and loose notes. The directories of registered projects are skipped, at any depth: a project inside the library is indexed by its own pass into its own database, and indexing it here as well counted its tags, mentions and tasks twice (every query adds the global database's answer to the projects'). Rows an earlier version left in the global database for such a project are removed when the project's pass, or the global pass, finishes. A root that does not exist contributes no files; the pass still runs, so the rows of a library that moved away are pruned.

**What a pass reads.** Each file is statted; it is read only when its mtime or size differs from the indexed row. A file whose content is not on this Mac (an evicted iCloud file) is never read, so a pass never downloads anything, and whatever is already indexed for it is kept. Rows whose file no longer exists are removed.

**What is indexable.** Markdown (`.md`, `.markdown`, `.mdx`, in any letter case) with its text, tags, mentions, headings and tasks; other text formats (`.txt`, `.html`, `.json`, source code, …) as full text only, HTML by its visible text. Images, PDF, audio and other binary files are not indexed.

**Events emitted** (the scope is `project_path`, `null` for the global pass, in both):

| Event | Payload | When |
| --- | --- | --- |
| `index-progress` | `{ project_path: string \| null, current: number, total: number }` | Once when the pass starts (`current: 0`, as soon as the directory has been scanned and `total` is known), every 50 files in between, and once when it ends (`current == total`). Every pass emits its first and last event whatever its size; a pass over an empty directory emits `0 / 0` twice. |
| `index-ready` | `{ project_path: string \| null }` | When the pass has finished successfully. **Not** emitted when the pass fails, so "is it still running" must not hang on this event alone. |

`current` and `total` count the files of that one pass. The payload used to have no `project_path` and was only sent for passes over 50 files, so the numbers restarted from zero for every project; the frontend now keeps the numbers per scope and adds them up (`src/lib/index-progress.ts`). No index lock is held while either event is emitted.

`useIndexProgressListener` (mounted once in `App.tsx`) is the only listener for `index-progress`; it feeds `index-progress-store`, which also hears from `initIndexWithRecovery` when each `index_init` call begins and returns. The index-backed views listen to `index-ready` to query again.


### create_file

Creates a new empty file. Fails with `File already exists: <path>` when the path exists; it never truncates an existing file.

```rust
#[tauri::command]
async fn create_file(path: String) -> Result<(), String>
```

**Parameters:**

- `path`: Absolute path to the new file

**Returns:**

- `Ok(())`: Success
- `Err(String)`: Error message if file cannot be created

### create_directory

Creates a new directory.

```rust
#[tauri::command]
async fn create_directory(path: String) -> Result<(), String>
```

**Parameters:**

- `path`: Absolute path to the new directory

**Returns:**

- `Ok(())`: Success
- `Err(String)`: Error message if directory cannot be created

### rename_path

Renames a file or directory.

```rust
#[tauri::command]
async fn rename_path(old_path: String, new_path: String) -> Result<(), String>
```

**Parameters:**

- `old_path`: Current absolute path
- `new_path`: New absolute path

**Returns:**

- `Ok(())`: Success
- `Err(String)`: Error message if path cannot be renamed

### copy_directory

Recursively copies a directory and all its contents to a new location. Works across filesystem boundaries (unlike `rename_path` which may fail for cross-device moves).

```rust
#[tauri::command]
async fn copy_directory(source: String, destination: String) -> Result<(), String>
```

**Parameters:**

- `source`: Absolute path to the source directory
- `destination`: Absolute path to the destination directory (must not exist)

**Returns:**

- `Ok(())`: Success
- `Err(String)`: Error message if copy fails

**Frontend usage:**

```typescript
await invoke('copy_directory', { source: '/path/to/skill', destination: '/new/path/to/skill' });
```

### delete_path

Deletes a file or directory.

```rust
#[tauri::command]
async fn delete_path(path: String) -> Result<(), String>
```

**Parameters:**

- `path`: Absolute path to delete

**Returns:**

- `Ok(())`: Success
- `Err(String)`: Error message if path cannot be deleted

**Warning:** This is a permanent deletion (`fs::remove_file` / `fs::remove_dir_all`), for the app's own files (sidecars, drawings, skills, migration steps). Anything the UI says is "moved to the trash" must call `trash_path` instead.

### path_exists

Checks if a path exists.

```rust
#[tauri::command]
async fn path_exists(path: String) -> Result<bool, String>
```

**Parameters:**

- `path`: Absolute path to check

**Returns:**

- `Ok(true)`: Path exists
- `Ok(false)`: Path does not exist
- `Err(String)`: Error message if check fails

### file_size

On-disk size of a file in bytes, without reading it. The recordings scanner's partial-download gate (PRD `2026-09-05-ios-recordings`): a phone bundle is transcribed only once `file_size(audio.m4a)` equals the `audio.bytes` its `recording.json` recorded at stop time.

```rust
#[tauri::command]
async fn file_size(path: String) -> Result<u64, String>
```

**Parameters:**

- `path`: Absolute path to the file

**Returns:**

- `Ok(u64)`: Size in bytes
- `Err(String)`: The path is missing (including an evicted iCloud placeholder — see `icloud_ensure_downloaded`) or is not a regular file

**Frontend usage:**

```typescript
const bytes = await tauriApi.fileSize('/path/to/Recording 2026-09-05 14-02-11/audio.m4a');
```

### get_device_name

This machine's user-facing name — `"Peter's MacBook Pro"` — the label the Mac writes into a recording manifest's `transcription.device` when it claims or finishes a transcription, so the phone can say *Transcribing on Peter's Mac…*. macOS reads the computer name from System Settings > General > About (`scutil --get ComputerName`); other platforms use the hostname without its domain suffix. Never empty.

```rust
#[tauri::command]
async fn get_device_name() -> Result<String, String>
```

**Frontend usage:**

```typescript
const device = await tauriApi.getDeviceName();
```

## FileEntry Struct

Used by `list_directory` to represent the file tree structure.

```rust
#[derive(Serialize, Deserialize)]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_directory: bool,
    pub children: Option<Vec<FileEntry>>,
    pub hidden: bool,
}
```

**Fields:**

- `name`: Filename or directory name (not full path)
- `path`: Absolute path to the file/directory
- `is_directory`: `true` if this is a directory, `false` if file
- `children`: For directories, contains nested FileEntry array. For files, this is `None`.
- `hidden`: `true` if the entry name starts with `.`. Always populated regardless of `show_hidden` — used by the frontend for dimmed styling.

**TypeScript interface:**

```typescript
interface FileEntry {
  name: string;
  path: string;
  is_directory: boolean;
  children?: FileEntry[];
  hidden: boolean;
}
```

## Dialog Operations

Located in `src-tauri/src/commands/dialog.rs`

### open_folder_dialog

Shows native folder picker dialog.

```rust
#[tauri::command]
async fn open_folder_dialog(app: tauri::AppHandle) -> Result<Option<String>, String>
```

**Parameters:**

- `app`: Tauri AppHandle (automatically injected by Tauri)

**Returns:**

- `Ok(Some(String))`: User selected a folder, returns absolute path
- `Ok(None)`: User cancelled the dialog
- `Err(String)`: Error message if dialog fails

**Frontend usage:**

```typescript
const folderPath = await invoke<string | null>('open_folder_dialog');
if (folderPath) {
  // User selected a folder
}
```

### run_in_terminal

Opens Terminal.app (macOS) and runs a command. Used for agent authentication flows where the CLI needs interactive terminal access: Gemini CLI Google OAuth at initial registration, and the re-authentication flow (`src/lib/ai/reauth.ts → reauthenticateAgent`) which uses the same `getAuthGuide()` command that drives initial sign-in. Graceful fallback: frontend copies the command to the clipboard if the invoke rejects.

```rust
#[tauri::command]
async fn run_in_terminal(command: String) -> Result<(), String>
```

**Parameters:**

- `command`: Shell command to execute in Terminal.app

**Returns:**

- `Ok(())`: Terminal opened successfully
- `Err(String)`: Error message (only supported on macOS)

**Frontend usage:**

```typescript
await invoke('run_in_terminal', { command: 'cd /tmp && gemini' });
```

### copilot_lsp_finish_auth

Executes the stashed `finishDeviceFlow` command from the Copilot LSP sign-in response. Called by the frontend when the user clicks "Open GitHub" — this starts OAuth polling and the LSP opens the browser internally.

```rust
#[tauri::command]
async fn copilot_lsp_finish_auth(
    state: State<'_, CopilotLspState>,
) -> Result<(), String>
```

**Returns:**

- `Ok(())`: Command dispatched (fire-and-forget, polls GitHub in background)
- `Err(String)`: LSP not running

**Frontend usage:**

```typescript
// User clicks "Open GitHub" after seeing the device code
await invoke('copilot_lsp_finish_auth');
window.open('https://github.com/login/device', '_blank');
```

## Copilot LSP Conversation Operations

Located in `src-tauri/src/commands/copilot_lsp.rs`

### copilot_lsp_conversation_create

Creates a new conversation and sends the first message. Streaming response arrives via Tauri events (`copilot-chat-chunk`, `copilot-chat-thinking`, `copilot-chat-done`).

```rust
#[tauri::command]
pub async fn copilot_lsp_conversation_create(
    state: State<'_, CopilotLspState>,
    message: String,
    model: Option<String>,
    tools: Option<Vec<Value>>,
    doc_uri: Option<String>,
    doc_language_id: Option<String>,
) -> Result<Value, String>
```

**Parameters:**

- `message`: First user message to send
- `model`: Optional model ID (e.g., `"gpt-4o"`, `"claude-sonnet-4"`)
- `tools`: Optional array of tool definitions to register with the conversation
- `doc_uri`: Optional URI of the active document, attached as the conversation's `doc` context
- `doc_language_id`: Optional language id for that document (only used together with `doc_uri`)

**Returns:**

- `Ok(Value)`: JSON object containing `conversationId` for subsequent turns
- `Err(String)`: Error message if conversation creation fails

### copilot_lsp_conversation_turn

Sends a follow-up message in an existing conversation. Streaming response arrives via Tauri events.

```rust
#[tauri::command]
pub async fn copilot_lsp_conversation_turn(
    state: State<'_, CopilotLspState>,
    conversation_id: String,
    message: String,
    model: Option<String>,
    doc_uri: Option<String>,
    doc_language_id: Option<String>,
) -> Result<Value, String>
```

**Parameters:**

- `conversation_id`: ID returned from `copilot_lsp_conversation_create`
- `message`: User message to send
- `model`: Optional model ID override
- `doc_uri`: Optional URI of the active document, attached as the turn's `doc` context
- `doc_language_id`: Optional language id for that document (only used together with `doc_uri`)

**Returns:**

- `Ok(Value)`: The language server's raw `conversation/turn` result (arrives once the whole turn is over)
- `Err(String)`: Error message if the turn fails

### copilot_lsp_conversation_destroy

Destroys a conversation session and frees server-side resources.

```rust
#[tauri::command]
pub async fn copilot_lsp_conversation_destroy(
    state: State<'_, CopilotLspState>,
    conversation_id: String,
) -> Result<(), String>
```

### copilot_lsp_conversation_models

Lists available models for Copilot chat. Falls back to a hardcoded list if the LSP doesn't support `copilot/models`.

```rust
#[tauri::command]
pub async fn copilot_lsp_conversation_models(
    state: State<'_, CopilotLspState>,
) -> Result<Vec<CopilotModel>, String>
```

**Returns:**

- `Ok(Vec<CopilotModel>)`: Array of available models with `id`, `name`, and `provider` fields

**Events emitted during conversations:**

- `copilot-chat-chunk` (`{ text: string }`): Text delta to append
- `copilot-chat-thinking` (`{ text: string }`): Thinking/reasoning delta
- `copilot-chat-done` (`{}`): Stream completed
- `copilot-tool-call` (`{ requestId: string, id: string, name: string, arguments: object }`): LSP requests tool execution
- `copilot-tool-confirmation` (`{ requestId: string, name: string, arguments: object }`): LSP requests user approval before tool execution
- `copilot-context-request` (`{ requestId: string }`): LSP requests editor context

**Frontend usage:**

```typescript
// Create a conversation with the first message
const result = await tauriApi.copilotLspConversationCreate('Hello', 'gpt-4o', tools);
const conversationId = result.conversationId;

// Send follow-up messages
await tauriApi.copilotLspConversationTurn(conversationId, 'Tell me more', 'gpt-4o');

// Listen for streaming chunks
listen<{ text: string }>('copilot-chat-chunk', (event) => {
  appendText(event.payload.text);
});

// Clean up when done
await tauriApi.copilotLspConversationDestroy(conversationId);
```

## ACP Session Lifecycle

Located in `src-tauri/src/commands/acp/mod.rs`. All four commands forward an `AgentCmd` to the agent thread (`acp/agent_thread.rs`), which sends the request over its `ConnectionTo<Agent>` handle; capability gating (`sessionCapabilities.{list, fork, resume, close}`) is done on the frontend — the backend is a passthrough.

### acp_session_close

Close an existing ACP session. Best-effort — agents without `session_capabilities.close` will error; the frontend swallows errors since closing is cleanup.

```rust
#[tauri::command]
pub async fn acp_session_close(
    state: State<'_, AcpState>,
    instance_id: String,
    session_id: String,
) -> Result<(), String>
```

### acp_session_list

List sessions owned by the agent. Optional `cwd` filter and pagination cursor.

```rust
#[tauri::command]
pub async fn acp_session_list(
    state: State<'_, AcpState>,
    instance_id: String,
    cwd: Option<String>,
    cursor: Option<String>,
) -> Result<AcpListResult, String>

pub struct AcpSessionInfo {
    pub session_id: String,
    pub cwd: Option<String>,
}

pub struct AcpListResult {
    pub sessions: Vec<AcpSessionInfo>,
    pub next_cursor: Option<String>,
}
```

### acp_session_resume

Resume a live agent-side session. Lightweight alternative to `session/load` when the agent still has the session in memory.

```rust
#[tauri::command]
pub async fn acp_session_resume(
    state: State<'_, AcpState>,
    instance_id: String,
    session_id: String,
    working_directory: String,
) -> Result<SessionResult, String>
```

### acp_session_fork

Fork an existing session, returning a new session ID that inherits the current agent state.

```rust
#[tauri::command]
pub async fn acp_session_fork(
    state: State<'_, AcpState>,
    instance_id: String,
    session_id: String,
    working_directory: String,
) -> Result<SessionResult, String>
```

**Frontend usage:**

```typescript
// Restoration preference chain lives in `restoreOrCreateAcpSession`:
//   resume → load → list (sanity check) → new
const session = await restoreOrCreateAcpSession({
  instanceId,
  cwd,
  storedSessionId: conv.acpSessionId,
  capabilities: acpAgent.capabilities,
});

// Fork a branch from the current leaf (only activates when the agent has fork capability)
const forked = await tauriApi.acpSessionFork(instanceId, currentSessionId, cwd);
chatStore.branchFromMessage(messageTimestamp, forked.session_id);

// Close on conversation delete (best-effort, fire-and-forget)
await tauriApi.acpSessionClose(instanceId, sessionId);
```

## Local Model Fit

Located in `src-tauri/src/commands/model_fit/` (`mod.rs`, `hardware.rs`). Hardware-aware local model recommendation; the types (`HardwareProfile`, `ModelFitInput`, `ModelFitResult`, `GgufCapabilities`) live in `model_fit/types.rs`.

```rust
#[tauri::command]
pub async fn detect_hardware_profile() -> Result<HardwareProfile, String>

#[tauri::command]
pub async fn estimate_model_fit(
    candidates: Vec<ModelFitInput>,
    profile: HardwareProfile,
    planning_ctx: u32,
) -> Result<Vec<ModelFitResult>, String>

#[tauri::command]
pub async fn read_gguf_capabilities(
    resolve_url: Option<String>,
    local_path: Option<String>,
) -> Result<GgufCapabilities, String>
```

`commands/transcription_stub.rs` is the mobile stand-in for `transcription.rs`: it registers the same recording / Whisper command names on mobile targets, where each one returns an "unavailable" error (those features are desktop-only).

## Hugging Face Account

Located in `src-tauri/src/commands/hf_account/` (`mod.rs` account, storage and commands; `sign_in.rs` the browser flow; `http.rs` the one place that decides whether a request carries the token).

The user signs in to their own Hugging Face account in the system browser (OAuth authorization code + PKCE, redirect to `http://127.0.0.1:<free port>/callback`, scopes `openid profile gated-repos`). Every request the app then makes to Hugging Face is made as that user, which gives access to gated models they have been granted; without an account the same request is made anonymously.

| Command | Signature | Purpose |
| --- | --- | --- |
| `hf_account_status` | `() -> HfAccountStatus` | The account as known locally. Never calls the network; reads the keychain on first use, then answers from memory. |
| `hf_sign_in` | `(app) -> HfAccountStatus` | Opens the browser, waits up to 5 minutes for the redirect, checks `state`, exchanges the code, reads `/oauth/userinfo`, stores the account in the keychain. One at a time. |
| `hf_sign_in_cancel` | `()` | Makes a pending `hf_sign_in` return `hf:cancelled` and closes its loopback port. No-op when nothing is pending. |
| `hf_sign_out` | `() -> HfAccountStatus` | Deletes the stored tokens and profile. Local only: the token is not revoked at Hugging Face. |

```rust
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HfAccountStatus {
    pub configured: bool,         // an OAuth client ID is available, so sign-in can be offered
    pub signed_in: bool,
    pub username: Option<String>, // `preferred_username`; kept while `needs_sign_in`
    pub name: Option<String>,     // display name, when Hugging Face gave one
    pub needs_sign_in: bool,      // was signed in; the token was rejected or expired and could not be refreshed
}
```

**Event `hf-account-changed`:** payload `HfAccountStatus`. Emitted after every sign-in and sign-out, and when a token is found rejected or expired in the middle of a download, a search or a metadata fetch.

**Errors from `hf_sign_in`** (bare codes; anything else is a readable sentence that never contains a token or a code):

| Code | Meaning |
| --- | --- |
| `hf:not-configured` | No OAuth client ID. |
| `hf:sign-in-in-progress` | Another `hf_sign_in` is waiting for the browser. |
| `hf:cancelled` | `hf_sign_in_cancel` was called. |
| `hf:timeout` | The browser did not come back within 5 minutes. |
| `hf:denied` | The user declined on the consent screen (`error=access_denied`). |

**Errors from requests to Hugging Face** — `download_local_model`, `download_whisper_model`, `search_huggingface_models`, `fetch_hf_model_details`, `read_gguf_capabilities` (and `get_model_metadata` internally, which falls back to its cache). Other statuses keep each command's own message.

| Code | Meaning |
| --- | --- |
| `hf:sign-in-required` | 401 or 403 with no usable account (anonymous, or the token was rejected). |
| `hf:access-required <url>` | Signed in, and Hugging Face still answered 403 (or a 401 with a token it accepts): the user has not been granted access to this gated repository. `<url>` is the repository page, `https://huggingface.co/<owner>/<repo>`. |
| `hf:rate-limited <seconds>` | 429. `<seconds>` is `t=` of the `RateLimit` header, else `Retry-After`, else `0`. |

**Client ID:** the constant `HF_OAUTH_CLIENT_ID` in `hf_account/mod.rs` (empty until the app is registered), overridden at run time by a non-empty `NOTESAGE_HF_OAUTH_CLIENT_ID` environment variable. The Hugging Face application must be a public app (no client secret) with the redirect URIs `http://127.0.0.1/callback` and `http://localhost/callback` and the scopes `openid`, `profile`, `gated-repos`.

**Storage:** one keychain entry, `notesage:huggingface:oauth` (JSON: tokens, `username`, `name`, `needs_sign_in`). The token is never returned to the frontend, logged, or put in an error.

**Which requests carry the token:** only `https` requests to the host `huggingface.co` (`hf.co` is rewritten to it). Not subdomains, not other hosts, and not the CDN a `/resolve/` URL redirects to — the `Authorization` header is dropped on a redirect to another host. A custom model on another host and the voice models (GitHub) are fetched without it. An expired token is refreshed first when there is a refresh token. When Hugging Face answers 401 to a request that carried the token, the token is checked against `/oauth/userinfo`: if it is no longer accepted (and cannot be refreshed) the account becomes `needs_sign_in` and the request is repeated anonymously, so public models keep working.

**Local LLM downloads** (`download_local_model`, in `model_providers/llm_download.rs`) use the same resumable engine as the Whisper models (`transcribe/model_download.rs`): the file is written to `<filename>.downloading` and renamed when complete; a partial file is kept after a failure or a quit and continued with an HTTP `Range` request (an explicit cancel deletes it; ones no offered model can continue are removed at startup, on a thread of their own, with a `[perf:startup] partial-download sweep` log line); a partial file is only continued with bytes of the same file (see "Continuing only the same file" under the Whisper model download); there is no limit on the total time, only a 30 s connect timeout and a 30 s stall timeout; the disk is checked against the announced length; and a `.gguf` file must start with the `GGUF` magic number (`Downloaded file failed verification (not a GGUF model file). It was removed; try again.`). The vision projector (`mmproj`) of a model that has one is downloaded the same way; its failure does not fail the model. Progress is still `local-model-download-progress` (`{ model, downloaded, total }`), at most about ten per second, starting at the bytes already on disk for a continued download.

**`add_custom_local_model`** accepts only a parseable `https` URL whose path ends in `.gguf` (any host; a query such as `?download=true` is fine) and otherwise fails with `Enter the https:// download URL of a .gguf file, …`. A Hugging Face `/blob/` page link is stored as the `/resolve/` file link.

## Credential Operations

Located in `src-tauri/src/commands/credentials.rs`

API keys are stored in the OS credential manager (macOS Keychain) instead of localStorage. AI commands resolve keys from the keychain using a `connection_id` — keys never transit through Tauri IPC.

**Backend-only entries.** `notesage:huggingface:oauth` (the Hugging Face sign-in) belongs to the backend alone. `store_credential`, `get_credential` and `delete_credential` refuse it, however the name is capitalised, with `This keychain entry is managed by Notesage and cannot be read or changed here.`; a connection whose id would resolve to it is treated as having no credential, so the sign-in can never be sent somewhere as that connection's API key; and `migrate_credentials` skips such a connection. Only `hf_account` reaches the entry, through `backend_credential` / `store_backend_credential` / `delete_backend_credential`. The MCP sign-in tokens (`notesage:mcp:<server>:oauth`) are not on that list: the settings screen moves them itself when a server is renamed.

### store_credential

Stores an API key in the OS keychain.

```rust
#[tauri::command]
async fn store_credential(service: String, key: String) -> Result<(), String>
```

**Parameters:**

- `service`: Keychain service identifier (e.g., `"notesage:conn-abc123"`)
- `key`: The API key to store

### get_credential

Retrieves an API key from the OS keychain.

```rust
#[tauri::command]
async fn get_credential(service: String) -> Result<Option<String>, String>
```

**Parameters:**

- `service`: Keychain service identifier

**Returns:**

- `Ok(Some(String))`: The stored key
- `Ok(None)`: No entry found for this service
- `Err(String)`: Keychain access error

### delete_credential

Removes an API key from the OS keychain.

```rust
#[tauri::command]
async fn delete_credential(service: String) -> Result<(), String>
```

### migrate_credentials

One-time migration: parses the raw `notesage-connections` localStorage JSON, extracts plaintext API keys, and stores them in the keychain. Called automatically on first launch after upgrade.

```rust
#[tauri::command]
async fn migrate_credentials(connections_json: String) -> Result<u32, String>
```

**Parameters:**

- `connections_json`: Raw value of `localStorage.getItem('notesage-connections')`

**Returns:**

- `Ok(u32)`: Number of credentials migrated
- `Err(String)`: Error if migration fails

**Frontend usage:**

```typescript
// Credentials are managed automatically by connections-store:
// - addConnection() stores the key in keychain and strips it from localStorage
// - removeConnection() deletes the keychain entry
// - On rehydration, existing plaintext keys are migrated to keychain

// AI commands receive connectionId instead of apiKey:
await invoke('ai_chat_stream', {
  messages,
  provider: 'anthropic',
  connectionId: 'conn-abc123',  // Rust resolves key from keychain
  // ...
});
```

## AI Operations

Located in `src-tauri/src/commands/ai.rs`

### ai_generate_text

Generates text using an AI provider.

```rust
#[tauri::command]
pub async fn ai_generate_text(
    request: AIRequest,
    state: tauri::State<'_, super::local_inference::LocalInferenceState>,
) -> Result<String, String>
```

**Parameters:**

- `request`: AIRequest struct (see below)
- `state`: Managed local-inference state (injected automatically)

**Returns:**

- `Ok(String)`: Generated text from AI
- `Err(String)`: Error message if generation fails

### ai_chat

Multi-turn chat with an AI provider (non-streaming).

```rust
#[tauri::command]
pub async fn ai_chat(
    messages: Vec<ChatMessage>,
    provider: AIProviderType,
    api_key: Option<String>,
    connection_id: Option<String>,
    ollama_url: Option<String>,
    model: Option<String>,
    temperature: Option<f64>,
    max_tokens: Option<u32>,
    base_url: Option<String>,
    state: tauri::State<'_, super::local_inference::LocalInferenceState>,
) -> Result<String, String>
```

**Parameters:**

- `messages`: Array of ChatMessage structs
- `provider`: `AIProviderType` enum — on the wire `"anthropic"`, `"openai"`, `"ollama"`, `"openai_compatible"` or `"local_bundled"`. An unknown value is rejected at deserialization
- `api_key`: Last-resort fallback only, for callers with no `connection_id` (the current frontend never sends it)
- `connection_id`: The connection whose API key is resolved from the OS keychain inside the backend. The keychain is authoritative and is consulted first, so keys do not transit IPC
- `ollama_url`: Ollama server URL (Ollama only)
- `model`: Optional model ID
- `temperature`: Optional sampling temperature
- `max_tokens`: Optional output-token cap
- `base_url`: Optional provider base URL override (OpenAI-compatible endpoints, proxies)
- `state`: Managed local-inference state (injected automatically; used by `local_bundled`)

**Returns:**

- `Ok(String)`: AI response message
- `Err(String)`: Error message if chat fails

### ai_chat_stream

Streaming multi-turn chat with an AI provider. Emits events: `ai-stream-chunk` (text delta), `ai-stream-thinking-chunk` (thinking/reasoning delta), `ai-stream-image` (image content block), `ai-stream-done` (completion), `ai-tool-call` (tool call request), `ai-tool-use` (tool status), `ai-citation` (web search citations).

```rust
#[tauri::command]
pub async fn ai_chat_stream(
    window: tauri::Window,
    messages: Vec<ChatMessage>,
    provider: AIProviderType,
    api_key: Option<String>,
    connection_id: Option<String>,
    ollama_url: Option<String>,
    web_search_enabled: Option<bool>,
    tools: Option<Vec<ToolDefinition>>,
    model: Option<String>,
    temperature: Option<f64>,
    max_tokens: Option<u32>,
    base_url: Option<String>,
    response_format: Option<serde_json::Value>,
    stream_id: Option<String>,
    state: tauri::State<'_, super::local_inference::LocalInferenceState>,
    stream_state: tauri::State<'_, AiStreamState>,
) -> Result<(), String>
```

**Parameters:**

- `window`: Tauri window handle (injected automatically)
- `messages`: Array of ChatMessage structs
- `provider`: `AIProviderType` enum — on the wire `"anthropic"`, `"openai"`, `"ollama"`, `"openai_compatible"` or `"local_bundled"`
- `api_key`: Last-resort fallback only, for callers with no `connection_id` (the current frontend never sends it)
- `connection_id`: The connection whose API key is resolved from the OS keychain inside the backend (authoritative, consulted first)
- `ollama_url`: Ollama server URL (Ollama only)
- `web_search_enabled`: Enable server-side web search (Anthropic/OpenAI only, ignored for Ollama)
- `tools`: Optional array of tool definitions for client-side tool calling
- `model`: Optional model ID
- `temperature`: Optional sampling temperature
- `max_tokens`: Optional output-token cap
- `base_url`: Optional provider base URL override
- `state` / `stream_state`: Managed local-inference state and the in-flight stream registry used by `ai_chat_stream_cancel` (both injected automatically)
- `response_format`: Optional OpenAI-style structured-output envelope, e.g. `{ "type": "json_schema", "json_schema": { "name": "...", "schema": {...}, "strict": true } }`. Forwarded verbatim to `local_bundled` (llama-server converts the schema to GBNF — invalid tokens get `-inf` logits, so output is guaranteed to satisfy the schema) and `openai_compatible`. Unwrapped to Ollama's bare-schema `format` field by `ollama_response_format`. Ignored for `anthropic` / `openai` (the OpenAI Responses API uses a different envelope and Anthropic has no equivalent). Not sent together with `tools` for `local_bundled`: llama-server treats them as mutually exclusive grammar sources, and the tool autoparser already constrains tool-call output via the model's Jinja template. Frontend callers should use the `generateStructured()` helper in `src/lib/ai/structured.ts` rather than building the envelope by hand.
- `stream_id`: Optional per-request correlation id. When present, every event below is emitted on the **suffixed** name `<event>:<stream_id>` (e.g. `ai-stream-chunk:6f2c…`) instead of the bare global name. Each frontend caller (`useDirectApiChat`, `generateStructured`, `useAgentTaskOperations`) generates a unique id and listens only on its own suffixed channel, so concurrent generations can't cross-contaminate the global event bus (a structured/intent call firing during a chat stream, two background agent tasks, etc.). Omitted/empty → legacy global names. Backend mirror: `stream_event(base, stream_id)` in `ai_streaming.rs`; frontend mirror: `streamEvent()` in `src/lib/ai/stream-events.ts`.

**Returns:**

- `Ok(())`: Stream completed successfully (content delivered via events)
- `Err(String)`: Error message if streaming fails

**Events emitted** (each suffixed with `:<stream_id>` when a `stream_id` is supplied — see the `stream_id` parameter above):

- `ai-stream-chunk` (String): Text delta to append
- `ai-stream-thinking-chunk` (String): Thinking/reasoning delta (for Ollama thinking models). Emitted when the model produces reasoning traces — either via native `message.thinking` field (`think: true`) or via tag-based parsing (`<think>...</think>` and similar tags detected from the model template at runtime)
- `ai-stream-image` ({ data: string, mimeType: string }): Image content block (Anthropic image blocks, OpenAI image output items)
- `ai-stream-done` (()): Stream completed
- `ai-tool-call` ({ id: string, name: string, arguments: object }): Model requests a tool call — frontend handles execution and continuation
- `ai-tool-use` ({ tool: string, status: string }): Tool usage (e.g., web_search started)
- `ai-citation` ({ url: string, title: string, cited_text: string }): Citation from web search

**Ollama thinking model detection:**

Before streaming, the Ollama backend calls `/api/show` to detect thinking support at runtime:
1. If the model's capabilities include `"thinking"` → sends `think: true`, uses native `message.thinking` field
2. If the model template contains `{{.Thinking}}` → extracts opening/closing tags from template text
3. If the model name/family contains reasoning indicators (e.g., `reason`, `think`, `deepseek-r1`) → uses `<think>...</think>` as fallback
4. Otherwise → no tag parsing, all content emitted as `ai-stream-chunk`

This avoids hardcoding model-specific tag patterns and follows the same detection strategy as Ollama itself (`thinking/template.go` → `InferTags()`).

### ai_chat_stream_cancel

Aborts an in-flight `ai_chat_stream` by its `stream_id`.

```rust
#[tauri::command]
pub async fn ai_chat_stream_cancel(
    stream_id: String,
    stream_state: tauri::State<'_, AiStreamState>,
) -> Result<(), String>
```

**Parameters:**

- `stream_id`: The correlation id passed to the original `ai_chat_stream` call.

**Returns:**

- `Ok(())`: Best-effort and idempotent — returns `Ok` even when the stream already finished or the id is unknown.

**Behavior:** `AiStreamState` keeps a registry of in-flight streams keyed by `stream_id`, each holding a `tokio::sync::Notify`. `ai_chat_stream` races its provider future against `notify.notified()` via `tokio::select!`; cancelling fires the notify, the select drops the streaming future, and the underlying reqwest byte-stream is dropped — closing the connection so the provider stops generating (and billing). No `ai-stream-done` is emitted on cancel (the frontend tears its listeners down itself). This replaces the previous "cancel" that only removed frontend listeners while the backend kept streaming (audit C2).

**Frontend usage:**

```typescript
// useDirectApiChat.cancelDirectChat — best-effort, fire-and-forget:
await invoke('ai_chat_stream_cancel', { streamId }).catch(() => {});
```

### AIRequest Struct

```rust
#[derive(Serialize, Deserialize)]
pub struct AIRequest {
    pub provider: AIProviderType,      // "anthropic" | "openai" | "ollama" | "openai_compatible" | "local_bundled"
    pub prompt: String,
    pub api_key: Option<String>,       // Fallback only — see connection_id
    pub connection_id: Option<String>, // Key resolved from the OS keychain in the backend
    pub ollama_url: Option<String>,    // For Ollama
    pub stream: bool,
    pub model: Option<String>,
    pub temperature: Option<f64>,
    pub max_tokens: Option<u32>,
    pub base_url: Option<String>,
}
```

### ChatMessage Struct

```rust
#[derive(Serialize, Deserialize)]
pub struct ChatMessage {
    pub role: String,                       // "user" | "assistant" | "system" | "tool"
    pub content: String,
    pub tool_calls: Option<Vec<ToolCall>>,  // For assistant messages with tool use
    pub tool_call_id: Option<String>,       // For tool result messages (role: "tool")
}
```

### ToolDefinition Struct

```rust
#[derive(Serialize, Deserialize)]
pub struct ToolDefinition {
    pub name: String,
    pub description: String,
    pub input_schema: serde_json::Value,
}
```

### ToolCall Struct

```rust
#[derive(Serialize, Deserialize)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub arguments: serde_json::Value,
}
```

## Web Search Operations

Located in `src-tauri/src/commands/web_search.rs`

### web_search

Searches the web using DuckDuckGo's HTML endpoint. No API key required. Used by the client-side `web_search` tool during AI tool calling.

```rust
#[tauri::command]
pub async fn web_search(
    query: String,
    max_results: Option<usize>,
) -> Result<Vec<SearchResult>, String>
```

**Parameters:**

- `query`: Search query string
- `max_results`: Maximum number of results to return (default: 5)

**Returns:**

- `Ok(Vec<SearchResult>)`: Array of search results
- `Err(String)`: Error message if search fails

**SearchResult struct:**

```rust
#[derive(Serialize, Deserialize)]
pub struct SearchResult {
    pub title: String,
    pub url: String,
    pub snippet: String,
}
```

**Frontend usage:**

```typescript
const results = await invoke<SearchResult[]>('web_search', {
  query: 'rust async programming',
  maxResults: 5,
});
```

## Export Operations

Located in `src-tauri/src/commands/export.rs`

### export_pdf

Converts markdown to a styled PDF using the embedded Typst typesetting engine.

```rust
#[tauri::command]
pub async fn export_pdf(
    markdown: String,
    title: String,
    template: String,
    include_toc: bool,
    include_page_numbers: bool,
    page_size: String,
    project_root: Option<String>,
    typography: Option<TypographyPresets>,
    page_settings: Option<DocumentPageSettings>,
    embedded_svgs: Option<Vec<String>>,
    document_path: Option<String>,
) -> Result<Vec<u8>, String>
```

**Parameters:**

- `markdown`: Full markdown content (including frontmatter if present)
- `title`: Document title (used in headers/footers and title pages)
- `template`: Template preset — `"clean"`, `"academic"`, or `"report"`
- `include_toc`: Whether to generate a table of contents
- `include_page_numbers`: Whether to show page numbers
- `page_size`: Page dimensions — `"a4"`, `"letter"`, or `"a5"`
- `project_root`: Optional project root path. The second folder images are looked up in, and the one drawing and chart SVG sidecars are relative to
- `typography`: Optional `TypographyPresets` (camelCase JSON from the editor's typography settings). `None` uses the defaults
- `page_settings`: Optional `DocumentPageSettings` (custom header/footer)
- `embedded_svgs`: Optional pre-rendered SVG strings for inline chart / Excalidraw blocks, in document order
- `document_path`: Optional absolute path of the Markdown file being exported. Images are looked up relative to its folder first, as the editor does

**Returns:**

- `Ok(Vec<u8>)`: PDF file as raw bytes
- `Err(String)`: Error message if compilation fails

**Images.** A Markdown image is embedded when its destination resolves to a file inside the document's folder or the project root: relative to the document's folder, then relative to the project root; a destination with a leading `/` is tried under the project root and then as a filesystem path. Percent-encoding is decoded. The path is made canonical before the check, so `..`, an absolute path or a symlink cannot make the export read a file outside those two folders, and one file written in several ways (`a.png`, `./a.png`) is read once. Any other image (a remote URL or `data:` URI, a missing file, a file outside those folders, one larger than 64 MB, or one Typst cannot decode: it reads PNG, JPEG, GIF, WebP, SVG and PDF) is replaced by a grey `[Image: <alt text or destination>]` and the export goes on. With neither `project_root` nor `document_path`, no image file is read.

A folder that is too wide is not used as a base: the filesystem root, the home folder, and any folder that contains the home folder. So with `project_root` set to the home folder, or for a document saved directly in the home folder, images are found only through the other folder; a document sitting directly in the home folder with no project root that covers its images exports them as placeholders.

Spaces in a local destination are accepted as the editor writes them (`![a](my photos/day 1.png)`), although CommonMark does not allow them. The rule: what stands between the parentheses is left as written when it is already valid (a destination without spaces, alone or followed by a title in `"…"`, `'…'` or `(…)`), when it is in `<…>`, and when it is an `http(s):` or `data:` URL. Otherwise all of it is the path, parentheses included (`photo (1) copy.png`), except a quoted title at the end. Code blocks, code spans, HTML blocks, front matter and an escaped `\![` are not touched. One case is ambiguous and goes to CommonMark: `![a](photo (1))` is the destination `photo` with the title `1`, not a file named `photo (1)`; write `<photo (1)>` or `photo%20(1)` for the file.

**Pipeline:** markdown → `markdown_to_typst_with_images()` → Typst markup → `apply_template()` → Typst compiler (`NotesageWorld`) → `typst_pdf::pdf()` → PDF bytes.

**Frontend usage:**

```typescript
const pdfBytes = await invoke<number[]>('export_pdf', {
  markdown: '# Hello\n\nWorld',
  title: 'Hello',
  template: 'clean',
  includeToc: false,
  includePageNumbers: false,
  pageSize: 'a4',
});
```

### export_docx

Converts markdown to a styled DOCX file using the `docx-rs` crate.

```rust
#[tauri::command]
pub async fn export_docx(
    markdown: String,
    title: String,
    template: String,
    include_toc: bool,
    include_page_numbers: bool,
    page_size: String,
    project_root: Option<String>,
    typography: Option<TypographyPresets>,
    page_settings: Option<DocumentPageSettings>,
    embedded_svgs: Option<Vec<String>>,
) -> Result<Vec<u8>, String>
```

**Parameters:**

- `markdown`: Full markdown content (including frontmatter if present)
- `title`: Document title (used in headers/footers and title pages)
- `template`: Template preset — `"clean"`, `"academic"`, or `"report"`
- `include_toc`: Whether to generate a Word TOC field
- `include_page_numbers`: Whether to show page numbers in the footer
- `page_size`: Page dimensions — `"a4"`, `"letter"`, or `"a5"`
- `project_root`: Optional project root path for resolving images and drawing SVGs
- `typography`: Optional `TypographyPresets` (camelCase JSON from the editor's typography settings). `None` uses the defaults
- `page_settings`: Optional `DocumentPageSettings` (custom header/footer)
- `embedded_svgs`: Optional pre-rendered SVG strings for inline chart / Excalidraw blocks, in document order

**Returns:**

- `Ok(Vec<u8>)`: DOCX file as raw bytes
- `Err(String)`: Error message if generation fails

**Frontend usage:**

```typescript
const docxBytes = await invoke<number[]>('export_docx', {
  markdown: '# Hello\n\nWorld',
  title: 'Hello',
  template: 'clean',
  includeToc: false,
  includePageNumbers: false,
  pageSize: 'a4',
  projectRoot: null,
});
```

### render_html

Renders markdown to a complete HTML document or body-only fragment.

```rust
#[tauri::command]
pub async fn render_html(
    markdown: String,
    title: String,
    theme: String,
    include_styles: bool,
    project_root: Option<String>,
    typography: Option<TypographyPresets>,
    page_settings: Option<DocumentPageSettings>,
    embedded_svgs: Option<Vec<String>>,
) -> Result<String, String>
```

**Parameters:**

- `markdown`: Full markdown content (including frontmatter if present)
- `title`: Document title (used in `<title>` tag)
- `theme`: `"light"` or `"dark"` — controls syntax highlighting theme and CSS
- `include_styles`: `true` for standalone HTML document, `false` for clipboard body fragment
- `project_root`: Optional project root path for resolving drawing SVG sidecar files
- `typography`: Optional `TypographyPresets` (camelCase JSON from the editor's typography settings). `None` uses the defaults
- `page_settings`: Optional `DocumentPageSettings` (custom header/footer)
- `embedded_svgs`: Optional pre-rendered SVG strings for inline chart / Excalidraw blocks, in document order

**Returns:**

- `Ok(String)`: Complete HTML document (when `include_styles` is true) or body fragment (when false)
- `Err(String)`: Error message if rendering fails

**Pipeline:** markdown → pre-process (extract table metadata, resolve drawings) → comrak parse (GFM + syntect highlighting) → post-process (callouts, link previews, sparklines, table footers) → wrap in HTML document with embedded CSS.

**Frontend usage:**

```typescript
// Full standalone document
const htmlDoc = await invoke<string>('render_html', {
  markdown: '# Hello\n\nWorld',
  title: 'Hello',
  theme: 'light',
  includeStyles: true,
  projectRoot: null,
});

// Body fragment for clipboard
const bodyHtml = await invoke<string>('render_html', {
  markdown: '# Hello',
  title: 'Hello',
  theme: 'light',
  includeStyles: false,
  projectRoot: null,
});
```

### save_binary_file

Writes raw bytes to a file on disk. Used for saving generated PDFs (the existing `write_file` command only handles UTF-8 strings).

```rust
#[tauri::command]
pub async fn save_binary_file(path: String, data: Vec<u8>) -> Result<(), String>
```

**Parameters:**

- `path`: Absolute path to the output file
- `data`: File contents as raw bytes

**Returns:**

- `Ok(())`: Success
- `Err(String)`: Error message if file cannot be written

**Frontend usage:**

```typescript
await invoke('save_binary_file', { path: '/path/to/output.pdf', data: pdfBytes });
```

## Filesystem Watcher Operations

Located in `src-tauri/src/commands/watcher.rs`

### watch_directory

Starts recursive filesystem watching on a directory. Can be called multiple times to watch additional directories. A single debounced watcher instance is shared across all watched paths.

```rust
#[tauri::command]
pub async fn watch_directory(app: AppHandle, path: String) -> Result<(), String>
```

**Parameters:**

- `app`: Tauri AppHandle (automatically injected)
- `path`: Absolute path to a directory to watch

**Returns:**

- `Ok(())`: Watching started (or already watching this path)
- `Err(String)`: Error if path is not a directory or watcher creation fails

**Events emitted:**

- `file-changed-batch` (`{ path: String, kind: String }[]`): Emitted when one or more files are created, modified, or deleted. `kind` is one of `"create"`, `"modify"`, or `"delete"`. Batched per debounce window (500ms).
- `file-renamed` (`{ old_path: String, new_path: String, is_directory: Boolean }`): Emitted for same-volume renames where the watcher knows both the old and new path in a single event (`Modify(Name(Both))`). Not emitted for cross-volume moves (those arrive as a separate create + delete pair). `is_directory` is `true` when the new path is a directory.

**Filtering applied before emission:**

- `.git/` internals and `.DS_Store` files silently dropped
- Self-written files suppressed from `file-changed-batch` (see `mark_self_write`) but still trigger SQLite reindex
- Directory events skipped for `file-changed-batch` (except deletes)
- macOS: `modify` events for paths that no longer exist reclassified as `delete`
- Rename-both events are routed exclusively to `file-renamed` and never appear in `file-changed-batch`

### unwatch_directory

Stops all filesystem watching and clears all state.

```rust
#[tauri::command]
pub async fn unwatch_directory(app: AppHandle) -> Result<(), String>
```

**Returns:**

- `Ok(())`: All watchers stopped

### mark_self_write

Marks a file path as a self-write so change events for it are suppressed for 5 seconds. Call this **before** writing a file from the frontend to prevent the watcher from emitting a false external change event.

```rust
#[tauri::command]
pub async fn mark_self_write(app: AppHandle, path: String) -> Result<(), String>
```

**Parameters:**

- `path`: Absolute path to the file being written

**Implementation notes:**

- Path is canonicalized for consistent comparison with `notify` event paths
- TTL is 5 seconds, covering: 500ms debounce window + macOS FSEvents re-reporting (~3s) + iCloud sync latency
- Expired entries are pruned on each `is_self_write` check

### clear_self_write

Removes a file path from the self-write filter. Call this if a write was cancelled or failed.

```rust
#[tauri::command]
pub async fn clear_self_write(app: AppHandle, path: String) -> Result<(), String>
```

### WatcherState (Managed State)

```rust
pub struct WatcherState {
    watcher: Mutex<Option<Debouncer<RecommendedWatcher, FileIdMap>>>,
    watched_paths: Mutex<HashSet<PathBuf>>,
    self_writes: Mutex<HashMap<PathBuf, Instant>>,
}
```

**Fields:**

- `watcher`: Single debounced watcher instance (lazy-initialized on first `watch_directory` call)
- `watched_paths`: Set of directories currently being watched (prevents duplicate watches)
- `self_writes`: Map of recently-written file paths → timestamp (for self-write suppression)

**Frontend usage:**

```typescript
// Start watching when a project or explorer folder is opened
await invoke('watch_directory', { path: '/path/to/project' });

// Before saving a file, mark it as self-write
await invoke('mark_self_write', { path: '/path/to/file.md' });
await invoke('write_file', { path: '/path/to/file.md', content });

// Listen for external file changes (batched)
listen<{ path: string; kind: string }[]>('file-changed-batch', (event) => {
  for (const { path, kind } of event.payload) {
    // Handle create/modify/delete...
  }
});

// Listen for renames (same-volume, knows both paths)
listen<{ old_path: string; new_path: string; is_directory: boolean }>('file-renamed', (event) => {
  const { old_path, new_path, is_directory } = event.payload;
  // Update open documents, sidebar, pinned files...
});
```

## iCloud Sync Operations

Located in `src-tauri/src/commands/sync.rs`. Besides the sync-settings and migration commands (`get_icloud_path`, `read_sync_settings`, `write_sync_settings`, `migrate_to_icloud`, `migrate_from_icloud`, `migrate_quick_notes`), one command backs the recordings scanner:

### icloud_ensure_downloaded

Make sure an iCloud Drive file is materialized on disk. iCloud can evict a synced file, leaving `.<name>.icloud` beside a missing `<name>`; `file_size` on the real name then fails. This asks iCloud to download the item and reports where things stand — the caller waits for the watcher's `create` event the arriving file produces rather than polling.

```rust
#[tauri::command]
async fn icloud_ensure_downloaded(path: String) -> Result<DownloadState, String>

#[serde(rename_all = "lowercase")]
pub enum DownloadState { Ready, Downloading, Failed }
```

**Parameters:**

- `path`: Absolute path of the file itself (not of the `.icloud` placeholder)

**Returns:**

- `Ok("ready")`: The file is on disk
- `Ok("downloading")`: A placeholder was found and `NSFileManager.startDownloadingUbiquitousItem(at:)` accepted the request (macOS)
- `Ok("failed")`: No file and no placeholder, or the download request was refused; on non-macOS platforms anything but an existing file

**Frontend usage:**

```typescript
const state = await tauriApi.icloudEnsureDownloaded(audioPath); // "ready" | "downloading" | "failed"
```

### get_library_container_path

Notesage's OWN iCloud container — not Apple's generic `com~apple~CloudDocs`. `None` unless it exists; Phase 2 never creates it, because an unentitled Mac that made the directory anyway would produce a folder that never syncs.

```rust
#[tauri::command]
pub async fn get_library_container_path() -> Result<Option<String>, String>
```

### read_library_marker

A library's `<root>/.notesage/library.json`. `None` for a library with no marker — the ordinary state of today's CloudDocs folder — and `None` for a malformed one, since "no marker" means "not migrated" and refusing to start over a hand-edited file would be worse.

```rust
#[tauri::command]
pub async fn read_library_marker(root: String) -> Result<Option<LibraryMarker>, String>

pub struct LibraryMarker {
    pub version: u32,
    pub kind: String,          // "container"
    pub created_by: String,    // "ios" | "macos"
    pub created_at: String,
    pub migrated_from: Option<String>,
    pub migrated_at: Option<String>,
    pub migrated_by: Option<String>,
}
```

### migrate_library_entry

Move ONE entry into the new library, returning where it landed. **Never overwrites**: a destination that exists is an error, so every collision is settled by the migration plan rather than by the order steps happened to run in. Refuses a source outside a plausible library root, so a bad path cannot turn it into a general move-anything command. `rename(2)`, falling back to copy-verify-delete across volumes; a symlink is moved as a link, not followed.

```rust
#[tauri::command]
pub async fn migrate_library_entry(src: String, dst: String) -> Result<String, String>
```

### list_evicted_placeholders

Every undownloaded file under a library root, as absolute paths — the input to the migration's materialise-first pre-flight. iCloud leaves a `.<name>.icloud` stub beside a missing `<name>`; this returns the path of the **missing file**, which is what `icloud_ensure_downloaded` takes and whose arrival the caller waits for. A root that does not exist is an empty list (the container may legitimately not be there yet); a subtree that cannot be read is an error, never an empty result — a swallowed listing reads as "nothing undownloaded, safe to move", which is the fail-open this guard exists to prevent. Read-only and strictly less capable than `list_directory`, so unlike `migrate_library_entry` it carries no root guard.

```rust
#[tauri::command]
pub async fn list_evicted_placeholders(root: String) -> Result<Vec<String>, String>
```

## Research Operations

Located in `src-tauri/src/index/mod.rs` (part of the SQLite document index — the legacy filesystem-scanning `search_research` command was removed when research search moved to the index).

### index_search_research

Searches indexed research files across the given project scopes, matching against title/URL/snippet (`query`) and tags (`tag`). SQL-backed (per-scope `index.db`), designed for real-time command palette filtering (ResearchMode, `?` prefix).

```rust
#[tauri::command]
pub async fn index_search_research(
    state: tauri::State<'_, IndexState>,
    project_paths: Vec<String>,
    query: Option<String>,
    tag: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<ResearchResult>, String>
```

**Parameters:**

- `project_paths`: Project roots whose index databases to query (`camelCase` `projectPaths` over IPC)
- `query`: Optional substring matched against title, source URL, and snippet (SQL `LIKE`)
- `tag`: Optional substring matched against the research entry's tags (SQL `LIKE`)
- `limit`: Maximum results to return (default 50)

**Returns:**

- `Ok(Vec<ResearchResult>)`: Matched entries sorted by `date_saved` descending
- `Err(String)`: Error message

**ResearchResult struct** (`src-tauri/src/index/queries.rs`; frontend type `IndexResearchResult` in `src/lib/tauri.ts`):

```rust
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct ResearchResult {
    pub file: String,
    pub title: String,
    pub tags: Vec<String>,
    pub source_url: String,
    pub snippet: String,
    pub date_saved: String,
    pub word_count: usize,
    pub project_name: Option<String>,
}
```

**Frontend usage:**

```typescript
const results = await tauriApi.indexSearchResearch(
  ['/path/to/project', '/Users/me/Notesage'],  // project roots (not research/ subdirs)
  'climate policy',  // query
  'climate',         // tag
  20                 // limit
);
```

## Knowledge

Located in `src-tauri/src/knowledge/` (`mod.rs`: managed state `KnowledgeState`, the command logic and the thin command wrappers; `text.rs`: the text a source is digested from; `verify.rs`: quote verification; `records.rs`: the record files; `aliases.rs`: merged and renamed topics; `checks.rs`: stored contradiction checks; `duplicates.rs`: topics that look like one thing under two names; `db.rs`: the derived database). Desktop only: none of these commands is in the iOS handler list.

The app digests documents (mainly `Inbox/` captures) into a summary, topics and claims. The model call happens in the frontend; these commands extract the text a source is digested from, **verify every claim's quote against that text**, and store and query the result.

Conventions: arguments are camelCase on the frontend side (`matchAny`, `newName`; the rest are single words), the fields of every returned struct and of `DigestInput` are camelCase, and every command returns `Result<T, String>`. All of them run on the blocking pool (`run_blocking`), never on an async worker.

**Source identity.** A source's `id` is the lowercase hex SHA-256 of the file's content: the same value the index stores in `files.content_hash`. A source is "the file with this content", so a digest keeps pointing at its document after the file is moved (Inbox → a project) or renamed, and stops matching once the document is edited.

**Storage.** Two layers:

- *Records* are the durable truth: one pretty-printed JSON file per digested source at `<library root>/.notesage/knowledge/sources/<id>.json`, written atomically (temporary file in the same folder, then rename). Two more kinds of small file sit beside them and are durable in the same way: `aliases/<sha256 of the merged name's key>.json` (one per merged or respelled topic name, see "Merged topics") and `checks/<sha256 of the topic's key>.json` (one stored contradiction check per topic, see `knowledge_save_topic_check`). They are inside the library, so iCloud carries them to the user's other devices. The record of a source lives under the library root that contains it (`path` is then relative to that root, forward slashes); a source outside every root is recorded under the first root with an absolute `path`, which is informational only (see below: an absolute path in a record is never followed).
- `~/.notesage/knowledge.db` is derived from the records on each device and can be deleted at any time. Plain SQLite (WAL, FTS5 with the index's `porter unicode61` tokenizer); its schema version is `PRAGMA user_version`, and a mismatch drops every table so the next reconcile rebuilds them.

```json
{
  "version": 1,
  "id": "<sha256 hex>",
  "path": "Inbox/Some title.html",
  "title": "Some title",
  "url": "https://example.com/a",
  "kind": "html",
  "digestedAt": "2026-12-16T10:00:00Z",
  "model": "anthropic / claude-…",
  "summary": "Two to four sentences.",
  "topics": [{ "name": "Riksbanken", "kind": "organization" }],
  "claims": [
    { "text": "The policy rate was left unchanged.", "quote": "lämnar räntan oförändrad", "start": 1234, "topics": ["Riksbanken"] }
  ],
  "dropped": 1
}
```

Two optional fields, written only when they apply and ignored by a build that does not know them: a claim's `"page"` (the 1-based page its quote is on, for a PDF read since pages were noted; `0` is not a page and is dropped when a record is loaded), and the record's `"recognized": true` (the text was recognised in pictures of a scanned PDF's pages, see `knowledge_save_digest`).

`kind` is `html`, `markdown`, `text` or `pdf`. A topic's `kind` is one of `person`, `organization`, `place`, `concept`, `event`, `work`, `other`; anything else is stored as `other`. `start` is the **character offset** (Unicode scalar index: not bytes, not UTF-16 units) of `quote` in the extracted text. `url` is `null` when the source records none. A record written by `knowledge_mark_skipped` has the same shape plus `"skipped": "<reason>"`, with an empty `summary`, `topics` and `claims`; a record without the key is a digest.

**Reconcile.** The database is brought in line with the record files on the first knowledge command after the library roots are known, whenever the library roots differ from the ones it was last reconciled with, and on `knowledge_sync`. Each record file is statted and read only when its modification time changed; rows of a record that is gone are deleted. That is one `stat` per record when nothing changed. A record file is **never deleted or rewritten** by a reconcile. What happens to one that cannot be taken in:

- *Not downloaded* (a dataless iCloud file, or a `.<id>.json.icloud` stub): never read, because reading it would download it. Rows it already has are kept. One this Mac has never read gets a bookkeeping row, so its source counts as done, and is looked at again by every reconcile.
- *Could not be read* (the read itself failed): the same. A failed read is not remembered, so every reconcile tries again.
- *Not a record* (read in full, but invalid JSON or an id that does not match its file name) or a `version` above 1: skipped with a warning and remembered, so it is not read again until it changes.

A source that has any record file, readable or not, downloaded or not, counts as done for `knowledge_candidates`.

**A record is not trusted.** Records sync between devices and can be edited by hand, so each one is held to the limits of a digest before its rows are written (the file itself is left as it is): the summary is cut to 1200 characters, the title to 300, the model label and a skip reason to 200; at most 12 topics and 40 claims are kept, and 6 topics per claim; a topic name over 80 characters is dropped; a claim is dropped when its text is empty or over 400 characters, or its quote is empty or over 2400. Quotes are not verified again. Its `path` is followed only when it is relative and stays inside the library root it was found under: an absolute path, one with a `..` component and an empty one all mean "no recorded path".

**Writes are decided from the record on disk.** The database is only as fresh as the last reconcile, so `knowledge_save_digest` and `knowledge_mark_skipped` look at the record file that is in place at that moment, under the same lock as the write, and never at the database.

**Topics.** A topic's identity is its name without regard to case (Unicode, so `Östersund` and `ÖSTERSUND` are one topic) or spacing. The spelling it was first seen with is kept, and so is its kind, except that the first specific kind replaces `other` (so a topic first met in a claim, and listed as a `person` by a later source, is a `person`; a specific kind is never replaced). A source's topics are those it lists plus those its claims name; a claim naming a topic the source does not list creates it with kind `other`. A topic no source refers to any more is deleted.

**Merged topics.** Two names for one thing become one topic through an *alias file*: `{ "version": 1, "name": "<the name merged away>", "into": "<the topic it is part of>", "mergedAt": "<RFC 3339>" }`. No record is rewritten: the reconcile files the claims of `name` under `into` (chains are followed, at most 16 hops; when two Macs each merged one name into the other and iCloud delivered both files, every name in that ring resolves to the one whose key sorts first, whichever name the walk started from), so undoing a merge is deleting the file and reconciling. One file per merged name, named after that name, so two Macs that merge the same name write the same file. When `name` and `into` are the same name apart from case and spacing the file is a *spelling*: it only says how the topic is shown. An alias written by a newer version, or one that is not an alias, is skipped with a warning. A stored check of a name is deleted when that name is merged away (what was found about it alone says nothing about the topic it is part of now).

**Projects locked to an AI connection.** A project whose `<project>/.notesage/project.json` has `aiLock.connectionId` keeps its documents from every other connection. The backend reads that file itself (the app window only knows the projects it has opened), and fails closed: settings that exist but are not downloaded, are larger than 4 MB, are not JSON, or hold an `aiLock` that is anything but an object naming a connection (`null` included) count as a lock nobody matches, and so does an evicted settings file (`.notesage/.project.json.icloud`). A folder without settings (no file, or a `.notesage` that is not a folder) is open. Settings that cannot be looked at for another reason (permission denied, an I/O error) are a lock inside a library root and nothing above it, where macOS refuses some folders as a matter of course; a lock above the library that can be read is honoured.

Every folder above a document is asked, up to the filesystem root, with no limit on depth (`Locks` in `knowledge/mod.rs` remembers each folder's answer for the length of one command). Three places apply it:

- *What is listed*: `knowledge_candidates` does not enter a folder locked to a connection other than `options.connection`, and skips a scope folder that has such a lock anywhere above it. Symbolic links are not followed: a linked file or folder inside the walk is passed over (a recording's transcript included), and a scope folder that is itself a link is checked both where it is named and where it really is.
- *What is read*: `knowledge_source_text` refuses a document its `audience` may not have with `knowledge:locked`, before reading it, and checks the path both as named and as resolved. The frontend lists many documents and reads them over minutes; a project can be locked in between.
- *What a model is given*: the commands that take an `audience` (`{ connection: string | null }`) leave out every source whose document lies in such a project. Where the document is **now** decides (a note moved into a locked project is locked). A document that cannot be found is judged by where it was when it was read, but only when that place is inside a library root and every folder between it and the root is still there; otherwise the lock it was under cannot be known and it is withheld, as is a source with no path at all. `connection: null` matches no lock, so everything locked is withheld. A call **without** `audience` (`knowledge_topic`, `knowledge_search`) is the user's own screen and is never filtered; `knowledge_source_text` and `knowledge_topic_names` exist only to build a prompt, and their `audience` is required.

**Where a source's document is now** (`SourceRef.path`, `stale`, `missing`): (1) a file the index lists with this content hash, if it still has that content (the recorded path when that is one of several); (2) else the recorded path, if the record has one that stays inside its library root and a file is there, with `stale: true` when its content is no longer what was digested; (3) else `path: null`, `missing: true`.

### Events

| Event | Payload | When |
| --- | --- | --- |
| `knowledge-changed` | `{ sourceId: string \| null }` | After `knowledge_save_digest` and `knowledge_forget_source` (`sourceId` is the source), and after a `knowledge_sync` that changed something or a `knowledge_forget_folder` that forgot at least one document (`sourceId: null`). Also with `sourceId: null` after `knowledge_merge_topics`, `knowledge_rename_topic` and `knowledge_save_topic_check`, and after a `knowledge_unmerge_topic` or `knowledge_clear_topic_check` that removed something. `knowledge_mark_skipped` emits it only when it found that the source already has a digest this Mac had not read yet (`sourceId` is the source); writing a skip marker changes no query result and emits nothing. |

### Error prefixes

These errors are fixed strings the frontend can compare or prefix-match; anything else is a message for the log.

| Error | Meaning |
| --- | --- |
| `knowledge:unsupported` | The file is not a kind that can be digested (image, audio, office document, EPUB, …), or is larger than 64 MB, or is a topic that was exported from Knowledge. |
| `knowledge:no-text` | `knowledge_save_digest` was called for a PDF without the text the digest was made from. |
| `knowledge:locked` | `knowledge_source_text`: the document is in a project locked to an AI connection other than the `audience`. Nothing was read. Not a reason to mark the document skipped: the lock may go, or another connection may be routed to. |
| `knowledge:no-topic` | The named topic does not exist (`knowledge_merge_topics`, `knowledge_rename_topic`, `knowledge_save_topic_check`, `knowledge_topic_withheld`). |
| `knowledge:topic-exists` | `knowledge_rename_topic`: the new name is another topic already, or a name that was merged into one. Offer a merge instead. |
| `knowledge:not-ready` | The frontend has not reported the library roots yet (`index_set_library_roots`). **Every** knowledge command fails with this until it has, and does nothing: no reconcile, no database write, no record. Without the roots the only library the backend could assume is `~/Notesage`, which is the wrong folder for an iCloud or custom library. Try again once the roots are set. |
| `knowledge:not-downloaded` | The file's content is not on this Mac (an evicted iCloud file). It is recognised from its metadata and not read, because reading it would download it. From `knowledge_save_digest` and `knowledge_mark_skipped` it can also mean the source's **record** is in the library but not downloaded, or cannot be read or parsed right now (a sync in progress): nothing was written; try again later. |
| `knowledge:changed` | The file's content is not the content the given `id` was computed from. Ask for the text again. From `knowledge_save_topic_check`: the topic's claims are not the ones that were checked. |

### knowledge_candidates

```rust
async fn knowledge_candidates(folders: Vec<ScopeFolder>, options: Option<CandidateOptions>, limit: u32) -> Result<Vec<Candidate>, String>
```

Documents under `folders` (recursively) that can be digested and have no record for their current content, newest first by modification time, at most `limit`. `Candidate`: `{ path, title, kind, id, size, modifiedMs }` (`path` absolute, `size` in bytes, `modifiedMs` since the unix epoch).

- `ScopeFolder`: `{ path, onlyTranscripts?, library?, settleSecs? }`. `onlyTranscripts`: only the transcripts of the recordings below it count. `library`: the folder is a whole library, so the folders the index skips as tooling (`node_modules`, `target`, `dist`, `build`, `src`, `skills`, … — `index::file_scanner::SKIP_DIRS`) are not entered. `settleSecs`: a file modified within that many seconds is left for a later pass (`0`, the default: no such rule). A capture is finished when it arrives; a note may be mid-sentence.
- `CandidateOptions`: `{ transcripts?, pdfs?, exclude?, connection? }`, all optional, as is the whole argument. `transcripts`: read the transcripts of recordings. `pdfs`: offer PDFs. `exclude`: absolute folder paths that are never entered. `connection`: the id of the AI connection the documents will be sent to; see "Projects locked to an AI connection" above (`null` or absent matches no lock, so every locked project is left out).

The folders are walked on disk, so a capture that has just arrived is found before the index has seen it. Supported extensions: `html`, `htm`, `md`, `markdown`, `mdx`, `txt`, and `pdf` when `options.pdfs` is set (any letter case). Left out: hidden files and folders (that covers every `.notesage/`), symlinks, and files that are empty, larger than 64 MB, not downloaded, or not settled yet. A folder with a `recording.json` is a **recording**: nothing in it is a document except its transcript (the file its manifest names under `transcript.file`, else `transcript.md`), and only when `options.transcripts` is set; otherwise the folder is not entered. A file reached through two of the folders (the Inbox inside the library) is one candidate, and it is offered as soon as **either** folder takes it — so a capture is not held back by the library's settle time.

A file's hash comes from the index when the index row is current for it (same modification time and size); otherwise from the knowledge database's own `file_hashes` table when that row is current (PDFs are never in the index, and reading each one for its hash at every launch would be megabytes of I/O to learn nothing); otherwise the file is read and hashed, newest first, and only until `limit` candidates have been found. Two files with the same content are one candidate. A source is left out when the database has a record for it, and also when a record file for its id is on disk under any library root (downloaded or not) that the database has not been reconciled with yet. `title` is the index's title when the hash came from the index (for HTML that is the file name without extension) and the document's own title otherwise; `knowledge_source_text` returns the authoritative one.

### knowledge_source_text

```rust
async fn knowledge_source_text(path: String, text: Option<String>, audience: Audience) -> Result<SourceText, String>
```

The text the document at `path` is digested from, for the connection in `audience` (the one the prompt will be sent to). A document in a project locked to another connection is refused with `knowledge:locked` before it is read; see "Projects locked to an AI connection". `SourceText`: `{ id, path, title, url, kind, text, truncated, needsText }` (`url` is `string | null`; `path` is the path that was asked for).

- **HTML** (`.html`, `.htm`): the visible text (`html_text::visible_text`, whitespace collapsed to single spaces). `url` is the page a capture was clipped from (`notesage_capture::article_source_url`, the "Clipped from" footer every capture format writes); `title` is the capture's `<title>`, else the page's `og:title` / `<title>`.
- **Markdown** (`.md`, `.markdown`, `.mdx`): the raw markdown below the YAML frontmatter block. `title` is resolved the way the index does (frontmatter `title`, first H1, file name without extension); `url` is frontmatter `source_url`.
- **Text** (`.txt`): the content as it is.
- **PDF** (`.pdf`): the backend does not extract a PDF's text. The app window reads it with the engine the viewer shows the file with (pdf.js), so that a quote is later found in the viewer by the same reading of the file it was verified against, and a malformed PDF fails in a sandboxed worker instead of in this process. Without `text` the answer has `needsText: true` and an empty `text` (the `id` and `title` are still right: the title is the file name without extension); called again with `text`, it returns that text as it will be shown to the model and verified against: `\r\n` and `\r` become `\n`, NUL and other control characters except tab and newline are removed, runs of blank lines are reduced to one, and the ends are trimmed. `text` is ignored for every other kind. A form feed (U+000C) in `text` marks the end of a page: `readPdfText` writes one after every page but the last. It is removed like any control character, so it is not in the returned text; `knowledge_save_digest` uses where the marks were to say which page a quote is on.

An HTML file whose first 4096 bytes contain `<meta name="generator" content="Notesage Knowledge export">` is a topic exported from Knowledge (`topicToHtml` writes that line) and is refused with `knowledge:unsupported`: its claims are already in Knowledge, and read back in they would cite the export instead of the documents.

At most 60,000 characters are returned, cut at a word; `truncated` says whether anything was cut. `title` falls back to the file name without extension. Errors: `knowledge:locked`, `knowledge:unsupported`, `knowledge:not-downloaded`.

### knowledge_save_digest

```rust
async fn knowledge_save_digest(path: String, id: String, digest: DigestInput, text: Option<String>, recognized: Option<bool>) -> Result<SavedDigest, String>
```

`DigestInput`: `{ summary, topics: [{ name, kind }], claims: [{ text, quote, topics: [string] }], model }`. `SavedDigest`: `{ id, kept, dropped }`.

Reads the file again, fails with `knowledge:changed` unless its hash is still `id`, extracts the text again and verifies every claim against it. For a PDF the text is the `text` argument, tidied exactly as `knowledge_source_text` tidies it; it is required (`knowledge:no-text` without it) and ignored for every other kind. The file's hash is still checked, so the text cannot be attached to another document — but that it really is this PDF's text is the app window's word. `recognized: true` says that text was not the file's own but recognised in pictures of its pages (a scan, see `ocr_recognize_image`); it is stored on the record as `"recognized": true` and returned as `SourceRef.recognized`. It is kept only for a PDF and is `false` when absent. A claim is kept only if its `quote` occurs in the text. Both sides are compared after: collapsing every run of whitespace (including NBSP, narrow NBSP, the zero-width characters U+200B–U+200D and the BOM) to one space; mapping typographic quotes, apostrophes, primes and guillemets to `'` / `"`; mapping hyphen and dash variants and U+2212 to `-`; mapping `…` to `...`; lowercasing. The quote is trimmed, and one pair of wrapping quotation marks and a leading or trailing ellipsis are disregarded. After that it must be 12 to 600 characters long. The first occurrence wins. No Unicode normalisation is applied.

What is stored is never what was submitted: `start` is the offset found here, and `quote` is the exact substring of the source text the match covers (the source's own case, punctuation and line breaks), so the frontend can find it in the document verbatim. For a PDF each kept claim also gets `page`: 1 plus the number of page marks in `text` at or before the quote's `start` (so page 1 when the text has no marks). A page that begins after the 60,000-character cut is not counted. Other kinds have no `page`.

Limits: `summary` is cut to 1,200 characters; at most 12 topics, each name 1 to 80 characters; a claim's `text` must be 1 to 400 characters; at most 40 claims are kept; at most 6 topics per claim. `dropped` counts every submitted claim that was not kept, whatever the reason. A digest whose claims were all dropped is still saved.

Before anything is written, the record already in place for this `id` is looked at on disk: if it is there but not downloaded, or cannot be read or parsed right now, the call fails with `knowledge:not-downloaded` and writes nothing; if it was written by a newer version of the app, the call is refused (a plain message) and writes nothing. Otherwise the record is written (over a skip marker or an earlier digest of the same content) and the database updated in one transaction.

Records made for the same `path` under another `id` are then removed, but only those that really are earlier versions of this document. Sharing a path is not enough (a capture digested in the Inbox and then filed keeps the Inbox path in its record, and a later capture with the same title lands on it), so another record is deleted only when all of this holds, and kept when any of it cannot be established: its `digestedAt` is strictly older than the one just written; the index knows no file that still has its content (an index row whose file is gone or has other content now does not count); and, re-read from disk under the lock, it still names the same path and the record just written is still in place.

Emits `knowledge-changed`. Errors: `knowledge:changed`, `knowledge:unsupported`, `knowledge:no-text`, `knowledge:not-downloaded` (the source file, or its record as above), `knowledge:not-ready`.

### knowledge_mark_skipped

```rust
async fn knowledge_mark_skipped(path: String, id: String, reason: String) -> Result<(), String>
```

Writes a record that only says "do not offer this source again" (too little text, or the model's answer could not be used): `"skipped": "<reason>"` with `kind`, `title`, `url` and `path` filled in as usual. A skipped source is left out of `knowledge_candidates` and is in no other result: not in the overview counts, not in topics, search, `knowledge_for_source` or `knowledge_for_sources`. `knowledge_forget_source` removes the marker, which is how a source is made a candidate again.

Fails with `knowledge:changed` when the file's hash is not `id`. The check for an existing record and the write are one critical section, decided from the record file on disk: it does nothing (and succeeds) when the source already has a digest, under any library root, and takes that digest into the database if it was not there yet (then, and only then, it emits `knowledge-changed`); it fails with `knowledge:not-downloaded` and writes nothing when the source's record is there but not downloaded, or cannot be read or parsed right now; it is refused when that record was written by a newer version of the app. It leaves the digest of an earlier version of the same document in place (which `knowledge_for_source` then returns with `stale: true`).

### knowledge_sync

```rust
async fn knowledge_sync() -> Result<KnowledgeOverview, String>
```

Reconciles the database with the record files now and returns the counts. The frontend calls it once at launch and each time the Knowledge screen is opened; that is when records that arrived from another Mac through iCloud are taken in (nothing watches the records folder). Emits `knowledge-changed` when anything was added, updated or removed. Records that are in the library but not downloaded, and that this Mac has never read, are then asked for from iCloud (at most 200 per call; a request only, nothing waits for or reads them), so that a later reconcile can take them in.

### knowledge_overview

```rust
async fn knowledge_overview() -> Result<KnowledgeOverview, String>
```

`KnowledgeOverview`: `{ sources, topics, claims }`.

### knowledge_topics / knowledge_topic_names

```rust
async fn knowledge_topics(query: Option<String>, limit: u32) -> Result<Vec<TopicSummary>, String>
async fn knowledge_topic_names(limit: u32, audience: Audience) -> Result<Vec<String>, String>
```

`TopicSummary`: `{ name, kind, claimCount, sourceCount, lastSeen }`; `lastSeen` is the newest `digestedAt` among the topic's sources. Ordered by `sourceCount`, then `claimCount` (both descending), then name. `query` is a case-insensitive substring filter on the name (`null` or blank for no filter). `knowledge_topic_names` returns the names in the same order, for the digest prompt. A topic's name is something a document said, so only topics that at least one document `audience` may be given speaks of are named, and `limit` counts those. `knowledge_topics` has no such filter: it is for the screen.

### knowledge_topic

```rust
async fn knowledge_topic(name: String, audience: Option<Audience>) -> Result<Option<TopicPage>, String>
```

`TopicPage`: `{ name, kind, claims: [ClaimView], sources: [SourceRef], related: [{ name, kind, shared }], merged: [string], fingerprint, check: TopicCheck | null }`, or `null` when there is no such topic. The name is matched without regard to case or spacing, and a name that was merged away leads to the topic it is part of.

- `ClaimView`: `{ text, quote, start, page, source: SourceRef }`. `page` is `number | null`: the 1-based page the quote is on, for a PDF whose record says. Claims are ordered newest source first, then in the order the source's digest lists them.
- `SourceRef`: `{ id, title, url, kind, digestedAt, path, stale, missing, recognized }`; `url` and `path` are `string | null`, and `path` is the absolute path of the document now (see above). `recognized` is true when the source's text was recognised in pictures of a scanned PDF's pages: a quote is then what was recognised, which can differ from the page by a misread letter.
- `related`: the topics that share at least one source with this one, most shared sources first, at most 20.
- `merged`: the names that were merged into this topic, alphabetically.
- `fingerprint`: lowercase hex SHA-256 over one line per claim (`<source id>:<start>:<text>`), sorted. It identifies this exact set of claims and is what `knowledge_save_topic_check` takes back.
- `check`: the stored contradiction check, `{ checkedAt, model, claims, outdated, contradictions: [{ a: ClaimView, b: ClaimView, why }] }`. `claims` is how many claims the topic had when it was checked; `outdated` is true when the fingerprint stored with the check is not the page's. A stored pair names its two claims by source, offset and text, never by position, and is listed only while both are still claims of the topic. `why` is the model's sentence, unverified.

With `audience` (the page is going to a model) the claims and sources of projects locked to another connection are left out and `fingerprint` is computed over what is left, so it equals the screen's fingerprint exactly when nothing was withheld. `related` and `merged` are empty and `check` is `null`: related topics are derived from every document of the topic, the withheld ones included; a topic's other names are names, and a name is something a document said; and a stored check counts and compares all of the topic's claims.

### knowledge_topic_withheld

```rust
async fn knowledge_topic_withheld(name: String, audience: Audience) -> Result<u32, String>
```

How many of the topic's sources `audience` may not be given. The frontend asks before it sends a topic's claims to a model for a contradiction check, and does not send anything unless the answer is `0`: a check over part of a topic would be stored as the check of all of it. Errors: `knowledge:no-topic`.

### knowledge_for_source

```rust
async fn knowledge_for_source(path: String) -> Result<Option<SourceDigest>, String>
```

The digest of the document at `path`, or `null`. `SourceDigest`: `{ source: SourceRef, summary, topics: [{ name, kind }], claims: [{ text, quote, start, topics, page? }], dropped, model }` (`page` is present only on a claim that has one).

Looked up by the file's current content hash (from the index when the index row is current for the file, else by hashing it), which finds the digest of a moved or renamed document; then by the path a record was made for, which finds the digest of an earlier version of an edited document (`source.stale` is then `true`). `source.path` is the path that was asked for.

### knowledge_for_sources

```rust
async fn knowledge_for_sources(paths: Vec<String>) -> Result<HashMap<String, SourceBrief>, String>
```

The batch form for list rows: an object keyed by the given path, with an entry only for paths that have a digest. `SourceBrief`: `{ summary, topics: [string], claimCount }`. Uses the index's hashes and the recorded paths only (no file is read or statted), so it is cheap for a few hundred paths.

### knowledge_search

```rust
async fn knowledge_search(query: String, limit: u32, match_any: Option<bool>, audience: Option<Audience>) -> Result<Vec<ClaimHit>, String>
```

Full-text search over the claims (their text, their quote and their source's title), best match first (bm25). The query follows the rules of `index_search_content`: every word must match, the last one as a prefix. With `matchAny: true` one word is enough (the first 24 distinct words of two or more characters are used) and claims matching more of them come first, which is what a question asked in a sentence needs. An empty or blank query returns an empty list. `ClaimHit`: `{ text, quote, start, page, topics: [string], source: SourceRef }`; `page` as in `ClaimView`; `topics` are the topics as they are after merges.

With `audience` (the results are going to a model), claims from documents in a project locked to another connection are left out **after** the search, so fewer than `limit` may come back.

### knowledge_search_meaning

```rust
async fn knowledge_search_meaning(query: String, limit: u32, audience: Option<Audience>) -> Result<Vec<ClaimHit>, String>
```

The claims that say something like `query`, most alike first: found by comparing vectors a model on this machine makes of the query and of each claim's text, not by shared words (docs/features/knowledge.md § "Search by meaning"). Defined in `knowledge::meaning`, desktop only. Returns an empty list while the model is not downloaded, for a blank query, and for claims that have not been prepared yet. A claim is a result when it is at least the model's floor like the query (0.35) and at least half as alike as the best result. `limit` is capped at 50. `ClaimHit` and `audience` are as in `knowledge_search`, with one difference: with an `audience`, claims from locked projects are dropped **before** the results are chosen (from the best 500 over the floor), so a withheld claim decides neither the "half as alike as the best" cut nor the limit. The first call after a pause loads the model (about a second); it is unloaded after five minutes without use.

### knowledge_meaning_status

```rust
async fn knowledge_meaning_status() -> Result<MeaningStatus, String>
```

`MeaningStatus`: `{ model: { id, name, sizeBytes, licence, source }, installed, downloading, preparing, prepared, total }`. `installed` is true when each of the model's files is on disk with its catalogue size. `prepared` / `total` count distinct claim texts that have a vector / that exist; both are 0 before the library is known, and `prepared` is 0 without the model. Reads no model and loads nothing.

### knowledge_meaning_download / knowledge_meaning_cancel_download

```rust
async fn knowledge_meaning_download() -> Result<(), String>
async fn knowledge_meaning_cancel_download() -> Result<bool, String>
```

Downloads the files of the model that are missing, into `~/.notesage/knowledge-models/<model id>/`, from the pinned Hugging Face revision in the catalogue. Each file is resumed if a partial one is there, and accepted only with the catalogue's size and SHA-256. The request is sent through the Hugging Face account plumbing (`hf_account`), so a signed-in user's token goes to Hugging Face's own host and nowhere else. Emits `knowledge-meaning-download-progress` (`{ downloaded, total }`, bytes over all files). Resolves when the model is complete and then starts preparing the claims. A second call while one is running is refused. Cancelling makes the running call reject with `Download cancelled`; `knowledge_meaning_cancel_download` returns whether there was a download to cancel.

### knowledge_meaning_prepare

```rust
async fn knowledge_meaning_prepare() -> Result<bool, String>
```

Makes sure every claim has a vector, on a background thread; returns whether a preparation is running afterwards (`false` without the model). Also started by the backend after every `knowledge-changed` and after a download, so the app calls it once, at launch. Only texts without a vector are run, 16 at a time, each batch saved as it is made. Emits `knowledge-meaning-progress` (`{ preparing, prepared, total }`) per batch and once at the end with `preparing: false`. A claim the model fails on is skipped, counted in the log (never its text), and tried again on the next pass.

### knowledge_meaning_remove

```rust
async fn knowledge_meaning_remove() -> Result<(), String>
```

Deletes the model's files, partial downloads and the vector store (`~/.notesage/knowledge-vectors.db`), after stopping a running preparation: it waits up to 20 s for the batch in hand, and is refused with a plain message if that has not ended by then. Refused while a download is running. While it runs, `knowledge_search_meaning` answers with an empty list, and `knowledge_meaning_download` and `knowledge_meaning_prepare` do not start (the download is refused with "The model is in use…"; prepare returns `false`). Emits `knowledge-meaning-progress` with zeros. Nothing in the library or in `knowledge.db` is touched.

### knowledge_forget_source

```rust
async fn knowledge_forget_source(id: String) -> Result<(), String>
```

Deletes the record file with this id under every library root, and its rows; topics left without a source are deleted. Works on a skip marker and on an unreadable record like on any other. On the desktop it also deletes, in the same call, the search-by-meaning vectors of the source's claim texts that no other source still has. The source is a candidate again afterwards. Emits `knowledge-changed`.

### knowledge_folder_sources / knowledge_forget_folder

```rust
async fn knowledge_folder_sources(folder: String) -> Result<u32, String>
async fn knowledge_forget_folder(folder: String) -> Result<u32, String>
```

For a folder the user leaves out of the reading (`CandidateOptions.exclude`). `folder` is an absolute path; a trailing slash is ignored. A path that is not absolute, or is the filesystem root, is refused with a plain message.

`knowledge_folder_sources` returns how many digested sources have their document inside `folder` (at any depth): judged by where the document is **now** (so a capture filed into the folder after it was read counts), or, for a document that cannot be found, by the absolute path it had when it was read. A folder beside it whose name merely begins the same (`Diary-notes` for `Diary`) does not count. Skip markers are not counted.

`knowledge_forget_folder` forgets each of those sources as `knowledge_forget_source` does and returns how many were forgotten. If one fails the others are still forgotten (their vectors too) and the call returns that error. Emits `knowledge-changed` (`sourceId: null`) when at least one was forgotten, also when the call then returns an error. The documents are candidates again afterwards unless the folder is in `exclude`.

### knowledge_topic_map

```rust
async fn knowledge_topic_map(max_topics: u32, max_links: u32) -> Result<TopicMap, String>
```

What the map on the Knowledge screen is drawn from. Frontend arguments: `maxTopics`, `maxLinks`. `TopicMap`: `{ topics: [TopicSummary], links: [{ a, b, shared }], totalTopics, totalLinks }`.

- `topics`: the `max_topics` most used topics, in the order of `knowledge_topics`. `max_topics` is clamped to 1–400.
- `links`: among those topics, every pair that shares at least one source; `shared` is how many. Most shared first, then by the two topics' positions in `topics`; at most `max_links` (4,000 at the very most). `a` is the more used topic of the two.
- `totalTopics`: how many topics there are in all. `totalLinks`: how many links there are among the listed `topics` (not among all topics). Both are there so the picture can say what it leaves out.

No model is involved and nothing is inferred: a link is two topics filed under the same source. It takes no `audience`: it is for the user's screen and nothing is held back.

### knowledge_merge_topics / knowledge_unmerge_topic

```rust
async fn knowledge_merge_topics(from: String, into: String) -> Result<String, String>
async fn knowledge_unmerge_topic(name: String) -> Result<bool, String>
```

`knowledge_merge_topics` makes the topic `from` part of `into` and returns the name of the topic it is part of afterwards (`into` may itself have been merged into something). `into` does not have to exist: merging into a new name is how a topic is renamed. The database is reconciled first, so what is merged into what is decided from the alias files in the library now. If `into` was merged into `from` earlier, that merge is undone and the direction reversed. Refused: an empty name or one over 80 characters, merging a topic into itself, and a `from` that is not a topic now (`knowledge:no-topic`; a name merged away earlier is part of another topic already). The stored check of `from` is deleted.

`knowledge_unmerge_topic` deletes the alias file of `name` under every library root and reconciles; the name is a topic of its own again, with the claims its sources gave it. Returns whether there was a merge.

### knowledge_rename_topic

```rust
async fn knowledge_rename_topic(name: String, new_name: String) -> Result<String, String>
```

Shows the topic `name` as `newName`; returns the name it has afterwards.

- A new name that differs only in case or spacing is stored as a spelling of the same topic.
- A new name that is another topic, or a name that already leads to one (this one included), is refused with `knowledge:topic-exists`. That is a merge, and the user is asked.
- Otherwise the topic is merged into the new name, which becomes the topic. The old name keeps leading to it.

### knowledge_save_topic_check / knowledge_clear_topic_check

```rust
async fn knowledge_save_topic_check(name: String, fingerprint: String, check: CheckInput) -> Result<u32, String>
async fn knowledge_clear_topic_check(name: String) -> Result<bool, String>
```

Stores what a contradiction check of the topic found. The model call is the frontend's (`lib/knowledge/contradictions.ts`); this only keeps the result. `CheckInput`: `{ model, pairs: [{ a, b, why }] }`, where `a` and `b` are positions in the `claims` of the page the check was made from, and `fingerprint` is that page's. A topic whose claims are no longer those refuses with `knowledge:changed`.

A pair is dropped when a position is out of range, when both positions are the same claim, and when it repeats an earlier pair in either order. At most 20 are kept; `why` is cut to 400 characters and `model` to 200. Returns how many were kept. A check that found nothing is stored too: it is what lets the page say "checked, nothing found". The file replaces the topic's earlier check, and copies under other library roots are removed.

`knowledge_clear_topic_check` deletes the stored check of the topic `name` leads to. Returns whether there was one.

### knowledge_health

```rust
async fn knowledge_health() -> Result<HealthReport, String>
```

What in the knowledge needs looking at. Reads no document: where a source is now is asked of the index and the files' metadata.

`HealthReport`: `{ counts, missing, stale, withoutClaims, skipped, duplicates, merges, disagreements }`.

- `counts`: `{ sources, missing, stale, withoutClaims, skipped, unreadable, newer, notDownloaded, rejected }`. The last four count record files this Mac cannot use right now: unreadable, written by a newer version, not downloaded, and not records at all. Each list below holds at most 200 rows; the count says how many there are.
- `missing`, `stale`, `withoutClaims`: `[{ source: SourceRef, claims }]`. A source is in one list only, in that order of precedence: its document cannot be found; its document has changed since it was read; no claim could be verified for it.
- `skipped`: `[{ id, title, reason, skippedAt, path }]`: documents that were set aside (`knowledge_mark_skipped`); `path` is where it was, when something is still there.
- `duplicates`: `[{ keep, merge, reason }]`, at most 50: topics that are probably one thing under two names, among the 1,500 most used. `keep` is the more used of the two. Nothing is merged by this; it is a list to show a person. `reason` is the rule that matched: `spelling` (the same letters and digits once case, accents, spaces and punctuation are ignored, or one or two letters apart in a long name), `plural` (a final "s" or "es"), `word-order`, or `acronym` (one name is the initials of the other).
- `merges`: `[{ name, into }]`: the merges that were made.
- `disagreements`: `[{ topic, count, checkedAt, outdated }]`: topics whose stored check has at least one pair still standing, or is out of date; most pairs first.

## Text Recognition (scanned pages)

Located in `src-tauri/src/commands/ocr.rs`. Registered in the desktop handler list only. Used by Knowledge to read a scanned PDF: the app window draws each page with pdf.js (`src/lib/knowledge/pdf-ocr.ts`) and hands the picture over.

### ocr_available

```rust
fn ocr_available() -> bool
```

Whether this build can recognise text in an image: `true` on macOS, `false` elsewhere. The frontend asks once per launch and shows the "Scanned PDFs" switch only when it is `true`.

### ocr_recognize_image

```rust
async fn ocr_recognize_image(image_base64: String) -> Result<String, String>
```

The text in one image, as lines top to bottom joined with `\n` (each trimmed, blank ones left out). Empty when the picture has no text. Frontend argument: `imageBase64`, the base64 of an **encoded image file** (PNG or JPEG), not raw pixels.

- macOS: Apple's Vision framework (`VNRecognizeTextRequest`, accurate level, language correction on, language detected automatically), the best candidate of each line. It runs on the Mac with the recogniser that ships with macOS; nothing is downloaded or sent anywhere. Runs on a blocking thread.
- Other systems: `Err("Text recognition is only available on macOS")`.
- Refused before or after decoding: base64 that is not valid, an empty image, and an image file larger than 24 MiB (`"The image is too large for text recognition"`). An image Vision cannot read is an error (`"Text recognition failed: …"`), not a crash.

## Meeting Recording Operations

Located in `src-tauri/src/commands/recording/` (managed state: `RecordingState`). Capture is separate from transcription: samples go to a file and nothing else happens to them until the recording has stopped. On mobile targets the same command names come from `commands/transcription_stub.rs` and return an "unavailable" error.

| Module | Holds |
| --- | --- |
| `wav.rs` | Streaming 16-bit WAV writer (header patchable at any time, write failures surfaced, 4 GiB guard), header repair from file length, streaming reader |
| `ring.rs` | Lock-free SPSC ring between the audio callback and the capture thread |
| `mix.rs` | Downmix, streaming sample-rate conversion, the mono mix of two tracks |
| `monitor.rs` | Pure rules: level metering (10/s), silence, stall watchdog, pause clock, timeline padding, drift, disk thresholds |
| `track.rs` | Ring → mono → WAV for one track |
| `owner.rs` | `CaptureOwner` (bounded stop) and the state shared with the capture thread |
| `session.rs` | The capture thread's loop, against an abstract audio backend (tested with simulated devices) |
| `capture.rs` | The cpal backend: the only code that touches the audio stack |
| `staging.rs` | Staging bundles, finalize into the library, orphan recovery |
| `encode.rs` | WAV → AAC (`afconvert`) after stop, verified before the WAV is deleted |
| `finish.rs` | The stop path once the audio thread has let go |
| `preflight.rs` | Microphone authorisation, system-audio support, free space |
| `state.rs` | `RecordingState` and the admission rules (#264) |

**Where a recording lives.** `start_recording` records into a LOCAL staging bundle, `~/.notesage/recordings-staging/Recording <YYYY-MM-DD HH-MM-SS>/` (folders `0700`, files `0600`), never into iCloud. After `stop_recording` the frontend writes `recording.json` into that folder and calls `finalize_recording_bundle`, which moves the whole folder into `<library>/Recordings/`. Whatever is still in staging at the next launch is returned by `recover_orphan_recordings`.

**Sources and files.** `"microphone"` and `"system"` write one track straight to `audio.wav`. `"both"` writes `mic.wav` and `system.wav`, padded so both start at the same instant, and `stop_recording` mixes them into `audio.wav`. Every file is mono at the device's native rate. On macOS each WAV is then encoded to AAC (`.m4a`, 64 kbit/s at 44.1 kHz and above) and removed once the encode has been read back and its duration matches; on any doubt the WAV is kept.

**System audio** uses cpal's CoreAudio process-tap loopback (an input stream on the default OUTPUT device). It needs macOS 14.2+ and `NSAudioCaptureUsageDescription` (`src-tauri/Info.plist`). macOS has no public API to read that permission and a denied tap delivers silence, so denial shows up as a `silence` warning on the system source, not as an error.

All result structs serialize with snake_case field names. Arguments follow Tauri's default (camelCase in JS → snake_case in Rust).

### recording_preflight

```rust
#[tauri::command]
pub async fn recording_preflight(
    state: State<'_, RecordingState>,
    source: String,
) -> Result<RecordingPreflight, String>

pub struct RecordingPreflight {
    pub microphone: String,     // "granted" | "denied" | "undetermined" | "unknown"
    pub system_audio: String,   // "available" | "unsupported" | "unknown"
    pub input_device: Option<String>,
    pub output_device: Option<String>,
    pub free_bytes: u64,        // on the staging volume
}
```

Never prompts. `system_audio` is `"unsupported"` below macOS 14.2 and off macOS; it is never `"denied"` (see above).

### start_recording

```rust
#[tauri::command]
pub async fn start_recording(
    app: AppHandle,
    state: State<'_, RecordingState>,
    source: String,   // "microphone" | "system" | "both"
) -> Result<(), String>
```

Opens the stream(s) off the async runtime. Only one recording may be active; a start is refused (`Recording already in progress`) while one is active, while another start is still opening its streams, or while a stop is tearing down (#264). Fails rather than record less than asked: if any requested source cannot be opened, nothing is recorded and the staging bundle is removed.

Errors (exact, or exact prefix): `Recording already in progress`, `Unknown recording source: …`, `No microphone available`, `Microphone access is denied…`, `System audio recording requires macOS 14.2 or later`, `System audio recording is not available on this platform`, `No audio output device available`, `System audio cannot be captured from this output device…` (the output device also has inputs, so cpal would record its input instead), `Not enough free disk space to record…` (< 200 MB), `The previous recording is still shutting down…`, `Failed to …`.

### pause_recording / resume_recording

```rust
pub async fn pause_recording(state: State<'_, RecordingState>) -> Result<(), String>
pub async fn resume_recording(state: State<'_, RecordingState>) -> Result<(), String>
```

Idempotent. While paused the audio callbacks discard their samples; the streams stay open. Error: `No recording in progress`.

### stop_recording

```rust
#[tauri::command]
pub async fn stop_recording(
    state: State<'_, RecordingState>,
) -> Result<RecordingResult, String>

pub struct RecordingResult {
    pub bundle_dir: String,        // the staging bundle
    pub audio_path: String,        // audio.m4a, or audio.wav when not encoded
    pub tracks: Vec<TrackRef>,     // [{ role: "mic" | "system", path }] for "both"; empty otherwise
    pub duration_secs: f64,        // from samples that reached the file
    pub peak: f32,
    pub sample_rate: u32,
    pub dropped_frames: u64,
    pub warnings: Vec<String>,     // codes, see below
    pub path: String,              // same as audio_path (older callers)
    pub source: String,
    pub rms: f32,
    pub track_peaks: TrackPeaks,   // { mic: Option<f32>, system: Option<f32> }
}
```

Waits (up to 10 s) for the capture thread to drop its streams and finalise the files, then mixes and encodes. **Can take seconds to tens of seconds** for an hour of audio; all of it runs off the async workers. A new recording may start as soon as the teardown phase is over.

`warnings` codes, optionally followed by `: detail`: `mic-silent`, `system-silent`, `dropped-frames`, `drift` (the two tracks disagree with the clock by more than 100 ms), `device-changed`, `track-lost`, `track-unreadable`, `write-error`, `mix-failed`, `encode-failed` (WAV kept), `stop-timeout`, `stopped-early`.

Errors: `No recording in progress`; `Recording could not be finalised: …` when no track is a readable WAV (the bundle is left in staging for recovery).

### discard_recording

```rust
pub async fn discard_recording(
    state: State<'_, RecordingState>,
    bundle_dir: Option<String>,
) -> Result<(), String>
```

Without `bundle_dir`: stops the live recording, if any, and deletes its staging bundle (no live recording is not an error). With `bundle_dir`: deletes that staging bundle; anything that is not a direct child of the staging root is refused (`Not a staging recording: …`).

### finalize_recording_bundle

```rust
pub async fn finalize_recording_bundle(
    state: State<'_, RecordingState>,
    staging_dir: String,
    dest_recordings_dir: String,
) -> Result<FinalizedBundle, String>   // { bundle_dir, audio_path, tracks }
```

Moves a stopped staging bundle into `dest_recordings_dir` (created if missing) under a non-colliding name (`<name>`, `<name> (2)`, …). A rename is tried first; otherwise the bundle is copied to a hidden `.<name>.partial-<pid>` folder inside the destination, every file size is verified, and only then is it renamed into place and the staging copy deleted. A failure leaves the staging bundle intact and nothing visible in the destination. Call it after writing `recording.json` into the staging bundle.

### recover_orphan_recordings

```rust
pub async fn recover_orphan_recordings(
    state: State<'_, RecordingState>,
) -> Result<Vec<OrphanRecording>, String>

pub struct OrphanRecording {
    pub bundle_dir: String,
    pub audio_path: String,
    pub tracks: Vec<TrackRef>,
    pub duration_secs: f64,
    pub started_at: Option<String>,   // RFC 3339
    pub source: Option<String>,
    pub has_manifest: bool,
}
```

Returns staging bundles left by a crash or quit, skipping the live recording and bundles this session has stopped but not yet finalised. WAV headers are repaired from the file length, zero-data files and empty bundles are deleted, a missing mix is produced from the two tracks. Nothing is encoded or moved.

### get_recording_state

```rust
pub async fn get_recording_state(
    state: State<'_, RecordingState>,
) -> Result<RecordingStateInfo, String>
// { recording, paused, source, started_at_ms, elapsed_recorded_ms, fatal }
```

`elapsed_recorded_ms` comes from samples written, so it excludes pauses. `fatal` means the backend stopped capturing by itself; call `stop_recording` to collect the result.

### Events

- `recording-level`: `{ mic: number | null, system: number | null }`, the peak (0..1) since the previous event; `null` for a source that is not being recorded. At most 10 per second, never while paused.
- `recording-warning`: `{ kind, message, fatal, source? }` with `kind` one of `silence`, `device-lost`, `device-changed`, `write-error`, `low-disk`, `dropped-frames`. `source` (`"microphone"` or `"system"`) is present when the warning concerns one source, and `message` (English) then starts with `mic: ` or `system: `. `fatal: true` means the recording has been stopped and finalised by the backend.
  - `silence`: nothing above 0.0002 on a source for the first 5 s, or for 30 s after signal.
  - `device-lost`: no audio callbacks for 2 s (6 s for a stream that has not delivered yet); the stream is reopened on the current default device, and `device-changed` follows when audio arrives. The gap is written as silence so timestamps stay true. Fatal when no source could be reopened for 30 s. A change of the default output device re-opens the system tap and emits only `device-changed`.
  - `low-disk`: below 500 MB (warning), below 50 MB (fatal).

### App exit

`RunEvent::Exit` calls `RecordingState::stop_for_exit`, which stops a live capture and leaves its WAV valid, waiting at most 3 s for the audio thread. Nothing is encoded; the bundle is returned by `recover_orphan_recordings` on the next launch. Independently of that, the WAV header is patched every 10 s while recording, so a crash or force-quit costs seconds.

## Meeting Recording & Transcription Operations

Located in `src-tauri/src/commands/transcription.rs`

### transcribe_file

Transcribes a finalized audio file, or the separately recorded tracks of one. The pipeline lives in `src-tauri/src/commands/transcribe/` (the command is a thin wrapper):

- **Streaming decode.** The file is decoded packet by packet (symphonia; CoreAudio fallback on macOS), downmixed and band-limited-resampled to 16 kHz mono as it goes. The file is never held at its native rate.
- **Parts.** Audio is transcribed in parts of about ten minutes, cut at the quietest half second near the end of each part, and released afterwards. Memory is flat (about 150 MB beyond the model) whatever the length of the recording. Timestamps are offset by each part's exact start.
- **Silence and level.** Silences of two seconds or more that are far below the speech level are skipped (energy gate; timestamps are mapped back to original time) and quiet input is raised (at most 20 dB, never clipping).
- **Queue.** Jobs run one at a time and wait for their turn *before* touching the file. The model is loaded and used under one lock, and unloaded after 10 idle minutes.
- **Language.** `language` pins the language. Without it the language is detected once (first part with speech) and kept for the rest of the job, including the other track.
- **Evicted audio.** A file iCloud has evicted (dataless, or a `.name.icloud` placeholder) is requested and waited for (5 minutes) on a blocking thread before decoding.

```rust
#[tauri::command]
pub async fn transcribe_file(
    app: AppHandle,
    state: State<'_, TranscriptionState>,
    job_id: Option<String>,
    path: String,
    model: String,
    language: Option<String>,
    tracks: Option<Vec<TranscribeTrack>>, // { role: "mic" | "system", path }
) -> Result<TranscriptionResult, String>
```

**Parameters** (camelCase over IPC: `jobId`, `path`, `model`, `language`, `tracks`):

- `job_id`: Optional caller-generated id, echoed in progress events and accepted by `cancel_transcription`
- `path`: Absolute path to the audio (any format the decoder reads). Also the `audio_path` of the job's events
- `model`: Whisper model — `"large-v3-turbo-q5_0"` (default) or `"small"`. Older names still work if the file is on disk
- `language`: Optional language code (e.g., `"en"`, `"sv"`). `None`, `""` or `"auto"` for auto-detection
- `tracks`: Optional. When given (a recording made with source "both"), each track is transcribed separately and the segments are merged by start time with `speaker` `"me"` (role `mic`) or `"others"` (role `system`). A `me` segment that repeats what `others` said at the same moment (the microphone hearing the loudspeakers) is dropped

**Returns:**

- `Ok(TranscriptionResult)`: Segments ordered by start, duration, and the language used
- `Err("Transcription cancelled")`: exactly this string when the job was cancelled, waiting or running
- `Err(String)`: `Audio file not found: …`, `Model '…' not downloaded. …`, `The audio file is still in iCloud and could not be downloaded: …`, or a decode error

**Events emitted:**

- `transcription-progress` (`{ job_id: string | null, audio_path: string, stage: "loading" | "decoding" | "transcribing" | "finishing", percent: number }`): `percent` is an integer 0..100 for the whole job (all tracks), never decreases, and is emitted only when it or the stage changes. No transcript text. A waiting job emits nothing; the first event is `loading` 0 and the last, on success, `finishing` 100

**TranscriptionResult struct** (serializes with snake_case field names):

```rust
pub struct TranscriptionResult {
    pub segments: Vec<TranscriptSegment>,
    pub duration_secs: f64,
    pub language: String,             // the pinned language, or the detected one
    pub decoder: String,              // "symphonia" | "coreaudio"
}

pub struct TranscriptSegment {
    pub start: f64,                   // seconds from the start of the audio
    pub end: f64,
    pub text: String,
    pub speaker: Option<String>,      // "me" | "others" with `tracks`; key omitted otherwise
    pub speaker_id: Option<String>,   // reserved for future diarization; always None
    pub speaker_name: Option<String>, // reserved for future naming pass; always None
}
```

### cancel_transcription

Stops a transcription (or an `import_media`) that is waiting for its turn or running. A waiting job never starts; a running one stops within one Whisper step and releases its audio and the model lock.

```rust
#[tauri::command]
pub async fn cancel_transcription(
    job_id: Option<String>,
    audio_path: Option<String>,
) -> Result<bool, String>
```

**Parameters:** a job matches when `job_id` equals its id, or `audio_path` equals the `path` it was started with (for an import: its `source_path`).

**Returns:** `true` when at least one job matched. The cancelled `transcribe_file` rejects with `Transcription cancelled`, a cancelled `import_media` with `Import cancelled`.

### import_media

Extracts the audio of a video or audio file (a Teams or Zoom `.mp4`, `.mov`, `.m4a`, `.mp3`, `.wav`, …) into a new recording bundle. The source is not copied.

```rust
#[tauri::command]
pub async fn import_media(
    app: AppHandle,
    source_path: String,
    dest_recordings_dir: String,
) -> Result<ImportResult, String>

pub struct ImportResult {             // snake_case over IPC
    pub bundle_dir: String,
    pub audio_path: String,
    pub duration_secs: f64,
    pub original_name: String,        // the source's file name, with extension
}
```

- The bundle is `dest_recordings_dir/Import <sanitised stem> <YYYY-MM-DD HHMMSS>` (a number is appended if taken), mode 0700; the audio 0600. The caller writes `recording.json` afterwards.
- On macOS the audio is `audio.m4a` (AAC, mono, 64 kbit/s) made by `/usr/bin/afconvert` reading the source directly, and checked (it must open and be as long as the source). Everywhere else, and whenever that fails, it is a 16 kHz mono `audio.wav` (115 MB per hour) from the streaming decoder.
- Extraction happens in `~/.notesage/import-staging/`; the bundle appears in the library only when its audio is complete. A failed or cancelled import leaves nothing behind.
- Readable sources: what symphonia is built with (WAV, MP3, AAC or ALAC in MP4/M4A/MOV, FLAC, Ogg Vorbis, AIFF, CAF) plus, on macOS, anything CoreAudio opens. WebM/Opus and Matroska are not supported.

**Events emitted:** `import-progress` (`{ source_path: string, percent: number }`, integer, on change).

**Errors:** `Import cancelled`, `Source file not found: …`, `The file is still in iCloud and could not be downloaded: …`, `No audio track found in <name>`, `Unsupported media format: <name> (…)`, `Cannot write to <dir>: …`.

### audio_file_status

Located in `src-tauri/src/commands/file.rs`. Whether an audio file exists, its size, and whether its content is on this machine, without reading it (so it never triggers an iCloud download).

```rust
#[tauri::command]
pub async fn audio_file_status(path: String) -> Result<AudioFileStatus, String>

pub struct AudioFileStatus { pub exists: bool, pub size: u64, pub local: bool }
```

`local` is `false` for a file iCloud has evicted: a dataless file (exists, full size, no content) or a missing file with a `.name.icloud` placeholder (then `exists` is `false` too). A missing file is a status, not an error. `file_size` fails for a dataless file (`File is not downloaded from iCloud: …`) and `icloud_ensure_downloaded` requests it and answers `downloading`.

### list_whisper_models

Lists all available Whisper model sizes with download status and file size.

```rust
#[tauri::command]
pub async fn list_whisper_models(
    state: State<'_, TranscriptionState>,
) -> Result<Vec<ModelInfo>, String>
```

**Returns:**

- `Ok(Vec<ModelInfo>)`: Array of model entries

**ModelInfo struct:**

```rust
pub struct ModelInfo {
    pub name: String,        // e.g., "large-v3-turbo-q5_0", "small"
    pub size_bytes: u64,     // File size on disk (0 if not downloaded)
    pub downloaded: bool,    // Whether the model file exists
    pub path: Option<String>, // Absolute path if downloaded
}
```

### download_whisper_model

Downloads a Whisper GGML model from Hugging Face. Supports concurrent downloads. Emits progress events. Can be cancelled via `cancel_model_download`.

The file is written to `ggml-<name>.bin.downloading` and renamed when complete and verified. A partial file is kept after a failure or a quit and continued with an HTTP `Range` request on the next attempt (an explicit cancel deletes it).

**Continuing only the same file.** The server's validator for the file (its `ETag`, else `Last-Modified`) is written beside the partial file as `<name>.downloading.validator` when the download starts. A continued request sends it back as `If-Range` (a strong `ETag` only, as HTTP requires), so a server that has a different file by then answers with the whole of it and the download starts again. A `206` is appended only if it names the same version; one that names another, or none where one was recorded, is discarded and the file is asked for whole. A partial file with no record (from before this, or from a server that sends no validator) is continued as before and gets a record from then on. This is the only protection for a file with no hash in the catalogue, which is every local LLM model: without it the new file's tail was appended to the old file's head and the result passed the magic-number check. The record is removed with its partial file (cancel, verification failure, the startup sweep) and when the download completes. The same engine and the same rule serve the LLM models and the voice models. The download fails if no data arrives for 30 seconds (`Download stalled: …`) or the disk lacks room (`Not enough free disk space: …`). Before the rename the file must have the length the server announced and the ggml magic number; a catalogue entry with a `sha256` is also checked against that hash and its exact size (`Downloaded file failed verification (…). It was removed; try again.`). The revision and hashes are in `transcribe/model_download.rs` (`MODEL_REVISION`) and `KNOWN_MODELS`; they are not pinned yet.

```rust
#[tauri::command]
pub async fn download_whisper_model(
    app: AppHandle,
    state: State<'_, TranscriptionState>,
    size: String,
) -> Result<(), String>
```

**Parameters:**

- `size`: Model name — `"large-v3-turbo-q5_0"` or `"small"`

**Events emitted:**

- `model-download-progress` (`{ model: string, downloaded: number, total: number }`): bytes on disk so far and the full size (`total` is 0 when the server does not say), at most about ten per second. A resumed download starts at the bytes already there

### cancel_model_download

Cancels an in-progress model download.

```rust
#[tauri::command]
pub async fn cancel_model_download(
    state: State<'_, TranscriptionState>,
    size: String,
) -> Result<(), String>
```

**Parameters:**

- `size`: Model size to cancel

### delete_whisper_model

Deletes a downloaded Whisper model file from disk. Fails with `Model '<name>' is in use by a running transcription. Try again when it finishes.` while a transcription is running with, or waiting for, that model; it never waits for the model lock.

```rust
#[tauri::command]
pub async fn delete_whisper_model(
    state: State<'_, TranscriptionState>,
    size: String,
) -> Result<(), String>
```

**Parameters:**

- `size`: Model size to delete

**Frontend usage:**

```typescript
// List available models
const models = await tauriApi.listWhisperModels();

// Download a model (fire-and-forget — progress via events)
await tauriApi.downloadWhisperModel('small');

// Listen for download progress
listen<{ model: string; downloaded: number; total: number }>('model-download-progress', (event) => {
  const { model, downloaded, total } = event.payload;
  console.log(`${model}: ${total > 0 ? Math.round((downloaded / total) * 100) : 0}%`);
});

// Cancel a download
await tauriApi.cancelModelDownload('small');

// Record a meeting, then transcribe the finalized file as a background job
await tauriApi.startRecording('microphone');
// ... meeting happens ...
const rec = await tauriApi.stopRecording();   // { path, duration_secs, ... }
const jobId = crypto.randomUUID();
listen<{ job_id: string | null; audio_path: string; stage: string; percent: number }>(
  'transcription-progress',
  (event) => {
    if (event.payload.job_id === jobId) updateProgress(event.payload.stage, event.payload.percent);
  },
);
const result = await tauriApi.transcribeFile(jobId, rec.path, 'small', 'en');
// ... or stop it: transcribeFile then rejects with "Transcription cancelled"
await invoke('cancel_transcription', { jobId, audioPath: null });
```

### TranscriptionState (Managed State)

```rust
pub struct TranscriptionState {
    models_dir: PathBuf,
    download_cancels: Mutex<HashMap<String, Arc<AtomicBool>>>,
}
```

**Fields:**

- `models_dir`: Path to `~/.notesage/whisper-models/`
- `download_cancels`: Per-model cancel signals for concurrent downloads

## Speakers

Located in `src-tauri/src/commands/speakers/` (commands in `speakers/commands.rs`; the rest of the folder is plain logic). Desktop only; the iOS build has a stub for every command in `transcription_stub.rs`. Feature overview, privacy properties and accuracy limits: `docs/features/speakers.md`.

Conventions are those of the transcription commands: arguments are camelCase on the frontend side, fields of result structs, of argument objects and of events are snake_case, and every command returns `Result<T, String>`.

**Voiceprints.** The `embedding` arrays returned by `analyze_speakers` and `embed_speaker_turns` are biometric data. They exist to be passed back to `voice_profile_save` and `voice_profiles_match`; they must never be written into a recording bundle, a note, a log or anything that syncs. The three commands that create or compare voiceprints (`voice_profile_save`, `voice_profiles_match`, `enrol_own_voice`) take a `consent` argument and reject with exactly `Voice recognition is not enabled` when it is not `true`.

### speaker_models_status / download_speaker_models / cancel_speaker_models_download / delete_speaker_models

```rust
pub async fn speaker_models_status() -> Result<SpeakerModelsStatus, String>
pub async fn download_speaker_models(app: AppHandle) -> Result<(), String>
pub async fn cancel_speaker_models_download() -> Result<bool, String>
pub async fn delete_speaker_models() -> Result<(), String>
```

`SpeakerModelsStatus`: `{ installed: bool, models: [{ id, name, size_bytes, installed, licence, source, download_url }] }`. Models live in `~/.notesage/speaker-models/`. The download resumes a partial file and verifies size and SHA-256 before the file is used; it emits `speaker-model-download-progress` (`{ model, downloaded, total }`). Cancelling makes it reject with `Download cancelled` and removes the partial file. `delete_speaker_models` keeps voice profiles and fails with `The voice models are in use by a running analysis. Try again when it finishes.` while an analysis is listed.

### analyze_speakers

Finds who spoke when. Runs on a blocking thread and takes turns with transcriptions in the same job queue, so the two never run at once.

```rust
pub async fn analyze_speakers(
    app: AppHandle,
    job_id: Option<String>,
    audio_path: String,
    tracks: Option<Vec<SpeakerTrack>>,      // [{ role: "mic" | "system", path }]
    expected_speakers: Option<u32>,          // 1..=30, not counting "me"
    segments: Option<Vec<Segment>>,          // [{ start, end, text, speaker? }]
    shared_microphone: Option<bool>,
) -> Result<AnalysisOut, String>
```

**Returns:** `{ turns: [{ start, end, speaker }], speakers: [{ label, total_secs, sample: { track_path, start, end }, embedding }], segments?, duration_secs, model }`.

- Without `tracks` the file at `audio_path` is diarised into `speaker-1`, `speaker-2`, … (order of first appearance).
- With a `mic` and a `system` track the microphone is `me` and only the system track is diarised; `shared_microphone: true` diarises the microphone too.
- With `segments`, they come back labelled (the speaker with the most time in a segment; a segment is split only at a sentence end near the change of speaker). The key is absent when none were passed.
- **Event** `speaker-analysis-progress`: `{ job_id, audio_path, stage: "loading" | "analyzing" | "finishing", percent }`, integer percent, on change only.
- **Cancel** with `cancel_transcription` (by `job_id`, or by `audio_path`); the command then rejects with exactly `Speaker analysis cancelled`.
- **Errors:** `Voice models are not downloaded. Download them from Settings > Transcription.`, `Audio file not found: <path>`, `The audio file is still in iCloud and could not be downloaded: <detail>`, `Unknown track role: <role>`, `expected_speakers must be at most 30`, decode errors as for `transcribe_file`.

### embed_speaker_turns

One voiceprint per named speaker from turns that are already known (a merged Teams transcript).

```rust
pub async fn embed_speaker_turns(audio_path: String, turns: Vec<Turn>) -> Result<NamedEmbeddings, String>
```

**Returns:** `{ speakers: [{ speaker, embedding, total_secs }], skipped: [{ speaker, reason, total_secs }], model }`. Only speech where nobody else has a turn is used; a speaker with less than six seconds of it is listed under `skipped` with a `reason` starting `Too little clean speech`.

### Voice profiles

```rust
pub async fn voice_profiles_list() -> Result<ProfileList, String>
pub async fn voice_profile_save(
    consent: bool, name: String, embedding: Vec<f32>, source: SaveSource,   // { kind: "manual" | "teams" | "enrolment", recording? }
    profile_id: Option<String>, is_me: Option<bool>, model: Option<String>,
) -> Result<SaveOutcome, String>                                            // { profile, created }
pub async fn voice_profile_rename(profile_id: String, name: String) -> Result<ProfileSummary, String>
pub async fn voice_profiles_merge(into_id: String, from_id: String) -> Result<ProfileSummary, String>
pub async fn voice_profile_delete(profile_id: String) -> Result<(), String>
pub async fn voice_profiles_delete_all() -> Result<usize, String>
pub async fn voice_profiles_match(
    consent: bool, speakers: Vec<SpeakerEmbedding>,                         // [{ label, embedding }]
    participants: Option<Vec<String>>, model: Option<String>,
) -> Result<Vec<SpeakerMatch>, String>
pub async fn enrol_own_voice(consent: bool, audio_path: String, name: Option<String>) -> Result<SaveOutcome, String>
```

- `ProfileList`: `{ profiles: ProfileSummary[], quarantined, directory }`. `ProfileSummary`: `{ id, name, is_me, created_at, updated_at, sources: [{ kind, recording, at }], model, exemplar_count, usable }`. A summary never contains an embedding. `usable: false` marks a profile made with another voice model: listed, never matched, repaired by saving the person's voice again.
- Profiles are stored only in `~/.notesage/voice-profiles/` (folder `0700`, one `0600` JSON file per person). An unreadable file is moved aside (`<name>.corrupt-<time>`) and counted in `quarantined`, never deleted except by `voice_profiles_delete_all`, which removes every profile, quarantined file, the folder and all sample clips.
- `voice_profile_save` without `profile_id` adds to an existing profile of the same name unless the voice is clearly different (then a new profile is made); with `is_me` it adds to the one profile that is the user.
- `voice_profiles_match` returns, per speaker, up to three candidates `{ profile_id, name, is_me, score, confidence: "likely" | "possible", participant }`, best first. It only suggests: the frontend asks the user to confirm. `participants` restricts the candidates to the named people (and the user's own profile).
- `enrol_own_voice` needs at least eight seconds of speech (`Not enough speech to learn the voice: …`).

### extract_audio_clip

```rust
pub async fn extract_audio_clip(audio_path: String, start: f64, end: f64) -> Result<ClipResult, String>   // { path }
```

Writes at most 30 seconds of the recording as a 16 kHz mono WAV into `<temp>/notesage-speaker-clips/` (folder `0700`, file `0600`) for playing a speaker's sample. Clips are removed after an hour, by `voice_profiles_delete_all`, and when the app quits. Errors: `Invalid clip range`, `A clip can be at most 30 seconds long`, `Audio file not found: <path>`, `The recording has no audio in that range`.

**Frontend usage:**

```typescript
const result = await invoke<SpeakerAnalysis>('analyze_speakers', {
  jobId, audioPath: rec.path, tracks: rec.tracks, segments,
});
// Play a speaker's sample
const { path } = await invoke<{ path: string }>('extract_audio_clip', {
  audioPath: result.speakers[0].sample.track_path,
  start: result.speakers[0].sample.start,
  end: result.speakers[0].sample.end,
});
// Only when the user has opted in to voice recognition:
const suggestions = await invoke('voice_profiles_match', {
  consent: settings.voiceRecognition,
  speakers: result.speakers.map(({ label, embedding }) => ({ label, embedding })),
  participants, model: result.model,
});
```

## MCP Operations

Located in `src-tauri/src/commands/mcp/mod.rs` (helpers in `mcp/{transport,launch,state,types,config,validation,catalog,stderr_drain}.rs`) and `mcp_oauth.rs`. See `docs/features/ai-workflows.md` for the feature overview.

| Command | Signature (abridged) | Purpose |
| --- | --- | --- |
| `mcp_start_server` | `(config: McpServerConfig) -> McpServerInfo` | Connect (stdio spawn or http) → `initialize` → discover tools (all `tools/list` pages); register in `McpState`. Resolves secret env/header refs from the keychain. A failed start rejects with the error (server output included), emits `error`, and stays registered as `error` so it can be restarted. |
| `mcp_validate_server` | `(config) -> McpValidationResult` | Dry run (connect → handshake → `tools/list` → stop) without registering, 120 s budget. Returns `{ ok, tools, server_info, error, error_kind, stderr_tail }`; `error_kind` ∈ `binary_not_found \| spawn_failed \| init_failed \| timeout \| blocked_command`. |
| `mcp_stop_server` | `(server_id)` | Stop and unregister. Emits `stopped` only. http servers have no child process. |
| `mcp_restart_server` | `(server_id) -> McpServerInfo` | Stop, then start again. Works for a server that failed, exited or was stopped: the config comes from its handle, else from the last start in this session, else from `~/.notesage/mcp.json`. |
| `mcp_list_tools` | `(server_id, refresh?)` | Cache-first read-through: returns the handle's cached tools when non-empty; live `tools/list` (updating the cache) when empty or `refresh: true`. Rejects for a server that is not running. |
| `mcp_call_tool` | `(server_id, tool_name, arguments, timeout_ms?)` | Call a tool on a running server. |
| `mcp_get_server_status` | `() -> Vec<McpServerInfo>` | Snapshot of all registered servers, including ones in `error` (failed start, exited process). Wired to the Settings > MCP "Refresh status" button, which reconciles each card's running/stopped/tool-count state. |
| `mcp_catalog_list` | `() -> Vec<McpCatalogItem>` | Curated catalog manifest (embedded `mcp-catalog.json`). |
| `mcp_discover_configs` | `(base_dirs: Vec<String>) -> Vec<McpServerConfig>` | The servers in each project's `.notesage/mcp.json` and the global `~/.notesage/mcp.json`. Tolerant: an entry that cannot be read is left out, the rest of the file still loads. Always `enabled: false` (the frontend's enable override decides). |
| `mcp_config_problems` | `(project_paths: Vec<String>) -> Vec<McpConfigProblem>` | What discovery left out and why: `{ name, source, reason }` per bad entry (`name` = server key) or per unreadable file (`name` = file path); `source` ∈ `notesage_project \| notesage_global`. Empty when everything loaded. |
| `mcp_import_configs` / `mcp_check_import_sources` | `(source)` / `()` | Import sources: `claude-desktop` (`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS; `%APPDATA%`/`~/.config` elsewhere), `cursor` (`~/.cursor/mcp.json`), `vscode` (`User/mcp.json` key `servers`, plus the legacy `settings.json` key `mcp.servers`). JSONC (comments, trailing commas) is accepted; imported entries keep `transport`/`url`/`headers`. |
| `mcp_save_config` | `(path, configs: Map<String, JSON object>)` | Write `configs` as the file's `mcpServers`. Entries are written verbatim (unknown keys and entries the app cannot parse survive); other top-level keys of the file are kept. |
| `mcp_oauth_authorize` | `(server_id, server_url, scope?) -> OAuthStatus` | Full browser OAuth: discovery (RFC 9728→8414) → DCR (RFC 7591) → PKCE → loopback callback → token exchange → keychain store. |
| `mcp_oauth_status` | `(server_id) -> OAuthStatus` | `{ authorized, expires_at }` — never returns token material. |
| `mcp_oauth_logout` | `(server_id)` | Clear stored tokens. |

**`McpServerConfig` / `McpServerInfo`** (snake_case fields): `id, name, command, args, env, source, enabled, transport ("stdio" \| "http"), url, headers, cwd` (+ `status, error, tools` on the info). `headers` (remote only) has the same value shape as `env`; `cwd` (stdio only, `~` allowed) defaults to the user's home directory when absent.

**`McpEnvValue`** (a value in `env` or `headers`): a bare JSON string is inline plaintext; `{ "secret": true }` is a keychain reference (value at `notesage:mcp:<server_id>:<KEY or Header-Name>`, resolved only when the server is started). Values are never logged.

**`mcp.json` entry:** `{ command, args, env, disabled, transport, type, url, headers, cwd }`, all optional. `transport` (`stdio` \| `http`) is what the app writes; on read, `type` (`stdio` \| `http` \| `streamable-http` \| `sse`) is accepted when `transport` is absent (the last two mean `http`), and an entry with only a `url` is remote.

**Wire format:** stdio servers speak newline-delimited JSON (one JSON-RPC message per line), not LSP's `Content-Length` framing; non-JSON lines on stdout are skipped. Server-initiated requests are answered (`ping` → `{}`, anything else → JSON-RPC "method not found"). Remote servers: Streamable HTTP only, with the configured headers, the OAuth bearer (unless `headers` sets `Authorization`) and `MCP-Protocol-Version` after `initialize`; a legacy HTTP+SSE endpoint is reported as unsupported.

**Spawn environment (stdio):** `~` is expanded in `command`, `cwd` and any argument that is `~` or starts with `~/`, then the launch guard runs on the result; PATH is the login shell's (or the inherited one plus the usual tool directories when the shell did not answer).

**Event `mcp-server-status`:** `{ serverId, status: "starting" \| "running" \| "stopped" \| "error", error?, tools? }`. When a running server's process exits, the backend marks it `error` in `McpState` (no tools) and emits `error` with the exit code and the server's last output.

**Deep link:** `notesage://mcp/install?...` (scheme via `tauri-plugin-deep-link`) opens the validate-first Add dialog pre-filled — parsed by `src/lib/mcp/deeplink.ts`, surfaced by `McpDeepLinkInstaller`.

## Preview Operations

Located in `src-tauri/src/commands/preview.rs`

Backs the large-file instant-load pipeline (`docs/prds/2026-05-03-large-file-instant-load.md`). Renders a markdown file to an HTML body fragment so the frontend can show an instant preview inside a `.ProseMirror` wrapper before the Tiptap editor finishes hydrating.

### render_markdown_preview

Reads a markdown file, strips leading YAML frontmatter (mirroring `src/lib/frontmatter.ts:parseFrontmatter`), and runs the comrak pipeline (`crate::export::markdown_to_html`) to produce an HTML body fragment.

```rust
#[tauri::command]
pub async fn render_markdown_preview(
    path: String,
    project_root: Option<String>,
    theme: String,
) -> Result<String, String>
```

**Parameters:**

- `path`: Absolute path to the markdown file
- `project_root`: Optional project root path for resolving relative resources
- `theme`: `"light"` or `"dark"` — controls syntax-highlighting theme

**Returns:**

- `Ok(String)`: HTML body fragment
- `Err(String)`: Error message if the file cannot be read

**Notes:** Embedded SVGs (drawings/charts) are intentionally not resolved here — they render as syntax-highlighted code blocks during the brief preview window and are replaced by their real node-views once the editor hydrates, keeping first-paint within the latency budget.

**Frontend usage:**

```typescript
const bodyHtml = await invoke<string>('render_markdown_preview', {
  path: '/path/to/large-note.md',
  projectRoot: null,
  theme: 'light',
});
```

## iOS Library & Capture Operations

Located in `src-tauri/src/commands/ios_library.rs` (with the pure capture-note
formatter in the `notesage-capture` workspace crate). These back the iOS mobile app — a
reader and note editor over the iCloud-synced Notesage library plus
share-sheet link capture (PRD `docs/prds/2026-06-28-ios-mobile-app.md`;
create/edit is issue #586). They are registered on every
platform so the frontend surface is uniform, but the real work is **iOS-only**:
on non-iOS targets every command returns an error. The native bridge
(security-scoped bookmark + `NSFileCoordinator`) is wired during `tauri ios
init` on a Mac — see `src-tauri/ios/README.md`.

**Path contract:** every `relPath` is **relative to the granted library root**
(`""` = root). The Rust layer (`sanitize_rel_path`) rejects absolute paths and
`..` traversal before the native bridge runs.

| Command | Signature (abridged) | Purpose |
| --- | --- | --- |
| `ios_pick_library_folder` | `() -> LibraryGrant` | Present the folder picker (pre-pointed at `iCloud Drive/Notesage`) and persist a security-scoped bookmark. |
| `ios_get_library_grant` | `() -> LibraryGrant` | Resolve the persisted grant; `granted: false` when none / stale. |
| `ios_clear_library_grant` | `() -> ()` | Forget the persisted bookmark (re-grant / sign-out). |
| `ios_list_directory` | `(relPath) -> Vec<FileEntry>` | List a directory under the granted root. |
| `ios_read_file` | `(relPath) -> String` | Read a UTF-8 file under the granted root. |
| `ios_read_binary` | `(relPath) -> Vec<u8>` | Read a binary file (image/PDF/…) under the granted root. |
| `ios_ensure_downloaded` | `(relPath) -> DownloadState` | Trigger/await iCloud download; returns `ready` \| `downloading` \| `failed`. |
| `ios_share_file` | `(relPath) -> ()` | Present the native share sheet over a temp copy of the file (share targets can't read through the security-scoped grant; the copy's per-invocation temp dir is deleted when the share completes). |
| `ios_write_file` | `(relPath, content) -> ()` | Overwrite (or create) a UTF-8 file — the mobile editor's save path. Coordinated atomic `.forReplacing` write. |
| `ios_create_file` | `(relPath, content) -> String` | Create a new UTF-8 file; the name is deduped natively (`note.md` → `note-1.md`). Returns the rel path actually created. |
| `ios_create_directory` | `(relPath) -> String` | Create a new folder, name deduped. Returns the rel path actually created. |
| `ios_rename_file` | `(relPath, newName) -> String` | Rename WITHIN the directory (single validated name segment — the title-becomes-filename primitive, not a move). Deduped; returns the final rel path. |
| `ios_move_file` | `(relPath, destDir) -> String` | Move a FILE into another folder under the library root (#754). Files only; `destDir` must already exist (`""` = root); BOTH paths sanitized. Deduped; returns the final rel path. |
| `ios_stat_file` | `(relPath) -> FileStat { sizeBytes }` | On-disk file size without reading content. Called before `ios_read_file` for text/markdown/html so the reader can decline an oversized file instead of freezing the WebView on a giant JSON read (issue #616). |
| `ios_text_prompt` | `(title, placeholder, confirmLabel) -> Option<String>` | Native single-line `UIAlertController` text prompt (the create flow's name entry). `None` = cancelled. Pure UI, no filesystem. |
| `ios_recording_start` | `(language?) -> ()` | Record from the microphone into the app's container (AAC, mono, 48 kHz, 64 kbps); the bundle reaches the library on stop. Errors `microphone-denied`, `low-disk-space`, `recording-in-progress`. |
| `ios_recording_pause` / `ios_recording_resume` | `() -> ()` | Pause-aware; an interruption (a call) pauses natively. |
| `ios_recording_stop` | `(discard?) -> { relPath, manifest }` | Finalise into `Recordings/Recording <stamp>/` (`audio.m4a` + `recording.json`), or discard. |
| `ios_recording_state` | `() -> { status, elapsedSecs, level, interrupted, micPermission, orphan? }` | The recorder, and any staging folder a force-quit left behind. |
| `ios_recording_recover` | `(action: keep \| discard, dir) -> Option<relPath>` | Keep (finalise) or discard an orphan. |
| `ios_audio_play` | `(relPath, title?, subtitle?, startSecs?, rate?) -> ()` | Play an audio FILE from the library (a recording's `audio.m4a`/`audio.wav`, or any lone audio file) from `startSecs`. Resolves when the load is ACCEPTED, not when there is sound: a file still in iCloud is downloaded first, off the main thread. Everything after that arrives as `notesage:audio` window events (below). `relPath` is sanitized and may not be empty; `title`/`subtitle` are the lock screen's words. Error: `recording-in-progress`. |
| `ios_audio_pause` / `ios_audio_resume` | `() -> ()` | Pause / resume. Resume re-claims the audio session, so it is refused (an `error` event) while a recording runs. |
| `ios_audio_stop` | `() -> ()` | Stop and release the audio session. Also cancels a load or download in flight. |
| `ios_audio_seek` | `(position) -> ()` | Absolute position in seconds, clamped natively. |
| `ios_audio_skip` | `(delta) -> ()` | Relative move in seconds from where the player is NOW (the frontend's mirror is up to a second stale); negative goes back. |
| `ios_audio_set_rate` | `(rate) -> ()` | Playback speed as a plain multiplier, clamped to 0.5–2.0. |
| `ios_audio_state` | `() -> { status, relPath, positionSecs, durationSecs, rate, playing }` | The player now; `status` is `idle` \| `loading` \| `downloading` \| `ready`. Asked on every return to the foreground, since the web layer sleeps while the screen is locked. |
| `ios_notification_status` | `() -> NotificationStatus` | Authorization (`notDetermined` \| `denied` \| `authorized`), Background App Refresh (`available` \| `denied` \| `restricted`), and the badge / new-items preferences. |
| `ios_notification_request` | `() -> NotificationStatus` | The one system prompt (badge + alert, no sound). |
| `ios_notification_set_prefs` | `(badge?, newItems?, templates?) -> NotificationStatus` | Preferences plus the localised banner strings the native side posts with. `badge: false` clears the icon badge at once. |
| `ios_inbox_unread_count` | `(markSeen?) -> u32` | Recount the unread Inbox from disk (the shared `reading-progress.json` rule) and refresh the icon badge; with `markSeen` (the Inbox listing only) record the items as seen. No path argument. |
| `ios_consume_launch_route` | `() -> Option<String>` | `"inbox"` once after a notification tap, then `None`. |
| `ios_open_settings` | `() -> ()` | Open the Settings app at Notesage's page. |

```rust
#[serde(rename_all = "camelCase")]
pub struct LibraryGrant { pub display_name: String, pub granted: bool }

#[serde(rename_all = "lowercase")]
pub enum DownloadState { Ready, Downloading, Failed }
```

**`notesage:audio` events** (a `CustomEvent` on `window`, like `notesage:speech`
and `notesage:recording` — not a Tauri event). Every one carries the whole
picture, `{ event, relPath, positionSecs, durationSecs, rate, playing }`, so a
listener that missed one is correct again after the next:

| `event` | When |
| --- | --- |
| `loading` | The load was accepted and the file is being opened. |
| `downloading` | The file is an iCloud placeholder; the download has been started. |
| `playing` / `paused` | A transition — including ones made from the lock screen, Control Center, an interruption (a call, Siri) or headphones being unplugged, none of which touch the frontend. |
| `tick` | Once a second while playing, and after every seek. |
| `finished` | Playback is over; `reason` is `ended` (played to the end), `stopped` (the user), `yielded` (the app gave the audio session to read-aloud or to a recording) or `replaced` (another file was started). Only `ended` resets the remembered position. |
| `error` | `message` is `recording-in-progress`, `not-found`, `download-failed`, `unplayable`, or a library error in the native side's words. The player has already let go of everything. |

The capture note format (frontmatter `type: capture` / `source_url` / `title` /
`date_saved` / `tags`, body = the link plus any shared selection, filename
`Inbox/<Note Title>.md`, readable and undated — dedupe on collision) is
produced by the shared, unit-tested
`notesage-capture` crate, which the Share Extension calls over its C ABI —
capture happens only in the extension's process. In-app writes are the
three allowlisted note-editing commands above (#586) — library-root-confined
relative paths, no delete, no move. On iOS the invoke handler registers ONLY
this mobile surface (plus `render_markdown_fragment`, the `html_preview_*`
pair, `log_frontend` and `set_log_level`) — the desktop's broad
write/exec/credential commands are compiled out of the iOS binary.

**Frontend usage** (via `src/lib/ios-api.ts`):

```typescript
import { iosGetLibraryGrant, iosListDirectory, iosReadFile } from '@/lib/ios-api';

const grant = await iosGetLibraryGrant();
if (grant.granted) {
  const entries = await iosListDirectory('');      // library root
  const text = await iosReadFile('notes/today.md');
}
```

## Error Handling

All Tauri commands return `Result<T, String>`. The frontend should:

1. Wrap calls in try/catch
2. Display error messages to the user via toast notifications (use `sonner`)
3. Log errors to console for debugging

**Example:**

```typescript
try {
  await invoke('write_file', { path, content });
  toast.success('File saved');
} catch (error) {
  toast.error(`Failed to save file: ${error}`);
  console.error('Save error:', error);
}
```

## Security Considerations

- **All file paths are absolute**: Frontend must never construct paths from user input without validation
- **API keys in OS keychain**: Keys stored in macOS Keychain via `keyring` crate, never in localStorage. Backend resolves keys from keychain using `connection_id` — `resolve_api_key` consults the keychain FIRST (authoritative) and only falls back to an explicit `api_key` IPC parameter when no keychain entry exists, so a key passed over IPC can never shadow the keychain-resolved key
- **No direct filesystem access via plugins**: The renderer never imports `@tauri-apps/plugin-fs` (no `fs:allow-*` capability is granted) — all file I/O goes through the vetted Rust commands in `commands/file.rs`
- **Renderer is trusted; file commands do NOT self-validate paths**: `read_file`/`write_file`/`delete_path` operate in the main (unsandboxed) process on whatever absolute path the renderer passes — they do NOT restrict to a workspace root. The boundary against a *renderer compromise* is the live-window CSP + the XSS-hardening of every HTML sink, not per-command allow-listing. Per-scope path gating exists only at the AI/agent call sites (`tool-executor.ts`, Copilot LSP, Seatbelt writable paths). The one runtime FS-scope widener, `allow_asset_dir`, IS validated (`validate_asset_dir` rejects `/`, `$HOME` & ancestors, `..`, and sensitive subtrees)

## IPC Performance

- Commands are async and non-blocking
- Large file operations (&gt;1MB) may take time - show loading indicators in UI
- Consider debouncing rapid file operations (e.g., auto-save)
- Use batch operations where possible (e.g., read multiple files in one call)