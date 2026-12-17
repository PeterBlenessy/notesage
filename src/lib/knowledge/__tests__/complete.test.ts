// @vitest-environment jsdom
import "@/test/tauri-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { emitMockEvent, setMockInvokeHandler } from "@/test/tauri-mock";
import type { Connection } from "@/lib/ai/connections";

const ensureAcpAgent = vi.fn(async () => "instance-1");
const getAcpAgent = vi.fn(() => ({ capabilities: { sessionCapabilities: { close: {} } } }));
vi.mock("@/lib/ai/acp-agent-state", () => ({
  ensureAcpAgent: (...args: unknown[]) => ensureAcpAgent(...(args as [])),
  getAcpAgent: (...args: unknown[]) => getAcpAgent(...(args as [])),
}));

import {
  canDigestWith,
  completeOnce,
  connectionModelLabel,
  KNOWLEDGE_AGENT_KEY,
  UnsupportedConnectionError,
} from "@/lib/knowledge/complete";

const apiKey = {
  id: "c1",
  provider: "openai",
  authMethod: "api_key",
  label: "OpenAI",
  credentials: { type: "api_key", apiKey: "stored" },
  config: { model: "gpt-x", temperature: 0.7, maxTokens: 1024 },
} as unknown as Connection;

const agent = {
  id: "c2",
  provider: "anthropic",
  authMethod: "agent_managed",
  label: "Claude Code",
  credentials: { type: "agent_managed", agentBinary: "claude-code-acp" },
} as unknown as Connection;

const copilot = {
  id: "c3",
  provider: "copilot",
  authMethod: "agent_managed",
  label: "Copilot",
  credentials: { type: "agent_managed", agentBinary: "copilot-language-server" },
} as unknown as Connection;

describe("completeOnce — a connection called directly", () => {
  it("sends one prompt with no tools and returns the streamed answer", async () => {
    let seen: Record<string, unknown> = {};
    setMockInvokeHandler("ai_chat_stream", (args) => {
      seen = args ?? {};
      const streamId = String(seen.streamId);
      emitMockEvent(`ai-stream-chunk:${streamId}`, '{"summary":');
      emitMockEvent(`ai-stream-chunk:${streamId}`, '"x"}');
      emitMockEvent(`ai-stream-done:${streamId}`, null);
      return undefined;
    });

    const answer = await completeOnce("PROMPT", apiKey, { workDir: "/lib/Inbox" });

    expect(answer).toBe('{"summary":"x"}');
    expect(seen.tools).toBeNull();
    expect(seen.webSearchEnabled).toBe(false);
    // Extraction: deterministic, and room for the whole answer even when the
    // connection is configured for short chat replies.
    expect(seen.temperature).toBe(0);
    expect(seen.maxTokens).toBe(4096);
    expect(seen.model).toBe("gpt-x");
    const messages = seen.messages as Array<{ role: string; content: string }>;
    expect(messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect(messages[1].content).toBe("PROMPT");
  });

  it("ignores another stream's chunks", async () => {
    setMockInvokeHandler("ai_chat_stream", (args) => {
      const streamId = String(args?.streamId);
      emitMockEvent("ai-stream-chunk:someone-else", "chat text");
      emitMockEvent(`ai-stream-chunk:${streamId}`, "mine");
      emitMockEvent(`ai-stream-done:${streamId}`, null);
      return undefined;
    });
    expect(await completeOnce("P", apiKey, { workDir: "/w" })).toBe("mine");
  });

  it("gives up, and cancels the stream, when no answer comes", async () => {
    const cancelled: string[] = [];
    setMockInvokeHandler("ai_chat_stream", () => undefined); // never signals done
    setMockInvokeHandler("ai_chat_stream_cancel", (args) => {
      cancelled.push(String(args?.streamId));
      return undefined;
    });
    await expect(completeOnce("P", apiKey, { workDir: "/w", timeoutMs: 20 })).rejects.toThrow(/did not answer/);
    expect(cancelled).toHaveLength(1);
  });

  it("passes a provider error on", async () => {
    setMockInvokeHandler("ai_chat_stream", () => {
      throw new Error("401 unauthorized");
    });
    await expect(completeOnce("P", apiKey, { workDir: "/w" })).rejects.toThrow("401 unauthorized");
  });
});

describe("completeOnce — an agent connection", () => {
  const calls: string[] = [];

  beforeEach(() => {
    calls.length = 0;
    ensureAcpAgent.mockClear();
    setMockInvokeHandler("acp_session_new", (args) => {
      calls.push(`new:${JSON.stringify(args?.mcpServers ?? null)}`);
      return { session_id: "s-new" };
    });
    setMockInvokeHandler("acp_session_close", (args) => {
      calls.push(`close:${String(args?.sessionId)}`);
      return undefined;
    });
    setMockInvokeHandler("acp_permission_respond", (args) => {
      calls.push(`permission:${String(args?.requestId)}:${String(args?.optionId)}`);
      return undefined;
    });
  });

  it("uses its own agent and a new session, refuses tools, and closes the session", async () => {
    setMockInvokeHandler("acp_session_prompt", (args) => {
      const base = { instanceId: "instance-1", sessionId: "s-new" };
      // Another session on the same agent process must not leak in.
      emitMockEvent("acp-session-update", {
        instanceId: "instance-1",
        sessionId: "the-users-chat",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "chat " } },
      });
      emitMockEvent("acp-permission-request", { ...base, requestId: "r1", toolCall: {}, options: [] });
      emitMockEvent("acp-session-update", {
        ...base,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: '{"ok":' } },
      });
      emitMockEvent("acp-session-update", {
        ...base,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "true}" } },
      });
      expect(args?.sessionId).toBe("s-new");
      return "end_turn";
    });

    const answer = await completeOnce("PROMPT", agent, { workDir: "/lib/Inbox" });

    expect(answer).toBe('{"ok":true}');
    // Never the active conversation's agent.
    expect(ensureAcpAgent).toHaveBeenCalledWith(agent, "/lib/Inbox", ["/lib/Inbox"], "knowledge", {
      conversationId: KNOWLEDGE_AGENT_KEY,
      role: "task",
    });
    await vi.waitFor(() => expect(calls).toContain("close:s-new"));
    expect(calls).toContain("new:null");
    expect(calls).toContain("permission:r1:null");
  });

  it("treats a refusal as a failure, not an empty answer", async () => {
    setMockInvokeHandler("acp_session_prompt", () => "refusal");
    await expect(completeOnce("P", agent, { workDir: "/w" })).rejects.toThrow(/declined/);
  });
});

describe("which connections can digest", () => {
  it("refuses Copilot's language server and says what to do", async () => {
    expect(canDigestWith(copilot)).toBe(false);
    expect(canDigestWith(agent)).toBe(true);
    expect(canDigestWith(apiKey)).toBe(true);
    await expect(completeOnce("P", copilot, { workDir: "/w" })).rejects.toBeInstanceOf(UnsupportedConnectionError);
  });

  it("labels a digest with the connection and its model", () => {
    expect(connectionModelLabel(apiKey)).toBe("OpenAI / gpt-x");
    expect(connectionModelLabel(agent)).toBe("Claude Code");
  });
});

describe("completeOnce — the model chosen for the use case", () => {
  it("overrides the connection's own model on a direct call", async () => {
    let model: unknown;
    setMockInvokeHandler("ai_chat_stream", (args) => {
      model = args?.model;
      emitMockEvent(`ai-stream-done:${String(args?.streamId)}`, null);
      return undefined;
    });
    await completeOnce("P", apiKey, { workDir: "/w", model: "gpt-small" });
    expect(model).toBe("gpt-small");
    expect(connectionModelLabel(apiKey, "gpt-small")).toBe("OpenAI / gpt-small");
  });
});
