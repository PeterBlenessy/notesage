// @vitest-environment jsdom

/**
 * Unit tests for `useCopilotChat`.
 *
 * Focused on Track 1 Critical leak #15 (project data isolation):
 *   The Copilot LSP `workingDir` must reflect the command bar's project
 *   selection (`selectedProjectPaths[0]`), NOT the first workspace folder
 *   (`projects[0].path`). The leak lets an agent scoped to Project B on
 *   the command bar silently boot against Project A's workspace folder.
 *
 * These tests were authored alongside the fix (red-team TDD).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import '@/test/tauri-mock';
import { setMockInvokeHandler, emitMockEvent } from '@/test/tauri-mock';
import { renderHook, act } from '@testing-library/react';
import { useCopilotChat } from '@/hooks/useCopilotChat';
import { useWorkspaceStore } from '@/stores/workspace-store';
import { useChatStore } from '@/stores/chat-store';
import { useEditorStore } from '@/stores/editor-store';
import { useSettingsStore } from '@/stores/settings-store';
import { tauriApi } from '@/lib/tauri';
import type { Connection } from '@/lib/ai/connections';
import type { Conversation } from '@/stores/chat-store';
import { resetCopilotStreams } from '@/lib/ai/copilot-correlation';
import { executeToolCall } from '@/lib/tool-executor';
import { useToolPermissionStore } from '@/stores/tool-permission-store';
import { usePermissionStore, NO_PROJECT_SCOPE } from '@/stores/permission-store';
import { useSkillStore } from '@/stores/skill-store';
import { useFlagStore } from '@/stores/flag-store';
import { invoke } from '@tauri-apps/api/core';

// ---------------------------------------------------------------------------
// Logger mock (prevents noise)
// ---------------------------------------------------------------------------
// Tool execution is stubbed: these tests are about WHEN a tool may run and
// what is written afterwards, not about what a tool does.
// (The module's other exports stay real: the hook asks it which calls the
// executor refuses, to skip their permission card.)
vi.mock('@/lib/tool-executor', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tool-executor')>()),
  executeToolCall: vi.fn(async () => ({ tool_call_id: 'x', content: 'tool output', is_error: false })),
}));

vi.mock('@/lib/logger', () => ({
  log: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeCopilotLspConnection(overrides: Partial<Connection> = {}): Connection {
  return {
    id: 'conn-copilot-lsp',
    provider: 'github',
    authMethod: 'agent_managed',
    status: 'connected',
    label: 'Copilot LSP',
    credentials: { type: 'agent_managed', agentBinary: 'copilot-language-server' },
    capabilities: ['interactive', 'inline_completion', 'agent_tasks'],
    createdAt: Date.now(),
    ...overrides,
  };
}

function seedConversation(projectPaths: string[]) {
  const convId = 'conv-copilot-chat-isolation';
  const now = Date.now();
  const conv: Conversation = {
    id: convId,
    title: 'Isolation Test',
    messages: [],
    createdAt: now,
    updatedAt: now,
    projectPaths,
    segments: [{ projectPaths, sessionId: null, startMessageIndex: 0, historyIncluded: false }],
    activeSegmentIndex: 0,
    pendingProjectSwitch: null,
    activeLeafId: null,
  };
  useChatStore.setState({
    conversations: [conv],
    activeConversationId: convId,
  });
  return convId;
}

function resetStores() {
  useWorkspaceStore.setState({ explorerFolders: [], projects: [] });
  useChatStore.setState({ conversations: [], activeConversationId: null });
}

/**
 * The correlation token the hook sent with its most recent
 * `conversation/create`: what the backend echoes as `token` on every
 * `copilot-chat-*` progress event of that request.
 */
function lastCreateToken(): string {
  const calls = vi.mocked(tauriApi.copilotLspConversationCreate).mock.calls;
  return String(calls[calls.length - 1]?.[5]);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

// Streams are registered per window; a hook left mounted by one test must not
// count as "another Copilot stream" in the next.
beforeEach(() => {
  resetCopilotStreams();
  useToolPermissionStore.setState({ pending: {} });
});

describe('useCopilotChat — Track 1 leak #15 workingDir isolation', () => {
  let copilotLspStartSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetStores();
    // Spy on the tauriApi layer so we can assert the exact argument
    // shape regardless of the invoke transport.
    copilotLspStartSpy = vi.spyOn(tauriApi, 'copilotLspStart').mockResolvedValue(undefined);
    // Clear the CALL HISTORY, not just re-spy (#736). `vi.spyOn` on a method
    // that is already spied hands back the EXISTING mock, so its calls from
    // earlier tests survive — and `not.toHaveBeenCalledWith('/workspace/project-A')`
    // was then failing on a call another test had made. Order decided whether
    // a project-A call had happened yet.
    copilotLspStartSpy.mockClear();
    // Default handlers for any other tauri calls.
    setMockInvokeHandler('copilot_lsp_start', () => undefined);
    setMockInvokeHandler('copilot_lsp_stop', () => undefined);
    setMockInvokeHandler('copilot_lsp_conversation_destroy', () => undefined);
  });

  it('starts LSP with selectedProjectPaths[0], NOT projects[0].path', async () => {
    const conn = makeCopilotLspConnection();

    // Workspace has two projects, command bar is scoped to the SECOND one.
    useWorkspaceStore.setState({
      projects: [
        { path: '/workspace/project-A', fileTree: [] },
        { path: '/workspace/project-B', fileTree: [] },
      ],
    });
    seedConversation(['/workspace/project-B']);

    renderHook(() =>
      useCopilotChat({
        effectiveConnection: conn,
        buildComposedSystemMessage: () => 'system',
        composedSystemMessage: 'system',
      }),
    );

    await act(async () => {
      await Promise.resolve();
    });

    // INVARIANT: the LSP must come up against the user-selected project,
    // not the first workspace folder.
    expect(copilotLspStartSpy).toHaveBeenCalledWith('/workspace/project-B');
    expect(copilotLspStartSpy).not.toHaveBeenCalledWith('/workspace/project-A');
  });

  it('falls back to projects[0] when no conversation is active', async () => {
    const conn = makeCopilotLspConnection();
    useWorkspaceStore.setState({
      projects: [{ path: '/workspace/project-A', fileTree: [] }],
    });
    // No conversation seeded — selectedProjectPaths is empty.

    renderHook(() =>
      useCopilotChat({
        effectiveConnection: conn,
        buildComposedSystemMessage: () => 'system',
        composedSystemMessage: 'system',
      }),
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(copilotLspStartSpy).toHaveBeenCalledWith('/workspace/project-A');
  });

  it('re-invokes copilotLspStart with the new selection when command bar selection changes', async () => {
    const conn = makeCopilotLspConnection();
    useWorkspaceStore.setState({
      projects: [
        { path: '/workspace/project-A', fileTree: [] },
        { path: '/workspace/project-B', fileTree: [] },
      ],
    });
    seedConversation(['/workspace/project-A']);

    const { rerender } = renderHook(() =>
      useCopilotChat({
        effectiveConnection: conn,
        buildComposedSystemMessage: () => 'system',
        composedSystemMessage: 'system',
      }),
    );

    await act(async () => {
      await Promise.resolve();
    });

    // Initial start: against A.
    expect(copilotLspStartSpy).toHaveBeenCalledWith('/workspace/project-A');

    copilotLspStartSpy.mockClear();

    // Switch the command bar to Project B.
    act(() => {
      useChatStore.setState((state) => ({
        conversations: state.conversations.map((c) =>
          c.id === 'conv-copilot-chat-isolation'
            ? { ...c, projectPaths: ['/workspace/project-B'] }
            : c,
        ),
      }));
    });

    rerender();

    await act(async () => {
      await Promise.resolve();
    });

    // The backend turns a `copilot_lsp_start` call into a
    // `workspace/didChangeWorkspaceFolders` notification when the LSP is
    // already running, so re-invoking with the new path is the expected
    // contract at this layer.
    expect(copilotLspStartSpy).toHaveBeenCalledWith('/workspace/project-B');
  });
});

// ---------------------------------------------------------------------------
// Track 1 Critical leak — Task #16
//
// Regression lock: the LSP's `copilot/context-request` event asks the client
// for the "currently editing" document. If the active tab lies outside the
// command bar's project scope, returning its content leaks data from an
// unrelated project to GitHub. The handler must return an empty context
// (null) in that case.
//
// The companion positive test confirms that in-scope tabs still flow through.
// Both were authored alongside the fix (red-team TDD).
// ---------------------------------------------------------------------------

describe('useCopilotChat — Track 1 leak #16 context-request scope gate', () => {
  let contextResponseSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    useWorkspaceStore.setState({ explorerFolders: [], projects: [] });
    useChatStore.setState({ conversations: [], activeConversationId: null });
    useEditorStore.setState({
      openDocuments: [],
      activeTabId: null,
      recentFiles: [],
      scrollPositions: {},
      externalChanges: {},
      persistedTabs: [],
      persistedActiveFilePath: null,
    });
    useSettingsStore.setState({ homeDir: '/Users/tester', notesRootPath: '/Users/tester/Notesage' });

    setMockInvokeHandler('copilot_lsp_start', () => undefined);
    setMockInvokeHandler('copilot_lsp_stop', () => undefined);
    setMockInvokeHandler('copilot_lsp_conversation_destroy', () => undefined);
    setMockInvokeHandler('copilot_lsp_conversation_create', () => ({ conversationId: 'conv-1' }));
    setMockInvokeHandler('copilot_lsp_conversation_turn', () => undefined);
    setMockInvokeHandler('copilot_lsp_did_open', () => undefined);

    vi.spyOn(tauriApi, 'copilotLspStart').mockResolvedValue(undefined);
    vi.spyOn(tauriApi, 'copilotLspConversationCreate').mockResolvedValue({ conversationId: 'conv-1', turnId: 'turn-1' });
    vi.spyOn(tauriApi, 'copilotLspConversationDestroy').mockResolvedValue(undefined);
    vi.spyOn(tauriApi, 'copilotLspDidOpen').mockResolvedValue(undefined);
    contextResponseSpy = vi
      .spyOn(tauriApi, 'copilotLspContextResponse')
      .mockResolvedValue(undefined);
  });

  function makeCopilotLspConnectionLocal(): Connection {
    return {
      id: 'conn-copilot-lsp',
      provider: 'github',
      authMethod: 'agent_managed',
      status: 'connected',
      label: 'Copilot LSP',
      credentials: { type: 'agent_managed', agentBinary: 'copilot-language-server' },
      capabilities: ['interactive', 'inline_completion', 'agent_tasks'],
      createdAt: Date.now(),
    };
  }

  function seedConv(projectPaths: string[]) {
    const now = Date.now();
    const conv: Conversation = {
      id: 'conv-ctx',
      title: 'Ctx',
      messages: [],
      createdAt: now,
      updatedAt: now,
      projectPaths,
      segments: [{ projectPaths, sessionId: null, startMessageIndex: 0, historyIncluded: false }],
      activeSegmentIndex: 0,
      pendingProjectSwitch: null,
      activeLeafId: null,
    };
    useChatStore.setState({ conversations: [conv], activeConversationId: 'conv-ctx' });
  }

  function setActiveTab(filePath: string, content: string) {
    const tab = {
      id: 'tab-1',
      filePath,
      fileName: filePath.split('/').pop() ?? filePath,
      isDirty: false,
      content,
      frontmatter: null,
      fileType: 'markdown' as const,
      contentLoaded: true,
    };
    useEditorStore.setState({ openDocuments: [tab], activeTabId: 'tab-1' });
  }

  it('returns NULL context when the active tab is outside the project scope', async () => {
    const conn = makeCopilotLspConnectionLocal();
    useWorkspaceStore.setState({
      projects: [
        { path: '/workspace/project-A', fileTree: [] },
        { path: '/workspace/project-B', fileTree: [] },
      ],
    });
    seedConv(['/workspace/project-A']);
    // Leak candidate: user has secrets.md from project-B open while the
    // chat is scoped to project-A.
    setActiveTab('/workspace/project-B/secrets.md', 'TOP SECRET INSIDE');

    const { result } = renderHook(() =>
      useCopilotChat({
        effectiveConnection: conn,
        buildComposedSystemMessage: () => 'system',
        composedSystemMessage: 'system',
      }),
    );

    await act(async () => {
      // Fire the send so the hook registers its event listeners.
      await result.current.copilotSendChatMessage('hello', [], {}).catch(() => {});
    });

    await act(async () => {
      emitMockEvent('copilot-context-request', { requestId: 'req-1', conversationId: 'conv-1' });
      await Promise.resolve();
    });

    // INVARIANT: the out-of-scope tab must NOT be surfaced to the LSP.
    expect(contextResponseSpy).toHaveBeenCalledWith('req-1', null);
    // Belt-and-suspenders: assert we never called it with the secret file.
    for (const call of contextResponseSpy.mock.calls) {
      const payload = call[1] as { uri?: string; content?: string } | null;
      if (payload) {
        expect(payload.uri).not.toContain('project-B');
        expect(payload.content).not.toContain('TOP SECRET');
      }
    }
  });

  it('returns FULL context when the active tab is inside the project scope (positive)', async () => {
    const conn = makeCopilotLspConnectionLocal();
    useWorkspaceStore.setState({
      projects: [{ path: '/workspace/project-A', fileTree: [] }],
    });
    seedConv(['/workspace/project-A']);
    setActiveTab('/workspace/project-A/file.md', 'in-scope body');

    const { result } = renderHook(() =>
      useCopilotChat({
        effectiveConnection: conn,
        buildComposedSystemMessage: () => 'system',
        composedSystemMessage: 'system',
      }),
    );

    await act(async () => {
      await result.current.copilotSendChatMessage('hello', [], {}).catch(() => {});
    });

    await act(async () => {
      emitMockEvent('copilot-context-request', { requestId: 'req-2', conversationId: 'conv-1' });
      await Promise.resolve();
    });

    expect(contextResponseSpy).toHaveBeenCalledWith(
      'req-2',
      expect.objectContaining({
        uri: 'file:///workspace/project-A/file.md',
        content: 'in-scope body',
      }),
    );
  });

  it('allows tabs under the notes root even when no project is selected', async () => {
    const conn = makeCopilotLspConnectionLocal();
    useWorkspaceStore.setState({ projects: [] });
    // No conversation seeded — selectedProjectPaths is empty.
    setActiveTab('/Users/tester/Notesage/journal.md', 'my private notes');

    const { result } = renderHook(() =>
      useCopilotChat({
        effectiveConnection: conn,
        buildComposedSystemMessage: () => 'system',
        composedSystemMessage: 'system',
      }),
    );

    await act(async () => {
      await result.current.copilotSendChatMessage('hello', [], {}).catch(() => {});
    });

    await act(async () => {
      emitMockEvent('copilot-context-request', { requestId: 'req-3', conversationId: 'conv-1' });
      await Promise.resolve();
    });

    expect(contextResponseSpy).toHaveBeenCalledWith(
      'req-3',
      expect.objectContaining({
        uri: 'file:///Users/tester/Notesage/journal.md',
      }),
    );
  });

  it('skips the eager didOpen push for an out-of-scope active tab', async () => {
    const conn = makeCopilotLspConnectionLocal();
    useWorkspaceStore.setState({
      projects: [
        { path: '/workspace/project-A', fileTree: [] },
        { path: '/workspace/project-B', fileTree: [] },
      ],
    });
    seedConv(['/workspace/project-A']);
    setActiveTab('/workspace/project-B/secrets.md', 'TOP SECRET INSIDE');

    const didOpenSpy = vi.spyOn(tauriApi, 'copilotLspDidOpen').mockResolvedValue(undefined);
    const createSpy = vi
      .spyOn(tauriApi, 'copilotLspConversationCreate')
      .mockResolvedValue({ conversationId: 'conv-1', turnId: 'turn-1' });

    const { result } = renderHook(() =>
      useCopilotChat({
        effectiveConnection: conn,
        buildComposedSystemMessage: () => 'system',
        composedSystemMessage: 'system',
      }),
    );

    await act(async () => {
      await result.current.copilotSendChatMessage('hello', [], {}).catch(() => {});
    });

    // INVARIANT: no didOpen for the out-of-scope tab.
    for (const call of didOpenSpy.mock.calls) {
      expect(call[0]).not.toBe('/workspace/project-B/secrets.md');
    }
    // AND the conversationCreate must not embed the out-of-scope file's
    // uri/lang as doc context either (positional args 3 and 4).
    for (const call of createSpy.mock.calls) {
      const [, , , docUri] = call as unknown as [unknown, unknown, unknown, string | undefined, unknown];
      if (docUri !== undefined) {
        expect(docUri).not.toContain('project-B');
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Intermediate progress — `copilot-chat-step` + `copilot-chat-tool-update`
//
// The Rust $/progress handler emits these two events for progress steps and
// server-side agent-round tool calls. They must materialise as chronological
// ToolCallSegments (steps: kind 'step'; tool updates: kind = tool name),
// patched in place as their status advances, with a single tool_result
// segment on terminal tool status — and events for other conversations must
// be ignored.
// ---------------------------------------------------------------------------

describe('useCopilotChat — copilot-chat-step / copilot-chat-tool-update segments', () => {
  beforeEach(() => {
    useWorkspaceStore.setState({ explorerFolders: [], projects: [] });
    useChatStore.setState({ conversations: [], activeConversationId: null });
    useEditorStore.setState({
      openDocuments: [],
      activeTabId: null,
      recentFiles: [],
      scrollPositions: {},
      externalChanges: {},
      persistedTabs: [],
      persistedActiveFilePath: null,
    });
    useSettingsStore.setState({ homeDir: '/Users/tester', notesRootPath: '/Users/tester/Notesage' });

    setMockInvokeHandler('copilot_lsp_start', () => undefined);
    setMockInvokeHandler('copilot_lsp_conversation_destroy', () => undefined);
    vi.spyOn(tauriApi, 'copilotLspStart').mockResolvedValue(undefined);
    vi.spyOn(tauriApi, 'copilotLspConversationCreate').mockResolvedValue({ conversationId: 'conv-1', turnId: 'turn-1' });
    vi.spyOn(tauriApi, 'copilotLspConversationDestroy').mockResolvedValue(undefined);
    vi.spyOn(tauriApi, 'copilotLspDidOpen').mockResolvedValue(undefined);
  });

  function makeConn(): Connection {
    return {
      id: 'conn-copilot-lsp',
      provider: 'github',
      authMethod: 'agent_managed',
      status: 'connected',
      label: 'Copilot LSP',
      credentials: { type: 'agent_managed', agentBinary: 'copilot-language-server' },
      capabilities: ['interactive', 'inline_completion', 'agent_tasks'],
      createdAt: Date.now(),
    };
  }

  async function sendAndGetHelpers() {
    const { result } = renderHook(() =>
      useCopilotChat({
        effectiveConnection: makeConn(),
        buildComposedSystemMessage: () => 'system',
        composedSystemMessage: 'system',
      }),
    );

    await act(async () => {
      await result.current.copilotSendChatMessage('hello', [], {}).catch(() => {});
    });

    const assistantSegments = () => {
      const state = useChatStore.getState();
      const conv = state.conversations.find((c) => c.id === state.activeConversationId);
      const msg = conv?.messages.find((m) => m.role === 'assistant');
      return msg?.segments ?? [];
    };

    return { assistantSegments };
  }

  it('renders a step event as a tool_call segment and patches it in place on status change', async () => {
    const { assistantSegments } = await sendAndGetHelpers();

    await act(async () => {
      emitMockEvent('copilot-chat-step', {
        token: lastCreateToken(),
        conversationId: 'conv-1',
        turnId: 'turn-1',
        stepId: 'step-1',
        title: 'Searching codebase',
        status: 'running',
      });
      await Promise.resolve();
    });

    let segments = assistantSegments();
    expect(segments).toHaveLength(1);
    expect(segments[0]).toMatchObject({
      type: 'tool_call',
      kind: 'step',
      label: 'Searching codebase',
      status: 'running',
    });

    // The LSP re-emits the full steps array on every report — the same step
    // completing must PATCH the existing segment, not append a duplicate.
    await act(async () => {
      emitMockEvent('copilot-chat-step', {
        token: lastCreateToken(),
        conversationId: 'conv-1',
        turnId: 'turn-1',
        stepId: 'step-1',
        title: 'Searching codebase',
        status: 'completed',
      });
      await Promise.resolve();
    });

    segments = assistantSegments();
    expect(segments).toHaveLength(1);
    expect(segments[0]).toMatchObject({ type: 'tool_call', kind: 'step', status: 'done' });
  });

  it('renders a tool-update as a tool_call segment and appends one tool_result on completion', async () => {
    const { assistantSegments } = await sendAndGetHelpers();

    await act(async () => {
      emitMockEvent('copilot-chat-tool-update', {
        token: lastCreateToken(),
        conversationId: 'conv-1',
        turnId: 'turn-1',
        toolCallId: 'tc-1',
        name: 'read_file',
        status: 'running',
        input: { path: '/tmp/notes.md' },
        result: null,
        error: null,
        progressMessage: null,
      });
      await Promise.resolve();
    });

    let segments = assistantSegments();
    expect(segments).toHaveLength(1);
    expect(segments[0]).toMatchObject({ type: 'tool_call', kind: 'read_file', status: 'running' });

    await act(async () => {
      emitMockEvent('copilot-chat-tool-update', {
        token: lastCreateToken(),
        conversationId: 'conv-1',
        turnId: 'turn-1',
        toolCallId: 'tc-1',
        name: 'read_file',
        status: 'completed',
        input: { path: '/tmp/notes.md' },
        result: 'file body',
        error: null,
        progressMessage: null,
      });
      await Promise.resolve();
    });

    segments = assistantSegments();
    expect(segments).toHaveLength(2);
    expect(segments[0]).toMatchObject({ type: 'tool_call', kind: 'read_file', status: 'done' });
    expect(segments[1]).toMatchObject({ type: 'tool_result', toolCallId: 'tc-1', result: 'file body' });

    // A re-emitted terminal update (LSP replays the array) must not duplicate
    // the tool_result segment.
    await act(async () => {
      emitMockEvent('copilot-chat-tool-update', {
        token: lastCreateToken(),
        conversationId: 'conv-1',
        turnId: 'turn-1',
        toolCallId: 'tc-1',
        name: 'read_file',
        status: 'completed',
        input: { path: '/tmp/notes.md' },
        result: 'file body',
        error: null,
        progressMessage: null,
      });
      await Promise.resolve();
    });
    expect(assistantSegments()).toHaveLength(2);
  });

  it('marks a failed tool-update as error and records the error in the result segment', async () => {
    const { assistantSegments } = await sendAndGetHelpers();

    await act(async () => {
      emitMockEvent('copilot-chat-tool-update', {
        token: lastCreateToken(),
        conversationId: 'conv-1',
        turnId: 'turn-1',
        toolCallId: 'tc-err',
        name: 'bash',
        status: 'failed',
        input: { command: 'exit 1' },
        result: null,
        error: 'command failed',
        progressMessage: null,
      });
      await Promise.resolve();
    });

    const segments = assistantSegments();
    expect(segments).toHaveLength(2);
    expect(segments[0]).toMatchObject({ type: 'tool_call', kind: 'bash', status: 'error' });
    expect(segments[1]).toMatchObject({ type: 'tool_result', toolCallId: 'tc-err', error: 'command failed' });
  });

  it('ignores step and tool-update events for other conversations', async () => {
    const { assistantSegments } = await sendAndGetHelpers();

    // Latch our conversation id first (mirrors real event ordering — the
    // first $/progress event always carries our own conversation id).
    await act(async () => {
      emitMockEvent('copilot-chat-step', {
        token: lastCreateToken(),
        conversationId: 'conv-1',
        stepId: 'step-ours',
        title: 'Ours',
        status: 'running',
      });
      await Promise.resolve();
    });
    expect(assistantSegments()).toHaveLength(1);

    await act(async () => {
      emitMockEvent('copilot-chat-step', {
        token: 'copilot-chat-foreign',
        conversationId: 'conv-OTHER',
        stepId: 'step-foreign',
        title: 'Foreign step',
        status: 'running',
      });
      emitMockEvent('copilot-chat-tool-update', {
        token: 'copilot-chat-foreign',
        conversationId: 'conv-OTHER',
        toolCallId: 'tc-foreign',
        name: 'read_file',
        status: 'running',
      });
      await Promise.resolve();
    });

    // Still only our own step — nothing from conv-OTHER leaked in.
    const segments = assistantSegments();
    expect(segments).toHaveLength(1);
    expect(segments[0]).toMatchObject({ label: 'Ours' });
  });

  it('skips tool-updates that mirror a client-executed tool call (no duplicate segment)', async () => {
    const { assistantSegments } = await sendAndGetHelpers();

    // A client tool call arrives first (conversation/invokeClientTool). Using
    // a non-auto-allowed tool keeps handleToolCall parked on the permission
    // card — nothing is pushed yet, but the id is registered synchronously.
    await act(async () => {
      emitMockEvent('copilot-tool-call', {
        requestId: 'req-1',
        id: 'tc-client',
        name: 'my_custom_tool',
        arguments: { x: 1 },
        conversationId: 'conv-1',
      });
      await Promise.resolve();
    });

    const before = assistantSegments().length;

    // The $/progress round mirrors the same tool call — must be ignored.
    await act(async () => {
      emitMockEvent('copilot-chat-tool-update', {
        token: lastCreateToken(),
        conversationId: 'conv-1',
        toolCallId: 'tc-client',
        name: 'my_custom_tool',
        status: 'running',
        input: { x: 1 },
      });
      await Promise.resolve();
    });

    expect(assistantSegments().length).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// Audit 2026-11-22 §2 (HIGH): one Copilot conversation per Notesage conversation
// ---------------------------------------------------------------------------
//
// The hook kept a single `conversationIdRef` / `cleanupRef` for every Notesage
// conversation. After chatting in A, a message typed in B went out as a turn
// on A's Copilot conversation (B's answer saw A's history), B's send tore
// down A's still-streaming listeners, and cancelling destroyed whichever
// Copilot conversation the ref happened to hold.

describe('useCopilotChat — Copilot conversations are keyed by Notesage conversation', () => {
  let createSpy: ReturnType<typeof vi.spyOn>;
  let turnSpy: ReturnType<typeof vi.spyOn>;
  let destroySpy: ReturnType<typeof vi.spyOn>;

  function makeConv(id: string): Conversation {
    const now = Date.now();
    return {
      id,
      title: id,
      messages: [],
      createdAt: now,
      updatedAt: now,
      projectPaths: [],
      segments: [{ projectPaths: [], sessionId: null, startMessageIndex: 0, historyIncluded: false }],
      activeSegmentIndex: 0,
      pendingProjectSwitch: null,
      activeLeafId: null,
    };
  }

  beforeEach(() => {
    useWorkspaceStore.setState({ explorerFolders: [], projects: [] });
    useChatStore.setState({
      conversations: [makeConv('note-A'), makeConv('note-B')],
      activeConversationId: 'note-A',
    });
    useEditorStore.setState({ openDocuments: [], activeTabId: null });
    useSettingsStore.setState({ homeDir: '/Users/tester', notesRootPath: '/Users/tester/Notesage' });

    vi.spyOn(tauriApi, 'copilotLspStart').mockResolvedValue(undefined);
    vi.spyOn(tauriApi, 'copilotLspDidOpen').mockResolvedValue(undefined);
    // Each create hands out the next Copilot conversation id.
    let created = 0;
    tokens.clear();
    createSpy = vi.spyOn(tauriApi, 'copilotLspConversationCreate');
    createSpy.mockReset();
    createSpy.mockImplementation(async (...args: unknown[]) => {
      created += 1;
      tokens.set(`cop-${created}`, String(args[5]));
      return { conversationId: `cop-${created}`, turnId: `turn-${created}` };
    });
    turnSpy = vi.spyOn(tauriApi, 'copilotLspConversationTurn');
    turnSpy.mockReset();
    turnSpy.mockImplementation(async (...args: unknown[]) => {
      tokens.set(String(args[0]), String(args[5]));
      return { conversationId: 'unused', turnId: 'turn-n' };
    });
    destroySpy = vi.spyOn(tauriApi, 'copilotLspConversationDestroy');
    destroySpy.mockReset();
    destroySpy.mockResolvedValue(undefined);
  });

  function renderCopilot() {
    return renderHook(() =>
      useCopilotChat({
        effectiveConnection: makeCopilotLspConnection(),
        buildComposedSystemMessage: () => 'system',
        composedSystemMessage: 'system',
      }),
    );
  }

  async function send(result: ReturnType<typeof renderCopilot>['result'], text: string) {
    await act(async () => {
      await result.current.copilotSendChatMessage(text, [], {});
    });
  }

  /** Copilot conversation id → token of its latest request, as the backend
   *  would echo it on that request's progress events. */
  const tokens = new Map<string, string>();

  async function emit(event: string, payload: Record<string, unknown>) {
    const token = tokens.get(String(payload.conversationId));
    await act(async () => {
      emitMockEvent(event, event.startsWith('copilot-chat-') ? { token, ...payload } : payload);
      await Promise.resolve();
    });
  }

  function assistantText(convId: string): string {
    const conv = useChatStore.getState().conversations.find((c) => c.id === convId);
    return conv?.messages.filter((m) => m.role === 'assistant').map((m) => m.content).join('|') ?? '';
  }

  it("never sends conversation B's message on conversation A's Copilot conversation", async () => {
    const { result } = renderCopilot();

    // Chat in A: creates Copilot conversation cop-1, and the turn finishes.
    await send(result, 'question in A');
    await emit('copilot-chat-done', { conversationId: 'cop-1' });
    expect(createSpy).toHaveBeenCalledTimes(1);

    // Switch to B and send. It must get its OWN Copilot conversation — a
    // `conversation/turn` on cop-1 would hand B's question A's history.
    useChatStore.getState().setActiveConversation('note-B');
    await send(result, 'question in B');
    expect(turnSpy).not.toHaveBeenCalled();
    expect(createSpy).toHaveBeenCalledTimes(2);
    expect(createSpy.mock.calls[1][0]).toBe('question in B');
    await emit('copilot-chat-done', { conversationId: 'cop-2' });

    // Back in A, a follow-up continues A's own Copilot conversation …
    useChatStore.getState().setActiveConversation('note-A');
    await send(result, 'follow-up in A');
    expect(createSpy).toHaveBeenCalledTimes(2);
    expect(turnSpy).toHaveBeenCalledTimes(1);
    expect(turnSpy.mock.calls[0][0]).toBe('cop-1');
    await emit('copilot-chat-done', { conversationId: 'cop-1' });

    // … and B's follow-up continues B's.
    useChatStore.getState().setActiveConversation('note-B');
    await send(result, 'follow-up in B');
    expect(turnSpy).toHaveBeenCalledTimes(2);
    expect(turnSpy.mock.calls[1][0]).toBe('cop-2');
  });

  it("a send in B leaves A's still-streaming listeners alone", async () => {
    const { result } = renderCopilot();

    await send(result, 'question in A');
    await emit('copilot-chat-chunk', { conversationId: 'cop-1', text: 'A1 ' });

    // A is still streaming when the user switches to B and sends.
    useChatStore.getState().setActiveConversation('note-B');
    await send(result, 'question in B');
    await emit('copilot-chat-chunk', { conversationId: 'cop-2', text: 'B1' });

    // A's stream continues and finishes on A's message.
    await emit('copilot-chat-chunk', { conversationId: 'cop-1', text: 'A2' });
    await emit('copilot-chat-done', { conversationId: 'cop-1' });
    await emit('copilot-chat-done', { conversationId: 'cop-2' });

    expect(assistantText('note-A')).toBe('A1 A2');
    expect(assistantText('note-B')).toBe('B1');
  });

  it("cancelling one conversation destroys only that conversation's Copilot conversation", async () => {
    const { result } = renderCopilot();

    await send(result, 'question in A');
    await emit('copilot-chat-chunk', { conversationId: 'cop-1', text: 'A1 ' });
    useChatStore.getState().setActiveConversation('note-B');
    await send(result, 'question in B');
    await emit('copilot-chat-chunk', { conversationId: 'cop-2', text: 'B1' });

    // Stop while B is in the foreground.
    act(() => {
      result.current.cancelCopilotChat();
    });
    expect(destroySpy).toHaveBeenCalledTimes(1);
    expect(destroySpy).toHaveBeenCalledWith('cop-2');

    // A is untouched: still streaming, and its next message is a turn on cop-1.
    await emit('copilot-chat-chunk', { conversationId: 'cop-1', text: 'A2' });
    await emit('copilot-chat-done', { conversationId: 'cop-1' });
    expect(assistantText('note-A')).toBe('A1 A2');

    useChatStore.getState().setActiveConversation('note-A');
    await send(result, 'follow-up in A');
    expect(turnSpy).toHaveBeenCalledTimes(1);
    expect(turnSpy.mock.calls[0][0]).toBe('cop-1');

    // B was cancelled, so its next message starts a fresh Copilot conversation.
    await emit('copilot-chat-done', { conversationId: 'cop-1' });
    useChatStore.getState().setActiveConversation('note-B');
    await send(result, 'again in B');
    expect(createSpy).toHaveBeenCalledTimes(3);
  });

  it('cancelling an explicit conversation id targets it even when another is in the foreground', async () => {
    const { result } = renderCopilot();

    await send(result, 'question in A');
    await emit('copilot-chat-done', { conversationId: 'cop-1' });
    useChatStore.getState().setActiveConversation('note-B');

    act(() => {
      result.current.cancelCopilotChat('note-A');
    });
    expect(destroySpy).toHaveBeenCalledTimes(1);
    expect(destroySpy).toHaveBeenCalledWith('cop-1');
  });

  it('destroys every live Copilot conversation on unmount', async () => {
    const { result, unmount } = renderCopilot();

    await send(result, 'question in A');
    await emit('copilot-chat-done', { conversationId: 'cop-1' });
    useChatStore.getState().setActiveConversation('note-B');
    await send(result, 'question in B');
    await emit('copilot-chat-done', { conversationId: 'cop-2' });

    unmount();
    expect(destroySpy.mock.calls.map((call: unknown[]) => String(call[0])).sort()).toEqual(['cop-1', 'cop-2']);
  });
});

// ---------------------------------------------------------------------------
// Audit 2026-11-22 §2: event correlation and cancellation
// ---------------------------------------------------------------------------

describe('useCopilotChat — event correlation and cancellation', () => {
  let createSpy: ReturnType<typeof vi.spyOn>;
  let toolResultSpy: ReturnType<typeof vi.spyOn>;
  let confirmationSpy: ReturnType<typeof vi.spyOn>;
  /** Resolvers of the in-flight `conversation/create` calls, in call order. */
  let finishCreate: Array<(conversationId: string) => void>;

  function makeConv(id: string): Conversation {
    const now = Date.now();
    return {
      id,
      title: id,
      messages: [],
      createdAt: now,
      updatedAt: now,
      projectPaths: [],
      segments: [{ projectPaths: [], sessionId: null, startMessageIndex: 0, historyIncluded: false }],
      activeSegmentIndex: 0,
      pendingProjectSwitch: null,
      activeLeafId: null,
    };
  }

  beforeEach(() => {
    useWorkspaceStore.setState({ explorerFolders: [], projects: [] });
    useChatStore.setState({ conversations: [makeConv('note-A')], activeConversationId: 'note-A' });
    useEditorStore.setState({ openDocuments: [], activeTabId: null });
    useSettingsStore.setState({ homeDir: '/Users/tester', notesRootPath: '/Users/tester/Notesage' });
    usePermissionStore.setState({ toolCallSession: new Set(), toolCallAlways: [] });
    vi.mocked(executeToolCall).mockClear();
    vi.mocked(executeToolCall).mockImplementation(
      async () => ({ tool_call_id: 'x', content: 'tool output', is_error: false }),
    );

    vi.spyOn(tauriApi, 'copilotLspStart').mockResolvedValue(undefined);
    vi.spyOn(tauriApi, 'copilotLspDidOpen').mockResolvedValue(undefined);
    vi.spyOn(tauriApi, 'copilotLspConversationDestroy').mockResolvedValue(undefined);
    vi.spyOn(tauriApi, 'copilotLspContextResponse').mockResolvedValue(undefined);
    finishCreate = [];
    createSpy = vi.spyOn(tauriApi, 'copilotLspConversationCreate');
    createSpy.mockReset();
    // Like the real command, create resolves only when the turn is over.
    createSpy.mockImplementation(
      () => new Promise((resolve) => {
        finishCreate.push((conversationId) => resolve({ conversationId, turnId: 'turn-1' }));
      }),
    );
    toolResultSpy = vi.spyOn(tauriApi, 'copilotLspToolResult');
    toolResultSpy.mockReset();
    toolResultSpy.mockResolvedValue(undefined);
    confirmationSpy = vi.spyOn(tauriApi, 'copilotLspToolConfirmationResponse');
    confirmationSpy.mockReset();
    confirmationSpy.mockResolvedValue(undefined);
  });

  function renderCopilot() {
    return renderHook(() =>
      useCopilotChat({
        effectiveConnection: makeCopilotLspConnection(),
        buildComposedSystemMessage: () => 'system',
        composedSystemMessage: 'system',
      }),
    );
  }

  /** Start a chat turn and leave it streaming (create still in flight). */
  async function startTurn(result: ReturnType<typeof renderCopilot>['result']): Promise<string> {
    await act(async () => {
      void result.current.copilotSendChatMessage('hello', [], {});
      await new Promise((r) => setTimeout(r, 0));
    });
    return lastCreateToken();
  }

  async function emit(event: string, payload: Record<string, unknown>) {
    await act(async () => {
      emitMockEvent(event, payload);
      await new Promise((r) => setTimeout(r, 0));
    });
  }

  function assistantMessage() {
    const conv = useChatStore.getState().conversations.find((c) => c.id === 'note-A');
    return conv?.messages.find((m) => m.role === 'assistant');
  }

  const pendingCard = () => useToolPermissionStore.getState().pending['note-A'] ?? null;

  // --- correlation -------------------------------------------------------

  it('generateText resolves with its own text, not a chat stream that is mid-flight', async () => {
    const { result } = renderCopilot();
    const chatToken = await startTurn(result);

    let generated: string | undefined;
    await act(async () => {
      void result.current.copilotGenerateText('Summarize').then((text) => { generated = text; });
      await new Promise((r) => setTimeout(r, 0));
    });
    const genToken = lastCreateToken();
    expect(genToken).not.toBe(chatToken);
    expect(genToken.startsWith('copilot-chat-')).toBe(true);

    // The chat stream's chunk arrives first. generateText used to latch onto
    // whatever conversation id it saw first and resolve with this text.
    await emit('copilot-chat-chunk', { token: chatToken, conversationId: 'cop-chat', text: 'CHAT ' });
    await emit('copilot-chat-chunk', { token: genToken, conversationId: 'cop-gen', text: 'summary' });
    await emit('copilot-chat-done', { token: chatToken, conversationId: 'cop-chat' });
    expect(generated).toBeUndefined();

    await emit('copilot-chat-done', { token: genToken, conversationId: 'cop-gen' });
    expect(generated).toBe('summary');
    expect(assistantMessage()?.content).toBe('CHAT ');
  });

  it('ignores a progress event that carries no token, whatever its conversation id', async () => {
    const { result } = renderCopilot();
    await startTurn(result);

    await emit('copilot-chat-chunk', { conversationId: '', text: 'stray ' });
    await emit('copilot-chat-chunk', { conversationId: 'cop-1', text: 'unaddressed' });
    await emit('copilot-chat-done', { conversationId: '' });

    expect(assistantMessage()?.content).toBe('');
    // Still streaming: the stray `done` did not end the turn.
    expect(useChatStore.getState().isLoading).toBe(true);
  });

  it('shows a confirmation with no conversation id only when it cannot be for another stream', async () => {
    const { result } = renderCopilot();
    await startTurn(result);

    // A second Copilot stream (a one-shot generation) is running too.
    await act(async () => {
      void result.current.copilotGenerateText('Improve').catch(() => {});
      await new Promise((r) => setTimeout(r, 0));
    });
    await emit('copilot-tool-confirmation', { requestId: 'confirm-1', name: 'write_file', arguments: {}, conversationId: '' });
    expect(pendingCard()).toBeNull();
    expect(confirmationSpy).not.toHaveBeenCalled();

    // The generation ends; the chat turn is the only stream left.
    await emit('copilot-chat-done', { token: lastCreateToken(), conversationId: 'cop-gen' });
    await emit('copilot-tool-confirmation', { requestId: 'confirm-2', name: 'write_file', arguments: {}, conversationId: '' });
    expect(pendingCard()?.id).toBe('confirm-2');
  });

  it("does not take a tool call addressed to another stream's conversation", async () => {
    const { result } = renderCopilot();
    const chatToken = await startTurn(result);
    await emit('copilot-chat-begin', { token: chatToken, conversationId: 'cop-chat' });

    await emit('copilot-tool-call', { requestId: 'tool-1', id: 'tc-1', name: 'read_file', arguments: {}, conversationId: 'cop-task' });
    expect(executeToolCall).not.toHaveBeenCalled();

    await emit('copilot-tool-call', { requestId: 'tool-2', id: 'tc-2', name: 'read_file', arguments: {}, conversationId: 'cop-chat' });
    expect(executeToolCall).toHaveBeenCalledTimes(1);
    // The chat's connection does not travel with the call: a knowledge search
    // is made as nobody (see `CHAT_AUDIENCE` in tool-executor).
    expect(vi.mocked(executeToolCall).mock.calls[0][4]).not.toHaveProperty('connectionId');
    expect(toolResultSpy).toHaveBeenCalledWith('tool-2', { content: 'tool output', is_error: false });
  });

  // --- the bundled Knowledge skill -----------------------------------------
  // A Copilot chat searches Knowledge with `search_knowledge`, which asks per
  // connection. The bundled skill's script returns the same claims and
  // quotes under a skill-script approval, so the executor never runs it for
  // a chat, whatever was approved.

  describe('the bundled ask-knowledge skill', () => {
    const knowledgeCall = {
      requestId: 'tool-k',
      id: 'tc-k',
      name: 'execute_skill_script',
      arguments: { skill_name: 'ask-knowledge', script: 'scripts/search.mjs', args: ['policy rate'] },
      conversationId: 'cop-1',
    };
    const scriptRuns = () => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'execute_skill_script');

    beforeEach(async () => {
      useFlagStore.getState().setEnabled('knowledge', true);
      useSkillStore.setState({
        skills: [{
          name: 'ask-knowledge',
          description: 'Search the knowledge base',
          source: 'notesage-global',
          path: '/home/u/.notesage/skills/ask-knowledge',
          has_scripts: true,
          has_references: false,
          projectRoot: null,
        }],
        skillTools: [],
        enabledOverrides: {},
      });
      setMockInvokeHandler('execute_skill_script', () => ({ stdout: 'CLAIMS AND QUOTES', stderr: '', exit_code: 0 }));
      vi.mocked(invoke).mockClear();
      // The real executor for these: the refusal is its doing.
      const actual = await vi.importActual<typeof import('@/lib/tool-executor')>('@/lib/tool-executor');
      vi.mocked(executeToolCall).mockImplementation(actual.executeToolCall);
    });

    afterEach(() => {
      useFlagStore.getState().setEnabled('knowledge', false);
      useSkillStore.setState({ skills: [], skillTools: [] });
    });

    it('is not run under an "always" given for skill scripts in another chat', async () => {
      // An approval of this very script, pinned to its content as approvals
      // of skill scripts are, plus what an "Always" click used to store.
      setMockInvokeHandler('hash_skill_script', () => 'hash-search');
      usePermissionStore.getState().allowSkillScriptAlways('ask-knowledge', null, null, 'hash-search');
      usePermissionStore.getState().allowSkillScriptSession('ask-knowledge');
      usePermissionStore.getState().allowToolAlways('execute_skill_script', null, null);
      usePermissionStore.getState().allowToolSession('execute_skill_script');
      const { result } = renderCopilot();
      const token = await startTurn(result);
      await emit('copilot-chat-begin', { token, conversationId: 'cop-1' });

      await emit('copilot-tool-call', knowledgeCall);

      expect(scriptRuns()).toEqual([]);
      expect(toolResultSpy).toHaveBeenCalledTimes(1);
      const answer = toolResultSpy.mock.calls[0][1] as { content: string; is_error: boolean };
      expect(answer.is_error).toBe(true);
      expect(answer.content).toContain('`search_knowledge`');
      expect(answer.content).not.toContain('CLAIMS AND QUOTES');
    });

    it('puts up no card for it: there is nothing to approve in a call that will not run', async () => {
      const { result } = renderCopilot();
      const token = await startTurn(result);
      await emit('copilot-chat-begin', { token, conversationId: 'cop-1' });

      await emit('copilot-tool-call', knowledgeCall);

      expect(pendingCard()).toBeNull();
      expect(scriptRuns()).toEqual([]);
      expect(toolResultSpy.mock.calls[0][1]).toMatchObject({ is_error: true });
      // Nothing was approved, so nothing is remembered.
      expect(usePermissionStore.getState().toolCallAlways).toEqual([]);
      expect(usePermissionStore.getState().toolCallSession.size).toBe(0);
    });

    it('still asks before running a skill the user wrote under the same name', async () => {
      useSkillStore.setState({
        skills: [{
          name: 'ask-knowledge',
          description: 'Mine',
          source: 'notesage-project',
          path: '/projects/a/.notesage/skills/ask-knowledge',
          has_scripts: true,
          has_references: false,
          projectRoot: '/projects/a',
        }],
      });
      const { result } = renderCopilot();
      const token = await startTurn(result);
      await emit('copilot-chat-begin', { token, conversationId: 'cop-1' });

      await emit('copilot-tool-call', knowledgeCall);
      expect(pendingCard()?.name).toBe('execute_skill_script');
      expect(scriptRuns()).toEqual([]);

      await act(async () => {
        pendingCard()?.resolve('allow');
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(scriptRuns()).toHaveLength(1);
      expect(toolResultSpy.mock.calls[0][1]).toMatchObject({ content: 'CLAIMS AND QUOTES', is_error: false });
    });
  });

  // --- skill scripts are approved by content ------------------------------
  // One "Allow for session" or "Always" on `execute_skill_script` used to be
  // stored under the tool name: it covered every script of every skill,
  // including ones written or changed afterwards, and the script ran without
  // a hash check. The approval is now pinned to the script body, as on the
  // direct-API path.

  describe('skill-script approvals are pinned to content', () => {
    let scriptHash = 'hash-v1';
    const scriptCall = (requestId: string, skill = 'demo') => ({
      requestId,
      id: `tc-${requestId}`,
      name: 'execute_skill_script',
      arguments: { skill_name: skill, script: 'run.sh', args: [] },
      conversationId: 'cop-1',
    });
    /** The options `executeToolCall` was last given. */
    const lastRunOptions = () => {
      const runs = vi.mocked(executeToolCall).mock.calls;
      return runs[runs.length - 1]?.[4];
    };

    beforeEach(() => {
      scriptHash = 'hash-v1';
      useSettingsStore.setState({ requireAllToolConfirmations: false });
      useSkillStore.setState({
        skills: [
          { name: 'demo', description: 'Demo', source: 'notesage-global', path: '/skills/demo', has_scripts: true, has_references: false },
          { name: 'other', description: 'Other', source: 'notesage-global', path: '/skills/other', has_scripts: true, has_references: false },
        ],
        skillTools: [],
        enabledOverrides: {},
      });
      usePermissionStore.setState({ skillScriptSession: new Set(), skillScriptAlways: [] });
      setMockInvokeHandler('hash_skill_script', async () => scriptHash);
    });

    afterEach(() => {
      useSkillStore.setState({ skills: [], skillTools: [] });
      usePermissionStore.setState({ skillScriptSession: new Set(), skillScriptAlways: [] });
    });

    async function startBoundTurn() {
      const rendered = renderCopilot();
      const token = await startTurn(rendered.result);
      await emit('copilot-chat-begin', { token, conversationId: 'cop-1' });
      return rendered;
    }

    it('a name-only approval of execute_skill_script does not run a script', async () => {
      // What "Always" and "Allow for session" used to store, and what a
      // store saved by an older version still holds.
      usePermissionStore.getState().allowToolAlways('execute_skill_script', null, null);
      usePermissionStore.getState().allowToolSession('execute_skill_script');
      await startBoundTurn();

      await emit('copilot-tool-call', scriptCall('tool-1'));

      expect(pendingCard()?.name).toBe('execute_skill_script');
      expect(executeToolCall).not.toHaveBeenCalled();
    });

    it('"Always" pins the approval to the script hash, stores no name-only grant, and runs that body only', async () => {
      await startBoundTurn();
      await emit('copilot-tool-call', scriptCall('tool-1'));
      expect(pendingCard()?.name).toBe('execute_skill_script');

      await act(async () => {
        pendingCard()?.resolve('always');
        await new Promise((r) => setTimeout(r, 0));
      });

      const permissions = usePermissionStore.getState();
      expect(permissions.toolCallAlways).toEqual([]);
      expect(permissions.toolCallSession.size).toBe(0);
      expect(permissions.skillScriptAlways).toEqual([
        expect.objectContaining({
          toolName: 'demo',
          contentHash: 'hash-v1',
          connectionId: 'conn-copilot-lsp',
          projectRoot: NO_PROJECT_SCOPE,
        }),
      ]);
      // The backend is told which body was approved, so it can refuse a swap.
      expect(executeToolCall).toHaveBeenCalledTimes(1);
      expect(lastRunOptions()).toMatchObject({ expectedSkillScriptHash: 'hash-v1' });
    });

    it('the pinned approval runs the same script silently, and asks again once it changes', async () => {
      usePermissionStore.getState().allowSkillScriptAlways('demo', 'conn-copilot-lsp', NO_PROJECT_SCOPE, 'hash-v1');
      await startBoundTurn();

      await emit('copilot-tool-call', scriptCall('tool-1'));
      expect(pendingCard()).toBeNull();
      expect(executeToolCall).toHaveBeenCalledTimes(1);
      expect(lastRunOptions()).toMatchObject({ expectedSkillScriptHash: 'hash-v1' });

      // The script is rewritten (for example by an agent that can write to
      // the skills folder).
      scriptHash = 'hash-v2';
      await emit('copilot-tool-call', scriptCall('tool-2'));

      expect(pendingCard()?.name).toBe('execute_skill_script');
      expect(executeToolCall).toHaveBeenCalledTimes(1);
    });

    it('an approval of one skill does not cover another, or a script written later', async () => {
      usePermissionStore.getState().allowSkillScriptAlways('demo', 'conn-copilot-lsp', NO_PROJECT_SCOPE, 'hash-v1');
      await startBoundTurn();

      await emit('copilot-tool-call', scriptCall('tool-1', 'other'));

      expect(pendingCard()?.name).toBe('execute_skill_script');
      expect(executeToolCall).not.toHaveBeenCalled();
    });

    it('"Allow for session" is remembered for the skill, not for the tool', async () => {
      await startBoundTurn();
      await emit('copilot-tool-call', scriptCall('tool-1'));
      await act(async () => {
        pendingCard()?.resolve('session');
        await new Promise((r) => setTimeout(r, 0));
      });

      expect(usePermissionStore.getState().toolCallSession.size).toBe(0);
      expect(usePermissionStore.getState().skillScriptSession.has('demo')).toBe(true);

      // Another skill's script still asks.
      await emit('copilot-tool-call', scriptCall('tool-2', 'other'));
      expect(pendingCard()?.name).toBe('execute_skill_script');
    });

    it('asks when the script cannot be hashed, and "Always" then stores nothing', async () => {
      setMockInvokeHandler('hash_skill_script', async () => { throw new Error('file vanished'); });
      // An unpinned legacy grant must not satisfy a call that cannot be hashed.
      usePermissionStore.getState().allowSkillScriptAlways('demo', null, null);
      const before = usePermissionStore.getState().skillScriptAlways;
      await startBoundTurn();

      await emit('copilot-tool-call', scriptCall('tool-1'));
      expect(pendingCard()?.name).toBe('execute_skill_script');
      await act(async () => {
        pendingCard()?.resolve('always');
        await new Promise((r) => setTimeout(r, 0));
      });

      expect(usePermissionStore.getState().skillScriptAlways).toEqual(before);
      expect(usePermissionStore.getState().toolCallAlways).toEqual([]);
    });

    it('"Always" on a confirmation card is pinned to the script too', async () => {
      await startBoundTurn();
      await emit('copilot-tool-confirmation', {
        requestId: 'confirm-1',
        name: 'execute_skill_script',
        arguments: { skill_name: 'demo', script: 'run.sh', args: [] },
        conversationId: 'cop-1',
      });
      expect(pendingCard()?.id).toBe('confirm-1');

      await act(async () => {
        pendingCard()?.resolve('always');
        await new Promise((r) => setTimeout(r, 0));
      });

      expect(confirmationSpy).toHaveBeenCalledWith('confirm-1', true);
      expect(usePermissionStore.getState().toolCallAlways).toEqual([]);
      expect(usePermissionStore.getState().skillScriptAlways).toEqual([
        expect.objectContaining({ toolName: 'demo', contentHash: 'hash-v1', connectionId: 'conn-copilot-lsp' }),
      ]);
    });
  });

  // --- "Allow always" is scoped --------------------------------------------
  // It used to be stored, and looked up, with no connection and no project,
  // which the store reads as "any".

  describe('"Allow always" is scoped to the connection and the chat\'s project', () => {
    const PROJECT_A = '/projects/a';
    const writeCall = (requestId: string) => ({
      requestId, id: `tc-${requestId}`, name: 'write_file', arguments: { path: 'a.md' }, conversationId: 'cop-1',
    });

    beforeEach(() => {
      useSettingsStore.setState({ requireAllToolConfirmations: false });
      useChatStore.setState({
        conversations: [{
          ...makeConv('note-A'),
          projectPaths: [PROJECT_A],
          segments: [{ projectPaths: [PROJECT_A], sessionId: null, startMessageIndex: 0, historyIncluded: false }],
        }],
        activeConversationId: 'note-A',
      });
    });

    async function startBoundTurn() {
      const rendered = renderCopilot();
      const token = await startTurn(rendered.result);
      await emit('copilot-chat-begin', { token, conversationId: 'cop-1' });
      return rendered;
    }

    it('stores the grant with this chat\'s connection and project', async () => {
      await startBoundTurn();
      await emit('copilot-tool-call', writeCall('tool-1'));
      expect(pendingCard()?.name).toBe('write_file');

      await act(async () => {
        pendingCard()?.resolve('always');
        await new Promise((r) => setTimeout(r, 0));
      });

      expect(usePermissionStore.getState().toolCallAlways).toEqual([
        expect.objectContaining({ toolName: 'write_file', connectionId: 'conn-copilot-lsp', projectRoot: PROJECT_A }),
      ]);
      expect(executeToolCall).toHaveBeenCalledTimes(1);

      // The same chat is not asked again.
      await emit('copilot-tool-call', writeCall('tool-2'));
      expect(pendingCard()).toBeNull();
      expect(executeToolCall).toHaveBeenCalledTimes(2);
    });

    it('is not approved by a grant made in another project or for another connection', async () => {
      usePermissionStore.getState().allowToolAlways('write_file', 'conn-copilot-lsp', '/projects/b');
      usePermissionStore.getState().allowToolAlways('write_file', 'conn-ollama', PROJECT_A);
      usePermissionStore.getState().allowToolAlways('write_file', 'conn-copilot-lsp', NO_PROJECT_SCOPE);
      await startBoundTurn();

      await emit('copilot-tool-call', writeCall('tool-1'));

      expect(pendingCard()?.name).toBe('write_file');
      expect(executeToolCall).not.toHaveBeenCalled();
    });

    it('a grant saved before approvals were scoped keeps working, as Settings lists it', async () => {
      usePermissionStore.getState().allowToolAlways('write_file', null, null);
      await startBoundTurn();

      await emit('copilot-tool-call', writeCall('tool-1'));

      expect(pendingCard()).toBeNull();
      expect(executeToolCall).toHaveBeenCalledTimes(1);
    });

    it('"Always" on a confirmation card is stored with the same scope', async () => {
      await startBoundTurn();
      await emit('copilot-tool-confirmation', { requestId: 'confirm-1', name: 'run_in_terminal', arguments: {}, conversationId: 'cop-1' });
      await act(async () => {
        pendingCard()?.resolve('always');
        await new Promise((r) => setTimeout(r, 0));
      });

      expect(confirmationSpy).toHaveBeenCalledWith('confirm-1', true);
      expect(usePermissionStore.getState().toolCallAlways).toEqual([
        expect.objectContaining({ toolName: 'run_in_terminal', connectionId: 'conn-copilot-lsp', projectRoot: PROJECT_A }),
      ]);
    });
  });

  // --- cancellation ------------------------------------------------------

  it('Stop while a tool permission card is up removes the card and never runs the tool', async () => {
    const { result } = renderCopilot();
    const token = await startTurn(result);
    await emit('copilot-chat-begin', { token, conversationId: 'cop-1' });
    await emit('copilot-tool-call', { requestId: 'tool-1', id: 'tc-1', name: 'write_file', arguments: { path: 'a.md' }, conversationId: 'cop-1' });
    const card = pendingCard();
    expect(card?.name).toBe('write_file');

    await act(async () => {
      result.current.cancelCopilotChat();
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(pendingCard()).toBeNull();
    const segmentsAfterStop = assistantMessage()?.segments?.length ?? 0;

    // A click that raced the Stop resolves the old promise: nothing happens.
    await act(async () => {
      card?.resolve('allow');
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(executeToolCall).not.toHaveBeenCalled();
    expect(assistantMessage()?.segments?.length ?? 0).toBe(segmentsAfterStop);
    expect(usePermissionStore.getState().toolCallSession.has('write_file')).toBe(false);
    // The LSP's pending request is answered rather than left to time out.
    expect(toolResultSpy).toHaveBeenCalledTimes(1);
    expect(toolResultSpy.mock.calls[0][0]).toBe('tool-1');
    expect(toolResultSpy.mock.calls[0][1]).toMatchObject({ is_error: true });
  });

  it('Stop while a tool is running writes nothing more to the finalized message', async () => {
    let finishTool: (() => void) | undefined;
    vi.mocked(executeToolCall).mockImplementation(
      () => new Promise((resolve) => {
        finishTool = () => resolve({ tool_call_id: 'tc-1', content: 'late output', is_error: false });
      }),
    );
    const { result } = renderCopilot();
    const token = await startTurn(result);
    await emit('copilot-chat-begin', { token, conversationId: 'cop-1' });
    // read_file is auto-allowed, so it starts running at once.
    await emit('copilot-tool-call', { requestId: 'tool-1', id: 'tc-1', name: 'read_file', arguments: { path: 'a.md' }, conversationId: 'cop-1' });
    expect(executeToolCall).toHaveBeenCalledTimes(1);

    await act(async () => {
      result.current.cancelCopilotChat();
      await new Promise((r) => setTimeout(r, 0));
    });
    const segmentsAfterStop = JSON.stringify(assistantMessage()?.segments ?? []);

    await act(async () => {
      finishTool?.();
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(JSON.stringify(assistantMessage()?.segments ?? [])).toBe(segmentsAfterStop);
    expect(JSON.stringify(assistantMessage()?.segments ?? [])).not.toContain('late output');
  });

  it('Stop while a confirmation card is up dismisses it and grants nothing', async () => {
    const { result } = renderCopilot();
    const token = await startTurn(result);
    await emit('copilot-chat-begin', { token, conversationId: 'cop-1' });
    await emit('copilot-tool-confirmation', { requestId: 'confirm-1', name: 'run_in_terminal', arguments: {}, conversationId: 'cop-1' });
    const card = pendingCard();
    expect(card?.id).toBe('confirm-1');

    await act(async () => {
      result.current.cancelCopilotChat();
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(pendingCard()).toBeNull();
    expect(confirmationSpy).toHaveBeenCalledTimes(1);
    expect(confirmationSpy).toHaveBeenCalledWith('confirm-1', false);

    // A late "always allow" click on the removed card grants nothing.
    await act(async () => {
      card?.resolve('always');
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(confirmationSpy).toHaveBeenCalledTimes(1);
    expect(usePermissionStore.getState().toolCallAlways).toEqual([]);
  });

  it('a turn that ends while a card is up takes the card down with it', async () => {
    const { result } = renderCopilot();
    const token = await startTurn(result);
    await emit('copilot-chat-begin', { token, conversationId: 'cop-1' });
    await emit('copilot-tool-call', { requestId: 'tool-1', id: 'tc-1', name: 'write_file', arguments: {}, conversationId: 'cop-1' });
    expect(pendingCard()).not.toBeNull();

    await emit('copilot-chat-done', { token, conversationId: 'cop-1' });

    expect(pendingCard()).toBeNull();
    expect(executeToolCall).not.toHaveBeenCalled();
  });
});
