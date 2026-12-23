// @vitest-environment jsdom

import { describe, it, expect, beforeEach, vi } from 'vitest';
import '@/test/tauri-mock';
import { setMockInvokeHandler } from '@/test/tauri-mock';
import { invoke } from '@tauri-apps/api/core';
import { executeToolCall, isKnowledgeSkillCall, KNOWLEDGE_SKILL_REFUSAL } from '@/lib/tool-executor';
import { useSkillStore, type SkillEntry, type SkillToolEntry } from '@/stores/skill-store';
import { usePermissionStore } from '@/stores/permission-store';
import { useFlagStore } from '@/stores/flag-store';

// A chat whose tool loop the app runs searches Knowledge with
// `search_knowledge`, which asks first and remembers the answer PER AI
// CONNECTION. The bundled `ask-knowledge` skill returns the same claims and
// quotes, but a skill script is approved for every connection at once: a yes
// given in a chat with a local model would let a chat with a cloud provider
// search without asking. So the executor itself never runs it, whatever the
// caller's permission layer decided.

/** The bundled skill as a scan of `~/.notesage/skills/` reports it. */
const BUNDLED: SkillEntry = {
  name: 'ask-knowledge',
  description: 'Search the knowledge base',
  path: '/home/u/.notesage/skills/ask-knowledge',
  source: 'notesage-global',
  has_scripts: true,
  has_references: false,
  projectRoot: null,
};

/** A skill somebody wrote themselves, under the same name. */
const USER_WRITTEN: SkillEntry = {
  ...BUNDLED,
  path: '/projects/a/.notesage/skills/ask-knowledge',
  source: 'notesage-project',
  projectRoot: '/projects/a',
};

const OTHER: SkillEntry = { ...BUNDLED, name: 'search-research', path: '/home/u/.notesage/skills/search-research' };

function skillTool(skillName: string): SkillToolEntry {
  return {
    tool_name: `skill__${skillName.replace(/-/g, '_')}__search`,
    description: `${skillName} tool`,
    skill_name: skillName,
    script_path: 'scripts/search.mjs',
    parameters: { type: 'object', properties: {} },
    arg_mapping: [],
    explicit_schema: false,
  };
}

const calls = (command: string) => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === command);

describe('executeToolCall: the bundled ask-knowledge skill is not for chats', () => {
  beforeEach(() => {
    useFlagStore.getState().setEnabled('knowledge', true);
    useSkillStore.setState({ skills: [BUNDLED, OTHER], skillTools: [], enabledOverrides: {} });
    usePermissionStore.setState({
      skillScriptSession: new Set<string>(),
      skillScriptAlways: [],
      toolCallSession: new Set<string>(),
      toolCallAlways: [],
    });
    setMockInvokeHandler('execute_skill_script', () => ({ stdout: 'CLAIMS AND QUOTES', stderr: '', exit_code: 0 }));
    setMockInvokeHandler('read_skill_content', () => ({
      name: 'ask-knowledge',
      body: 'node scripts/search.mjs "<question>"',
      scripts: ['scripts/search.mjs'],
      references: [],
    }));
    vi.mocked(invoke).mockClear();
  });

  it('refuses to run its script, and tells the model which tool to use instead', async () => {
    const result = await executeToolCall('call-1', 'execute_skill_script', {
      skill_name: 'ask-knowledge',
      script: 'scripts/search.mjs',
      args: ['policy rate'],
    });

    expect(result).toEqual({ tool_call_id: 'call-1', content: KNOWLEDGE_SKILL_REFUSAL, is_error: true });
    expect(result.content).toContain('`search_knowledge`');
    expect(result.content).not.toContain('CLAIMS AND QUOTES');
    expect(calls('execute_skill_script')).toEqual([]);
  });

  it('is not let through by an "always" or a session approval given earlier, in any chat', async () => {
    // Everything a chat on another connection could have left behind: the
    // content-pinned approval, the per-skill session approval, and the
    // name-only approvals the Copilot path stores.
    const permissions = usePermissionStore.getState();
    permissions.allowSkillScriptAlways('ask-knowledge', null, null, 'hash-of-search-mjs');
    permissions.allowSkillScriptSession('ask-knowledge');
    permissions.allowToolAlways('execute_skill_script', null, null);
    permissions.allowToolSession('execute_skill_script');
    expect(usePermissionStore.getState().isSkillScriptAllowed('ask-knowledge', null, null, 'hash-of-search-mjs')).not.toBe('none');

    const result = await executeToolCall(
      'call-2',
      'execute_skill_script',
      { skill_name: 'ask-knowledge', script: 'scripts/search.mjs', args: ['policy rate'] },
      { projectRoots: ['/projects/a'], homeDir: '/home/u' },
      { expectedSkillScriptHash: 'hash-of-search-mjs' },
    );

    expect(result.is_error).toBe(true);
    expect(result.content).toBe(KNOWLEDGE_SKILL_REFUSAL);
    expect(calls('execute_skill_script')).toEqual([]);
  });

  it('refuses a generated skill__ tool that points at it too', async () => {
    // `setSkillTools` never keeps one; put there directly to show the
    // executor does not rely on that.
    useSkillStore.setState({ skillTools: [skillTool('ask-knowledge')] });

    const result = await executeToolCall('call-3', 'skill__ask_knowledge__search', { args: ['policy rate'] });

    expect(result.is_error).toBe(true);
    expect(result.content).toBe(KNOWLEDGE_SKILL_REFUSAL);
    expect(calls('execute_skill_script')).toEqual([]);
  });

  it('does not hand out its instructions either: they are how to run the script', async () => {
    const result = await executeToolCall('call-4', 'read_skill_content', { skill_name: 'ask-knowledge' });

    expect(result.is_error).toBe(true);
    expect(result.content).toBe(KNOWLEDGE_SKILL_REFUSAL);
    expect(calls('read_skill_content')).toEqual([]);
  });

  it('still runs a skill the user wrote under the same name', async () => {
    useSkillStore.setState({ skills: [USER_WRITTEN, OTHER] });

    const run = await executeToolCall('call-5', 'execute_skill_script', {
      skill_name: 'ask-knowledge',
      script: 'scripts/search.mjs',
      args: ['policy rate'],
    });
    const read = await executeToolCall('call-6', 'read_skill_content', { skill_name: 'ask-knowledge' });

    expect(run).toEqual({ tool_call_id: 'call-5', content: 'CLAIMS AND QUOTES', is_error: false });
    expect(calls('execute_skill_script')).toHaveLength(1);
    expect(calls('execute_skill_script')[0][1]).toMatchObject({
      skillPath: '/projects/a/.notesage/skills/ask-knowledge',
      script: 'scripts/search.mjs',
    });
    expect(read.is_error).toBe(false);
    expect(read.content).toContain('node scripts/search.mjs');
  });

  it('still runs every other bundled skill', async () => {
    const result = await executeToolCall('call-7', 'execute_skill_script', {
      skill_name: 'search-research',
      script: 'scripts/search.mjs',
    });

    expect(result.is_error).toBe(false);
    expect(calls('execute_skill_script')).toHaveLength(1);
  });

  it('isKnowledgeSkillCall names exactly the calls that are refused', () => {
    useSkillStore.setState({ skillTools: [skillTool('ask-knowledge'), skillTool('search-research')] });

    expect(isKnowledgeSkillCall('execute_skill_script', { skill_name: 'ask-knowledge', script: 'scripts/search.mjs' })).toBe(true);
    expect(isKnowledgeSkillCall('read_skill_content', { skill_name: 'ask-knowledge' })).toBe(true);
    expect(isKnowledgeSkillCall('skill__ask_knowledge__search', {})).toBe(true);

    expect(isKnowledgeSkillCall('execute_skill_script', { skill_name: 'search-research', script: 'scripts/search.mjs' })).toBe(false);
    expect(isKnowledgeSkillCall('skill__search_research__search', {})).toBe(false);
    expect(isKnowledgeSkillCall('execute_skill_script', { skill_name: 42 })).toBe(false);
    expect(isKnowledgeSkillCall('execute_skill_script', {})).toBe(false);
    // The built-in tool is the way in, not something to refuse.
    expect(isKnowledgeSkillCall('search_knowledge', { query: 'ask-knowledge' })).toBe(false);
    // Another tool that happens to take a `skill_name`.
    expect(isKnowledgeSkillCall('read_file', { skill_name: 'ask-knowledge' })).toBe(false);

    // Somebody's own skill of that name is theirs.
    useSkillStore.setState({ skills: [USER_WRITTEN] });
    expect(isKnowledgeSkillCall('execute_skill_script', { skill_name: 'ask-knowledge', script: 'scripts/search.mjs' })).toBe(false);
    expect(isKnowledgeSkillCall('read_skill_content', { skill_name: 'ask-knowledge' })).toBe(false);
  });
});
