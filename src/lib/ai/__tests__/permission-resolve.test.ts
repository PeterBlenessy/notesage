import { describe, it, expect, vi, beforeEach } from 'vitest';
import '@/test/tauri-mock';
import { setMockInvokeHandler } from '@/test/tauri-mock';
import { usePermissionStore, NO_PROJECT_SCOPE, type PermissionRequest } from '@/stores/permission-store';
import { useChatStore } from '@/stores/chat-store';
import { resolveAcpPermission, resolveDirectPermission } from '@/lib/ai/permission-resolve';
import type { PendingToolPermission } from '@/stores/tool-permission-store';

function makeAcp(overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    id: 'req-1',
    instanceId: 'inst-1',
    sessionId: 'sess-1',
    requestId: 'rq-1',
    toolKind: 'write',
    toolTitle: 'Write file',
    toolInput: '/p/x',
    options: [{ optionId: 'opt-allow', kind: 'allow', name: 'Allow' }],
    timestamp: 1,
    conversationId: 'conv-A',
    ...overrides,
  };
}

beforeEach(() => {
  usePermissionStore.setState({ requests: [], sessionAllowed: new Set(), alwaysAllowed: [] });
  useChatStore.setState({ conversations: [], activeConversationId: null });
});

describe('resolveAcpPermission (task #10)', () => {
  it('allow → responds with the first option and removes the request', () => {
    const calls: Record<string, unknown>[] = [];
    setMockInvokeHandler('acp_permission_respond', (args) => { calls.push(args as Record<string, unknown>); });
    const req = makeAcp();
    usePermissionStore.getState().addRequest(req);

    resolveAcpPermission(req, 'allow', 'Write file');

    expect(calls[0]).toMatchObject({ requestId: 'rq-1', optionId: 'opt-allow' });
    expect(usePermissionStore.getState().requests).toHaveLength(0);
  });

  it('deny → responds with null option, posts a denial message, removes the request', () => {
    const calls: Record<string, unknown>[] = [];
    setMockInvokeHandler('acp_permission_respond', (args) => { calls.push(args as Record<string, unknown>); });
    useChatStore.getState().createConversation();
    const req = makeAcp();
    usePermissionStore.getState().addRequest(req);

    resolveAcpPermission(req, 'deny', 'Write file');

    expect(calls[0]).toMatchObject({ requestId: 'rq-1', optionId: null });
    expect(usePermissionStore.getState().requests).toHaveLength(0);
    const msgs = useChatStore.getState().conversations[0].messages;
    expect(msgs[msgs.length - 1]?.content).toContain('was denied');
  });

  it('session → persists the tool kind and clears every pending request of that kind', () => {
    setMockInvokeHandler('acp_permission_respond', () => {});
    usePermissionStore.getState().addRequest(makeAcp({ id: 'a', requestId: 'a' }));
    usePermissionStore.getState().addRequest(makeAcp({ id: 'b', requestId: 'b' }));

    resolveAcpPermission(makeAcp({ id: 'a', requestId: 'a' }), 'session', 'Write file');

    expect(usePermissionStore.getState().sessionAllowed.has('write')).toBe(true);
    expect(usePermissionStore.getState().requests).toHaveLength(0);
  });
});

describe('resolveAcpPermission — "Allow always" is stored with the request\'s scope', () => {
  const PROJECT_A = '/projects/a';
  const PROJECT_B = '/projects/b';

  it('stores the grant for the request\'s connection and project, never unscoped', () => {
    setMockInvokeHandler('acp_permission_respond', () => {});
    const req = makeAcp({ toolKind: 'execute', connectionId: 'conn-claude', projectRoot: PROJECT_A });
    usePermissionStore.getState().addRequest(req);

    resolveAcpPermission(req, 'always', 'Run command');

    const { alwaysAllowed } = usePermissionStore.getState();
    expect(alwaysAllowed).toHaveLength(1);
    expect(alwaysAllowed[0]).toMatchObject({ toolName: 'execute', connectionId: 'conn-claude', projectRoot: PROJECT_A });

    const store = usePermissionStore.getState();
    expect(store.isAutoAllowed('execute', 'conn-claude', PROJECT_A)).toBe(true);
    // The finding's scenario: another project, another agent.
    expect(store.isAutoAllowed('execute', 'conn-gemini', PROJECT_B)).toBe(false);
    expect(store.isAutoAllowed('execute', 'conn-claude', PROJECT_B)).toBe(false);
    expect(store.isAutoAllowed('execute', 'conn-gemini', PROJECT_A)).toBe(false);
    // A chat with no project is not covered by a project's grant either.
    expect(store.isAutoAllowed('execute', 'conn-claude', NO_PROJECT_SCOPE)).toBe(false);
  });

  it('approves the waiting requests of the same scope only', () => {
    const answered: string[] = [];
    setMockInvokeHandler('acp_permission_respond', (args) => {
      answered.push(String((args as { requestId: string }).requestId));
    });
    const inA = makeAcp({ id: 'a', requestId: 'a', toolKind: 'execute', connectionId: 'conn-claude', projectRoot: PROJECT_A });
    const alsoInA = makeAcp({ id: 'a2', requestId: 'a2', toolKind: 'execute', connectionId: 'conn-claude', projectRoot: PROJECT_A });
    const inB = makeAcp({ id: 'b', requestId: 'b', toolKind: 'execute', connectionId: 'conn-claude', projectRoot: PROJECT_B, conversationId: 'conv-B' });
    for (const r of [inA, alsoInA, inB]) usePermissionStore.getState().addRequest(r);

    resolveAcpPermission(inA, 'always', 'Run command');

    expect(answered.sort()).toEqual(['a', 'a2']);
    // Project B's card is still up: its user has not been asked yet.
    expect(usePermissionStore.getState().requests.map((r) => r.requestId)).toEqual(['b']);
  });

  it('a request in a chat with no project is stored under the no-project scope', () => {
    setMockInvokeHandler('acp_permission_respond', () => {});
    const req = makeAcp({ toolKind: 'execute', connectionId: 'conn-claude', projectRoot: NO_PROJECT_SCOPE });
    usePermissionStore.getState().addRequest(req);

    resolveAcpPermission(req, 'always', 'Run command');

    expect(usePermissionStore.getState().alwaysAllowed[0]).toMatchObject({ connectionId: 'conn-claude', projectRoot: NO_PROJECT_SCOPE });
    expect(usePermissionStore.getState().isAutoAllowed('execute', 'conn-claude', PROJECT_A)).toBe(false);
  });

  it('with no known scope, remembers it for the session and stores nothing', () => {
    setMockInvokeHandler('acp_permission_respond', () => {});
    const req = makeAcp({ toolKind: 'execute' });
    usePermissionStore.getState().addRequest(req);

    resolveAcpPermission(req, 'always', 'Run command');

    expect(usePermissionStore.getState().alwaysAllowed).toEqual([]);
    expect(usePermissionStore.getState().sessionAllowed.has('execute')).toBe(true);
    expect(usePermissionStore.getState().requests).toHaveLength(0);
  });
});

describe('resolveDirectPermission (task #10)', () => {
  it('forwards the tier to the pending request resolve callback', () => {
    const resolve = vi.fn();
    const pending: PendingToolPermission = { id: 't1', name: 'write_file', arguments: {}, resolve, conversationId: 'conv-A' };
    resolveDirectPermission(pending, 'session');
    expect(resolve).toHaveBeenCalledWith('session');
  });
});
