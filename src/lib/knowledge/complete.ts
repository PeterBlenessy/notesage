import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { Connection } from "@/lib/ai/connections";
import { resolveConnectionCredentials } from "@/lib/ai/credentials";
import { ensureAcpAgent, getAcpAgent } from "@/lib/ai/acp-agent-state";
import {
  hasSessionCapability,
  type AcpAgentCapabilities,
  type AcpPermissionRequestPayload,
  type AcpSessionUpdatePayload,
} from "@/lib/ai/acp-utils";
import { newStreamId, streamEvent } from "@/lib/ai/stream-events";
import { tauriApi } from "@/lib/tauri";

/**
 * One prompt in, one answer out, with no chat around it.
 *
 * The background digest is not a conversation and must not behave like one.
 * The existing agent-task path resumes the ACTIVE conversation's agent session
 * and writes the session id back onto it, which is right for a delegated
 * comment and wrong here: an Inbox article would be read into whatever the
 * user is chatting about, and their conversation would be left pointing at
 * the digest's session. So this talks to the provider directly:
 *
 * - API-key and local connections: a single `ai_chat_stream` call on its own
 *   stream id, no tools, no web search.
 * - Agent connections (ACP): a dedicated agent process under its own registry
 *   key and a NEW session per call, closed afterwards. Every tool permission
 *   request is refused — the document is in the prompt, the answer needs
 *   nothing from disk or the network.
 *
 * Copilot's language server is not supported: it has no single-turn call that
 * is separate from its conversation state.
 */

/** Registry key of the agent process that digests. Never a conversation id. */
export const KNOWLEDGE_AGENT_KEY = "__knowledge__";

/** A call that has not answered by now is abandoned, so one stuck document
 *  cannot hold the queue for the rest of the session. */
export const COMPLETE_TIMEOUT_MS = 4 * 60 * 1000;

/** Room for twenty claims with quotes; connections configured lower are raised. */
const MIN_ANSWER_TOKENS = 4096;

const SYSTEM_MESSAGE =
  "You extract structured knowledge from a single document and reply with one JSON object only.";

export class UnsupportedConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedConnectionError";
  }
}

/** Whether `connection` can run a digest at all. */
export function canDigestWith(connection: Connection): boolean {
  if (connection.authMethod !== "agent_managed") return true;
  const credentials = connection.credentials;
  return !("agentBinary" in credentials && credentials.agentBinary === "copilot-language-server");
}

/** The label stored on a record, so a digest says what produced it. */
export function connectionModelLabel(connection: Connection, modelOverride?: string): string {
  const model = modelOverride ?? connection.config?.model;
  return model ? `${connection.label} / ${model}` : connection.label;
}

export interface CompleteOptions {
  /** A directory the agent process may be started in (ACP only). */
  workDir: string;
  /** The model chosen for the use case in Settings, when it differs from the
   *  connection's own. Direct connections only: an agent picks its own. */
  model?: string;
  timeoutMs?: number;
  /** What the model is told it is doing, where the provider takes a system
   *  message (direct connections). Defaults to the digest's. */
  system?: string;
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number, onTimeout: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout();
      reject(new Error("The model did not answer in time."));
    }, timeoutMs);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

async function completeDirect(
  prompt: string,
  connection: Connection,
  model: string | undefined,
  timeoutMs: number,
  system: string,
): Promise<string> {
  const resolved = resolveConnectionCredentials(connection, model);
  if (!resolved) throw new UnsupportedConnectionError("This connection cannot be called directly.");

  const streamId = newStreamId();
  let collected = "";
  let finish: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const unlistenChunk = await listen<string>(streamEvent("ai-stream-chunk", streamId), (event) => {
    collected += event.payload;
  });
  const unlistenDone = await listen(streamEvent("ai-stream-done", streamId), () => finish());

  try {
    const call = invoke("ai_chat_stream", {
      messages: [
        { role: "system", content: system },
        { role: "user", content: prompt },
      ],
      provider: resolved.provider,
      connectionId: resolved.connectionId,
      ollamaUrl: resolved.ollamaUrl ?? null,
      webSearchEnabled: false,
      tools: null,
      model: resolved.config?.model ?? null,
      // Extraction, not writing: the same document should give the same claims.
      temperature: 0,
      maxTokens: Math.max(resolved.config?.maxTokens ?? 0, MIN_ANSWER_TOKENS),
      baseUrl: resolved.config?.baseUrl ?? null,
      // Honoured by the providers that constrain output (local, Ollama,
      // OpenAI-compatible); ignored by the others, which the parser allows for.
      responseFormat: { type: "json_object" },
      streamId,
    }).then(() => done);
    await withTimeout(call, timeoutMs, () => {
      void invoke("ai_chat_stream_cancel", { streamId }).catch(() => {
        // Expected: the stream may have ended on its own.
      });
    });
    return collected;
  } finally {
    unlistenChunk();
    unlistenDone();
  }
}

async function completeAcp(
  prompt: string,
  connection: Connection,
  workDir: string,
  timeoutMs: number,
): Promise<string> {
  const instanceId = await ensureAcpAgent(connection, workDir, [workDir], "knowledge", {
    conversationId: KNOWLEDGE_AGENT_KEY,
    role: "task",
  });
  // Always a new session, with no MCP servers: nothing carries over from one
  // document to the next, and nothing from the user's chats reaches this one.
  const session = await tauriApi.acpSessionNew(instanceId, workDir, null);
  const sessionId = session.session_id;

  let collected = "";
  const unlistenUpdate = await listen<AcpSessionUpdatePayload>("acp-session-update", (event) => {
    if (event.payload.instanceId !== instanceId || event.payload.sessionId !== sessionId) return;
    const { update } = event.payload;
    if (update.sessionUpdate !== "agent_message_chunk") return;
    const content = Array.isArray(update.content) ? undefined : update.content;
    if (content?.type === "text" && content.text) collected += content.text;
  });
  const unlistenPermission = await listen<AcpPermissionRequestPayload>("acp-permission-request", (event) => {
    if (event.payload.instanceId !== instanceId || event.payload.sessionId !== sessionId) return;
    tauriApi.acpPermissionRespond(instanceId, event.payload.requestId, null).catch(() => {
      // Expected: the request may already be gone.
    });
  });

  try {
    const stopReason = await withTimeout(tauriApi.acpSessionPrompt(instanceId, sessionId, prompt), timeoutMs, () => {
      tauriApi.acpSessionCancel(instanceId, sessionId).catch(() => {
        // Expected: the turn may have just ended.
      });
    });
    if (stopReason === "refusal") throw new Error("The model declined to read this document.");
    if (stopReason === "max_tokens") throw new Error("The model ran out of room before finishing its answer.");
    return collected;
  } finally {
    unlistenUpdate();
    unlistenPermission();
    const capabilities = (getAcpAgent(KNOWLEDGE_AGENT_KEY)?.capabilities ?? null) as AcpAgentCapabilities | null;
    if (hasSessionCapability(capabilities, "close")) {
      tauriApi.acpSessionClose(instanceId, sessionId).catch(() => {
        // Expected: best-effort cleanup.
      });
    }
  }
}

/** Send `prompt` to `connection` once and return the whole answer as text. */
export async function completeOnce(
  prompt: string,
  connection: Connection,
  { workDir, model, timeoutMs = COMPLETE_TIMEOUT_MS, system = SYSTEM_MESSAGE }: CompleteOptions,
): Promise<string> {
  if (!canDigestWith(connection)) {
    throw new UnsupportedConnectionError(
      "Copilot's language server cannot process documents in the background. Route Agent Tasks to another connection.",
    );
  }
  if (connection.authMethod === "agent_managed") return completeAcp(prompt, connection, workDir, timeoutMs);
  return completeDirect(prompt, connection, model, timeoutMs, system);
}
