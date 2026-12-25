// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import '@/test/tauri-mock';
import { setMockInvokeHandler, emitMockEvent, getListenerCount } from '@/test/tauri-mock';
import { renderHook, act } from '@testing-library/react';
import { useDirectApiChat } from '@/hooks/useDirectApiChat';
import { useSettingsStore } from '@/stores/settings-store';
import { useSkillStore } from '@/stores/skill-store';
import { useChatStore } from '@/stores/chat-store';
import { usePermissionStore, NO_PROJECT_SCOPE } from '@/stores/permission-store';
import { knowledgeAskTier, rememberKnowledgeAsk } from '@/lib/knowledge/ask-permission';
import { useToolPermissionStore } from '@/stores/tool-permission-store';
import { invoke } from '@tauri-apps/api/core';
import { streamEvent } from '@/lib/ai/stream-events';
import { useSessionRunStore } from '@/stores/session-run-store';
import { useLocalAIStore } from '@/stores/local-ai-store';
import { useFlagStore } from '@/stores/flag-store';
import type { ChatMessage } from '@/lib/ai/types';
import type { ResolvedCredentials } from '@/lib/ai/credentials';

// The hook generates a unique per-request streamId and emits/listens on
// `<event>:<streamId>`. Each ai_chat_stream mock captures it so emits and
// listener-count assertions target the matching channel.
let lastStreamId = '';
const sidOf = (args: unknown): string => String((args as { streamId?: string })?.streamId ?? '');

// ---------------------------------------------------------------------------
// Mock AI provider
// ---------------------------------------------------------------------------

vi.mock('@/lib/ai', () => ({
  getAIProvider: vi.fn(() => ({
    name: 'anthropic',
    generateText: vi.fn(async () => 'mock response'),
    chat: vi.fn(async () => 'mock response'),
  })),
}));

vi.mock('@/lib/ai/errors', () => ({
  friendlyAIError: vi.fn((e: unknown) => String(e)),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const defaultResolved: ResolvedCredentials = {
  provider: 'anthropic',
  connectionId: 'conn-test',
  ollamaUrl: undefined,
  config: undefined,
};

function renderDirectApiChat(overrides: Partial<ResolvedCredentials> = {}) {
  return renderHook(() =>
    useDirectApiChat({
      resolved: { ...defaultResolved, ...overrides },
      effectiveConnection: null,
      buildComposedSystemMessage: () => 'system',
      composedSystemMessage: 'system',
      localSystemMessage: 'local system',
    })
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('useDirectApiChat — tool calling', () => {
  beforeEach(() => {
    useSettingsStore.setState({ toolCallingEnabled: true, chatHistoryLimit: 0 });
    useSkillStore.setState({ skills: [], enabledOverrides: {}, agents: [], activeAgentName: 'general-assistant', agentEnabledOverrides: {} });
    // Not `clearMessages()`: that deletes only the ACTIVE conversation, so
    // conversations left behind by ANOTHER test file survive — and these tests
    // index `conversations[0]`, which then points at a stale conversation with
    // no activities on it. chat-store is persisted, so the leak is real across
    // files and only order decided whether it bit (#736).
    useChatStore.setState({ conversations: [], activeConversationId: null });

    setMockInvokeHandler('ai_chat_stream', async (args) => { lastStreamId = sidOf(args);
      setTimeout(() => emitMockEvent(streamEvent('ai-stream-done', lastStreamId), null), 0);
    });
    vi.mocked(invoke).mockClear();
  });

  it('passes built-in tools when toolCallingEnabled is true', async () => {
    const { result } = renderDirectApiChat();

    await act(async () => {
      await result.current.sendChatMessage('hello', []);
    });

    const invokeCall = vi.mocked(invoke).mock.calls.find(
      ([cmd]) => cmd === 'ai_chat_stream'
    );
    expect(invokeCall).toBeDefined();
    const args = invokeCall![1] as Record<string, unknown>;
    expect(args.tools).toBeDefined();
    expect(args.tools).not.toBeNull();

    const tools = args.tools as Array<{ name: string }>;
    // 10 built-in tools always present (6 original + 4 document tools)
    expect(tools).toHaveLength(10);
    expect(tools.map((t) => t.name)).toContain('read_file');
    expect(tools.map((t) => t.name)).toContain('write_file');
    expect(tools.map((t) => t.name)).toContain('read_skill_content');
    expect(tools.map((t) => t.name)).toContain('execute_skill_script');
    expect(tools.map((t) => t.name)).toContain('list_directory');
    expect(tools.map((t) => t.name)).toContain('web_search');
    expect(tools.map((t) => t.name)).toContain('add_comments');
    expect(tools.map((t) => t.name)).toContain('list_comments');
    expect(tools.map((t) => t.name)).toContain('resolve_comments');
    expect(tools.map((t) => t.name)).toContain('generate_pptx');
  });

  it('does not pass tools when toolCallingEnabled is false', async () => {
    useSettingsStore.setState({ toolCallingEnabled: false });

    const { result } = renderDirectApiChat();

    await act(async () => {
      await result.current.sendChatMessage('hello', []);
    });

    const invokeCall = vi.mocked(invoke).mock.calls.find(
      ([cmd]) => cmd === 'ai_chat_stream'
    );
    expect(invokeCall).toBeDefined();
    const args = invokeCall![1] as Record<string, unknown>;
    expect(args.tools).toBeNull();
  });

  it('sends all tools regardless of agent allowed_tools', async () => {
    useSkillStore.setState({
      skills: [],
      agents: [
        {
          name: 'restricted-agent',
          description: 'An agent with allowed_tools set',
          path: '/agents/restricted',
          source: 'notesage-global',
          allowed_tools: ['read_file'],
        },
      ],
      activeAgentName: 'restricted-agent',
    });

    const { result } = renderDirectApiChat();

    await act(async () => {
      await result.current.sendChatMessage('hello', []);
    });

    const invokeCall = vi.mocked(invoke).mock.calls.find(
      ([cmd]) => cmd === 'ai_chat_stream'
    );
    expect(invokeCall).toBeDefined();
    const args = invokeCall![1] as Record<string, unknown>;
    const tools = args.tools as Array<{ name: string }>;
    // All built-in tools available — user controls access via permission system
    expect(tools.length).toBeGreaterThanOrEqual(6);
    expect(tools.some((t) => t.name === 'read_file')).toBe(true);
    expect(tools.some((t) => t.name === 'web_search')).toBe(true);
  });
});

describe('useDirectApiChat — listener lifecycle (#9, #15)', () => {
  beforeEach(() => {
    useSettingsStore.setState({ toolCallingEnabled: false, chatHistoryLimit: 0 });
    useSkillStore.setState({ skills: [], enabledOverrides: {}, agents: [], activeAgentName: 'general-assistant', agentEnabledOverrides: {} });
    // Not `clearMessages()`: that deletes only the ACTIVE conversation, so
    // conversations left behind by ANOTHER test file survive — and these tests
    // index `conversations[0]`, which then points at a stale conversation with
    // no activities on it. chat-store is persisted, so the leak is real across
    // files and only order decided whether it bit (#736).
    useChatStore.setState({ conversations: [], activeConversationId: null });
    vi.mocked(invoke).mockClear();
  });

  it('cleans up all listeners when ai-stream-done fires', async () => {
    // ai_chat_stream resolves immediately; done event fires in the next tick
    setMockInvokeHandler('ai_chat_stream', async (args) => { lastStreamId = sidOf(args);
      setTimeout(() => emitMockEvent(streamEvent('ai-stream-done', lastStreamId), null), 0);
    });

    const { result } = renderDirectApiChat();

    await act(async () => {
      await result.current.sendChatMessage('hello', []);
    });

    // Allow any pending microtasks/timers to flush
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });

    // All listeners should be cleaned up after done
    expect(getListenerCount(streamEvent('ai-stream-chunk', lastStreamId))).toBe(0);
    expect(getListenerCount(streamEvent('ai-stream-thinking-chunk', lastStreamId))).toBe(0);
    expect(getListenerCount(streamEvent('ai-stream-done', lastStreamId))).toBe(0);
    expect(getListenerCount(streamEvent('ai-tool-use', lastStreamId))).toBe(0);
    expect(getListenerCount(streamEvent('ai-citation', lastStreamId))).toBe(0);
    expect(getListenerCount(streamEvent('ai-tool-call', lastStreamId))).toBe(0);
    expect(getListenerCount(streamEvent('ai-tool-calls-done', lastStreamId))).toBe(0);
  });

  it('ignores stream events after cancel (#15)', async () => {
    // Stream that never auto-completes — we'll cancel manually
    setMockInvokeHandler('ai_chat_stream', async (args) => { lastStreamId = sidOf(args); });

    const { result } = renderDirectApiChat();

    await act(async () => {
      void result.current.sendChatMessage('hello', []);
    });

    // Cancel immediately
    act(() => {
      result.current.cancelDirectChat();
    });

    // Now emit events — they should be ignored (cancelled flag)
    emitMockEvent(streamEvent('ai-stream-chunk', lastStreamId), 'late chunk');
    emitMockEvent(streamEvent('ai-stream-thinking-chunk', lastStreamId), 'late thinking');

    // All listeners should be cleaned up
    expect(getListenerCount(streamEvent('ai-stream-chunk', lastStreamId))).toBe(0);
    expect(getListenerCount(streamEvent('ai-stream-done', lastStreamId))).toBe(0);
  });

  it('ai-stream-done is registered atomically with other listeners (#9)', async () => {
    // Emit done synchronously inside ai_chat_stream to simulate race
    setMockInvokeHandler('ai_chat_stream', async (args) => { lastStreamId = sidOf(args);
      emitMockEvent(streamEvent('ai-stream-done', lastStreamId), null);
    });

    const { result } = renderDirectApiChat();

    await act(async () => {
      await result.current.sendChatMessage('hello', []);
    });

    // Done fired synchronously with invoke — should still clean up
    expect(getListenerCount(streamEvent('ai-stream-chunk', lastStreamId))).toBe(0);
    expect(getListenerCount(streamEvent('ai-stream-done', lastStreamId))).toBe(0);
  });
});

describe('useDirectApiChat — error handling (#17)', () => {
  beforeEach(() => {
    useSettingsStore.setState({ toolCallingEnabled: false, chatHistoryLimit: 0 });
    useSkillStore.setState({ skills: [], enabledOverrides: {}, agents: [], activeAgentName: 'general-assistant', agentEnabledOverrides: {} });
    // `clearMessages()` deletes only the ACTIVE conversation, so a sibling
    // test's conversation can survive as `conversations[0]` — which is exactly
    // what the assertion below reads. Clear the list outright.
    useChatStore.setState({ conversations: [], activeConversationId: null });
    // Not `clearMessages()`: that deletes only the ACTIVE conversation, so
    // conversations left behind by ANOTHER test file survive — and these tests
    // index `conversations[0]`, which then points at a stale conversation with
    // no activities on it. chat-store is persisted, so the leak is real across
    // files and only order decided whether it bit (#736).
    useChatStore.setState({ conversations: [], activeConversationId: null });
    vi.mocked(invoke).mockClear();
  });

  it('sets isError on assistant message when stream fails', async () => {
    setMockInvokeHandler('ai_chat_stream', async (args) => { lastStreamId = sidOf(args);
      throw new Error('Network timeout');
    });

    const { result } = renderDirectApiChat();

    await act(async () => {
      await result.current.sendChatMessage('hello', []);
    });

    const conv = useChatStore.getState().conversations[0];
    const assistantMsg = conv?.messages.find((m) => m.role === 'assistant');
    expect(assistantMsg).toBeDefined();
    expect(assistantMsg!.isError).toBe(true);
    expect(assistantMsg!.content).toBeTruthy();
  });
});

describe('useDirectApiChat — concurrent streams', () => {
  beforeEach(() => {
    useSettingsStore.setState({ toolCallingEnabled: false, chatHistoryLimit: 0 });
    useSkillStore.setState({ skills: [], enabledOverrides: {}, agents: [], activeAgentName: 'general-assistant', agentEnabledOverrides: {} });
    // Not `clearMessages()`: that deletes only the ACTIVE conversation, so
    // conversations left behind by ANOTHER test file survive — and these tests
    // index `conversations[0]`, which then points at a stale conversation with
    // no activities on it. chat-store is persisted, so the leak is real across
    // files and only order decided whether it bit (#736).
    useChatStore.setState({ conversations: [], activeConversationId: null });
    vi.mocked(invoke).mockClear();
  });

  it('cancel then re-send cleans up first stream before starting second', async () => {
    // First stream that never auto-completes
    setMockInvokeHandler('ai_chat_stream', async (args) => { lastStreamId = sidOf(args); });

    const { result } = renderDirectApiChat();

    // Send first message (will hang open)
    await act(async () => {
      await result.current.sendChatMessage('first message', []);
    });

    // Listeners should be active for the first stream
    expect(getListenerCount(streamEvent('ai-stream-chunk', lastStreamId))).toBeGreaterThan(0);

    // Cancel the first stream explicitly
    act(() => {
      result.current.cancelDirectChat();
    });

    // First stream's listeners should be cleaned up
    expect(getListenerCount(streamEvent('ai-stream-chunk', lastStreamId))).toBe(0);
    expect(getListenerCount(streamEvent('ai-stream-done', lastStreamId))).toBe(0);

    // Now send a second message with a completing stream
    const invokeCountBefore = vi.mocked(invoke).mock.calls.length;
    setMockInvokeHandler('ai_chat_stream', async (args) => { lastStreamId = sidOf(args);
      emitMockEvent(streamEvent('ai-stream-done', lastStreamId), null);
    });

    await act(async () => {
      await result.current.sendChatMessage('second message', []);
    });

    // Verify invoke was actually called for the second message
    const invokeCountAfter = vi.mocked(invoke).mock.calls.length;
    expect(invokeCountAfter).toBeGreaterThan(invokeCountBefore);

    // Second stream also cleaned up after done (emitted synchronously)
    expect(getListenerCount(streamEvent('ai-stream-chunk', lastStreamId))).toBe(0);
    expect(getListenerCount(streamEvent('ai-stream-done', lastStreamId))).toBe(0);
  });

  it('two conversations stream concurrently without cross-contamination (task #3)', async () => {
    // Both streams hang open; capture each send's streamId in order.
    const streamIds: string[] = [];
    setMockInvokeHandler('ai_chat_stream', async (args) => { streamIds.push(sidOf(args)); });

    const { result } = renderDirectApiChat();
    const assistantTs = (convId: string): number =>
      useChatStore.getState().conversations.find((c) => c.id === convId)!
        .messages.find((m) => m.role === 'assistant')!.timestamp ?? 0;
    const textOf = (convId: string, ts: number) => {
      const msg = useChatStore.getState().conversations.find((c) => c.id === convId)!
        .messages.find((m) => m.timestamp === ts)!;
      return (msg.segments ?? []).filter((s) => s.type === 'text')
        .map((s) => (s as { content: string }).content).join('');
    };

    // Conversation A — send, then it becomes the BACKGROUND once B opens.
    const a = useChatStore.getState().createConversation({ title: 'A' });
    await act(async () => { await result.current.sendChatMessage('a-msg', []); });
    const aTs = assistantTs(a);

    // Conversation B — now the foreground.
    const b = useChatStore.getState().createConversation({ title: 'B' });
    await act(async () => { await result.current.sendChatMessage('b-msg', []); });
    const bTs = assistantTs(b);

    // Interleave chunks for both streams while B is foreground. A's chunk must
    // land on A's message, not on the active B. Segment writes are batched on
    // the 50 ms flush, so wait one interval before reading them.
    act(() => {
      emitMockEvent(streamEvent('ai-stream-chunk', streamIds[0]), 'alpha');
      emitMockEvent(streamEvent('ai-stream-chunk', streamIds[1]), 'beta');
      emitMockEvent(streamEvent('ai-stream-chunk', streamIds[0]), '-A');
      emitMockEvent(streamEvent('ai-stream-chunk', streamIds[1]), '-B');
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 80)); });

    expect(textOf(a, aTs)).toBe('alpha-A');
    expect(textOf(b, bTs)).toBe('beta-B');

    // Cancelling the foreground (B) leaves A's stream intact.
    act(() => { result.current.cancelDirectChat(b); });
    expect(getListenerCount(streamEvent('ai-stream-chunk', streamIds[0]))).toBeGreaterThan(0);
    expect(getListenerCount(streamEvent('ai-stream-chunk', streamIds[1]))).toBe(0);

    act(() => { result.current.cancelDirectChat(a); });
  });

  it('writes per-conversation run-state to session-run-store (task #4)', async () => {
    useSessionRunStore.setState({ runs: {}, foregroundConversationId: null });
    // Stream that completes on demand.
    setMockInvokeHandler('ai_chat_stream', async (args) => { lastStreamId = sidOf(args); });

    const { result } = renderDirectApiChat();
    const a = useChatStore.getState().createConversation({ title: 'A' });

    await act(async () => { await result.current.sendChatMessage('hi', []); });
    // Running while the stream is open, with the direct path recorded.
    expect(useSessionRunStore.getState().runs[a]?.status).toBe('running');
    expect(useSessionRunStore.getState().runs[a]?.path).toBe('direct');
    expect(useSessionRunStore.getState().runs[a]?.streamId).toBe(lastStreamId);

    // Completion clears the run.
    act(() => { emitMockEvent(streamEvent('ai-stream-done', lastStreamId), null); });
    expect(useSessionRunStore.getState().runs[a]).toBeUndefined();
  });

  it('marks the run errored when the stream invoke rejects (task #4)', async () => {
    useSessionRunStore.setState({ runs: {}, foregroundConversationId: null });
    setMockInvokeHandler('ai_chat_stream', async () => { throw new Error('boom'); });

    const { result } = renderDirectApiChat();
    const a = useChatStore.getState().createConversation({ title: 'A' });

    await act(async () => { await result.current.sendChatMessage('hi', []); });
    expect(useSessionRunStore.getState().runs[a]?.status).toBe('error');
  });
});

describe('useDirectApiChat — abort mid-stream', () => {
  beforeEach(() => {
    useSettingsStore.setState({ toolCallingEnabled: false, chatHistoryLimit: 0 });
    useSkillStore.setState({ skills: [], enabledOverrides: {}, agents: [], activeAgentName: 'general-assistant', agentEnabledOverrides: {} });
    // Not `clearMessages()`: that deletes only the ACTIVE conversation, so
    // conversations left behind by ANOTHER test file survive — and these tests
    // index `conversations[0]`, which then points at a stale conversation with
    // no activities on it. chat-store is persisted, so the leak is real across
    // files and only order decided whether it bit (#736).
    useChatStore.setState({ conversations: [], activeConversationId: null });
    vi.mocked(invoke).mockClear();
  });

  it('stops processing chunks after cancelDirectChat is called', async () => {
    // Stream that never auto-completes
    setMockInvokeHandler('ai_chat_stream', async (args) => { lastStreamId = sidOf(args); });

    const { result } = renderDirectApiChat();

    await act(async () => {
      void result.current.sendChatMessage('hello', []);
    });

    // Emit a few chunks before cancelling
    act(() => {
      emitMockEvent(streamEvent('ai-stream-chunk', lastStreamId), 'chunk1 ');
      emitMockEvent(streamEvent('ai-stream-chunk', lastStreamId), 'chunk2 ');
    });

    // Cancel mid-stream
    act(() => {
      result.current.cancelDirectChat();
    });

    // All listeners should be cleaned up
    expect(getListenerCount(streamEvent('ai-stream-chunk', lastStreamId))).toBe(0);
    expect(getListenerCount(streamEvent('ai-stream-done', lastStreamId))).toBe(0);
    expect(getListenerCount(streamEvent('ai-stream-thinking-chunk', lastStreamId))).toBe(0);
    expect(getListenerCount(streamEvent('ai-tool-call', lastStreamId))).toBe(0);

    // Late chunks should be no-ops (no crash, no state update)
    act(() => {
      emitMockEvent(streamEvent('ai-stream-chunk', lastStreamId), 'late chunk after cancel');
    });
  });
});

describe('useDirectApiChat — approvalMode on activities (task #22)', () => {
  beforeEach(() => {
    useSettingsStore.setState({
      toolCallingEnabled: true,
      chatHistoryLimit: 0,
      requireAllToolConfirmations: false,
    });
    useSkillStore.setState({ skills: [], enabledOverrides: {}, agents: [], activeAgentName: 'general-assistant', agentEnabledOverrides: {} });
    // Not `clearMessages()`: that deletes only the ACTIVE conversation, so
    // conversations left behind by ANOTHER test file survive — and these tests
    // index `conversations[0]`, which then points at a stale conversation with
    // no activities on it. chat-store is persisted, so the leak is real across
    // files and only order decided whether it bit (#736).
    useChatStore.setState({ conversations: [], activeConversationId: null });
    usePermissionStore.setState({
      requests: [],
      sessionAllowed: new Set(),
      alwaysAllowed: [],
      domainSessionAllowed: {},
      domainAlwaysAllowed: {},
      skillScriptSession: new Set(),
      skillScriptAlways: [],
      toolCallSession: new Set(),
      toolCallAlways: [],
    });
    useToolPermissionStore.setState({ pending: {} });
    // session-run-store persists run status, so a run left 'running' by another
    // test file makes a send park in the queue instead of streaming — the
    // assistant message exists but never gets its tool activity (#736).
    useSessionRunStore.setState({ runs: {}, foregroundConversationId: null });
    vi.mocked(invoke).mockClear();

    // Mock web_search tool call emit + result
    setMockInvokeHandler('web_search', async () => [
      { title: 'r1', url: 'https://example.com', snippet: 's1' },
    ]);
  });

  it('tags an auto-allowed tool activity with approvalMode="auto"', async () => {
    // Stream that emits a single tool_call on the FIRST invoke only, then done
    // on the continuation invoke — otherwise handleToolCalls re-invokes forever.
    let invokeCount = 0;
    // Emit only once the hook's listener EXISTS (#736).
    //
    // The hook registers its stream listeners and then awaits compaction before
    // invoking, so a `setTimeout(…, 0)` emit normally lands after they are
    // attached — but nothing guarantees it, and under a full run it sometimes
    // fired first. The events were then dropped with no listener, the tool call
    // never ran, and the assistant message came back with no activities. Whether
    // it happened depended on how loaded the run was, which is why it looked
    // like file order.
    const emitWhenListening = async (fn: () => void) => {
      for (let i = 0; i < 50; i++) {
        if (getListenerCount(streamEvent('ai-tool-call', lastStreamId)) > 0) break;
        await new Promise((r) => setTimeout(r, 2));
      }
      fn();
    };
    setMockInvokeHandler('ai_chat_stream', async (args) => { lastStreamId = sidOf(args);
      invokeCount++;
      if (invokeCount === 1) {
        void emitWhenListening(() => {
          emitMockEvent(streamEvent('ai-tool-call', lastStreamId), {
            id: 'call-1',
            name: 'web_search',
            arguments: { query: 'cats' },
          });
          emitMockEvent(streamEvent('ai-tool-calls-done', lastStreamId), null);
        });
      } else {
        // Continuation turn — just end the stream.
        setTimeout(() => emitMockEvent(streamEvent('ai-stream-done', lastStreamId), null), 0);
      }
    });

    const { result } = renderDirectApiChat();
    await act(async () => {
      await result.current.sendChatMessage('search for cats', []);
    });
    // Allow microtasks + permission-store promise resolution
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });

    const conv = useChatStore.getState().conversations[0];
    const assistantMsg = conv?.messages.find((m) => m.role === 'assistant');
    expect(assistantMsg).toBeDefined();
    const toolActs = (assistantMsg!.activities ?? []).filter((a) => a.kind === 'tool_call');
    expect(toolActs.length).toBeGreaterThan(0);
    // Every auto-allowed activity row must be tagged 'auto'
    expect(toolActs.every((a) => a.approvalMode === 'auto')).toBe(true);
  });

  it('with requireAllToolConfirmations=true, previously auto-allowed tools hit the permission prompt', async () => {
    useSettingsStore.setState({ requireAllToolConfirmations: true });

    // The stream emits a single web_search tool_call. Because requireAllToolConfirmations
    // forces tier='none', the hook should await the permission promise — we detect this
    // by observing the pending state on useToolPermissionStore.
    setMockInvokeHandler('ai_chat_stream', async (args) => { lastStreamId = sidOf(args);
      setTimeout(() => {
        emitMockEvent(streamEvent('ai-tool-call', lastStreamId), {
          id: 'call-1',
          name: 'web_search',
          arguments: { query: 'cats' },
        });
        emitMockEvent(streamEvent('ai-tool-calls-done', lastStreamId), null);
      }, 0);
    });

    const { result } = renderDirectApiChat();
    // Send without awaiting — pending permission never resolves in this test.
    await act(async () => {
      void result.current.sendChatMessage('search for cats', []);
    });
    // Allow the tool_call event and microtasks to settle so setPending fires.
    await act(async () => { await new Promise((r) => setTimeout(r, 80)); });

    // Per-conversation map (review #4) — exactly one request pending here.
    const pendingMap = useToolPermissionStore.getState().pending;
    const pending = Object.values(pendingMap)[0] ?? null;
    expect(pending).not.toBeNull();
    expect(pending!.name).toBe('web_search');

    // Clean up — cancel so the pending promise doesn't leak across tests.
    act(() => {
      result.current.cancelDirectChat();
    });
  });
});

describe('useDirectApiChat — network timeout error', () => {
  beforeEach(() => {
    useSettingsStore.setState({ toolCallingEnabled: false, chatHistoryLimit: 0 });
    useSkillStore.setState({ skills: [], enabledOverrides: {}, agents: [], activeAgentName: 'general-assistant', agentEnabledOverrides: {} });
    // Not `clearMessages()`: that deletes only the ACTIVE conversation, so
    // conversations left behind by ANOTHER test file survive — and these tests
    // index `conversations[0]`, which then points at a stale conversation with
    // no activities on it. chat-store is persisted, so the leak is real across
    // files and only order decided whether it bit (#736).
    useChatStore.setState({ conversations: [], activeConversationId: null });
    vi.mocked(invoke).mockClear();
  });

  it('surfaces network timeout on assistant message with isError', async () => {
    setMockInvokeHandler('ai_chat_stream', async (args) => { lastStreamId = sidOf(args);
      throw new Error('Network timeout');
    });

    const { result } = renderDirectApiChat();

    await act(async () => {
      await result.current.sendChatMessage('hello', []);
    });

    const conv = useChatStore.getState().conversations[0];
    const assistantMsg = conv?.messages.find((m) => m.role === 'assistant');
    expect(assistantMsg).toBeDefined();
    expect(assistantMsg!.isError).toBe(true);
    expect(assistantMsg!.content).toContain('Network timeout');

    // Listeners should be cleaned up even after error
    expect(getListenerCount(streamEvent('ai-stream-chunk', lastStreamId))).toBe(0);
    expect(getListenerCount(streamEvent('ai-stream-done', lastStreamId))).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Regression lock — task #10 resend/edit dialog needs message.connectionId
//
// Without connectionId on USER messages (not just assistant messages), the
// ChatPanel resend dialog never fires because the mismatch check short-
// circuits on the legacy-compat branch. Discovered 2026-04-20 in user
// testing: resend of a Codex-era message from a local-AI session sent
// silently with no dialog.
// ---------------------------------------------------------------------------

describe('useDirectApiChat — stamps connectionId on user messages (#10)', () => {
  beforeEach(() => {
    useSettingsStore.setState({ toolCallingEnabled: false, chatHistoryLimit: 0 });
    useSkillStore.setState({ skills: [], enabledOverrides: {}, agents: [], activeAgentName: 'general-assistant', agentEnabledOverrides: {} });
    // Not `clearMessages()`: that deletes only the ACTIVE conversation, so
    // conversations left behind by ANOTHER test file survive — and these tests
    // index `conversations[0]`, which then points at a stale conversation with
    // no activities on it. chat-store is persisted, so the leak is real across
    // files and only order decided whether it bit (#736).
    useChatStore.setState({ conversations: [], activeConversationId: null });
    setMockInvokeHandler('ai_chat_stream', async (args) => { lastStreamId = sidOf(args);
      setTimeout(() => emitMockEvent(streamEvent('ai-stream-done', lastStreamId), null), 0);
    });
  });

  it('stamps effectiveConnection.id on the user message', async () => {
    const { result } = renderHook(() =>
      useDirectApiChat({
        resolved: defaultResolved,
        effectiveConnection: {
          id: 'conn-openai-123',
          label: 'OpenAI',
          provider: 'openai',
          capabilities: ['interactive'],
        } as unknown as Parameters<typeof useDirectApiChat>[0]['effectiveConnection'],
        buildComposedSystemMessage: () => 'system',
        composedSystemMessage: 'system',
        localSystemMessage: 'local system',
      })
    );

    await act(async () => {
      await result.current.sendChatMessage('hello', []);
    });

    const conv = useChatStore.getState().conversations.find(
      (c) => c.id === useChatStore.getState().activeConversationId
    );
    const userMsg = conv?.messages.find((m) => m.role === 'user');
    expect(userMsg?.connectionId).toBe('conn-openai-123');
  });
});

describe('useDirectApiChat — attachment activity log (task #30)', () => {
  beforeEach(() => {
    useSettingsStore.setState({ toolCallingEnabled: false, chatHistoryLimit: 0 });
    useSkillStore.setState({ skills: [], enabledOverrides: {}, agents: [], activeAgentName: 'general-assistant', agentEnabledOverrides: {} });
    // Not `clearMessages()`: that deletes only the ACTIVE conversation, so
    // conversations left behind by ANOTHER test file survive — and these tests
    // index `conversations[0]`, which then points at a stale conversation with
    // no activities on it. chat-store is persisted, so the leak is real across
    // files and only order decided whether it bit (#736).
    useChatStore.setState({ conversations: [], activeConversationId: null });

    setMockInvokeHandler('ai_chat_stream', async (args) => { lastStreamId = sidOf(args);
      setTimeout(() => emitMockEvent(streamEvent('ai-stream-done', lastStreamId), null), 0);
    });
    vi.mocked(invoke).mockClear();
  });

  it('logs one attachment activity per attachedFilePath on the user message', async () => {
    const { result } = renderDirectApiChat();

    await act(async () => {
      await result.current.sendChatMessage('hello', [], {
        attachedFilePaths: [
          '/workspace/project-A/notes.md',
          '/workspace/project-A/research.md',
        ],
      });
    });

    const conv = useChatStore.getState().conversations.find(
      (c) => c.id === useChatStore.getState().activeConversationId
    );
    const userMsg = conv?.messages.find((m) => m.role === 'user');
    expect(userMsg).toBeDefined();
    const attachments = (userMsg!.activities ?? []).filter((a) => a.kind === 'attachment');
    expect(attachments).toHaveLength(2);
    expect(attachments[0]).toMatchObject({
      kind: 'attachment',
      label: 'notes.md',
      detail: '/workspace/project-A/notes.md',
      status: 'done',
    });
    expect(attachments[1]).toMatchObject({
      kind: 'attachment',
      label: 'research.md',
      detail: '/workspace/project-A/research.md',
      status: 'done',
    });
  });

  it('logs no attachments when attachedFilePaths is missing', async () => {
    const { result } = renderDirectApiChat();

    await act(async () => {
      await result.current.sendChatMessage('hello', []);
    });

    const conv = useChatStore.getState().conversations.find(
      (c) => c.id === useChatStore.getState().activeConversationId
    );
    const userMsg = conv?.messages.find((m) => m.role === 'user');
    expect(userMsg?.activities ?? []).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Deep-review batch1 finding #1 — Stop during a tool call must not spawn a
// zombie backend stream. `handleToolCalls` re-invoked `ai_chat_stream` after
// its awaits without checking the `cancelled` flag, and a pending tool-
// permission promise was orphaned by cleanup (a later click on the still-
// visible card resumed the loop and spawned an invisible provider stream).
// ---------------------------------------------------------------------------

describe('useDirectApiChat — cancel during tool loop (deep-review #1)', () => {
  const streamInvokeCount = () =>
    vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'ai_chat_stream').length;

  beforeEach(() => {
    useSettingsStore.setState({
      toolCallingEnabled: true,
      chatHistoryLimit: 0,
      requireAllToolConfirmations: false,
    });
    useSkillStore.setState({ skills: [], enabledOverrides: {}, agents: [], activeAgentName: 'general-assistant', agentEnabledOverrides: {} });
    // Not `clearMessages()`: that deletes only the ACTIVE conversation, so
    // conversations left behind by ANOTHER test file survive — and these tests
    // index `conversations[0]`, which then points at a stale conversation with
    // no activities on it. chat-store is persisted, so the leak is real across
    // files and only order decided whether it bit (#736).
    useChatStore.setState({ conversations: [], activeConversationId: null });
    usePermissionStore.setState({
      requests: [],
      sessionAllowed: new Set(),
      alwaysAllowed: [],
      domainSessionAllowed: {},
      domainAlwaysAllowed: {},
      skillScriptSession: new Set(),
      skillScriptAlways: [],
      toolCallSession: new Set(),
      toolCallAlways: [],
    });
    useToolPermissionStore.setState({ pending: {} });
    setMockInvokeHandler('ai_chat_stream_cancel', async () => {});
    vi.mocked(invoke).mockClear();
  });

  it('cancel during a pending tool permission clears the request and blocks the continuation', async () => {
    // First invoke emits a write_file tool call (requires approval → the loop
    // blocks on the permission promise). Any continuation invoke would be the
    // zombie stream this test locks out. Intentionally does NOT touch the
    // shared `lastStreamId`: a stray done-emit timer leaked from a prior test
    // reads that global at fire time and would land on THIS stream's channel,
    // cancelling it mid-test (same flake the audit-C2 test documents).
    let sid = '';
    setMockInvokeHandler('ai_chat_stream', async (args) => { sid = sidOf(args);
      setTimeout(() => {
        emitMockEvent(streamEvent('ai-tool-call', sid), {
          id: 'call-1',
          name: 'write_file',
          arguments: { path: '/tmp/out.txt', content: 'x' },
        });
        emitMockEvent(streamEvent('ai-tool-calls-done', sid), null);
      }, 0);
    });

    const { result } = renderDirectApiChat();
    await act(async () => {
      void result.current.sendChatMessage('write a file', []);
    });
    // Let the tool_call event land and the permission card go pending.
    await act(async () => { await new Promise((r) => setTimeout(r, 80)); });

    const pendingMap = useToolPermissionStore.getState().pending;
    const pending = Object.values(pendingMap)[0] ?? null;
    expect(pending).not.toBeNull();
    // Capture the resolve as the orphaned card's click handler would hold it.
    const orphanedResolve = pending!.resolve;

    const invokesBeforeCancel = streamInvokeCount();
    expect(invokesBeforeCancel).toBe(1);

    act(() => {
      result.current.cancelDirectChat();
    });

    // Cancel must clear the pending permission (no dead card left behind).
    expect(Object.values(useToolPermissionStore.getState().pending)).toHaveLength(0);

    // A late click on the (formerly visible) card must NOT resume the loop —
    // cleanup already resolved the promise, so this is a settled-promise no-op.
    orphanedResolve('allow');
    await act(async () => { await new Promise((r) => setTimeout(r, 80)); });

    // No continuation ai_chat_stream (the zombie) and no tool execution.
    expect(streamInvokeCount()).toBe(invokesBeforeCancel);
    expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === 'write_file')).toBe(false);
  });

  it('cancel while a tool executes blocks the continuation invoke and finalizes segments', async () => {
    // Auto-allowed web_search whose execution we control — cancel lands while
    // `executeToolCall` is awaiting the backend.
    let resolveWebSearch: (v: unknown) => void = () => {};
    const webSearchPending = new Promise((resolve) => { resolveWebSearch = resolve; });
    setMockInvokeHandler('web_search', () => webSearchPending);
    // Local stream id — see the note in the previous test about the shared
    // `lastStreamId` flake.
    let sid = '';
    setMockInvokeHandler('ai_chat_stream', async (args) => { sid = sidOf(args);
      setTimeout(() => {
        emitMockEvent(streamEvent('ai-tool-call', sid), {
          id: 'call-1',
          name: 'web_search',
          arguments: { query: 'cats' },
        });
        emitMockEvent(streamEvent('ai-tool-calls-done', sid), null);
      }, 0);
    });

    const { result } = renderDirectApiChat();
    await act(async () => {
      void result.current.sendChatMessage('search for cats', []);
    });
    // Wait until the tool call is in flight (web_search invoked, unresolved).
    await act(async () => { await new Promise((r) => setTimeout(r, 80)); });
    expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === 'web_search')).toBe(true);
    expect(streamInvokeCount()).toBe(1);

    act(() => {
      result.current.cancelDirectChat();
    });

    // The tool result arrives AFTER cancel — the loop must bail, not continue.
    resolveWebSearch([{ title: 'r1', url: 'https://example.com', snippet: 's1' }]);
    await act(async () => { await new Promise((r) => setTimeout(r, 80)); });

    expect(streamInvokeCount()).toBe(1);

    // The cancel path left the message in a sane final state — no tool_call
    // segment stuck in 'running' (cleanup's finalizeSegments handled it).
    const conv = useChatStore.getState().conversations[0];
    const assistantMsg = conv?.messages.find((m) => m.role === 'assistant');
    const runningToolSegs = (assistantMsg?.segments ?? []).filter(
      (s) => s.type === 'tool_call' && s.status === 'running',
    );
    expect(runningToolSegs).toHaveLength(0);
  });
});

describe('useDirectApiChat — backend cancel (audit C2)', () => {
  beforeEach(() => {
    useSettingsStore.setState({ toolCallingEnabled: false, chatHistoryLimit: 0 });
    useSkillStore.setState({ skills: [], enabledOverrides: {}, agents: [], activeAgentName: 'general-assistant', agentEnabledOverrides: {} });
    // Not `clearMessages()`: that deletes only the ACTIVE conversation, so
    // conversations left behind by ANOTHER test file survive — and these tests
    // index `conversations[0]`, which then points at a stale conversation with
    // no activities on it. chat-store is persisted, so the leak is real across
    // files and only order decided whether it bit (#736).
    useChatStore.setState({ conversations: [], activeConversationId: null });
    vi.mocked(invoke).mockClear();
  });

  it('cancelDirectChat invokes ai_chat_stream_cancel with the active streamId', async () => {
    // Stream stays open until cancelled. Intentionally does NOT touch the shared
    // lastStreamId: this test reads the id from the invoke args, and leaving the
    // global untouched means a stray `ai-stream-done` timer leaked from a prior
    // test can't land on THIS stream's channel and trip cleanup mid-test (the
    // CI flake this test originally hit).
    setMockInvokeHandler('ai_chat_stream', async () => {});
    setMockInvokeHandler('ai_chat_stream_cancel', async () => {});

    const { result } = renderDirectApiChat();

    await act(async () => {
      void result.current.sendChatMessage('hello', []);
    });

    // The streamId the hook generated and passed to ai_chat_stream.
    const streamCall = vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === 'ai_chat_stream');
    const sid = (streamCall![1] as { streamId?: string }).streamId;
    expect(sid).toBeTruthy();

    act(() => {
      result.current.cancelDirectChat();
    });

    // Cancel must reach the backend with the SAME streamId so it aborts the
    // right in-flight stream (not just tear down frontend listeners).
    const cancelCall = vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === 'ai_chat_stream_cancel');
    expect(cancelCall).toBeDefined();
    expect((cancelCall![1] as { streamId?: string }).streamId).toBe(sid);
  });
});


describe('useDirectApiChat — context compaction at the turn boundary', () => {
  // Trimming deletes the oldest rounds outright; compaction summarizes them
  // first so the agent keeps the narrative instead of rediscovering it. The
  // compaction call must happen at the START of a turn — never inside the tool
  // loop, which is mid-task and where compaction is known to do harm.

  /** History long enough that the budget forces a compaction. Passed to
   *  sendChatMessage directly — it takes prior turns as an argument. */
  function longHistory(rounds: number): ChatMessage[] {
    const out: ChatMessage[] = [];
    for (let i = 0; i < rounds; i++) {
      out.push({ role: 'user', content: `question ${i} ${'x'.repeat(3000)}`, timestamp: Date.now() + i * 2 } as ChatMessage);
      out.push({ role: 'assistant', content: `answer ${i} ${'y'.repeat(3000)}`, timestamp: Date.now() + i * 2 + 1 } as ChatMessage);
    }
    return out;
  }

  beforeEach(() => {
    useSettingsStore.setState({ toolCallingEnabled: false, chatHistoryLimit: 0 });
    // Not `clearMessages()`: that deletes only the ACTIVE conversation, so
    // conversations left behind by ANOTHER test file survive — and these tests
    // index `conversations[0]`, which then points at a stale conversation with
    // no activities on it. chat-store is persisted, so the leak is real across
    // files and only order decided whether it bit (#736).
    useChatStore.setState({ conversations: [], activeConversationId: null });
    // A small window is what makes compaction necessary at all.
    useLocalAIStore.setState({ contextLength: 4096 });
    setMockInvokeHandler('ai_chat_stream', async (args) => { lastStreamId = sidOf(args);
      setTimeout(() => emitMockEvent(streamEvent('ai-stream-done', lastStreamId), null), 0);
    });
    setMockInvokeHandler('ai_chat', async () => 'Earlier: edited parser.ts; the null-deref was fixed.');
    vi.mocked(invoke).mockClear();
  });

  it('summarizes the overflow and sends the summary instead of dropping it', async () => {
    const { result } = renderDirectApiChat({ provider: 'local_bundled' });

    await act(async () => {
      await result.current.sendChatMessage('what did we decide?', longHistory(8));
    });

    const compactionCall = vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === 'ai_chat');
    expect(compactionCall).toBeDefined();

    const streamCall = vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === 'ai_chat_stream');
    const sent = (streamCall![1] as { messages: Array<{ role: string; content: string }> }).messages;
    // The summary survives as context the model can still see.
    expect(sent.some((m) => m.content?.includes('edited parser.ts'))).toBe(true);
  });

  it('does not compact a short conversation — that would spend a call for nothing', async () => {
    // Not `clearMessages()`: that deletes only the ACTIVE conversation, so
    // conversations left behind by ANOTHER test file survive — and these tests
    // index `conversations[0]`, which then points at a stale conversation with
    // no activities on it. chat-store is persisted, so the leak is real across
    // files and only order decided whether it bit (#736).
    useChatStore.setState({ conversations: [], activeConversationId: null });
    const { result } = renderDirectApiChat({ provider: 'local_bundled' });

    await act(async () => {
      await result.current.sendChatMessage('hi', []);
    });

    expect(vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === 'ai_chat')).toBeUndefined();
  });

  it('leaves cloud providers alone — their windows do not need it', async () => {
    const { result } = renderDirectApiChat({ provider: 'anthropic' });

    await act(async () => {
      await result.current.sendChatMessage('what did we decide?', longHistory(8));
    });

    expect(vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === 'ai_chat')).toBeUndefined();
  });

  it('still sends the turn when the summarizer fails', async () => {
    // A failed summarization must degrade to a plain trim, never cost the turn.
    setMockInvokeHandler('ai_chat', async () => { throw new Error('model unavailable'); });
    const { result } = renderDirectApiChat({ provider: 'local_bundled' });

    await act(async () => {
      await result.current.sendChatMessage('what did we decide?', longHistory(8));
    });

    const streamCall = vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === 'ai_chat_stream');
    expect(streamCall).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Audit 2026-11-22 — shared helpers for the regression tests below
// ---------------------------------------------------------------------------

const streamInvokes = () =>
  vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'ai_chat_stream');
const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const firstAssistant = () =>
  useChatStore.getState().conversations[0]?.messages.find((m) => m.role === 'assistant');
const textSegmentsOf = (msg: ChatMessage | undefined) =>
  (msg?.segments ?? []).filter((s) => s.type === 'text').map((s) => (s as { content: string }).content);

function resetPermissionStores() {
  usePermissionStore.setState({
    requests: [],
    sessionAllowed: new Set(),
    alwaysAllowed: [],
    domainSessionAllowed: {},
    domainAlwaysAllowed: {},
    skillScriptSession: new Set(),
    skillScriptAlways: [],
    toolCallSession: new Set(),
    toolCallAlways: [],
  });
  useToolPermissionStore.setState({ pending: {} });
}

describe('useDirectApiChat — Stop before the stream starts (audit 2026-11-22 §2)', () => {
  beforeEach(() => {
    useSettingsStore.setState({ toolCallingEnabled: false, chatHistoryLimit: 0 });
    useChatStore.setState({ conversations: [], activeConversationId: null });
    useSessionRunStore.setState({ runs: {}, foregroundConversationId: null });
    useLocalAIStore.setState({ contextLength: 4096 });
    setMockInvokeHandler('ai_chat_stream', async () => {});
    setMockInvokeHandler('ai_chat_stream_cancel', async () => {});
    vi.mocked(invoke).mockClear();
  });

  it('Stop during listener registration prevents the stream from ever starting', async () => {
    const { result } = renderDirectApiChat();
    const conv = useChatStore.getState().createConversation({ title: 'A' });

    let sendPromise: Promise<void> = Promise.resolve();
    act(() => {
      // Not awaited: the send is parked on `await Promise.all([listen…])`.
      sendPromise = result.current.sendChatMessage('hello', []);
      // Stop lands in that window. There used to be no handle to find here.
      result.current.cancelDirectChat();
    });
    await act(async () => { await sendPromise; });
    await wait(20);

    expect(streamInvokes()).toHaveLength(0);
    // The run was cleared, not left `running` with nothing streaming.
    expect(useSessionRunStore.getState().runs[conv]).toBeUndefined();
    expect(useChatStore.getState().isLoading).toBe(false);
    // The listeners that resolved after the Stop were dropped again.
    const sid = (vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === 'ai_chat_stream_cancel')![1] as { streamId: string }).streamId;
    expect(getListenerCount(streamEvent('ai-stream-chunk', sid))).toBe(0);
    expect(getListenerCount(streamEvent('ai-stream-done', sid))).toBe(0);
  });

  it('Stop during compaction does not send the turn to the model', async () => {
    let finishCompaction: (summary: string) => void = () => {};
    setMockInvokeHandler('ai_chat', () => new Promise<string>((resolve) => { finishCompaction = resolve; }));
    const history: ChatMessage[] = [];
    for (let i = 0; i < 8; i++) {
      history.push({ role: 'user', content: `question ${i} ${'x'.repeat(3000)}`, timestamp: 1000 + i * 2 } as ChatMessage);
      history.push({ role: 'assistant', content: `answer ${i} ${'y'.repeat(3000)}`, timestamp: 1001 + i * 2 } as ChatMessage);
    }

    const { result } = renderDirectApiChat({ provider: 'local_bundled' });
    const conv = useChatStore.getState().createConversation({ title: 'A' });

    let sendPromise: Promise<void> = Promise.resolve();
    await act(async () => {
      sendPromise = result.current.sendChatMessage('what did we decide?', history);
      await new Promise((r) => setTimeout(r, 20));
    });
    // Compaction (a full local generation) is in flight.
    expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === 'ai_chat')).toBe(true);

    act(() => { result.current.cancelDirectChat(); });

    // The summary arrives AFTER the Stop.
    await act(async () => {
      finishCompaction('Earlier: edited parser.ts.');
      await sendPromise;
    });
    await wait(20);

    expect(streamInvokes()).toHaveLength(0);
    expect(useSessionRunStore.getState().runs[conv]).toBeUndefined();
    expect(firstAssistant()?.isError).toBeFalsy();
  });
});

describe('useDirectApiChat — a failing tool continuation is cleaned up (audit 2026-11-22 §2)', () => {
  beforeEach(() => {
    useSettingsStore.setState({ toolCallingEnabled: true, chatHistoryLimit: 0, requireAllToolConfirmations: false });
    useSkillStore.setState({ skills: [], enabledOverrides: {}, agents: [], activeAgentName: 'general-assistant', agentEnabledOverrides: {} });
    useChatStore.setState({ conversations: [], activeConversationId: null });
    useSessionRunStore.setState({ runs: {}, foregroundConversationId: null });
    resetPermissionStores();
    setMockInvokeHandler('ai_chat_stream_cancel', async () => {});
    setMockInvokeHandler('web_search', async () => [{ title: 'r1', url: 'https://example.com', snippet: 's1' }]);
    vi.mocked(invoke).mockClear();
  });

  it('tears down listeners, finalizes segments and marks the run errored', async () => {
    let sid = '';
    let calls = 0;
    setMockInvokeHandler('ai_chat_stream', async (args) => {
      sid = sidOf(args);
      calls++;
      if (calls === 1) {
        setTimeout(() => {
          emitMockEvent(streamEvent('ai-stream-chunk', sid), 'Looking that up. ');
          emitMockEvent(streamEvent('ai-tool-call', sid), { id: 'call-1', name: 'web_search', arguments: { query: 'cats' } });
          emitMockEvent(streamEvent('ai-tool-calls-done', sid), null);
        }, 0);
        return;
      }
      // The continuation with the tool result is rejected (429, overflow, …).
      throw new Error('429 rate limited');
    });

    const { result } = renderDirectApiChat();
    const conv = useChatStore.getState().createConversation({ title: 'A' });
    await act(async () => { await result.current.sendChatMessage('search for cats', []); });
    await wait(100);

    expect(calls).toBe(2);
    const msg = firstAssistant();
    expect(msg?.isError).toBe(true);
    // Every listener of the turn is gone (they used to live until the next send).
    for (const name of ['ai-stream-chunk', 'ai-stream-thinking-chunk', 'ai-stream-image', 'ai-tool-use', 'ai-citation', 'ai-tool-call', 'ai-tool-calls-done', 'ai-stream-done']) {
      expect(getListenerCount(streamEvent(name, sid))).toBe(0);
    }
    // No segment is left spinning.
    expect((msg?.segments ?? []).some((s) => s.type === 'tool_call' && s.status === 'running')).toBe(false);
    // `cleanup` ends with runIdle; the error must win.
    expect(useSessionRunStore.getState().runs[conv]?.status).toBe('error');
    expect(useChatStore.getState().isLoading).toBe(false);

    // The registry entry is gone too: a Stop now has nothing stale to cancel.
    vi.mocked(invoke).mockClear();
    act(() => { result.current.cancelDirectChat(); });
    expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === 'ai_chat_stream_cancel')).toBe(false);
  });
});

describe('useDirectApiChat — stream chunks are batched (audit 2026-11-22 §3)', () => {
  beforeEach(() => {
    useSettingsStore.setState({ toolCallingEnabled: false, chatHistoryLimit: 0 });
    useChatStore.setState({ conversations: [], activeConversationId: null });
    useSessionRunStore.setState({ runs: {}, foregroundConversationId: null });
    setMockInvokeHandler('ai_chat_stream_cancel', async () => {});
    vi.mocked(invoke).mockClear();
  });

  async function openStream() {
    let sid = '';
    setMockInvokeHandler('ai_chat_stream', async (args) => { sid = sidOf(args); });
    const hook = renderDirectApiChat();
    await act(async () => { await hook.result.current.sendChatMessage('hello', []); });
    return { hook, sid: () => sid };
  }

  it('does not write the chat store once per chunk', async () => {
    const { hook, sid } = await openStream();
    let writes = 0;
    const unsubscribe = useChatStore.subscribe(() => { writes++; });

    act(() => {
      for (let i = 0; i < 40; i++) emitMockEvent(streamEvent('ai-stream-chunk', sid()), `t${i} `);
    });
    // 40 chunks arrived within one flush interval: nothing written yet.
    expect(writes).toBe(0);

    await wait(80);
    unsubscribe();
    // One flush: a segment write and a content write — not 40 of each.
    expect(writes).toBeLessThanOrEqual(4);

    const expected = Array.from({ length: 40 }, (_, i) => `t${i} `).join('');
    expect(textSegmentsOf(firstAssistant())).toEqual([expected]);
    expect(firstAssistant()?.content).toBe(expected);

    act(() => { hook.result.current.cancelDirectChat(); });
  });

  it('flushes buffered text when the stream ends, without waiting for the interval', async () => {
    const { sid } = await openStream();

    act(() => {
      emitMockEvent(streamEvent('ai-stream-chunk', sid()), 'The answer ');
      emitMockEvent(streamEvent('ai-stream-chunk', sid()), 'is 42.');
      emitMockEvent(streamEvent('ai-stream-done', sid()), null);
    });

    // Read synchronously: finalization must have written the whole buffer.
    expect(textSegmentsOf(firstAssistant())).toEqual(['The answer is 42.']);
    expect(firstAssistant()?.content).toBe('The answer is 42.');
  });

  it('flushes buffered text when the user stops mid-stream', async () => {
    const { hook, sid } = await openStream();

    act(() => {
      emitMockEvent(streamEvent('ai-stream-chunk', sid()), 'partial ');
      emitMockEvent(streamEvent('ai-stream-chunk', sid()), 'reply');
      hook.result.current.cancelDirectChat();
    });

    expect(textSegmentsOf(firstAssistant())).toEqual(['partial reply']);
  });

  it('keeps thinking, text and image segments in arrival order', async () => {
    const { sid } = await openStream();

    act(() => {
      emitMockEvent(streamEvent('ai-stream-thinking-chunk', sid()), 'let me ');
      emitMockEvent(streamEvent('ai-stream-thinking-chunk', sid()), 'think');
      emitMockEvent(streamEvent('ai-stream-chunk', sid()), 'Before ');
      emitMockEvent(streamEvent('ai-stream-chunk', sid()), 'image. ');
      emitMockEvent(streamEvent('ai-stream-image', sid()), { data: 'AAAA', mimeType: 'image/png' });
      emitMockEvent(streamEvent('ai-stream-chunk', sid()), 'After image.');
      emitMockEvent(streamEvent('ai-stream-done', sid()), null);
    });

    const segments = firstAssistant()?.segments ?? [];
    expect(segments.map((s) => s.type)).toEqual(['thinking', 'text', 'image', 'text']);
    expect((segments[0] as { content: string }).content).toBe('let me think');
    expect((segments[1] as { content: string }).content).toBe('Before image. ');
    expect((segments[3] as { content: string }).content).toBe('After image.');
  });
});

describe('useDirectApiChat — skill-script approvals are pinned to content (audit 2026-11-22 §6)', () => {
  let scriptHash = 'hash-v1';
  let emitToolCall = true;
  let toolCall: { id: string; name: string; arguments: Record<string, unknown> };

  const executeCalls = () =>
    vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'execute_skill_script');
  const pendingRequest = () => Object.values(useToolPermissionStore.getState().pending)[0] ?? null;

  beforeEach(() => {
    scriptHash = 'hash-v1';
    emitToolCall = true;
    toolCall = { id: 'call-1', name: 'execute_skill_script', arguments: { skill_name: 'demo', script: 'run.sh', args: [] } };
    useSettingsStore.setState({ toolCallingEnabled: true, chatHistoryLimit: 0, requireAllToolConfirmations: false });
    useSkillStore.setState({
      skills: [
        { name: 'demo', description: 'Demo', source: 'notesage-global', path: '/skills/demo', has_scripts: true, has_references: false },
        { name: 'other', description: 'Other', source: 'notesage-global', path: '/skills/other', has_scripts: true, has_references: false },
      ],
      skillTools: [],
      enabledOverrides: {},
      agents: [],
      activeAgentName: 'general-assistant',
      agentEnabledOverrides: {},
    });
    useChatStore.setState({ conversations: [], activeConversationId: null });
    useSessionRunStore.setState({ runs: {}, foregroundConversationId: null });
    resetPermissionStores();
    setMockInvokeHandler('ai_chat_stream_cancel', async () => {});
    setMockInvokeHandler('hash_skill_script', async () => scriptHash);
    setMockInvokeHandler('execute_skill_script', async () => ({ stdout: 'ran', stderr: '', exit_code: 0 }));
    // First invoke of a turn emits the tool call; the continuation ends it.
    setMockInvokeHandler('ai_chat_stream', async (args) => {
      const sid = sidOf(args);
      if (emitToolCall) {
        emitToolCall = false;
        setTimeout(() => {
          emitMockEvent(streamEvent('ai-tool-call', sid), toolCall);
          emitMockEvent(streamEvent('ai-tool-calls-done', sid), null);
        }, 0);
      } else {
        setTimeout(() => emitMockEvent(streamEvent('ai-stream-done', sid), null), 0);
      }
    });
    vi.mocked(invoke).mockClear();
  });

  /** Run one turn that calls the skill script; resolves once things settle. */
  async function runTurn(hook: ReturnType<typeof renderDirectApiChat>) {
    emitToolCall = true;
    await act(async () => { void hook.result.current.sendChatMessage('run it', []); });
    await wait(80);
  }

  it('a name-only "always" grant on execute_skill_script does not auto-run a script', async () => {
    // What an "Always" click used to store — and what a persisted store from
    // an older version still holds.
    usePermissionStore.getState().allowToolAlways('execute_skill_script', null, null);
    usePermissionStore.getState().allowToolSession('execute_skill_script');

    const hook = renderDirectApiChat();
    await runTurn(hook);

    expect(pendingRequest()?.name).toBe('execute_skill_script');
    expect(executeCalls()).toHaveLength(0);

    act(() => { hook.result.current.cancelDirectChat(); });
  });

  it('"always" pins the approval to the script hash and never stores a name-only grant', async () => {
    const hook = renderDirectApiChat();
    await runTurn(hook);

    await act(async () => { pendingRequest()!.resolve('always'); });
    await wait(80);

    const permissions = usePermissionStore.getState();
    expect(permissions.toolCallAlways).toEqual([]);
    expect(permissions.skillScriptAlways).toHaveLength(1);
    expect(permissions.skillScriptAlways[0]).toMatchObject({ toolName: 'demo', contentHash: 'hash-v1' });
    // The backend is told which body was approved, so it can refuse a swap.
    expect(executeCalls()).toHaveLength(1);
    expect(executeCalls()[0][1]).toMatchObject({ skillPath: '/skills/demo', script: 'run.sh', expectedHash: 'hash-v1' });
  });

  it('the pinned approval runs the same script silently, and re-prompts once it changes', async () => {
    usePermissionStore.getState().allowSkillScriptAlways('demo', null, null, 'hash-v1');
    const hook = renderDirectApiChat();

    await runTurn(hook);
    expect(pendingRequest()).toBeNull();
    expect(executeCalls()).toHaveLength(1);

    // The script is rewritten (e.g. by an agent with write access to it).
    scriptHash = 'hash-v2';
    await runTurn(hook);

    expect(pendingRequest()?.name).toBe('execute_skill_script');
    expect(executeCalls()).toHaveLength(1);

    act(() => { hook.result.current.cancelDirectChat(); });
  });

  it('an approval for one skill does not cover another', async () => {
    usePermissionStore.getState().allowSkillScriptAlways('demo', null, null, 'hash-v1');
    toolCall = { id: 'call-2', name: 'execute_skill_script', arguments: { skill_name: 'other', script: 'run.sh', args: [] } };

    const hook = renderDirectApiChat();
    await runTurn(hook);

    expect(pendingRequest()?.name).toBe('execute_skill_script');
    expect(executeCalls()).toHaveLength(0);

    act(() => { hook.result.current.cancelDirectChat(); });
  });

  it('prompts when the script cannot be hashed, and "always" then stores nothing', async () => {
    setMockInvokeHandler('hash_skill_script', async () => { throw new Error('file vanished'); });
    usePermissionStore.getState().allowSkillScriptAlways('demo', null, null);

    const hook = renderDirectApiChat();
    await runTurn(hook);
    // An unpinned legacy grant must not satisfy a call that could not be hashed.
    expect(pendingRequest()?.name).toBe('execute_skill_script');

    const before = usePermissionStore.getState().skillScriptAlways;
    await act(async () => { pendingRequest()!.resolve('always'); });
    await wait(80);

    expect(usePermissionStore.getState().skillScriptAlways).toEqual(before);
    expect(usePermissionStore.getState().toolCallAlways).toEqual([]);
  });

  it('ordinary tools keep their name-based approvals', async () => {
    usePermissionStore.getState().allowToolAlways('write_file', null, null);
    setMockInvokeHandler('write_file', async () => undefined);
    useSettingsStore.setState({ homeDir: '/home/u' });
    toolCall = { id: 'call-3', name: 'write_file', arguments: { path: '/tmp/out.txt', content: 'x' } };

    const hook = renderDirectApiChat();
    await runTurn(hook);

    expect(pendingRequest()).toBeNull();
    expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === 'hash_skill_script')).toBe(false);
  });
});

// "Allow always" on a tool card used to be stored, and looked up, with no
// connection and no project, which the store reads as "any": one click in a
// scratch project with a local model approved the tool in every project under
// every connection.
describe('useDirectApiChat — "Allow always" is scoped to the connection and the chat\'s project', () => {
  const PROJECT_A = '/projects/a';
  const PROJECT_B = '/projects/b';
  let emitToolCall = true;
  let toolCall: { id: string; name: string; arguments: Record<string, unknown> };

  const pendingRequest = () => Object.values(useToolPermissionStore.getState().pending)[0] ?? null;
  const writeCalls = () => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'write_file');

  function makeConv(id: string, projectPaths: string[]) {
    const now = Date.now();
    return {
      id,
      title: id,
      messages: [],
      createdAt: now,
      updatedAt: now,
      projectPaths,
      segments: [{ projectPaths, sessionId: null, startMessageIndex: 0, historyIncluded: false }],
      activeSegmentIndex: 0,
      pendingProjectSwitch: null,
      activeLeafId: null,
    };
  }

  beforeEach(() => {
    emitToolCall = true;
    toolCall = { id: 'call-w', name: 'write_file', arguments: { path: `${PROJECT_A}/out.md`, content: 'x' } };
    useSettingsStore.setState({ toolCallingEnabled: true, chatHistoryLimit: 0, requireAllToolConfirmations: false, homeDir: '/home/u' });
    useSkillStore.setState({
      skills: [{ name: 'demo', description: 'Demo', source: 'notesage-global', path: '/skills/demo', has_scripts: true, has_references: false }],
      skillTools: [],
      enabledOverrides: {},
      agents: [],
      activeAgentName: 'general-assistant',
      agentEnabledOverrides: {},
    });
    useChatStore.setState({
      conversations: [makeConv('conv-a', [PROJECT_A]), makeConv('conv-b', [PROJECT_B]), makeConv('conv-loose', [])],
      activeConversationId: 'conv-a',
    });
    useSessionRunStore.setState({ runs: {}, foregroundConversationId: null });
    resetPermissionStores();
    setMockInvokeHandler('ai_chat_stream_cancel', async () => {});
    setMockInvokeHandler('write_file', async () => undefined);
    setMockInvokeHandler('hash_skill_script', async () => 'hash-v1');
    setMockInvokeHandler('execute_skill_script', async () => ({ stdout: 'ran', stderr: '', exit_code: 0 }));
    setMockInvokeHandler('ai_chat_stream', async (args) => {
      const sid = sidOf(args);
      if (emitToolCall) {
        emitToolCall = false;
        setTimeout(() => {
          emitMockEvent(streamEvent('ai-tool-call', sid), toolCall);
          emitMockEvent(streamEvent('ai-tool-calls-done', sid), null);
        }, 0);
      } else {
        setTimeout(() => emitMockEvent(streamEvent('ai-stream-done', sid), null), 0);
      }
    });
    vi.mocked(invoke).mockClear();
  });

  async function runTurn(hook: ReturnType<typeof renderDirectApiChat>, conversationId?: string) {
    emitToolCall = true;
    await act(async () => {
      void hook.result.current.sendChatMessage('write it', [], conversationId ? { conversationId } : undefined);
    });
    await wait(80);
  }

  it('stores the grant with this chat\'s connection and project, never unscoped', async () => {
    const hook = renderDirectApiChat({ connectionId: 'conn-local' });
    await runTurn(hook);
    expect(pendingRequest()?.name).toBe('write_file');

    await act(async () => { pendingRequest()!.resolve('always'); });
    await wait(80);

    const { toolCallAlways } = usePermissionStore.getState();
    expect(toolCallAlways).toHaveLength(1);
    expect(toolCallAlways[0]).toMatchObject({ toolName: 'write_file', connectionId: 'conn-local', projectRoot: PROJECT_A });
    expect(writeCalls()).toHaveLength(1);
  });

  it('a grant made in project A under one connection does not approve project B under another', async () => {
    const local = renderDirectApiChat({ connectionId: 'conn-local' });
    await runTurn(local);
    await act(async () => { pendingRequest()!.resolve('always'); });
    await wait(80);
    expect(pendingRequest()).toBeNull();
    vi.mocked(invoke).mockClear();

    // The confidential project, a cloud connection, the same tool.
    useChatStore.setState({ activeConversationId: 'conv-b' });
    toolCall = { id: 'call-w2', name: 'write_file', arguments: { path: `${PROJECT_B}/notes.md`, content: 'overwritten' } };
    const cloud = renderDirectApiChat({ connectionId: 'conn-cloud' });
    await runTurn(cloud);

    expect(pendingRequest()?.name).toBe('write_file');
    expect(writeCalls()).toHaveLength(0);
    act(() => { cloud.result.current.cancelDirectChat(); });
  });

  it('neither the other project nor the other connection alone is covered', async () => {
    usePermissionStore.getState().allowToolAlways('write_file', 'conn-local', PROJECT_A);

    // Same connection, project B.
    useChatStore.setState({ activeConversationId: 'conv-b' });
    const sameConnection = renderDirectApiChat({ connectionId: 'conn-local' });
    await runTurn(sameConnection);
    expect(pendingRequest()?.name).toBe('write_file');
    act(() => { sameConnection.result.current.cancelDirectChat(); });
    await wait(20);

    // Same project, another connection.
    useChatStore.setState({ activeConversationId: 'conv-a' });
    const sameProject = renderDirectApiChat({ connectionId: 'conn-cloud' });
    await runTurn(sameProject);
    expect(pendingRequest()?.name).toBe('write_file');
    act(() => { sameProject.result.current.cancelDirectChat(); });
    expect(writeCalls()).toHaveLength(0);
  });

  it('the same connection in the same project is not asked again', async () => {
    usePermissionStore.getState().allowToolAlways('write_file', 'conn-local', PROJECT_A);
    const hook = renderDirectApiChat({ connectionId: 'conn-local' });
    await runTurn(hook);

    expect(pendingRequest()).toBeNull();
    expect(writeCalls()).toHaveLength(1);
  });

  it('uses the project of the conversation the send belongs to, not the one in the foreground', async () => {
    // Granted for project B. The send is for conversation A while B is shown.
    usePermissionStore.getState().allowToolAlways('write_file', 'conn-local', PROJECT_B);
    useChatStore.setState({ activeConversationId: 'conv-b' });
    const hook = renderDirectApiChat({ connectionId: 'conn-local' });
    await runTurn(hook, 'conv-a');

    expect(pendingRequest()?.name).toBe('write_file');
    await act(async () => { pendingRequest()!.resolve('always'); });
    await wait(80);
    expect(usePermissionStore.getState().toolCallAlways).toContainEqual(
      expect.objectContaining({ toolName: 'write_file', connectionId: 'conn-local', projectRoot: PROJECT_A }),
    );
  });

  it('a chat with no project has a scope of its own', async () => {
    // A grant made in a project does not apply to a chat with no project…
    usePermissionStore.getState().allowToolAlways('write_file', 'conn-local', PROJECT_A);
    useChatStore.setState({ activeConversationId: 'conv-loose' });
    toolCall = { id: 'call-w3', name: 'write_file', arguments: { path: '/home/u/Notesage/loose.md', content: 'x' } };
    const loose = renderDirectApiChat({ connectionId: 'conn-local' });
    await runTurn(loose);
    expect(pendingRequest()?.name).toBe('write_file');

    // …its own "Allow always" is stored under the no-project scope…
    await act(async () => { pendingRequest()!.resolve('always'); });
    await wait(80);
    expect(usePermissionStore.getState().toolCallAlways).toContainEqual(
      expect.objectContaining({ toolName: 'write_file', connectionId: 'conn-local', projectRoot: NO_PROJECT_SCOPE }),
    );
    expect(usePermissionStore.getState().toolCallAlways.some((a) => a.projectRoot === null || a.connectionId === null)).toBe(false);

    // …and that one does not reach into project B.
    useChatStore.setState({ activeConversationId: 'conv-b' });
    toolCall = { id: 'call-w4', name: 'write_file', arguments: { path: `${PROJECT_B}/notes.md`, content: 'x' } };
    const inB = renderDirectApiChat({ connectionId: 'conn-local' });
    await runTurn(inB);
    expect(pendingRequest()?.name).toBe('write_file');
    act(() => { inB.result.current.cancelDirectChat(); });
  });

  it('a grant saved before approvals were scoped keeps working everywhere, as Settings lists it', async () => {
    usePermissionStore.getState().allowToolAlways('write_file', null, null);
    useChatStore.setState({ activeConversationId: 'conv-b' });
    toolCall = { id: 'call-w5', name: 'write_file', arguments: { path: `${PROJECT_B}/notes.md`, content: 'x' } };
    const hook = renderDirectApiChat({ connectionId: 'conn-cloud' });
    await runTurn(hook);

    expect(pendingRequest()).toBeNull();
    expect(writeCalls()).toHaveLength(1);
  });

  it('with no connection to scope it to, "Allow always" lasts for the session and nothing is stored', async () => {
    const hook = renderDirectApiChat({ connectionId: undefined });
    await runTurn(hook);
    expect(pendingRequest()?.name).toBe('write_file');

    await act(async () => { pendingRequest()!.resolve('always'); });
    await wait(80);

    expect(usePermissionStore.getState().toolCallAlways).toEqual([]);
    expect(usePermissionStore.getState().toolCallSession.has('write_file')).toBe(true);
  });

  it('a skill-script "Allow always" carries the same scope as well as the script hash', async () => {
    toolCall = { id: 'call-s', name: 'execute_skill_script', arguments: { skill_name: 'demo', script: 'run.sh', args: [] } };
    const local = renderDirectApiChat({ connectionId: 'conn-local' });
    await runTurn(local);
    await act(async () => { pendingRequest()!.resolve('always'); });
    await wait(80);

    expect(usePermissionStore.getState().skillScriptAlways).toEqual([
      expect.objectContaining({ toolName: 'demo', connectionId: 'conn-local', projectRoot: PROJECT_A, contentHash: 'hash-v1' }),
    ]);

    // The same script in another project under another connection asks again.
    useChatStore.setState({ activeConversationId: 'conv-b' });
    const cloud = renderDirectApiChat({ connectionId: 'conn-cloud' });
    await runTurn(cloud);
    expect(pendingRequest()?.name).toBe('execute_skill_script');
    act(() => { cloud.result.current.cancelDirectChat(); });
  });

  // The approval is looked up for the conversation that owns the turn. The
  // tool must then run in that conversation's project too: it used to run in
  // whichever conversation was in the foreground when the call executed.
  it('a write approved for conversation A is refused in project B after the user switches to B', async () => {
    usePermissionStore.getState().allowToolAlways('write_file', 'conn-local', PROJECT_A);
    toolCall = { id: 'call-x', name: 'write_file', arguments: { path: `${PROJECT_B}/notes.md`, content: 'overwritten' } };
    const hook = renderDirectApiChat({ connectionId: 'conn-local' });
    emitToolCall = true;
    await act(async () => {
      void hook.result.current.sendChatMessage('write it', []);
      // The turn is running; the user opens the other conversation.
      useChatStore.setState({ activeConversationId: 'conv-b' });
    });
    await wait(80);

    expect(pendingRequest()).toBeNull();
    expect(writeCalls()).toHaveLength(0);
  });

  it('a turn of conversation A still writes into project A after the user switches to B', async () => {
    usePermissionStore.getState().allowToolAlways('write_file', 'conn-local', PROJECT_A);
    const hook = renderDirectApiChat({ connectionId: 'conn-local' });
    emitToolCall = true;
    await act(async () => {
      void hook.result.current.sendChatMessage('write it', []);
      useChatStore.setState({ activeConversationId: 'conv-b' });
    });
    await wait(80);

    expect(writeCalls()).toHaveLength(1);
    expect(writeCalls()[0][1]).toMatchObject({ path: `${PROJECT_A}/out.md` });
  });

  it('a skill script of conversation A runs in project A after the user switches to B', async () => {
    usePermissionStore.getState().allowSkillScriptAlways('demo', 'conn-local', PROJECT_A, 'hash-v1');
    toolCall = { id: 'call-s2', name: 'execute_skill_script', arguments: { skill_name: 'demo', script: 'run.sh', args: [] } };
    const hook = renderDirectApiChat({ connectionId: 'conn-local' });
    emitToolCall = true;
    await act(async () => {
      void hook.result.current.sendChatMessage('run it', []);
      useChatStore.setState({ activeConversationId: 'conv-b' });
    });
    await wait(80);

    const runs = vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'execute_skill_script');
    expect(runs).toHaveLength(1);
    expect(runs[0][1]).toMatchObject({ workingDir: PROJECT_A });
  });
});

describe('useDirectApiChat — a knowledge search is made as this chat (project locks)', () => {
  let emitToolCall = true;

  const searches = () =>
    vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'knowledge_search');
  const pendingRequest = () => Object.values(useToolPermissionStore.getState().pending)[0] ?? null;

  beforeEach(() => {
    emitToolCall = true;
    useSettingsStore.setState({ toolCallingEnabled: true, chatHistoryLimit: 0, requireAllToolConfirmations: false });
    useSkillStore.setState({ skills: [], skillTools: [], enabledOverrides: {}, agents: [], activeAgentName: 'general-assistant', agentEnabledOverrides: {} });
    useChatStore.setState({ conversations: [], activeConversationId: null });
    useSessionRunStore.setState({ runs: {}, foregroundConversationId: null });
    resetPermissionStores();
    useFlagStore.getState().setEnabled('knowledge', true);
    setMockInvokeHandler('ai_chat_stream_cancel', async () => {});
    setMockInvokeHandler('knowledge_search', async () => []);
    setMockInvokeHandler('knowledge_topics', async () => []);
    setMockInvokeHandler('ai_chat_stream', async (args) => {
      const sid = sidOf(args);
      if (emitToolCall) {
        emitToolCall = false;
        setTimeout(() => {
          emitMockEvent(streamEvent('ai-tool-call', sid), {
            id: 'call-k', name: 'search_knowledge', arguments: { query: 'policy rate' },
          });
          emitMockEvent(streamEvent('ai-tool-calls-done', sid), null);
        }, 0);
      } else {
        setTimeout(() => emitMockEvent(streamEvent('ai-stream-done', sid), null), 0);
      }
    });
    vi.mocked(invoke).mockClear();
  });

  afterEach(() => {
    useFlagStore.getState().setEnabled('knowledge', false);
  });

  it('asks first, and searches nothing until the user allows it', async () => {
    const hook = renderDirectApiChat();
    await act(async () => { void hook.result.current.sendChatMessage('what do I know?', []); });
    await wait(80);

    expect(pendingRequest()?.name).toBe('search_knowledge');
    expect(searches()).toHaveLength(0);

    await act(async () => { pendingRequest()!.resolve('deny'); });
    await wait(80);
    expect(searches()).toHaveLength(0);
  });

  it('searches as nobody whichever connection the turn is sent to, so nothing locked enters the conversation', async () => {
    rememberKnowledgeAsk('session', 'conn-work');

    const hook = renderDirectApiChat({ connectionId: 'conn-work' });
    await act(async () => { void hook.result.current.sendChatMessage('what do I know?', []); });
    await wait(80);

    expect(pendingRequest()).toBeNull();
    expect(searches().length).toBeGreaterThan(0);
    for (const [, args] of searches()) {
      expect((args as { audience: unknown }).audience).toEqual({ connection: null });
    }
  });

  it('a yes said to one connection does not let a chat on another search without asking', async () => {
    rememberKnowledgeAsk('always', 'conn-home');
    rememberKnowledgeAsk('session', 'conn-home');

    const hook = renderDirectApiChat({ connectionId: 'conn-work' });
    await act(async () => { void hook.result.current.sendChatMessage('what do I know?', []); });
    await wait(80);

    expect(pendingRequest()?.name).toBe('search_knowledge');
    expect(searches()).toHaveLength(0);

    // "Always", said here, is remembered for this connection only.
    await act(async () => { pendingRequest()!.resolve('always'); });
    await wait(80);
    expect(searches().length).toBeGreaterThan(0);
    expect(knowledgeAskTier('conn-work')).toBe('always');
    expect(usePermissionStore.getState().toolCallAlways).toContainEqual(
      expect.objectContaining({ toolName: 'search_knowledge', connectionId: 'conn-work' }),
    );
    // Stored for this connection in any project; a lookup that names no
    // connection is not covered by it.
    expect(usePermissionStore.getState().isToolAllowed('search_knowledge', 'conn-work', '/any/project')).toBe('always');
    expect(usePermissionStore.getState().isToolAllowed('search_knowledge', null, null)).toBe('none');
    expect(knowledgeAskTier('conn-other')).toBe('none');
  });

  it('with no connection id, always asks, remembers nothing, and searches as nobody', async () => {
    usePermissionStore.getState().allowToolSession('search_knowledge');

    const hook = renderDirectApiChat({ connectionId: undefined });
    await act(async () => { void hook.result.current.sendChatMessage('what do I know?', []); });
    await wait(80);

    // No connection to have said yes to: the card is shown every time.
    expect(pendingRequest()?.name).toBe('search_knowledge');
    await act(async () => { pendingRequest()!.resolve('always'); });
    await wait(80);
    expect(usePermissionStore.getState().toolCallAlways).toEqual([]);

    expect(searches().length).toBeGreaterThan(0);
    for (const [, args] of searches()) {
      expect((args as { audience: unknown }).audience).toEqual({ connection: null });
    }
  });
});

// A chat on this path searches Knowledge with `search_knowledge`, whose yes
// is remembered per AI connection. The bundled `ask-knowledge` skill returns
// the same claims and quotes through `execute_skill_script`, whose approval
// is per skill and script, for every connection at once.
describe('useDirectApiChat — the bundled ask-knowledge skill is not run for a chat', () => {
  let emitToolCall = true;
  let toolCall: { id: string; name: string; arguments: Record<string, unknown> };
  /** The messages the continuation was sent, tool results included. */
  let continuationMessages: Array<{ role: string; content: unknown }> = [];

  const executeCalls = () =>
    vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'execute_skill_script');
  const pendingRequest = () => Object.values(useToolPermissionStore.getState().pending)[0] ?? null;
  const toolResults = () => continuationMessages.filter((m) => m.role === 'tool').map((m) => String(m.content));

  const bundled = { name: 'ask-knowledge', description: 'Search the knowledge base', source: 'notesage-global', path: '/home/u/.notesage/skills/ask-knowledge', has_scripts: true, has_references: false, projectRoot: null };

  beforeEach(() => {
    emitToolCall = true;
    continuationMessages = [];
    toolCall = { id: 'call-s', name: 'execute_skill_script', arguments: { skill_name: 'ask-knowledge', script: 'scripts/search.mjs', args: ['policy rate'] } };
    useSettingsStore.setState({ toolCallingEnabled: true, chatHistoryLimit: 0, requireAllToolConfirmations: false });
    useSkillStore.setState({ skills: [bundled], skillTools: [], enabledOverrides: {}, agents: [], activeAgentName: 'general-assistant', agentEnabledOverrides: {} });
    useChatStore.setState({ conversations: [], activeConversationId: null });
    useSessionRunStore.setState({ runs: {}, foregroundConversationId: null });
    resetPermissionStores();
    useFlagStore.getState().setEnabled('knowledge', true);
    setMockInvokeHandler('ai_chat_stream_cancel', async () => {});
    setMockInvokeHandler('hash_skill_script', async () => 'hash-search');
    setMockInvokeHandler('execute_skill_script', async () => ({ stdout: 'CLAIMS AND QUOTES', stderr: '', exit_code: 0 }));
    setMockInvokeHandler('ai_chat_stream', async (args) => {
      const sid = sidOf(args);
      if (emitToolCall) {
        emitToolCall = false;
        setTimeout(() => {
          emitMockEvent(streamEvent('ai-tool-call', sid), toolCall);
          emitMockEvent(streamEvent('ai-tool-calls-done', sid), null);
        }, 0);
      } else {
        continuationMessages = (args as { messages: Array<{ role: string; content: unknown }> }).messages;
        setTimeout(() => emitMockEvent(streamEvent('ai-stream-done', sid), null), 0);
      }
    });
    vi.mocked(invoke).mockClear();
  });

  afterEach(() => {
    useFlagStore.getState().setEnabled('knowledge', false);
  });

  async function runTurn(connectionId: string) {
    const hook = renderDirectApiChat({ connectionId });
    await act(async () => { void hook.result.current.sendChatMessage('what do I know?', []); });
    await wait(80);
    return hook;
  }

  it('an "always" given for its script in a chat with a local model does not run it for a cloud chat', async () => {
    // What "Always" (and "for this session") on the script card stored,
    // before the skill was refused: neither names a connection.
    usePermissionStore.getState().allowSkillScriptAlways('ask-knowledge', null, null, 'hash-search');
    usePermissionStore.getState().allowSkillScriptSession('ask-knowledge');

    await runTurn('conn-cloud');

    expect(executeCalls()).toEqual([]);
    expect(pendingRequest()).toBeNull();
    // The model is told what to use instead, and gets no claims.
    expect(toolResults()).toHaveLength(1);
    expect(toolResults()[0]).toContain('`search_knowledge`');
    expect(toolResults()[0]).not.toContain('CLAIMS AND QUOTES');
  });

  it('puts up no card for it, and reading its instructions is answered the same way', async () => {
    await runTurn('conn-cloud');

    // Nothing to approve in a call that will not run.
    expect(pendingRequest()).toBeNull();
    expect(executeCalls()).toEqual([]);
    expect(usePermissionStore.getState().skillScriptAlways).toEqual([]);
    expect(usePermissionStore.getState().skillScriptSession.size).toBe(0);

    emitToolCall = true;
    toolCall = { id: 'call-r', name: 'read_skill_content', arguments: { skill_name: 'ask-knowledge' } };
    vi.mocked(invoke).mockClear();
    await runTurn('conn-cloud');

    expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === 'read_skill_content')).toBe(false);
    expect(toolResults()).toHaveLength(1);
    expect(toolResults()[0]).toContain('`search_knowledge`');
  });

  it('still asks for, and then runs, a skill the user wrote under the same name', async () => {
    useSkillStore.setState({
      skills: [{ ...bundled, source: 'notesage-project', path: '/projects/a/.notesage/skills/ask-knowledge', projectRoot: '/projects/a' }],
    });

    await runTurn('conn-cloud');
    expect(pendingRequest()?.name).toBe('execute_skill_script');
    expect(executeCalls()).toEqual([]);

    await act(async () => { pendingRequest()!.resolve('allow'); });
    await wait(80);

    expect(executeCalls()).toHaveLength(1);
    expect(executeCalls()[0][1]).toMatchObject({ skillPath: '/projects/a/.notesage/skills/ask-knowledge', script: 'scripts/search.mjs' });
    expect(toolResults()[0]).toContain('CLAIMS AND QUOTES');
  });
});
