import { invoke } from "@tauri-apps/api/core";
import type {
  CandidateOptions,
  CheckInput,
  ClaimHit,
  DigestInput,
  HealthReport,
  KnowledgeAudience,
  KnowledgeCandidate,
  KnowledgeOverview,
  MeaningStatus,
  SavedDigest,
  ScopeFolder,
  SourceBrief,
  SourceDigest,
  SourceText,
  TopicMap,
  TopicPage,
  TopicSummary,
} from "@/lib/knowledge/types";
import { assertLibraryUnlocked } from "@/lib/library-lock";
import type { AIProviderType } from './ai/types';
import type { BackendTypographyPresets } from './typography-presets';
import type { AcpListResult, AcpSessionResult } from './ai/acp-utils';
import type { AcpMcpServerInput } from './ai/acp-mcp';
import type { AutomationFile } from './automations/types';
import type { HfAccountStatus } from './huggingface';

/** What the Inbox row shows for a saved article — the capture's own header. */
export interface InboxCardMeta {
  title: string | null;
  excerpt: string | null;
  minutes: number | null;
  site: string | null;
  sourceUrl: string | null;
}

export interface FileEntry {
  name: string;
  path: string;
  is_directory: boolean;
  children?: FileEntry[];
  hidden: boolean;
  /** Last-modified (seconds since 1970). Only the iOS library listing
   *  populates it (#588); absent on desktop paths. */
  modified?: number;
  /** Visible children, DIRECTORIES only. Populated by the iOS library
   *  listing (#684); absent on every desktop path. */
  child_count?: number;
  /** A directory the recursive listing could not read. Its `children` are
   *  empty because they are unknown, not because the folder is empty. */
  unreadable?: boolean;
  /** A directory at the listing's depth limit: its `children` were not
   *  listed. */
  truncated?: boolean;
}

export type GitStatus = 'modified' | 'added' | 'untracked' | 'deleted' | 'renamed' | 'conflicted';

export interface GitFileStatus {
  path: string;
  status: GitStatus;
  staged: boolean;
}

export interface DiffHunk {
  old_start: number;
  old_lines: number;
  new_start: number;
  new_lines: number;
  delete_text: string;
  insert_text: string;
}

/**
 * The library's self-description, at `<root>/.notesage/library.json`.
 *
 * Written by whichever device creates the library. It is what lets a Mac
 * FOLLOW a migration it did not perform: a container carrying `migratedFrom`
 * is the live library and the CloudDocs folder beside it is a leftover,
 * which looking at the two directories could never establish on its own.
 */
export interface LibraryMarker {
  version: 1;
  kind: "container";
  createdBy: "ios" | "macos";
  createdAt: string;
  migratedFrom?: string;
  migratedAt?: string;
  /** Device name, informational only. */
  migratedBy?: string;
}

/** See `tauriApi.libraryContainerAccess`. */
export type ContainerAccess = "missing" | "denied" | "ready";

export interface PptxTemplateInfo {
  id: string;
  name: string;
  scope: string;  // "builtin" | "global" | "project"
  path: string;
  date_added: string;
}

/**
 * Result of `local_agent_write_config` — the Goose env pointing at the live
 * bundled llama-server (provider + host + model) plus the XDG isolation paths
 * and the respawn-trigger key (`<port>:<modelId>`). Goose is configured purely
 * via env vars — no config file is written. See `src-tauri/.../local_agent.rs`.
 */
export interface LocalAgentConfig {
  /** Which preset engine this config is for. */
  agent: 'goose' | 'pi';
  configPath: string;
  /** Env vars the spawn must inject (Goose: provider + XDG isolation; pi:
   *  PI_OFFLINE + PI_CODING_AGENT_DIR + NO_PROXY). The only key ever present
   *  is a dummy the local server ignores — never real secrets. */
  env: Record<string, string>;
  /** `<port>:<modelId>` — changes when the server port or active model changes. */
  configKey: string;
  /** The bundled server port the config points at (for the Seatbelt allow). */
  port: number;
  modelId: string;
  /** pi only: args for the bridge after `--` (provider/model/session-dir).
   *  Empty for Goose. */
  piArgs: string[];
}

/** Stage the smoke test reached. `done` = success; otherwise the failed stage. */
export type SmokeStage = 'health' | 'spawn' | 'session' | 'prompt' | 'permission' | 'resource_link' | 'done';

/** Result of `acp_agent_smoke_test` — see `src-tauri/.../acp.rs`. */
export interface SmokeTestReport {
  ok: boolean;
  stage: SmokeStage;
  error?: string;
  elapsedMs: number;
}

/** Params for `acpAgentSmokeTest` — mirrors the spawn surface plus the bundled
 *  server health gate (`requireLocalServer`). */
export interface SmokeTestParams {
  agentBinary: string;
  agentArgs?: string[] | null;
  workingDirectory: string;
  envVars?: Record<string, string> | null;
  connectionId?: string | null;
  envVarKeys?: string[] | null;
  sandboxEnabled?: boolean | null;
  sandboxPaths?: string[] | null;
  networkSandboxEnabled?: boolean | null;
  networkAllowedDomains?: string[] | null;
  kernelNetworkDeny?: boolean | null;
  extraLocalhostPorts?: number[] | null;
  requireLocalServer?: boolean | null;
  /** Run the permission-gate stage (pi preset only).
   *
   *  pi's gate is a TypeScript extension shipped into pi's config dir, loaded
   *  by whatever pi is installed and type-checked against nothing. If it stops
   *  registering, pi runs writes with NO prompt — silently, and looking
   *  healthier rather than broken. This stage provokes a write and checks the
   *  prompt appears. */
  verifyPermissionGate?: boolean | null;
  /** Run the resource-link stage (#815).
   *
   *  Attachments are sent as ACP resource links with no capability gate, on the
   *  strength of the spec's "All agents MUST support resource links in
   *  prompts". An agent that ignores the block returns a perfectly NORMAL
   *  response — no error, nothing wrong-looking in the transcript — and the
   *  user gets a confident answer that never saw the file.
   *
   *  Enabled for `custom_acp`, where that MUST is an unenforced promise from an
   *  arbitrary third-party binary. The built-ins all claim schema v2. */
  verifyResourceLinks?: boolean | null;
}

// ---------------------------------------------------------------------------
// Managed agent binary types (agent_manager.rs)
// ---------------------------------------------------------------------------

/** Where an agent binary was resolved from (mirrors Rust `BinaryResolution`). */
export interface AgentBinaryResolution {
  path: string;
  source: 'managed' | 'system';
  version: string | null;
}

// ---------------------------------------------------------------------------
// MCP IPC types (mcp.rs) — mirror the Rust structs returned over IPC.
// Structurally compatible with the frontend `McpToolInfo` in mcp-store.
// ---------------------------------------------------------------------------

export interface McpToolInfoIpc {
  name: string;
  description: string | null;
  input_schema: Record<string, unknown>;
  server_id: string;
}

/** Subset of Rust `McpServerInfo` the status-refresh flow consumes. */
export interface McpServerInfoIpc {
  id: string;
  name: string;
  status: 'stopped' | 'starting' | 'running' | 'error';
  error: string | null;
  tools: McpToolInfoIpc[];
}

/** One `mcp.json` entry the backend could not load (`mcp_config_problems`). */
export interface McpConfigProblemIpc {
  /** The entry's key in `mcpServers`; the file's full path when the whole
   *  file could not be read. */
  name: string;
  /** `notesage_global` or `notesage_project`. */
  source: string;
  reason: string;
}

// ---------------------------------------------------------------------------
// Skill & Agent types
// ---------------------------------------------------------------------------

export interface SkillEntry {
  name: string;
  description: string;
  path: string;
  source: string;
  license?: string;
  compatibility?: string;
  metadata?: Record<string, string>;
  allowed_tools?: string[];
  user_invocable?: boolean;
  disable_model_invocation?: boolean;
  has_scripts: boolean;
  has_references: boolean;
}

export interface SkillContent {
  name: string;
  body: string;
  scripts: string[];
  references: string[];
  assets: string[];
}

export interface ScriptResult {
  stdout: string;
  stderr: string;
  exit_code: number;
  timed_out: boolean;
}

export interface SkillToolEntry {
  tool_name: string;
  description: string;
  skill_name: string;
  script_path: string;
  parameters: Record<string, unknown>;
  arg_mapping: ArgMapping[];
  explicit_schema: boolean;
}

export interface ArgMapping {
  param_name: string;
  mapping_type: ArgMappingType;
  position?: number;
}

export type ArgMappingType =
  | { type: 'Positional' }
  | { type: 'Flag'; value: { flag: string } }
  | { type: 'BoolFlag'; value: { flag: string } }
  | { type: 'Spread' };

export interface AgentEntry {
  name: string;
  description: string;
  path: string;
  source: string;
  model?: string;
  icon?: string;
  allowed_tools?: string[];
  user_invocable?: boolean;
  disable_model_invocation?: boolean;
}

export interface AgentContent {
  name: string;
  body: string;
  path: string;
}

/**
 * What `extract_bundled_skills` did. `changed` and `removed` are both zero on
 * every launch that ships the same skills as the last one, which is the signal
 * the caller needs to skip re-scanning skill directories that cannot have moved.
 */
export interface BundledSkillsResult {
  dir: string;
  changed: number;
  removed: number;
}

export interface AgentInstruction {
  source: string;
  source_type: string;
  content: string;
  priority: number;
}

/** Mirrors the Rust `AgentAvailability` struct (`acp_binary.rs`) — result of `acp_agent_check_availability`. */
export interface AgentAvailability {
  installed: boolean;
  path: string | null;
  version: string | null;
}

/** Mirrors the Rust `BinaryResolution` struct (`agent_manager.rs`) — result of `agent_resolve_binary`. */
export interface BinaryResolution {
  path: string;
  /** Rust `BinarySource`, serialized snake_case. */
  source: 'managed' | 'system';
  version: string | null;
}

/** Mirrors the Rust `AgentUpdateInfo` struct (`agent_manager.rs`) — entries of `agent_check_updates`. */
export interface AgentUpdateInfo {
  agent_id: string;
  current_version: string;
  latest_version: string;
  repo: string;
  /** True when upstream is past the exact-tested version pin — NOT installable
   *  until a Notesage release moves the pin (UI shows "held back"). Always
   *  false for npm agents and unpinned GitHub-binary agents. */
  held_back?: boolean;
  /** Whether `latest_version` differs from what is installed.
   *
   *  The list used to contain ONLY agents with a pending update, so the UI had
   *  no installed version to show for an agent that was current — "check for
   *  updates" could report nothing and look broken. Every managed agent is now
   *  returned; this is what separates "up to date" from "update pending". */
  update_available?: boolean;
}

/** Mirrors the Rust `SearchResult` struct (`web_search.rs`) — entries of `web_search`. */
export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

/** Mirrors the Rust `MigrateFolderResult` struct (`export.rs`) — result of `migrate_user_content_paths`. */
export interface MigrateFolderResult {
  migrated: number;
  collisions: string[];
}

// ---------------------------------------------------------------------------
// ACP (Agent Client Protocol) types
// ---------------------------------------------------------------------------

// SQLite document index types
export interface IndexedTag {
  tag: string;
  file_count: number;
}

export interface CopilotContextPayload {
  uri: string;
  content: string;
  languageId: string;
}

export interface CopilotToolResultPayload {
  content: string | Array<{ value: string }>;
  is_error?: boolean;
  status?: string;
}

/** Mirrors the Rust `CopilotStatus` struct (`copilot_lsp.rs`) — result of `copilot_lsp_status`. */
export interface CopilotStatus {
  authenticated: boolean;
  message: string;
  /** Rust `CopilotStatusKind`, serialized PascalCase. */
  kind: 'Normal' | 'Error' | 'Warning' | 'Inactive';
}

/** Mirrors the Rust `SignInResponse` struct (`copilot_lsp.rs`) — result of `copilot_lsp_sign_in`. */
export interface CopilotSignInResponse {
  user_code: string;
  verification_uri: string;
}

/** Conversation handle returned by `copilot_lsp_conversation_create` / `_turn`. */
export interface CopilotConversationRef {
  conversationId: string;
  turnId: string;
}

/** Mirrors the Rust `CopilotModel` struct (`copilot_models.rs`) — entries of `copilot_lsp_conversation_models`. */
export interface CopilotModel {
  id: string;
  name: string;
  provider: string;
}

export interface IndexTagOccurrence {
  path: string;
  file_name: string;
  context_before: string;
  context_after: string;
}

export interface IndexedMention {
  mention: string;
  file_count: number;
}

export interface IndexedTask {
  path: string;
  file_name: string;
  text: string;
  done: boolean;
  position: number;
  context_before: string;
  context_after: string;
  project_name?: string;
}

export interface IndexedGoal {
  path: string;
  file_name: string;
  title: string;
  template: string;
  total_tasks: number;
  completed_tasks: number;
  project_name?: string;
}

export interface IndexResearchResult {
  file: string;
  title: string;
  tags: string[];
  source_url: string;
  snippet: string;
  date_saved: string;
  word_count: number;
  project_name?: string;
}

export interface IndexContentSearchResult {
  path: string;
  file_name: string;
  title?: string;
  snippet: string;
  rank: number;
}

/**
 * Result row from `index_search_filenames` — backs the FloatingCommandBar
 * `:file` verb mode (PRD `2026-04-28-cmd-bar-verb-prefixes`).
 *
 * `project_root` is `null` for files indexed under the global DB
 * (`~/Notesage` quick notes, etc.) so the picker can render a "library"
 * badge instead of a project badge. `parent_dir` is derived from `path`
 * server-side so renames stay consistent.
 */
export interface IndexFilenameSearchResult {
  path: string;
  file_name: string;
  parent_dir: string;
  project_root: string | null;
}

export interface IndexStats {
  file_count: number;
  tag_count: number;
  mention_count: number;
  task_count: number;
  goal_count: number;
  indexed_at: number;
}

// ---------------------------------------------------------------------------
// Link graph (OKF wiki-navigation) — `links.db` query results.
//
// IMPORTANT: every field below is SNAKE_CASE on purpose — the Rust IPC structs
// in `src-tauri/src/index/links.rs` (`BacklinkGroup`, `LinkRow`, `WikiTarget`)
// serialize snake_case to match the rest of the `index::*` command surface.
// Do NOT camelCase these — the wire shape must match the backend exactly.
// ---------------------------------------------------------------------------

/** One occurrence of a backlink: a single edge from a source document. */
export interface BacklinkOccurrence {
  link_text: string;
  context: string;
}

/** Backlinks ("Linked from") grouped by their source document (ADR 0006). */
export interface BacklinkGroup {
  source_path: string;
  source_title: string | null;
  source_type: string | null;
  source_description: string | null;
  occurrences: BacklinkOccurrence[];
}

/** One outgoing ("Links to") link row, enriched with the target's frontmatter. */
export interface LinkRow {
  source_path: string;
  target_path: string;
  link_text: string;
  context: string;
  is_internal: boolean;
  /** `true` when the target resolves to a known in-scope file. */
  resolved: boolean;
  target_title: string | null;
  target_type: string | null;
  target_description: string | null;
}

/** A wikilink resolution candidate (filename + title match, ADR 0002). */
export interface WikiTarget {
  path: string;
  title: string | null;
  doc_type: string | null;
  description: string | null;
}

export type ActionSourceType = 'task' | 'comment' | 'agent' | 'goal';
export type ActionStatus = 'open' | 'done' | 'delegated' | 'pending' | 'running' | 'completed' | 'error';

export interface ActionItem {
  id: string;
  source_type: ActionSourceType;
  status: ActionStatus;
  text: string;
  file_path: string;
  line_number?: number;
  project_name?: string;
  project_root?: string;
  created_at?: string;
  updated_at?: string;
  metadata?: Record<string, unknown>;
}

export type DomainDecision = 'allow_once' | 'allow_session' | 'allow_always' | 'deny';

/**
 * Per-agent network-proxy status. Matches the Rust `ProxyStatus` struct in
 * `network_proxy.rs` (`#[serde(rename_all = "camelCase")]`).
 */
export interface NetworkProxyStatus {
  /** ACP spawn instance id (`acp-<ts>-<hash>`) — maps to a live agent in the frontend registry. */
  instanceId: string;
  /** Agent binary name the proxy was started for (e.g. `claude-agent-acp`). */
  agentId: string;
  /** Proxy listen address, e.g. `127.0.0.1:52301`. */
  proxyAddr: string;
  /** Size of the effective allowlist the proxy was started with (built-in + user domains). */
  allowedDomainCount: number;
  /** Domains approved via "allow for session" while this proxy has been running. */
  sessionDomainCount: number;
}

/**
 * Auth method descriptor from ACP `initialize`. Matches the Rust
 * `AuthMethodInfo` enum shape (externally-tagged union via `type`).
 * See `src/lib/ai/acp-utils.ts` for the canonical definition.
 */
export type AcpAuthMethodInfo =
  | {
      type: 'agent';
      id: string;
      name: string;
      description?: string | null;
    }
  | {
      type: 'env_var';
      id: string;
      name: string;
      description?: string | null;
      vars: { name: string; label?: string; secret: boolean; optional: boolean }[];
      link?: string | null;
    };

export interface AcpSpawnResult {
  instance_id: string;
  agent_name: string | null;
  agent_version: string | null;
  auth_methods: AcpAuthMethodInfo[];
  network_sandbox_enabled: boolean;
  /** Agent-advertised capabilities from the `initialize` response. */
  capabilities?: unknown;
}

// ---------------------------------------------------------------------------
// Transcription types
// ---------------------------------------------------------------------------

/**
 * A timestamped transcript segment from the whole-file transcription command
 * (`transcribe_file`). Mirrors the Rust `TranscriptSegment` struct in
 * `src-tauri/src/commands/transcription.rs`. That struct has no
 * `#[serde(rename_all)]` attribute, so the JSON keys are the verbatim
 * snake_case Rust field names. `speaker_id` / `speaker_name` are reserved for a
 * future diarization + naming pass and are always `null` in v1.
 */
export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
  /**
   * Who spoke, as a label: `"me"` (microphone track) / `"others"` (system
   * audio track) from a job run with `tracks`. Absent or `null` otherwise.
   */
  speaker?: string | null;
  /** Legacy spelling of `speaker`; read as a fallback, never written. */
  speaker_id?: string | null;
  speaker_name?: string | null;
}

/** One separately recorded track handed to `transcribe_file`. */
export interface TranscriptionTrack {
  role: "mic" | "system";
  /** Absolute path of the track's audio file. */
  path: string;
}

/** Payload of the `transcription-progress` event (snake_case keys). `percent` is an integer; an event is emitted when the percent or the stage changes. A job waiting its turn emits nothing. */
export interface TranscriptionProgressEvent {
  job_id?: string | null;
  audio_path?: string;
  stage?: "loading" | "decoding" | "transcribing" | "finishing";
  percent: number;
}

/** Result of `import_media`: the new bundle holding the extracted audio. */
export interface ImportMediaResult {
  bundle_dir: string;
  audio_path: string;
  duration_secs: number;
  original_name: string;
}

/** Payload of the `import-progress` event. */
export interface ImportProgressEvent {
  source_path: string;
  percent: number;
}

/**
 * Whether an audio file is really on this disk. An iCloud "dataless" file
 * exists and reports its full size while holding no data: `local` is `false`
 * for it, and reading it would block on the download.
 */
export interface AudioFileStatus {
  exists: boolean;
  size: number;
  local: boolean;
}

// ---------------------------------------------------------------------------
// Speaker identification (voice analysis). Shapes follow the backend's
// contract note: structs crossing IPC are snake_case, command ARGUMENTS are
// camelCase, fields inside an argument object are as written here.
// ---------------------------------------------------------------------------

export interface SpeakerModelInfo {
  id: string;
  name: string;
  size_bytes: number;
  installed: boolean;
  /** Licence and attribution line, shown as the backend gives it. */
  licence: string;
  source: string;
  download_url: string;
}

export interface SpeakerModelsStatus {
  /** `true` when every voice model is installed. */
  installed: boolean;
  models: SpeakerModelInfo[];
}

/** Payload of `speaker-model-download-progress`. `total` may be 0. */
export interface SpeakerModelDownloadProgressEvent {
  model: string;
  downloaded: number;
  total: number;
}

/** One stretch of speech by one speaker. `speaker` is a LABEL (`me`, `speaker-1`). */
export interface SpeakerTurn {
  start: number;
  end: number;
  speaker: string;
}

/** A named stretch handed to `embed_speaker_turns`: `speaker` is the person's real name. */
export type NamedSpeakerTurn = SpeakerTurn;

export interface SpeakerSample {
  /** The audio file the sample is in: play it with `extractAudioClip`. */
  track_path: string;
  start: number;
  end: number;
}

/**
 * One voice found by `analyze_speakers`.
 *
 * `embedding` is a VOICEPRINT: biometric data. It is kept in memory only and
 * handed back to `voiceProfileSave` / `voiceProfilesMatch`. It is never
 * written to a bundle, a persisted store, a log or the DOM.
 */
export interface AnalyzedSpeaker {
  label: string;
  total_secs: number;
  sample: SpeakerSample;
  embedding: number[];
}

/** A transcript segment as `analyze_speakers` takes and returns it. */
export interface SpeakerSegment {
  start: number;
  end: number;
  text: string;
  speaker?: string | null;
}

export interface SpeakerAnalysisResult {
  turns: SpeakerTurn[];
  /** `me` first (if present), then `speaker-1`, `speaker-2`, … */
  speakers: AnalyzedSpeaker[];
  /** Absent when no segments were passed. May be LONGER than what went in. */
  segments?: SpeakerSegment[];
  duration_secs: number;
  /** Pass back as `model` to `voiceProfileSave` / `voiceProfilesMatch`. */
  model: string;
}

export interface AnalyzeSpeakersArgs {
  /** Pass one: a path-only cancel would also cancel a transcription of the same file. */
  jobId?: string | null;
  audioPath: string;
  tracks?: TranscriptionTrack[] | null;
  /** 1..30, not counting `me`. `null` = find out. */
  expectedSpeakers?: number | null;
  segments?: SpeakerSegment[] | null;
  /** Diarise the microphone track too (no `me`). */
  sharedMicrophone?: boolean | null;
}

/** Payload of `speaker-analysis-progress`. A queued job emits nothing. */
export interface SpeakerAnalysisProgressEvent {
  job_id: string | null;
  audio_path: string;
  stage: "loading" | "analyzing" | "finishing";
  percent: number;
}

export interface EmbeddedSpeaker {
  speaker: string;
  embedding: number[];
  total_secs: number;
}

export interface SkippedSpeaker {
  speaker: string;
  reason: string;
  total_secs: number;
}

export interface EmbedSpeakerTurnsResult {
  speakers: EmbeddedSpeaker[];
  skipped: SkippedSpeaker[];
  model: string;
}

export type VoiceProfileSourceKind = "manual" | "teams" | "enrolment";

export interface VoiceProfileSource {
  kind: VoiceProfileSourceKind;
  recording: string | null;
  at: string;
}

/** A stored voice, WITHOUT its voiceprint: embeddings never leave the profile store. */
export interface VoiceProfileSummary {
  id: string;
  name: string;
  is_me: boolean;
  created_at: string;
  updated_at: string;
  sources: VoiceProfileSource[];
  model: string;
  exemplar_count: number;
  /** `false` = made with another voice model: listed, never matched. */
  usable: boolean;
}

export interface VoiceProfilesList {
  profiles: VoiceProfileSummary[];
  /** Unreadable profile files that were moved aside. */
  quarantined: number;
  directory: string;
}

export interface VoiceProfileSaveArgs {
  /** The user's opt-in setting. Never a literal `true`. */
  consent: boolean;
  name: string;
  embedding: number[];
  source: { kind: VoiceProfileSourceKind; recording?: string | null };
  profileId?: string | null;
  isMe?: boolean | null;
  model?: string | null;
}

export interface VoiceProfileSaved {
  profile: VoiceProfileSummary;
  created: boolean;
}

export interface VoiceMatchCandidate {
  profile_id: string;
  name: string;
  is_me: boolean;
  /** Cosine similarity, -1..1. */
  score: number;
  confidence: "likely" | "possible";
  participant: boolean;
}

/** SUGGESTIONS ONLY: a candidate is never applied without the user confirming it. */
export interface VoiceMatch {
  label: string;
  candidates: VoiceMatchCandidate[];
}

export interface VoiceProfilesMatchArgs {
  /** The user's opt-in setting. Never a literal `true`. */
  consent: boolean;
  speakers: Array<{ label: string; embedding: number[] }>;
  participants?: string[] | null;
  model?: string | null;
}

export const SPEAKER_ANALYSIS_PROGRESS_EVENT = "speaker-analysis-progress";
export const SPEAKER_MODEL_DOWNLOAD_PROGRESS_EVENT = "speaker-model-download-progress";
/** What the consent-gated commands reject with when `consent` is not `true`. */
export const VOICE_RECOGNITION_DISABLED = "Voice recognition is not enabled";
/** What `analyze_speakers` / `embed_speaker_turns` reject with after a cancel. */
export const SPEAKER_ANALYSIS_CANCELLED = "Speaker analysis cancelled";

/**
 * Result of `transcribe_file` — ordered timestamped segments for a whole audio
 * file. Mirrors the Rust `TranscriptionResult` struct (no serde rename, so the
 * `duration_secs` key is snake_case).
 */
export interface TranscriptionResult {
  segments: TranscriptSegment[];
  duration_secs: number;
  language: string;
  /**
   * Which decoder read the audio — `"symphonia"` or `"coreaudio"` (#803).
   *
   * Not shown anywhere, and nothing reads it: the backend logs the decoder
   * itself. The field predates the removal of telemetry, which was its only
   * consumer, and is kept for now because the answer it carries is the one
   * #803 exists to settle.
   */
  decoder: string;
}

/**
 * Result of `stop_recording` — the finalized WAV path plus signal metadata for
 * the frontend's silence-detection warning. Mirrors the Rust `RecordingResult`
 * struct (no serde rename, so `duration_secs` / `sample_rate` are snake_case).
 */
export interface RecordingResult {
  path: string;
  duration_secs: number;
  sample_rate: number;
  source: string;
  rms: number;
  peak: number;
}

/** One audio file of a recording: the mix, or a separate track for source "both". */
export interface RecordingTrack {
  role: "mic" | "system" | "mix";
  path: string;
}

/**
 * Result of `stop_recording` (recording contract, 2026-11). The bundle is
 * still in LOCAL staging; `finalizeRecordingBundle` moves it into the library.
 * snake_case like every other struct of the recording commands.
 */
export interface StoppedRecording {
  bundle_dir: string;
  audio_path: string;
  tracks: RecordingTrack[];
  /** Derived from samples actually WRITTEN. */
  duration_secs: number;
  peak: number;
  sample_rate: number;
  dropped_frames: number;
  warnings: string[];
}

export type RecordingPermission = "granted" | "denied" | "undetermined" | "unknown";
export type SystemAudioAvailability = "available" | "unsupported" | "denied" | "unknown";

/** Result of `recording_preflight`. Never prompts for permission by itself. */
export interface RecordingPreflight {
  microphone: RecordingPermission;
  system_audio: SystemAudioAvailability;
  input_device: string | null;
  output_device: string | null;
  free_bytes: number;
}

/** Result of `finalize_recording_bundle`: the bundle's home in the library. */
export interface FinalizedRecording {
  bundle_dir: string;
  audio_path: string;
  tracks: RecordingTrack[];
}

/** One staging bundle left behind by a crash or quit (`recover_orphan_recordings`). */
export interface OrphanRecording {
  bundle_dir: string;
  audio_path: string;
  tracks: RecordingTrack[];
  duration_secs: number;
  started_at: string | null;
  /** The recorded source, when the backend still knows it. */
  source?: string | null;
  /** `recording.json` is already in the bundle: the stop succeeded, the move did not. */
  has_manifest?: boolean;
}

/** Result of `get_recording_state`. `elapsed_recorded_ms` counts samples written, not wall-clock. */
export interface RecordingStateSnapshot {
  recording: boolean;
  paused: boolean;
  source: string | null;
  started_at_ms: number | null;
  elapsed_recorded_ms: number;
  /** The backend stopped capturing by itself; `stop_recording` collects what it saved. */
  fatal?: boolean;
}

/** `recording-level` event: peak 0..1 per captured source since the last event (at most 10/s). */
export interface RecordingLevelEvent {
  mic: number | null;
  system: number | null;
}

export type RecordingWarningKind =
  | "silence"
  | "device-lost"
  | "device-changed"
  | "write-error"
  | "low-disk"
  | "dropped-frames";

/** `recording-warning` event. `fatal` = the backend already stopped and finalised the capture. */
export interface RecordingWarningEvent {
  kind: RecordingWarningKind;
  message: string;
  fatal: boolean;
  /** Optional: which source a `silence` warning is about. */
  source?: "microphone" | "system";
}

export const RECORDING_LEVEL_EVENT = "recording-level";
export const RECORDING_WARNING_EVENT = "recording-warning";

/** Mirrors the Rust `DownloadState` (`rename_all = "lowercase"`). */
export type ICloudDownloadState = "ready" | "downloading" | "failed";

// ---------------------------------------------------------------------------
// Local AI types
// ---------------------------------------------------------------------------

export interface ThinkingTags {
  open: string;
  close: string;
}

export interface LocalModelInfo {
  id: string;
  name: string;
  filename: string;
  size_bytes: number;
  ram_required_bytes: number;
  downloaded: boolean;
  description: string;
  huggingface_url: string;
  is_custom: boolean;
  source: string;
  supports_fim: boolean;
  author?: string;
  organization?: string;
  license?: string;
  parameters?: string;
  architecture?: string;
  context_length?: number;
  quantization?: string;
  hf_repo_id?: string;
  category?: string;
  supports_tool_calling: boolean;
  supports_thinking: boolean;
  thinking_tags?: ThinkingTags;
  supports_vision: boolean;
  mmproj_filename?: string;
  mmproj_url?: string;
  mmproj_size_bytes?: number;
  multilingual: boolean;
  recommended_for: string[];
}

// ---------------------------------------------------------------------------
// Hugging Face search types
// ---------------------------------------------------------------------------

export interface HfModelSearchResult {
  repo_id: string;
  model_name: string;
  author: string;
  base_model: string | null;
  license: string | null;
  architecture: string | null;
  context_length: number | null;
  total_size: number | null;
  downloads: number;
  likes: number;
  tags: string[];
  supports_tool_calling: boolean;
  supports_thinking: boolean;
  supports_vision: boolean;
  files: HfModelFile[];
}

export interface HfModelFile {
  filename: string;
  size_bytes: number;
  download_url: string;
  quantization: string;
}

export interface HfModelDetails {
  repo_id: string;
  model_name: string;
  author: string;
  base_model: string | null;
  license: string | null;
  architecture: string | null;
  context_length: number | null;
  pipeline_tag: string | null;
  downloads: number;
  likes: number;
  supports_tool_calling: boolean;
  supports_thinking: boolean;
  supports_vision: boolean;
  supports_fim: boolean;
  multilingual: boolean;
  files: HfModelFile[];
}

// ---------------------------------------------------------------------------
// Model Metadata types
// ---------------------------------------------------------------------------

export interface ModelMetadata {
  author?: string;
  organization?: string;
  license?: string;
  base_model?: string;
  quantized_by?: string;
  parameters?: string;
  parameters_raw?: number;
  architecture?: string;
  context_length?: number;
  quantization?: string;
  embedding_length?: number;
  vocab_size?: number;
  block_count?: number;
  languages?: string[];
  hf_repo_id?: string;
  hf_repo_url?: string;
  last_modified?: string;
  downloads?: number;
  _sources?: string[];
}

export interface SystemMemoryInfo {
  total_bytes: number;
  available_bytes: number;
}

// ---------------------------------------------------------------------------
// Hardware-aware model recommendation types
// (mirror src-tauri/src/commands/model_fit/types.rs)
// ---------------------------------------------------------------------------

export interface HardwareProfile {
  total_ram_bytes: number;
  available_ram_bytes: number;
  chip_name: string;
  bandwidth_gbs: number;
  is_unified: boolean;
  backend: string; // "metal" | "cpu"
}

export interface GgufCapabilities {
  architecture: string | null;
  context_length: number | null;
  has_fim_tokens: boolean;
  has_tool_template: boolean;
  has_thinking: boolean;
  gguf_version: number;
  truncated: boolean;
}

export interface ModelFitInput {
  id: string;
  file_size_bytes: number;
  params_b: number;
  active_params_b?: number | null;
  quant: string;
}

export type Fit = 'fits' | 'tight' | 'wont-fit';
export type Speed = 'fast' | 'ok' | 'sluggish' | 'unusable';

export interface ModelFitResult {
  id: string;
  est_ram_bytes: number;
  fit: Fit;
  est_tok_per_sec: number;
  speed: Speed;
  runnable: boolean;
  reasons: string[];
}

export interface LocalServerStatus {
  running: boolean;
  port: number | null;
  model: string | null;
}

export interface BinaryStatus {
  available: boolean;
  location: string; // "bundled" | "managed" | "system" | "not_found"
  path: string | null;
}

export interface LinkMetadata {
  url: string;
  title: string | null;
  description: string | null;
  site_name: string | null;
  image_url: string | null;
  favicon_url: string | null;
}

export const tauriApi = {
  async readFile(path: string): Promise<string> {
    return await invoke<string>("read_file", { path });
  },

  async readBinaryFile(path: string): Promise<number[]> {
    return await invoke<number[]>("read_binary_file", { path });
  },

  // Every mutating file operation checks the library lock first. While a
  // migration is moving the library, a write into it lands in a tree the app
  // is halfway through relocating — and `write_file` CREATES a missing file
  // rather than failing, so an autosave arriving after its note has moved
  // silently recreates that note at the abandoned root with the newest edit
  // in it. See `library-lock.ts`. The migration's own writes use the
  // `migration*` entry points below, which deliberately do not check.
  async writeFile(path: string, content: string): Promise<void> {
    assertLibraryUnlocked(path);
    await invoke("write_file", { path, content });
  },

  /**
   * Hand the backend the open document's unsaved text (the whole file as a
   * save would write it), so it can be written when the app exits. `seq` must
   * grow with every call to this or `clearUnsavedDocument`. See
   * `lib/unsaved-stash.ts`.
   */
  async stashUnsavedDocument(path: string, content: string, seq: number): Promise<void> {
    await invoke("stash_unsaved_document", { path, content, seq });
  },

  /** The open document has no unsaved text any more (saved, closed, deleted). */
  async clearUnsavedDocument(seq: number): Promise<void> {
    await invoke("clear_unsaved_document", { seq });
  },

  /**
   * Have the backend write whatever a previous WebView of this process left
   * held, before this one reads any document. Resolves to the path written,
   * or `null` when nothing was held. See `recoverUnsavedFromBeforeReload`.
   */
  async recoverUnsavedDocument(): Promise<string | null> {
    return (await invoke<string | null>("recover_unsaved_document")) ?? null;
  },

  /**
   * `maxDepth: 0` lists only the directory itself: subfolders come back
   * `truncated` with empty `children`, without being walked.
   */
  async listDirectory(path: string, showHidden?: boolean, maxDepth?: number): Promise<FileEntry[]> {
    return await invoke<FileEntry[]>("list_directory", { path, showHidden, maxDepth });
  },

  async listFilesShallow(path: string, showHidden?: boolean): Promise<FileEntry[]> {
    return await invoke<FileEntry[]>("list_files_shallow", { path, showHidden });
  },

  async createFile(path: string): Promise<void> {
    assertLibraryUnlocked(path);
    await invoke("create_file", { path });
  },

  async createDirectory(path: string): Promise<void> {
    assertLibraryUnlocked(path);
    await invoke("create_directory", { path });
  },

  async renamePath(oldPath: string, newPath: string): Promise<void> {
    assertLibraryUnlocked(oldPath);
    assertLibraryUnlocked(newPath);
    await invoke("rename_path", { oldPath, newPath });
  },

  async copyDirectory(source: string, destination: string): Promise<void> {
    await invoke("copy_directory", { source, destination });
  },

  async deletePath(path: string): Promise<void> {
    assertLibraryUnlocked(path);
    await invoke("delete_path", { path });
  },

  /**
   * The migration's own writes, which must work while the lock is held.
   *
   * Separate entry points rather than an exemption flag: a flag would have to
   * be set around each awaited call, and anything else that ran during that
   * await would be exempt too — the exact race the lock exists to close.
   * Nothing but `library-migration-run.ts` should call these.
   */
  async migrationWriteFile(path: string, content: string): Promise<void> {
    await invoke("write_file", { path, content });
  },

  async migrationDeletePath(path: string): Promise<void> {
    await invoke("delete_path", { path });
  },

  async migrationCreateDirectory(path: string): Promise<void> {
    await invoke("create_directory", { path });
  },

  /** Move to the Trash — recoverable, where `deletePath` is not. */
  async trashPath(path: string): Promise<void> {
    assertLibraryUnlocked(path);
    await invoke("trash_path", { path });
  },

  /**
   * Move several paths to the Trash in one call. Resolves with the paths
   * that could NOT be moved (empty when all of them went).
   */
  async trashPaths(paths: string[]): Promise<string[]> {
    for (const path of paths) assertLibraryUnlocked(path);
    return invoke<string[]>("trash_paths", { paths });
  },

  /**
   * A saved article's list-row header (title, excerpt, minutes, site, source
   * URL), read natively so the multi-megabyte capture never crosses IPC.
   * `null` for a file that is not a capture.
   */
  async inboxCardMeta(path: string): Promise<InboxCardMeta | null> {
    return await invoke<InboxCardMeta | null>("inbox_card_meta", { path });
  },

  /** The capture's lead image as raw bytes; rejects when it has none. */
  async articleLeadImage(path: string): Promise<Uint8Array> {
    const buf = await invoke<ArrayBuffer>("article_lead_image", { path });
    return new Uint8Array(buf);
  },

  async pathExists(path: string): Promise<boolean> {
    return await invoke<boolean>("path_exists", { path });
  },

  /**
   * On-disk size of a file in bytes without reading it. Rejects for a
   * missing file — including an evicted iCloud placeholder, which is the cue
   * to call `icloudEnsureDownloaded`.
   */
  async fileSize(path: string): Promise<number> {
    return await invoke<number>("file_size", { path });
  },

  async openFolderDialog(): Promise<string | null> {
    return await invoke<string | null>("open_folder_dialog");
  },

  async openFileDialog(
    filterName?: string,
    filterExtensions?: string[],
  ): Promise<string | null> {
    return await invoke<string | null>("open_file_dialog", {
      filterName,
      filterExtensions,
    });
  },

  async getHomeDir(): Promise<string> {
    return await invoke<string>("get_home_dir");
  },

  /**
   * This machine's user-facing name ("Peter's MacBook Pro") — the device
   * label written into a recording manifest's `transcription` block.
   */
  async getDeviceName(): Promise<string> {
    return await invoke<string>("get_device_name");
  },

  async revealInFinder(path: string): Promise<void> {
    await invoke("reveal_in_finder", { path });
  },

  // Git operations
  async gitCheckAvailable(): Promise<boolean> {
    return await invoke<boolean>("git_check_available");
  },

  async gitIsRepo(path: string): Promise<boolean> {
    return await invoke<boolean>("git_is_repo", { path });
  },

  async gitInit(path: string): Promise<void> {
    await invoke("git_init", { path });
  },

  async gitGetConfig(key: string): Promise<string | null> {
    return await invoke<string | null>("git_get_config", { key });
  },

  async gitSetConfig(key: string, value: string): Promise<void> {
    await invoke("git_set_config", { key, value });
  },

  async gitStatus(path: string): Promise<GitFileStatus[]> {
    return await invoke<GitFileStatus[]>("git_status", { path });
  },

  async gitBranchCurrent(path: string): Promise<string> {
    return await invoke<string>("git_branch_current", { path });
  },

  async gitBranchList(path: string): Promise<string[]> {
    return await invoke<string[]>("git_branch_list", { path });
  },

  async gitBranchSwitch(path: string, branch: string): Promise<void> {
    await invoke("git_branch_switch", { path, branch });
  },

  async gitStage(path: string, files: string[]): Promise<void> {
    await invoke("git_stage", { path, files });
  },

  async gitUnstage(path: string, files: string[]): Promise<void> {
    await invoke("git_unstage", { path, files });
  },

  async gitCommit(path: string, message: string): Promise<string> {
    return await invoke<string>("git_commit", { path, message });
  },

  // Git diff operations
  async gitDiffFiles(repoPath: string, baseBranch: string, compareBranch: string): Promise<string[]> {
    return await invoke<string[]>("git_diff_files", { repoPath, baseBranch, compareBranch });
  },

  async gitDiffFile(repoPath: string, baseBranch: string, compareBranch: string, filePath: string): Promise<DiffHunk[]> {
    return await invoke<DiffHunk[]>("git_diff_file", { repoPath, baseBranch, compareBranch, filePath });
  },

  // Grant the WebView asset-protocol read access to a user-opened workspace
  // root (replaces the removed blanket `$HOME/**` static asset scope — security
  // H1). Called for every root in `useStartWatchers`.
  async allowAssetDir(path: string): Promise<void> {
    await invoke("allow_asset_dir", { path });
  },

  // Filesystem watcher operations
  async watchDirectory(path: string): Promise<void> {
    await invoke("watch_directory", { path });
  },

  async markSelfWrite(path: string): Promise<void> {
    await invoke("mark_self_write", { path });
  },

  async clearSelfWrite(path: string): Promise<void> {
    await invoke("clear_self_write", { path });
  },

  // Export operations
  async exportPdf(options: {
    markdown: string;
    title: string;
    template: string;
    includeToc: boolean;
    includePageNumbers: boolean;
    pageSize: string;
    projectRoot?: string;
    /** The Markdown file being exported: its images are looked up relative to its folder. */
    documentPath?: string;
    typography?: BackendTypographyPresets;
    embeddedSvgs?: string[];
  }): Promise<number[]> {
    return await invoke<number[]>("export_pdf", options);
  },

  async saveBinaryFile(path: string, data: number[]): Promise<void> {
    await invoke("save_binary_file", { path, data });
  },

  async exportPptx(options: {
    markdown: string;
    title: string;
    template: string;
    embeddedSvgs?: string[];
  }): Promise<number[]> {
    return await invoke<number[]>("export_pptx", options);
  },

  async exportDocx(options: {
    markdown: string;
    title: string;
    template: string;
    includeToc: boolean;
    includePageNumbers: boolean;
    pageSize: string;
    projectRoot?: string;
    typography?: BackendTypographyPresets;
    embeddedSvgs?: string[];
  }): Promise<number[]> {
    return await invoke<number[]>("export_docx", options);
  },

  /**
   * Render a markdown file to an HTML body fragment for the instant-load
   * preview surface. Reads the file, strips YAML frontmatter, runs comrak
   * via the existing render_html infrastructure. See
   * docs/prds/2026-05-03-large-file-instant-load.md (Phase 1, Layer 1).
   */
  async renderMarkdownPreview(options: {
    path: string;
    projectRoot?: string;
    theme: "light" | "dark";
  }): Promise<string> {
    return await invoke<string>("render_markdown_preview", options);
  },

  async importPptxTemplate(options: {
    sourcePath: string;
    scope: string;
    projectRoot?: string;
  }): Promise<PptxTemplateInfo> {
    return await invoke<PptxTemplateInfo>("import_pptx_template", options);
  },

  async listPptxTemplates(projectRoot?: string): Promise<PptxTemplateInfo[]> {
    return await invoke<PptxTemplateInfo[]>("list_pptx_templates", { projectRoot });
  },

  async deletePptxTemplate(options: {
    templateId: string;
    scope: string;
    projectRoot?: string;
  }): Promise<void> {
    await invoke("delete_pptx_template", options);
  },

  // iCloud sync operations
  async getICloudPath(): Promise<string | null> {
    return await invoke<string | null>("get_icloud_path");
  },

  /**
   * Ask iCloud Drive to materialize an evicted file (`.<name>.icloud` beside
   * a missing `<name>`). `ready` when it is already on disk, `downloading`
   * once the request is accepted (wait for the watcher's create event, do
   * not poll), `failed` when there is nothing to download from.
   */
  async icloudEnsureDownloaded(path: string): Promise<ICloudDownloadState> {
    return await invoke<ICloudDownloadState>("icloud_ensure_downloaded", { path });
  },

  /**
   * Notesage's OWN iCloud container, if it exists — not Apple's generic
   * `com~apple~CloudDocs`. `null` when the phone has not created it (or on a
   * platform that has no such thing). Phase 2 never creates it: an unentitled
   * Mac that made the directory anyway would get a folder that never syncs.
   */
  async getLibraryContainerPath(): Promise<string | null> {
    return await invoke<string | null>("get_library_container_path");
  },

  /**
   * A library's `.notesage/library.json`. `null` for a library that has none
   * — which is the ordinary state of today's CloudDocs folder, not an error.
   * A malformed marker also reads as `null`: "no marker" means "not
   * migrated", and refusing to start over a hand-edited file would be worse.
   */
  async readLibraryMarker(root: string): Promise<LibraryMarker | null> {
    return await invoke<LibraryMarker | null>("read_library_marker", { root });
  },

  /**
   * Move ONE entry into the new library, returning where it landed. Never
   * overwrites: a destination that exists is an error, so every collision is
   * settled by the plan rather than by the order steps happened to run in.
   */
  async migrateLibraryEntry(src: string, dst: string): Promise<string> {
    return await invoke<string>("migrate_library_entry", { src, dst });
  },

  /**
   * Every undownloaded file under a library root, as the path of the file
   * that is MISSING (not of the `.name.icloud` stub standing in for it).
   * Backs the migration's materialise-first pre-flight.
   */
  /**
   * Whether this Mac can actually READ Notesage's iCloud folder — not merely
   * whether it exists. The folder is created by the iPhone and synced down,
   * so it can be present on a Mac that macOS will not let read it.
   */
  async libraryContainerAccess(): Promise<ContainerAccess> {
    return await invoke<ContainerAccess>("library_container_access");
  },

  async listEvictedPlaceholders(root: string): Promise<string[]> {
    return await invoke<string[]>("list_evicted_placeholders", { root });
  },

  async migrateToICloud(projectPath: string, icloudNotesagePath: string): Promise<string> {
    return await invoke<string>("migrate_to_icloud", { projectPath, icloudNotesagePath });
  },

  async migrateFromICloud(projectPath: string, localNotesagePath: string): Promise<string> {
    return await invoke<string>("migrate_from_icloud", { projectPath, localNotesagePath });
  },

  /**
   * Migrate user-supplied content out of `.notesage/` hidden folders.
   *
   * Moves `.notesage/research/` → `research/` and
   * `.notesage/pptx-templates/` → `templates/` within the given folder.
   *
   * Returns the number of migrated items and any collision sub-directory
   * names (where the destination already had existing content).
   */
  async migrateUserContentPaths(folderPath: string): Promise<MigrateFolderResult> {
    return await invoke<MigrateFolderResult>(
      "migrate_user_content_paths",
      { folderPath },
    );
  },

  /**
   * Regenerate the Local Agent (Goose) env from the LIVE bundled llama-server
   * state and return the provider/isolation env + respawn trigger key. Used
   * by `ensureAcpAgent` for `localAgentPreset` connections (tasks #8/#10).
   * Rejects when the bundled server is not running / has no active model.
   */
  async localAgentWriteConfig(agent?: 'goose' | 'pi'): Promise<LocalAgentConfig> {
    return await invoke<LocalAgentConfig>("local_agent_write_config", { agent: agent ?? null });
  },

  /**
   * Bounded end-to-end verification of an ACP agent (health → spawn → session →
   * one prompt → teardown). Always resolves to a `SmokeTestReport` (never throws
   * for stage failures) so callers can branch on `ok` + `stage` (tasks #12/#13/#16).
   */
  async acpAgentSmokeTest(params: SmokeTestParams): Promise<SmokeTestReport> {
    return await invoke<SmokeTestReport>("acp_agent_smoke_test", {
      agentBinary: params.agentBinary,
      agentArgs: params.agentArgs ?? null,
      workingDirectory: params.workingDirectory,
      envVars: params.envVars ?? null,
      connectionId: params.connectionId ?? null,
      envVarKeys: params.envVarKeys ?? null,
      sandboxEnabled: params.sandboxEnabled ?? null,
      sandboxPaths: params.sandboxPaths ?? null,
      networkSandboxEnabled: params.networkSandboxEnabled ?? null,
      networkAllowedDomains: params.networkAllowedDomains ?? null,
      kernelNetworkDeny: params.kernelNetworkDeny ?? null,
      extraLocalhostPorts: params.extraLocalhostPorts ?? null,
      requireLocalServer: params.requireLocalServer ?? null,
      verifyPermissionGate: params.verifyPermissionGate ?? null,
      verifyResourceLinks: params.verifyResourceLinks ?? null,
    });
  },

  // ACP (Agent Client Protocol) operations
  async acpSessionNew(
    instanceId: string,
    workingDirectory: string,
    /** MCP servers to attach to the session (task #11). Omit for no MCP. */
    mcpServers?: AcpMcpServerInput[] | null,
  ): Promise<AcpSessionResult> {
    return await invoke<AcpSessionResult>("acp_session_new", {
      instanceId,
      workingDirectory,
      mcpServers: mcpServers ?? null,
    });
  },

  async acpSessionLoad(
    instanceId: string,
    sessionId: string,
    workingDirectory: string,
    /** MCP servers for the reloaded session (task #11). Omit for no MCP. */
    mcpServers?: AcpMcpServerInput[] | null,
  ): Promise<AcpSessionResult> {
    return await invoke<AcpSessionResult>("acp_session_load", {
      instanceId,
      sessionId,
      workingDirectory,
      mcpServers: mcpServers ?? null,
    });
  },

  async acpSessionClose(instanceId: string, sessionId: string): Promise<void> {
    await invoke("acp_session_close", { instanceId, sessionId });
  },

  async acpSessionList(instanceId: string, cwd?: string, cursor?: string): Promise<AcpListResult> {
    return await invoke<AcpListResult>("acp_session_list", {
      instanceId,
      cwd: cwd ?? null,
      cursor: cursor ?? null,
    });
  },

  async acpSessionResume(instanceId: string, sessionId: string, workingDirectory: string): Promise<AcpSessionResult> {
    return await invoke<AcpSessionResult>("acp_session_resume", { instanceId, sessionId, workingDirectory });
  },

  async acpSessionFork(instanceId: string, sessionId: string, workingDirectory: string): Promise<AcpSessionResult> {
    return await invoke<AcpSessionResult>("acp_session_fork", { instanceId, sessionId, workingDirectory });
  },

  /**
   * Send a prompt to an ACP session. Resolves with the turn's stop reason
   * (`end_turn`, `max_tokens`, `max_turn_requests`, `refusal`, `cancelled`,
   * `unknown`) — see `@/lib/ai/stop-reason`. Anything but `end_turn` means the
   * agent stopped before finishing; callers must not treat it as success.
   */
  async acpSessionPrompt(
    instanceId: string,
    sessionId: string,
    content: string,
    images?: Array<{ data: string; mime_type: string }>,
  ): Promise<string> {
    return invoke<string>("acp_session_prompt", {
      instanceId,
      sessionId,
      content,
      images: images ?? null,
    });
  },

  async acpSupportsImages(instanceId: string): Promise<boolean> {
    return invoke<boolean>("acp_supports_images", { instanceId });
  },

  async acpSessionCancel(instanceId: string, sessionId: string): Promise<void> {
    await invoke("acp_session_cancel", { instanceId, sessionId });
  },

  async acpSessionSetMode(instanceId: string, sessionId: string, modeId: string): Promise<void> {
    await invoke("acp_session_set_mode", { instanceId, sessionId, modeId });
  },

  async acpSessionSetConfigOption(instanceId: string, sessionId: string, optionId: string, valueId: string): Promise<void> {
    await invoke("acp_session_set_config_option", { instanceId, sessionId, optionId, valueId });
  },

  async acpPermissionRespond(instanceId: string, requestId: string, optionId: string | null): Promise<void> {
    await invoke("acp_permission_respond", { instanceId, requestId, optionId });
  },

  // Ollama FIM completion
  async ollamaFimCompletion(prefix: string, suffix: string, model?: string, ollamaUrl?: string): Promise<string> {
    return await invoke<string>("ollama_fim_completion", {
      prefix,
      suffix,
      model: model ?? null,
      ollamaUrl: ollamaUrl ?? null,
    });
  },

  // OpenAI-compatible FIM completion (for openai_compatible connections)
  async openaiCompatibleFimCompletion(baseUrl: string, connectionId: string | undefined, model: string, prefix: string, suffix: string, maxTokens?: number): Promise<string> {
    return await invoke<string>("openai_completions_fim", {
      baseUrl,
      connectionId: connectionId ?? null,
      model,
      prefix,
      suffix,
      maxTokens: maxTokens ?? null,
    });
  },

  // Local bundled FIM completion
  async localBundledFimCompletion(prefix: string, suffix: string, model?: string, maxTokens?: number): Promise<string> {
    return await invoke<string>("local_bundled_fim", {
      prefix,
      suffix,
      model: model ?? null,
      maxTokens: maxTokens ?? null,
    });
  },

  // AI model listing — provider must match the Rust AIProviderType enum
  async listModels(provider: AIProviderType | string, connectionId?: string, baseUrl?: string): Promise<string[]> {
    return await invoke<string[]>("list_models", {
      provider,
      connectionId: connectionId ?? null,
      baseUrl: baseUrl ?? null,
    });
  },

  // Health commands
  async ping(): Promise<void> {
    await invoke("ping");
  },

  async healthCheck(): Promise<{
    watcher_alive: boolean;
    watched_paths: string[];
    acp_agents: { name: string; alive: boolean; pid: number | null }[];
    copilot_lsp: { name: string; alive: boolean; pid: number | null } | null;
    mcp_servers: { name: string; alive: boolean; pid: number | null }[];
  }> {
    return await invoke("health_check");
  },

  // Log level
  async setLogLevel(level: string): Promise<void> {
    await invoke("set_log_level", { level });
  },

  // Log file operations
  async getLogPath(): Promise<string> {
    return await invoke<string>("get_log_path");
  },

  async getLogSize(): Promise<number> {
    return await invoke<number>("get_log_size");
  },

  async clearLogs(): Promise<void> {
    await invoke("clear_logs");
  },

  async collectDiagnostics(): Promise<Record<string, unknown>> {
    return await invoke<Record<string, unknown>>("collect_diagnostics");
  },

  // Action scanning
  async scanActions(
    paths: string[],
    since?: number,
  ): Promise<ActionItem[]> {
    return await invoke<ActionItem[]>("scan_actions", {
      paths,
      since: since ?? null,
    });
  },

  // Network sandboxing proxy
  async networkDomainRespond(instanceId: string, requestId: string, decision: DomainDecision): Promise<void> {
    await invoke('network_domain_respond', { instanceId, requestId, decision });
  },

  async networkProxyStatus(): Promise<NetworkProxyStatus[]> {
    return await invoke<NetworkProxyStatus[]>('network_proxy_status');
  },

  // SQLite document index
  async indexInit(projectPath?: string): Promise<IndexStats> {
    return await invoke<IndexStats>("index_init", { projectPath: projectPath ?? null });
  },

  /** Open the global and the given projects' index databases without indexing. */
  async indexOpen(projectPaths: string[]): Promise<void> {
    await invoke("index_open", { projectPaths });
  },

  /**
   * Tell the index where the library is (absolute paths, see
   * `libraryIndexRoots`). Decides what the global `indexInit()` walks and what
   * the link graph covers besides the projects. Indexes nothing itself.
   */
  async indexSetLibraryRoots(roots: string[]): Promise<void> {
    await invoke("index_set_library_roots", { roots });
  },

  async indexFile(path: string): Promise<void> {
    await invoke("index_file", { path });
  },

  async indexReset(projectPath?: string): Promise<void> {
    await invoke("index_reset", { projectPath: projectPath ?? null });
  },

  async indexTags(projectPaths: string[], query?: string): Promise<IndexedTag[]> {
    return await invoke<IndexedTag[]>("index_tags", { projectPaths, query: query ?? null });
  },

  async indexTagOccurrences(tag: string, projectPaths: string[]): Promise<IndexTagOccurrence[]> {
    return await invoke<IndexTagOccurrence[]>("index_tag_occurrences", { tag, projectPaths });
  },

  async indexMentions(projectPaths: string[], query?: string): Promise<IndexedMention[]> {
    return await invoke<IndexedMention[]>("index_mentions", { projectPaths, query: query ?? null });
  },

  async indexMentionOccurrences(mention: string, projectPaths: string[]): Promise<IndexTagOccurrence[]> {
    return await invoke<IndexTagOccurrence[]>("index_mention_occurrences", { mention, projectPaths });
  },

  async indexSearchResearch(
    projectPaths: string[],
    query?: string,
    tag?: string,
    limit?: number,
  ): Promise<IndexResearchResult[]> {
    return await invoke<IndexResearchResult[]>("index_search_research", {
      projectPaths,
      query: query ?? null,
      tag: tag ?? null,
      limit: limit ?? null,
    });
  },

  async indexTasks(
    projectPaths: string[],
    done?: boolean,
    query?: string,
    limit?: number,
  ): Promise<IndexedTask[]> {
    return await invoke<IndexedTask[]>("index_tasks", {
      projectPaths,
      done: done ?? null,
      query: query ?? null,
      limit: limit ?? null,
    });
  },

  async indexToggleTask(
    path: string,
    contextBefore: string,
    contextAfter: string,
    taskText: string,
    done: boolean,
  ): Promise<void> {
    await invoke("index_toggle_task", { path, contextBefore, contextAfter, taskText, done });
  },

  async indexGoals(projectPaths: string[]): Promise<IndexedGoal[]> {
    return await invoke<IndexedGoal[]>("index_goals", { projectPaths });
  },

  async indexSearchContent(
    projectPaths: string[],
    query: string,
    limit?: number,
  ): Promise<IndexContentSearchResult[]> {
    return await invoke<IndexContentSearchResult[]>("index_search_content", {
      projectPaths,
      query,
      limit: limit ?? null,
    });
  },

  async indexSearchFilenames(
    projectPaths: string[],
    query: string,
    limit?: number,
  ): Promise<IndexFilenameSearchResult[]> {
    return await invoke<IndexFilenameSearchResult[]>("index_search_filenames", {
      projectPaths,
      query,
      limit: limit ?? null,
    });
  },

  // --- Link graph (OKF wiki-navigation, ADR 0002–0007) ---
  // All four query the standalone `links.db`, not the content index.

  // --- Knowledge (src-tauri/src/knowledge) -------------------------------

  /** Files under `folders` that can be digested and have not been, newest first. */
  async knowledgeCandidates(
    folders: ScopeFolder[],
    options: CandidateOptions,
    limit: number,
  ): Promise<KnowledgeCandidate[]> {
    return await invoke<KnowledgeCandidate[]>("knowledge_candidates", { folders, options, limit });
  },

  /**
   * The text a source is digested from (and its quotes are verified against).
   * A PDF's text is read in the app window: asked without `text` the answer
   * has `needsText` set; asked with it, the text as it will be verified.
   *
   * `audience` is who the text is about to be sent to: a document in a
   * project locked to another AI connection is refused (`knowledge:locked`).
   */
  async knowledgeSourceText(path: string, audience: KnowledgeAudience, text?: string): Promise<SourceText> {
    return await invoke<SourceText>("knowledge_source_text", { path, text: text ?? null, audience });
  },

  /** Verify the digest's quotes against the source and store what survives.
   *  `text` is the text a PDF's digest was made from; `recognized` says that
   *  text was recognised in pictures of the pages (a scan). */
  async knowledgeSaveDigest(
    path: string,
    id: string,
    digest: DigestInput,
    text?: string,
    recognized?: boolean,
  ): Promise<SavedDigest> {
    return await invoke<SavedDigest>("knowledge_save_digest", {
      path,
      id,
      digest,
      text: text ?? null,
      recognized: recognized === true,
    });
  },

  /** Record that a source should not be offered again, and why. */
  async knowledgeMarkSkipped(path: string, id: string, reason: string): Promise<void> {
    await invoke("knowledge_mark_skipped", { path, id, reason });
  },

  /** Pick up records written elsewhere (another Mac, through iCloud). */
  async knowledgeSync(): Promise<KnowledgeOverview> {
    return await invoke<KnowledgeOverview>("knowledge_sync");
  },

  async knowledgeOverview(): Promise<KnowledgeOverview> {
    return await invoke<KnowledgeOverview>("knowledge_overview");
  },

  async knowledgeTopics(query: string | null, limit: number): Promise<TopicSummary[]> {
    return await invoke<TopicSummary[]>("knowledge_topics", { query, limit });
  },

  /** Topic names, most used first — offered to the model for reuse, and so
   *  without the topics only documents `audience` may not have speak of. */
  async knowledgeTopicNames(limit: number, audience: KnowledgeAudience): Promise<string[]> {
    return await invoke<string[]>("knowledge_topic_names", { limit, audience });
  },

  async knowledgeTopic(name: string, audience?: KnowledgeAudience): Promise<TopicPage | null> {
    return await invoke<TopicPage | null>("knowledge_topic", { name, audience: audience ?? null });
  },

  /** What is known from the document at `path`, if it has been digested. */
  async knowledgeForSource(path: string): Promise<SourceDigest | null> {
    return await invoke<SourceDigest | null>("knowledge_for_source", { path });
  },

  /** Summaries for list rows, keyed by path; only digested paths are present. */
  async knowledgeForSources(paths: string[]): Promise<Record<string, SourceBrief>> {
    return await invoke<Record<string, SourceBrief>>("knowledge_for_sources", { paths });
  },

  /**
   * Full-text search over claims. Every word has to match, unless `matchAny`:
   * then one is enough and claims with more of them come first (a question
   * asked in a sentence).
   */
  async knowledgeSearch(
    query: string,
    limit: number,
    matchAny = false,
    audience?: KnowledgeAudience,
  ): Promise<ClaimHit[]> {
    return await invoke<ClaimHit[]>("knowledge_search", { query, limit, matchAny, audience: audience ?? null });
  },

  /**
   * How many of a topic's documents lie in a project locked to an AI
   * connection other than `audience`'s. Asked before a topic's statements are
   * sent to a model: anything but zero means they must not be.
   */
  async knowledgeTopicWithheld(name: string, audience: KnowledgeAudience): Promise<number> {
    return await invoke<number>("knowledge_topic_withheld", { name, audience });
  },

  /** Make the topic `from` part of `into`. Resolves the name it is part of now. */
  async knowledgeMergeTopics(from: string, into: string): Promise<string> {
    return await invoke<string>("knowledge_merge_topics", { from, into });
  },

  /** Make a merged name a topic of its own again. */
  async knowledgeUnmergeTopic(name: string): Promise<boolean> {
    return await invoke<boolean>("knowledge_unmerge_topic", { name });
  },

  /** Show a topic under another name. Rejects with `knowledge:topic-exists`
   *  when that name is another topic already. */
  async knowledgeRenameTopic(name: string, newName: string): Promise<string> {
    return await invoke<string>("knowledge_rename_topic", { name, newName });
  },

  /** Store what a contradiction check of a topic found. */
  async knowledgeSaveTopicCheck(name: string, fingerprint: string, check: CheckInput): Promise<number> {
    return await invoke<number>("knowledge_save_topic_check", { name, fingerprint, check });
  },

  async knowledgeClearTopicCheck(name: string): Promise<boolean> {
    return await invoke<boolean>("knowledge_clear_topic_check", { name });
  },

  /**
   * The statements that say something like `query`, best first, found by
   * what they mean and not by their words. Empty until the model has been
   * downloaded (`knowledgeMeaningDownload`). `audience` as for
   * `knowledgeSearch`.
   */
  async knowledgeSearchMeaning(query: string, limit: number, audience?: KnowledgeAudience): Promise<ClaimHit[]> {
    return await invoke<ClaimHit[]>("knowledge_search_meaning", { query, limit, audience: audience ?? null });
  },

  /** Which model search by meaning uses, whether it is downloaded, and how
   *  many statements are ready to be found by it. */
  async knowledgeMeaningStatus(): Promise<MeaningStatus> {
    return await invoke<MeaningStatus>("knowledge_meaning_status");
  },

  /** Download the model. Resolves when it is there; rejects with
   *  `Download cancelled` when it was cancelled. Progress arrives as
   *  `knowledge-meaning-download-progress`. */
  async knowledgeMeaningDownload(): Promise<void> {
    await invoke("knowledge_meaning_download");
  },

  /** Stop a running download of the model. Resolves whether one was running. */
  async knowledgeMeaningCancelDownload(): Promise<boolean> {
    return await invoke<boolean>("knowledge_meaning_cancel_download");
  },

  /** Delete the model and everything prepared with it. What is known stays. */
  async knowledgeMeaningRemove(): Promise<void> {
    await invoke("knowledge_meaning_remove");
  },

  /** Make every statement findable by meaning, in the background. Resolves
   *  whether that is running; `false` without the model. */
  async knowledgeMeaningPrepare(): Promise<boolean> {
    return await invoke<boolean>("knowledge_meaning_prepare");
  },

  /** The most used topics and which of them share documents. */
  async knowledgeTopicMap(maxTopics: number, maxLinks: number): Promise<TopicMap> {
    return await invoke<TopicMap>("knowledge_topic_map", { maxTopics, maxLinks });
  },

  /** How many documents inside `folder` (absolute) have been read. */
  async knowledgeFolderSources(folder: string): Promise<number> {
    return await invoke<number>("knowledge_folder_sources", { folder });
  },

  /** Forget what was learned from every document inside `folder`. Resolves
   *  how many documents were forgotten. */
  async knowledgeForgetFolder(folder: string): Promise<number> {
    return await invoke<number>("knowledge_forget_folder", { folder });
  },

  /** Whether this system can recognise text in a picture (macOS: Vision). */
  async ocrAvailable(): Promise<boolean> {
    return invoke<boolean>("ocr_available");
  },

  /** The text in one picture of a page, as lines top to bottom. `imageBase64`
   *  is an encoded PNG or JPEG. On this Mac; nothing is sent anywhere. */
  async ocrRecognizeImage(imageBase64: string): Promise<string> {
    return invoke<string>("ocr_recognize_image", { imageBase64 });
  },

  /** What in the knowledge needs looking at. */
  async knowledgeHealth(): Promise<HealthReport> {
    return await invoke<HealthReport>("knowledge_health");
  },

  /** Forget everything learned from one source (it becomes a candidate again). */
  async knowledgeForgetSource(id: string): Promise<void> {
    await invoke("knowledge_forget_source", { id });
  },

  /** Who is signed in to Hugging Face. Never touches the network. */
  async hfAccountStatus(): Promise<HfAccountStatus> {
    return await invoke<HfAccountStatus>("hf_account_status");
  },

  /** Open the browser and wait (up to five minutes) for the user to approve. */
  async hfSignIn(): Promise<HfAccountStatus> {
    return await invoke<HfAccountStatus>("hf_sign_in");
  },

  /** Make a pending `hfSignIn` give up now. */
  async hfSignInCancel(): Promise<void> {
    await invoke("hf_sign_in_cancel");
  },

  async hfSignOut(): Promise<HfAccountStatus> {
    return await invoke<HfAccountStatus>("hf_sign_out");
  },

  /** Backlinks ("Linked from") for `path`, grouped by source document. */
  async getBacklinks(path: string): Promise<BacklinkGroup[]> {
    return await invoke<BacklinkGroup[]>("get_backlinks", { path });
  },

  /** Outgoing ("Links to") links from `path`, enriched with target frontmatter. */
  async getOutlinks(path: string): Promise<LinkRow[]> {
    return await invoke<LinkRow[]>("get_outlinks", { path });
  },

  /** Broken / dangling internal links across `scope` (empty = all). */
  async getBrokenLinks(scope: string[]): Promise<LinkRow[]> {
    return await invoke<LinkRow[]>("get_broken_links", { scope });
  },

  /**
   * Resolve a wikilink `query` against the link store (filename + title,
   * workspace-global). The main consumer is the `[[` authoring extension
   * (#11), but the binding lands here with the rest of the link graph.
   */
  async resolveWikilink(query: string, limit?: number): Promise<WikiTarget[]> {
    return await invoke<WikiTarget[]>("resolve_wikilink", {
      query,
      limit: limit ?? null,
    });
  },

  // Automations
  async listAutomations(baseDirs: string[]): Promise<AutomationFile[]> {
    return await invoke<AutomationFile[]>("list_automations", { baseDirs });
  },

  async saveAutomation(path: string, yaml: string): Promise<void> {
    await invoke("save_automation", { path, yaml });
  },

  async deleteAutomation(path: string): Promise<void> {
    await invoke("delete_automation", { path });
  },

  /** Resolve a document-step write path within `base`, rejecting absolute paths
   *  and `..` traversal. Rejects (throws) if the path would escape the scope. */
  async resolveAutomationWritePath(base: string, relPath: string): Promise<string> {
    return await invoke<string>("resolve_automation_write_path", { base, relPath });
  },

  /** Master enable flag — also gates the scheduler tick loop. */
  async setAutomationsEnabled(enabled: boolean): Promise<void> {
    await invoke("set_automations_enabled", { enabled });
  },

  /** Rebuild the active schedule from disk; the first call per launch also
   *  emits `automations-missed` for the catch-up chooser. Returns the count. */
  async reloadAutomationSchedule(baseDirs: string[]): Promise<number> {
    return await invoke<number>("reload_automation_schedule", { baseDirs });
  },

  // Skill & agent operations
  async discoverSkills(baseDirs: string[]): Promise<SkillEntry[]> {
    return await invoke<SkillEntry[]>("discover_skills", { baseDirs });
  },

  async extractSkillTools(skillEntries: SkillEntry[]): Promise<SkillToolEntry[]> {
    return await invoke<SkillToolEntry[]>("extract_skill_tools", { skillEntries });
  },

  async readSkillContent(skillPath: string): Promise<SkillContent> {
    return await invoke<SkillContent>("read_skill_content", { skillPath });
  },

  async executeSkillScript(options: {
    skillPath: string;
    script: string;
    args: string[];
    workingDir: string | null;
    env: Record<string, string> | null;
    timeoutMs: number | null;
    /** SHA-256 of the approved script body — backend refuses to run a script
     *  whose content has changed since approval (security audit HIGH #2). */
    expectedHash?: string | null;
  }): Promise<ScriptResult> {
    return await invoke<ScriptResult>("execute_skill_script", options);
  },

  /** SHA-256 (hex) of a skill script, used to content-pin "allow always"
   *  approvals to the exact bytes the user approved. */
  async hashSkillScript(skillPath: string, script: string): Promise<string> {
    return await invoke<string>("hash_skill_script", { skillPath, script });
  },

  async discoverAgents(baseDirs: string[]): Promise<AgentEntry[]> {
    return await invoke<AgentEntry[]>("discover_agents", { baseDirs });
  },

  async readAgentContent(agentPath: string): Promise<AgentContent> {
    return await invoke<AgentContent>("read_agent_content", { agentPath });
  },

  async readAgentInstructions(projectRoot: string | null, connectedProviders: string[]): Promise<AgentInstruction[]> {
    return await invoke<AgentInstruction[]>("read_agent_instructions", { projectRoot, connectedProviders });
  },

  async extractBundledSkills(): Promise<BundledSkillsResult> {
    return await invoke<BundledSkillsResult>("extract_bundled_skills");
  },

  async cleanupBundledAgents(): Promise<number> {
    return await invoke<number>("cleanup_bundled_agents");
  },

  // Voice transcription operations
  async startRecording(source: string): Promise<void> {
    await invoke("start_recording", { source });
  },

  /** Pause the live capture — samples are discarded while the stream stays alive. */
  async pauseRecording(): Promise<void> {
    await invoke("pause_recording");
  },

  /** Resume a paused capture. */
  async resumeRecording(): Promise<void> {
    await invoke("resume_recording");
  },

  /**
   * Stop the live capture. Can take tens of seconds: the backend compresses
   * the audio before it returns. The bundle stays in local staging until
   * `finalizeRecordingBundle`. Also accepts the pre-contract result (`path`
   * only), so a frontend ahead of its backend still gets a usable bundle.
   */
  async stopRecording(): Promise<StoppedRecording> {
    const raw = await invoke<Partial<StoppedRecording> & Partial<RecordingResult>>("stop_recording");
    const audioPath = raw.audio_path ?? raw.path ?? "";
    return {
      bundle_dir: raw.bundle_dir ?? audioPath.replace(/\/[^/]*$/, ""),
      audio_path: audioPath,
      tracks: raw.tracks ?? [],
      duration_secs: raw.duration_secs ?? 0,
      peak: raw.peak ?? 0,
      sample_rate: raw.sample_rate ?? 0,
      dropped_frames: raw.dropped_frames ?? 0,
      warnings: raw.warnings ?? [],
    };
  },

  /** What can be recorded right now, and from which devices. Does not prompt. */
  async recordingPreflight(source: string): Promise<RecordingPreflight> {
    return await invoke<RecordingPreflight>("recording_preflight", { source });
  },

  /**
   * Stop the live capture and delete its staging bundle. With `bundleDir`,
   * delete that (already stopped) staging bundle instead: the backend refuses
   * anything outside the staging folder and forgets the bundle, so it is not
   * recovered as a lost recording at the next launch.
   */
  async discardRecording(bundleDir?: string): Promise<void> {
    await invoke("discard_recording", bundleDir ? { bundleDir } : undefined);
  },

  /**
   * Move a staging bundle into the library's Recordings folder. Call it only
   * AFTER `recording.json` is in the staging bundle, so a bundle never shows
   * up in the library without a manifest.
   */
  async finalizeRecordingBundle(
    stagingDir: string,
    destRecordingsDir: string,
  ): Promise<FinalizedRecording> {
    return await invoke<FinalizedRecording>("finalize_recording_bundle", {
      stagingDir,
      destRecordingsDir,
    });
  },

  /** Staging bundles left by a crash or quit, with their audio made readable. */
  async recoverOrphanRecordings(): Promise<OrphanRecording[]> {
    return await invoke<OrphanRecording[]>("recover_orphan_recordings");
  },

  async getRecordingState(): Promise<RecordingStateSnapshot> {
    return await invoke<RecordingStateSnapshot>("get_recording_state");
  },

  /**
   * Transcribe a finalized audio file in a single whole-file Whisper pass.
   * Emits `transcription-progress` events carrying this `job_id`.
   */
  async transcribeFile(
    jobId: string,
    path: string,
    model: string,
    language?: string,
    tracks?: TranscriptionTrack[],
  ): Promise<TranscriptionResult> {
    return await invoke<TranscriptionResult>("transcribe_file", {
      jobId,
      path,
      model,
      language: language ?? null,
      // Only sent for a multi-track recording, so a backend from before
      // tracks existed sees exactly the arguments it always did.
      ...(tracks && tracks.length > 0 ? { tracks } : {}),
    });
  },

  /**
   * Abort a running or queued transcription. The pending `transcribeFile`
   * then rejects with `Transcription cancelled`. Resolves `false` when no
   * such job was found.
   */
  async cancelTranscription(jobId: string | null, audioPath: string | null): Promise<boolean> {
    return await invoke<boolean>("cancel_transcription", { jobId, audioPath });
  },

  /**
   * Extract the audio of a video or audio file into a new recording bundle
   * under `destRecordingsDir`. The original is not copied. Emits
   * `import-progress`; rejects with a readable message for a file with no
   * audio track or an unsupported container, creating nothing.
   */
  async importMedia(sourcePath: string, destRecordingsDir: string): Promise<ImportMediaResult> {
    assertLibraryUnlocked(destRecordingsDir);
    return await invoke<ImportMediaResult>("import_media", { sourcePath, destRecordingsDir });
  },

  /**
   * Is this audio file's data on disk? Falls back to `file_size` on a backend
   * without `audio_file_status`: a size means local, a rejection means the
   * file is missing or an evicted placeholder.
   */
  async audioFileStatus(path: string): Promise<AudioFileStatus> {
    try {
      return await invoke<AudioFileStatus>("audio_file_status", { path });
    } catch {
      try {
        const size = await invoke<number>("file_size", { path });
        return { exists: true, size, local: true };
      } catch {
        return { exists: false, size: 0, local: false };
      }
    }
  },

  /** Copy one file (the Teams transcript a user attaches to a recording). */
  async copyFileInto(source: string, destination: string): Promise<void> {
    assertLibraryUnlocked(destination);
    await invoke("copy_file", { source, destination });
  },

  // Speaker identification. See the types above for what must never be stored.
  async speakerModelsStatus(): Promise<SpeakerModelsStatus> {
    return await invoke<SpeakerModelsStatus>("speaker_models_status");
  },

  /** Resumes a partial download. Emits `speaker-model-download-progress`. */
  async downloadSpeakerModels(): Promise<void> {
    await invoke("download_speaker_models");
  },

  /** `true` when a download was running; it then rejects with `Download cancelled`. */
  async cancelSpeakerModelsDownload(): Promise<boolean> {
    return await invoke<boolean>("cancel_speaker_models_download");
  },

  /** Voice profiles are kept: they work again once the model is downloaded again. */
  async deleteSpeakerModels(): Promise<void> {
    await invoke("delete_speaker_models");
  },

  /**
   * Find the distinct voices in a recording. Takes its turn in the same queue
   * as transcriptions; cancel with `cancelTranscription(jobId, null)`, after
   * which this rejects with `Speaker analysis cancelled`.
   */
  async analyzeSpeakers(args: AnalyzeSpeakersArgs): Promise<SpeakerAnalysisResult> {
    return await invoke<SpeakerAnalysisResult>("analyze_speakers", {
      jobId: args.jobId ?? null,
      audioPath: args.audioPath,
      tracks: args.tracks && args.tracks.length > 0 ? args.tracks : null,
      expectedSpeakers: args.expectedSpeakers ?? null,
      segments: args.segments ?? null,
      sharedMicrophone: args.sharedMicrophone ?? null,
    });
  },

  /** Voiceprints for people a Teams transcript already names. */
  async embedSpeakerTurns(audioPath: string, turns: NamedSpeakerTurn[]): Promise<EmbedSpeakerTurnsResult> {
    return await invoke<EmbedSpeakerTurnsResult>("embed_speaker_turns", { audioPath, turns });
  },

  async voiceProfilesList(): Promise<VoiceProfilesList> {
    return await invoke<VoiceProfilesList>("voice_profiles_list");
  },

  /** Rejects with `Voice recognition is not enabled` unless `consent` is `true`. */
  async voiceProfileSave(args: VoiceProfileSaveArgs): Promise<VoiceProfileSaved> {
    return await invoke<VoiceProfileSaved>("voice_profile_save", {
      consent: args.consent,
      name: args.name,
      embedding: args.embedding,
      source: { kind: args.source.kind, recording: args.source.recording ?? null },
      profileId: args.profileId ?? null,
      isMe: args.isMe ?? null,
      model: args.model ?? null,
    });
  },

  async voiceProfileRename(profileId: string, name: string): Promise<VoiceProfileSummary> {
    return await invoke<VoiceProfileSummary>("voice_profile_rename", { profileId, name });
  },

  /** `fromId` is folded into `intoId`, which keeps its name. */
  async voiceProfilesMerge(intoId: string, fromId: string): Promise<VoiceProfileSummary> {
    return await invoke<VoiceProfileSummary>("voice_profiles_merge", { intoId, fromId });
  },

  async voiceProfileDelete(profileId: string): Promise<void> {
    await invoke("voice_profile_delete", { profileId });
  },

  /** Removes every stored voice and every sample clip. Resolves with the number of files removed. */
  async voiceProfilesDeleteAll(): Promise<number> {
    return await invoke<number>("voice_profiles_delete_all");
  },

  /** Suggestions only. Rejects with `Voice recognition is not enabled` unless `consent` is `true`. */
  async voiceProfilesMatch(args: VoiceProfilesMatchArgs): Promise<VoiceMatch[]> {
    return await invoke<VoiceMatch[]>("voice_profiles_match", {
      consent: args.consent,
      speakers: args.speakers,
      participants: args.participants && args.participants.length > 0 ? args.participants : null,
      model: args.model ?? null,
    });
  },

  /** Needs at least 8 s of speech by the user alone. */
  async enrolOwnVoice(consent: boolean, audioPath: string, name?: string | null): Promise<VoiceProfileSaved> {
    return await invoke<VoiceProfileSaved>("enrol_own_voice", { consent, audioPath, name: name ?? null });
  },

  /** A short WAV in the system temp folder (at most 30 s), playable through the asset protocol. */
  async extractAudioClip(audioPath: string, start: number, end: number): Promise<{ path: string }> {
    return await invoke<{ path: string }>("extract_audio_clip", { audioPath, start, end });
  },

  // Local AI inference
  async getSystemMemory(): Promise<SystemMemoryInfo> {
    return await invoke<SystemMemoryInfo>("get_system_memory");
  },

  async listLocalModels(): Promise<LocalModelInfo[]> {
    return await invoke<LocalModelInfo[]>("list_local_models");
  },

  async downloadLocalModel(modelId: string): Promise<void> {
    await invoke("download_local_model", { modelId });
  },

  async cancelLocalModelDownload(modelId: string): Promise<void> {
    await invoke("cancel_local_model_download", { modelId });
  },

  async deleteLocalModel(modelId: string): Promise<void> {
    await invoke("delete_local_model", { modelId });
  },

  async addCustomLocalModel(name: string, url: string, metadata?: {
    supportsToolCalling?: boolean;
    supportsThinking?: boolean;
    supportsVision?: boolean;
    multilingual?: boolean;
    supportsFim?: boolean;
    author?: string;
    architecture?: string;
    contextLength?: number;
    license?: string;
    baseModel?: string;
  }): Promise<LocalModelInfo> {
    return await invoke<LocalModelInfo>("add_custom_local_model", {
      name,
      url,
      supportsToolCalling: metadata?.supportsToolCalling ?? null,
      supportsThinking: metadata?.supportsThinking ?? null,
      supportsVision: metadata?.supportsVision ?? null,
      multilingual: metadata?.multilingual ?? null,
      supportsFim: metadata?.supportsFim ?? null,
      author: metadata?.author ?? null,
      architecture: metadata?.architecture ?? null,
      contextLength: metadata?.contextLength ?? null,
      license: metadata?.license ?? null,
      baseModel: metadata?.baseModel ?? null,
    });
  },

  async removeCustomLocalModel(modelId: string): Promise<void> {
    await invoke("remove_custom_local_model", { modelId });
  },

  async searchHuggingfaceModels(query: string, limit?: number, author?: string): Promise<HfModelSearchResult[]> {
    return await invoke<HfModelSearchResult[]>("search_huggingface_models", { query, limit: limit ?? null, author: author ?? null });
  },

  async fetchHfModelDetails(repoId: string): Promise<HfModelDetails> {
    return await invoke<HfModelDetails>("fetch_hf_model_details", { repoId });
  },

  async startLocalServer(
    modelId: string,
    contextLength?: number,
    gpuLayers?: number,
  ): Promise<number> {
    return await invoke<number>("start_local_server", {
      modelId,
      contextLength: contextLength ?? null,
      gpuLayers: gpuLayers ?? null,
    });
  },

  async stopLocalServer(): Promise<void> {
    await invoke("stop_local_server");
  },

  async getLocalServerStatus(): Promise<LocalServerStatus> {
    return await invoke<LocalServerStatus>("get_local_server_status");
  },

  /**
   * Retained tail of llama-server's own log, oldest line first (capped backend
   * side, cleared when a server starts). This is the inference engine's account
   * of a degraded turn — context exhausted, KV cache full, request truncated —
   * which is the first thing to read when a local agent stops mid-task and the
   * ACP stop reason alone doesn't explain it.
   */
  async getLocalServerLog(): Promise<string[]> {
    return await invoke<string[]>("get_local_server_log");
  },

  // Dedicated FIM (`/infill`) server — runs alongside the main chat server
  // without `--jinja` so tool calling on chat AND fast native FIM on
  // completions can coexist. See item #8 in `docs/features/ai-providers.md`.
  async startCompletionServer(
    modelId: string,
    contextLength?: number,
    gpuLayers?: number,
  ): Promise<number> {
    return await invoke<number>("start_completion_server", {
      modelId,
      contextLength: contextLength ?? null,
      gpuLayers: gpuLayers ?? null,
    });
  },

  async stopCompletionServer(): Promise<void> {
    await invoke("stop_completion_server");
  },

  async getCompletionServerStatus(): Promise<LocalServerStatus> {
    return await invoke<LocalServerStatus>("get_completion_server_status");
  },

  async checkLlamaServerAvailable(): Promise<BinaryStatus> {
    return await invoke<BinaryStatus>("check_llama_server_available");
  },

  // Model metadata
  async getModelMetadata(modelId: string, modelType: 'llm' | 'whisper'): Promise<ModelMetadata> {
    return await invoke<ModelMetadata>("get_model_metadata", { modelId, modelType });
  },

  async getRuntimeModelMetadata(port: number): Promise<ModelMetadata> {
    return await invoke<ModelMetadata>("get_runtime_model_metadata", { port });
  },

  // Link preview metadata
  async fetchLinkMetadata(url: string): Promise<LinkMetadata> {
    return await invoke<LinkMetadata>("fetch_link_metadata", { url });
  },

  // Copilot LSP conversation operations
  /**
   * `workDoneToken` is the caller's correlation token (see
   * `@/lib/ai/copilot-correlation`): the backend echoes it as `token` on every
   * `copilot-chat-*` event of this request.
   */
  copilotLspConversationCreate(message: string, model?: string, tools?: Array<{ name: string; description: string; inputSchema: unknown }>, docUri?: string, docLanguageId?: string, workDoneToken?: string) {
    return invoke<CopilotConversationRef>('copilot_lsp_conversation_create', { message, model: model ?? null, tools: tools ?? null, docUri: docUri ?? null, docLanguageId: docLanguageId ?? null, workDoneToken: workDoneToken ?? null });
  },

  copilotLspConversationTurn(conversationId: string, message: string, model?: string, docUri?: string, docLanguageId?: string, workDoneToken?: string) {
    return invoke<CopilotConversationRef>('copilot_lsp_conversation_turn', { conversationId, message, model: model ?? null, docUri: docUri ?? null, docLanguageId: docLanguageId ?? null, workDoneToken: workDoneToken ?? null });
  },

  copilotLspConversationDestroy(conversationId: string) {
    return invoke<void>('copilot_lsp_conversation_destroy', { conversationId });
  },

  copilotLspConversationModels() {
    return invoke<CopilotModel[]>('copilot_lsp_conversation_models');
  },

  copilotLspContextResponse(requestId: string, context: CopilotContextPayload | null | unknown[]) {
    return invoke<void>('copilot_lsp_context_response', { requestId, context });
  },

  copilotLspToolResult(requestId: string, result: CopilotToolResultPayload) {
    return invoke<void>('copilot_lsp_tool_result', { requestId, result });
  },

  copilotLspToolConfirmationResponse(requestId: string, accepted: boolean) {
    return invoke<void>('copilot_lsp_tool_confirmation_response', { requestId, accepted });
  },

  copilotLspStart(workingDirectory: string) {
    return invoke<void>('copilot_lsp_start', { workingDirectory });
  },

  copilotLspDidOpen(uri: string, content: string, version: number) {
    return invoke<void>('copilot_lsp_did_open', { uri, content, version });
  },

  // --- Hardware-aware model recommendation ---
  detectHardwareProfile(): Promise<HardwareProfile> {
    return invoke<HardwareProfile>('detect_hardware_profile');
  },

  readGgufCapabilities(
    resolveUrl: string | null,
    localPath: string | null,
  ): Promise<GgufCapabilities> {
    return invoke<GgufCapabilities>('read_gguf_capabilities', { resolveUrl, localPath });
  },

  estimateModelFit(
    candidates: ModelFitInput[],
    profile: HardwareProfile,
    planningCtx: number,
  ): Promise<ModelFitResult[]> {
    return invoke<ModelFitResult[]>('estimate_model_fit', { candidates, profile, planningCtx });
  },

  // Current RSS (bytes) of the running bundled chat server — used by the
  // Phase 2 runtime calibration loop to track peak RAM during a generation.
  getLocalServerRss(): Promise<number> {
    return invoke<number>('get_local_server_rss');
  },

  // --- Managed agent binaries (agent_manager.rs) ---

  /** Remove a Notesage-managed agent binary (~/.notesage/agents/bin/<agentId>)
   *  and its version entry. Connection settings are untouched. */
  async agentUninstall(agentId: string): Promise<void> {
    await invoke('agent_uninstall', { agentId });
  },

  /** Resolve where an agent binary comes from (managed install vs PATH).
   *  `null` when the binary can't be found at all. */
  async agentResolveBinary(agentId: string): Promise<AgentBinaryResolution | null> {
    return await invoke<AgentBinaryResolution | null>('agent_resolve_binary', { agentId });
  },

  // --- Copilot LSP auth ---


  // --- MCP servers (mcp.rs) ---

  /** Cache-first tool listing for a registered MCP server. Returns the cached
   *  tools when non-empty; live-queries the server (and updates the backend
   *  cache) when the cache is empty or `refresh` is true. */
  async mcpListTools(serverId: string, refresh = false): Promise<McpToolInfoIpc[]> {
    return await invoke<McpToolInfoIpc[]>('mcp_list_tools', { serverId, refresh });
  },

  /** Snapshot of every MCP server registered in the backend (status, error,
   *  cached tools). Servers that were never started do not appear. */
  async mcpGetServerStatus(): Promise<McpServerInfoIpc[]> {
    return await invoke<McpServerInfoIpc[]>('mcp_get_server_status');
  },

  /** Entries of the global and the given projects' `mcp.json` files that could
   *  not be loaded (unknown transport, wrong value type, unparsable file), with
   *  the reason. The valid entries of the same files still load. */
  async mcpConfigProblems(projectPaths: string[]): Promise<McpConfigProblemIpc[]> {
    return await invoke<McpConfigProblemIpc[]>('mcp_config_problems', { projectPaths });
  },

  // --- File-backed store (store.rs) ---

  /** Batch-read multiple `~/.notesage/state/<key>.json` files in one IPC call.
   *  Missing keys are omitted from the result map. */
  async storeReadBatch(keys: string[]): Promise<Record<string, string>> {
    return await invoke<Record<string, string>>('store_read_batch', { keys });
  },
};
