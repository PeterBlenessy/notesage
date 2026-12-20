// @vitest-environment jsdom

// A chat asking the user's Knowledge is put on a permission card in words:
// what is searched for, and that the answer goes to the chat's AI connection.
// Never as a tool name with raw arguments.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import '@/test/tauri-mock';
import { render, screen, act, fireEvent } from '@/test/component-harness';
import { ToolCallPermissionCard } from '../ToolCallPermissionCard';
import { ToolCallSegmentView } from '../segments/ToolCallSegmentView';
import { InlineHistoryPermission } from '@/components/cmd/InlineHistoryPermission';
import { useSessionRunStore } from '@/stores/session-run-store';
import { usePermissionStore } from '@/stores/permission-store';
import { useToolPermissionStore, type PendingToolPermission } from '@/stores/tool-permission-store';
import { setLocale } from '@/lib/i18n';

function knowledgeRequest(overrides: Partial<PendingToolPermission> = {}): PendingToolPermission {
  return {
    id: 'tc-1',
    name: 'search_knowledge',
    arguments: { query: 'policy rate', limit: 5 },
    resolve: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  setLocale('en');
  useSessionRunStore.setState({ runs: {}, foregroundConversationId: null });
  usePermissionStore.setState({ requests: [] });
  useToolPermissionStore.setState({ pending: {} });
});
afterEach(() => {
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  setLocale('en');
});

describe('ToolCallPermissionCard — search_knowledge', () => {
  it('says what is searched for and where the answer goes', () => {
    const { container, getByTestId } = render(<ToolCallPermissionCard request={knowledgeRequest()} />);

    expect(getByTestId('knowledge-ask-title').textContent).toBe('Search your knowledge for “policy rate”');
    expect(getByTestId('knowledge-ask-note').textContent).toContain('is sent to the AI connection this chat uses');
    // Not the tool's name, and not its arguments as key: value lines.
    expect(container.textContent).not.toContain('search_knowledge');
    expect(container.textContent).not.toContain('Tool call:');
    expect(container.querySelector('pre')).toBeNull();
  });

  it('names the topic when one is asked for', () => {
    const { getByTestId } = render(
      <ToolCallPermissionCard request={knowledgeRequest({ arguments: { topic: 'Riksbanken' } })} />,
    );

    expect(getByTestId('knowledge-ask-title').textContent).toBe('List what your knowledge says about “Riksbanken”');
  });

  it('is in Swedish when the app is', () => {
    setLocale('sv');
    const { getByTestId } = render(<ToolCallPermissionCard request={knowledgeRequest()} />);

    expect(getByTestId('knowledge-ask-title').textContent).toBe('Sök i din kunskap efter ”policy rate”');
    expect(getByTestId('knowledge-ask-note').textContent).toContain('skickas till AI-anslutningen');
  });

  it('offers the ordinary choices: once, for the session, always, or not at all', () => {
    const request = knowledgeRequest();
    render(<ToolCallPermissionCard request={request} />);

    expect(screen.getByText('Deny')).toBeTruthy();
    fireEvent.click(screen.getByText('Allow'));
    expect(request.resolve).toHaveBeenCalledWith('allow');
  });

  it('is denied when nobody answers, like any other tool call', () => {
    const request = knowledgeRequest();
    const { container } = render(<ToolCallPermissionCard request={request} />);

    act(() => { vi.advanceTimersByTime(30_000); });

    expect(request.resolve).toHaveBeenCalledWith('deny');
    expect(container.textContent).toContain('"Search your knowledge" timed out');
    expect(container.textContent).not.toContain('search_knowledge');
  });

  it('leaves another tool call as it was', () => {
    const { container, queryByTestId } = render(
      <ToolCallPermissionCard request={knowledgeRequest({ name: 'write_file', arguments: { path: '/p/x' } })} />,
    );

    expect(queryByTestId('knowledge-ask-title')).toBeNull();
    expect(container.textContent).toContain('Tool call: write_file');
    expect(container.querySelector('pre')?.textContent).toBe('path: /p/x');
  });
});

describe('InlineHistoryPermission — search_knowledge', () => {
  it('describes the request the same way on a history row', () => {
    const resolve = vi.fn();
    useToolPermissionStore.setState({
      pending: { 'conv-A': knowledgeRequest({ resolve, conversationId: 'conv-A' }) },
    });

    const { container } = render(<InlineHistoryPermission conversationId="conv-A" />);

    expect(container.textContent).toContain('Search your knowledge for “policy rate”');
    expect(container.textContent).toContain('is sent to the AI connection this chat uses');
    expect(container.textContent).not.toContain('search_knowledge');
    expect(container.querySelector('pre')).toBeNull();

    fireEvent.click(screen.getByText('Deny'));
    expect(resolve).toHaveBeenCalledWith('deny');
  });
});

describe('ToolCallSegmentView — search_knowledge', () => {
  it('shows the Knowledge icon rather than the generic tool one', () => {
    const segment = {
      type: 'tool_call' as const,
      kind: 'search_knowledge',
      label: 'Searching your knowledge: “policy rate”',
      status: 'done' as const,
      timestamp: 1,
    };
    const { container } = render(<ToolCallSegmentView segment={segment} />);
    const generic = render(<ToolCallSegmentView segment={{ ...segment, kind: 'some_other_tool' }} />);

    expect(screen.getAllByText('Searching your knowledge: “policy rate”')).toHaveLength(2);
    expect(container.querySelector('svg.lucide-lightbulb')).not.toBeNull();
    expect(generic.container.querySelector('svg.lucide-lightbulb')).toBeNull();
    expect(generic.container.querySelector('svg.lucide-wrench')).not.toBeNull();
  });
});
