// @vitest-environment jsdom

import "@/test/local-storage";
import '@/test/tauri-mock';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { useSkillStore } from '@/stores/skill-store';
import { useConnectionsStore } from '@/stores/connections-store';
import { useRoutingStore } from '@/stores/routing-store';
import { useFlagStore } from '@/stores/flag-store';
import { clearSessionInfo } from '@/lib/ai/acp-agent-state';
import { agentRunsItsOwnTools } from '@/lib/knowledge/ask-skill';
import type { Connection } from '@/lib/ai/connections';
import SkillMode from '../SkillMode';

// The bundled `ask-knowledge` skill is for an agent that runs on its own and
// has no app tools. Every other chat has the `search_knowledge` tool, which
// asks per AI connection, and the skill's script is refused there. So the
// picker offers the skill only when the chat is run by such an agent.

function connection(id: string, overrides: Partial<Connection>): Connection {
  return {
    id,
    provider: 'anthropic',
    authMethod: 'api_key',
    status: 'connected',
    label: id,
    credentials: { type: 'api_key', key: '' },
    capabilities: ['interactive', 'agent_tasks'],
    createdAt: 0,
    ...overrides,
  } as Connection;
}

const API_KEY = connection('conn-api', {});
const LOCAL = connection('conn-local', { provider: 'ollama', authMethod: 'local', credentials: { type: 'local', url: 'http://localhost:11434' } });
const ACP = connection('conn-acp', { authMethod: 'agent_managed', credentials: { type: 'agent_managed', agentBinary: 'claude-agent-acp' } });
const COPILOT = connection('conn-copilot', {
  provider: 'github',
  authMethod: 'agent_managed',
  credentials: { type: 'agent_managed', agentBinary: 'copilot-language-server' },
});

function seedSkills(entries: Array<{ name: string; source: string }>): void {
  useSkillStore.setState({
    skills: entries.map(({ name, source }) => ({
      name,
      source,
      path: `/skills/${source}/${name}`,
      description: `${name} skill`,
      has_scripts: true,
      has_references: false,
      projectRoot: null,
    })),
    enabledOverrides: {},
  });
}

function chatOn(conn: Connection | null): void {
  useRoutingStore.setState({
    routing: {
      interactive: { connectionId: conn?.id ?? null },
      agent_tasks: { connectionId: null },
      inline_completion: { connectionId: null },
    },
  });
}

const optionNames = () => screen.queryAllByRole('option').map((o) => o.querySelector('.font-medium')?.textContent);

describe('SkillMode — the bundled ask-knowledge skill', () => {
  beforeEach(() => {
    clearSessionInfo();
    useFlagStore.getState().setEnabled('knowledge', true);
    useConnectionsStore.setState({ connections: [API_KEY, LOCAL, ACP, COPILOT] });
    seedSkills([
      { name: 'ask-knowledge', source: 'notesage-global' },
      { name: 'summarize', source: 'notesage-global' },
    ]);
  });

  afterEach(() => {
    useFlagStore.getState().setEnabled('knowledge', false);
    useConnectionsStore.setState({ connections: [] });
    chatOn(null);
  });

  it('knows which chats are run by an agent with its own tools', () => {
    expect(agentRunsItsOwnTools(ACP)).toBe(true);
    // The app runs the tool loop for all of these.
    expect(agentRunsItsOwnTools(API_KEY)).toBe(false);
    expect(agentRunsItsOwnTools(LOCAL)).toBe(false);
    expect(agentRunsItsOwnTools(COPILOT)).toBe(false);
    expect(agentRunsItsOwnTools(null)).toBe(false);
    expect(agentRunsItsOwnTools(undefined)).toBe(false);
  });

  it.each([
    ['an API-key connection', API_KEY],
    ['a local model', LOCAL],
    ['Copilot', COPILOT],
    ['no connection', null],
  ])('is not listed for a chat on %s: that chat has search_knowledge', (_label, conn) => {
    chatOn(conn);
    render(<SkillMode filter="" onPick={vi.fn()} />);

    expect(optionNames()).toEqual(['summarize']);
  });

  it('is not found by typing its name there either', () => {
    chatOn(API_KEY);
    render(<SkillMode filter="ask" onPick={vi.fn()} />);

    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(screen.getByText(/no skills match/i)).toBeTruthy();
  });

  it('is listed for a chat with an agent that runs on its own', () => {
    chatOn(ACP);
    render(<SkillMode filter="" onPick={vi.fn()} />);

    expect(optionNames()).toEqual(['ask-knowledge', 'summarize']);
  });

  it('follows the chat when it is switched to another connection', () => {
    chatOn(ACP);
    render(<SkillMode filter="" onPick={vi.fn()} />);
    expect(optionNames()).toContain('ask-knowledge');

    act(() => chatOn(API_KEY));
    expect(optionNames()).toEqual(['summarize']);
  });

  it('always lists a skill the user wrote under the same name', () => {
    seedSkills([
      { name: 'ask-knowledge', source: 'notesage-project' },
      { name: 'summarize', source: 'notesage-global' },
    ]);
    chatOn(API_KEY);
    render(<SkillMode filter="" onPick={vi.fn()} />);

    expect(optionNames()).toEqual(['ask-knowledge', 'summarize']);
  });
});
