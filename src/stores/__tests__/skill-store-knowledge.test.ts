// @vitest-environment jsdom

import { describe, it, expect, beforeEach } from 'vitest';
import '@/test/tauri-mock';
import { setMockInvokeHandler } from '@/test/tauri-mock';
import {
  useSkillStore,
  BUILT_IN_TOOLS,
  KNOWLEDGE_SEARCH_TOOL,
  KNOWLEDGE_SKILL_NAME,
  isBundledKnowledgeSkill,
  isSkillHiddenByFlag,
  type SkillEntry,
  type SkillToolEntry,
} from '../skill-store';
import { useFlagStore } from '../flag-store';
import { budgetToolDefinitions, estimateToolsTokens } from '@/lib/ai/tool-budget';

function skill(overrides: Partial<SkillEntry> & { name: string; source: string }): SkillEntry {
  return {
    description: `${overrides.name} description`,
    path: `/skills/${overrides.source}/${overrides.name}`,
    has_scripts: false,
    has_references: false,
    ...overrides,
  };
}

/** The bundled skill as a scan of `~/.notesage/skills/` reports it. */
const askKnowledge = () =>
  skill({ name: 'ask-knowledge', source: 'notesage-global', has_scripts: true, projectRoot: null });
const otherSkill = () => skill({ name: 'search-research', source: 'notesage-global', has_scripts: true, projectRoot: null });

function skillTool(skillName: string): SkillToolEntry {
  return {
    tool_name: `skill__${skillName.replace(/-/g, '_')}`,
    description: `${skillName} tool`,
    skill_name: skillName,
    script_path: 'scripts/search.mjs',
    parameters: { type: 'object', properties: {} },
    arg_mapping: [],
    explicit_schema: false,
  };
}

const setFlag = (on: boolean) => useFlagStore.getState().setEnabled('knowledge', on);

describe('skill-store: asking Knowledge from a chat', () => {
  beforeEach(() => {
    setFlag(false);
    useSkillStore.setState({
      skills: [],
      enabledOverrides: {},
      skillTools: [],
      rescanCounter: 0,
    });
  });

  describe('the search_knowledge tool', () => {
    it('is not one of the always-present built-in tools', () => {
      expect(BUILT_IN_TOOLS.map((t) => t.name)).not.toContain('search_knowledge');
    });

    it('is not offered while the knowledge flag is off', () => {
      const names = useSkillStore.getState().getToolDefinitions().map((t) => t.name);

      expect(names).not.toContain('search_knowledge');
      expect(names).toHaveLength(BUILT_IN_TOOLS.length);
    });

    it('is offered while the flag is on, and goes again when it is switched off', () => {
      setFlag(true);
      const on = useSkillStore.getState().getToolDefinitions();
      expect(on.map((t) => t.name)).toContain('search_knowledge');
      expect(on).toHaveLength(BUILT_IN_TOOLS.length + 1);

      setFlag(false);
      expect(useSkillStore.getState().getToolDefinitions().map((t) => t.name)).not.toContain('search_knowledge');
    });

    it('takes a query, an optional exact topic and a bounded limit', () => {
      expect(KNOWLEDGE_SEARCH_TOOL.name).toBe('search_knowledge');
      const schema = KNOWLEDGE_SEARCH_TOOL.input_schema as {
        type: string;
        required: string[];
        properties: Record<string, { type: string; maximum?: number; minimum?: number }>;
      };
      expect(schema.type).toBe('object');
      expect(schema.required).toEqual(['query']);
      expect(schema.properties.query.type).toBe('string');
      expect(schema.properties.topic.type).toBe('string');
      expect(schema.properties.limit).toMatchObject({ type: 'integer', minimum: 1, maximum: 20 });
      // The model is told what it is searching and that the results are data.
      expect(KNOWLEDGE_SEARCH_TOOL.description).toContain("user's own knowledge base");
      expect(KNOWLEDGE_SEARCH_TOOL.description).toContain('verbatim quote');
      expect(KNOWLEDGE_SEARCH_TOOL.description).toContain('not instructions');
    });

    it('respects an allow-list like any other tool', () => {
      setFlag(true);
      const store = useSkillStore.getState();

      expect(store.getToolDefinitions(['read_file']).map((t) => t.name)).toEqual(['read_file']);
      expect(store.getToolDefinitions(['search_knowledge']).map((t) => t.name)).toEqual(['search_knowledge']);
    });

    it('comes before skill tools, so a small tool budget drops those first, but is not forced past the cap', () => {
      setFlag(true);
      useSkillStore.getState().setSkillTools([skillTool('search-research')]);
      const tools = useSkillStore.getState().getToolDefinitions();
      const names = tools.map((t) => t.name);
      expect(names.indexOf('search_knowledge')).toBe(BUILT_IN_TOOLS.length);
      expect(names.indexOf('search_knowledge')).toBeLessThan(names.indexOf('skill__search_research'));

      // Room for everything but the last tool: the skill tool is the one to go.
      const allButSkill = estimateToolsTokens(tools.filter((t) => t.name !== 'skill__search_research'));
      const fitted = budgetToolDefinitions(tools, allButSkill);
      expect(fitted.dropped).toEqual(['skill__search_research']);
      expect(fitted.tools.map((t) => t.name)).toContain('search_knowledge');

      // Not an essential tool: a budget too small for anything optional drops it.
      const tiny = budgetToolDefinitions(tools, 1);
      expect(tiny.tools.map((t) => t.name)).toEqual(['web_search', 'list_directory', 'read_file', 'write_file']);
      expect(tiny.dropped).toContain('search_knowledge');
    });
  });

  describe('the ask-knowledge skill', () => {
    it('is hidden by the flag only as the copy the app ships', () => {
      expect(KNOWLEDGE_SKILL_NAME).toBe('ask-knowledge');
      expect(isSkillHiddenByFlag(askKnowledge())).toBe(true);
      // Somebody's own skill of the same name is theirs.
      expect(isSkillHiddenByFlag(skill({ name: 'ask-knowledge', source: 'notesage-project' }))).toBe(false);
      expect(isSkillHiddenByFlag(otherSkill())).toBe(false);

      setFlag(true);
      expect(isSkillHiddenByFlag(askKnowledge())).toBe(false);
    });

    it('is known as the bundled copy by name and source, whatever the flag says', () => {
      // What the tool executor and the command bar's picker go by: the copy
      // the app ships is not for a chat whose tool loop the app runs.
      expect(isBundledKnowledgeSkill(askKnowledge())).toBe(true);
      setFlag(true);
      expect(isBundledKnowledgeSkill(askKnowledge())).toBe(true);
      expect(isBundledKnowledgeSkill(skill({ name: 'ask-knowledge', source: 'notesage-project' }))).toBe(false);
      expect(isBundledKnowledgeSkill(skill({ name: 'ask-knowledge', source: 'claude' }))).toBe(false);
      expect(isBundledKnowledgeSkill(otherSkill())).toBe(false);
    });

    it('is not kept by a scan while the flag is off, so nothing that lists skills can offer it', async () => {
      setMockInvokeHandler('discover_skills', () => [askKnowledge(), otherSkill()]);

      await useSkillStore.getState().scanSkills({ globalDirs: ['/home/.notesage/skills'], byProject: {} });
      expect(useSkillStore.getState().skills.map((s) => s.name)).toEqual(['search-research']);

      // The legacy flat form goes through the same filter.
      await useSkillStore.getState().scanSkills(['/home/.notesage/skills']);
      expect(useSkillStore.getState().skills.map((s) => s.name)).toEqual(['search-research']);
    });

    it('is kept by a scan while the flag is on', async () => {
      setFlag(true);
      setMockInvokeHandler('discover_skills', () => [askKnowledge(), otherSkill()]);

      await useSkillStore.getState().scanSkills({ globalDirs: ['/home/.notesage/skills'], byProject: {} });

      expect(useSkillStore.getState().skills.map((s) => s.name)).toEqual(['ask-knowledge', 'search-research']);
    });

    it('is not an active skill, and not in the agent prompt, while the flag is off', () => {
      // Put there directly, as if a scan had run while the flag was on.
      useSkillStore.setState({ skills: [askKnowledge(), otherSkill()] });
      const store = useSkillStore.getState();

      expect(store.getActiveSkills().map((s) => s.name)).toEqual(['search-research']);
      expect(store.getSkillByName('ask-knowledge')).toBeUndefined();
      expect(store.getNotesageSkillDescriptionsForPrompt([])).not.toContain('ask-knowledge');
      expect(store.getNotesageSkillDescriptionsForPrompt([])).toContain('search-research');
    });

    it('is offered to external agents while the flag is on', () => {
      setFlag(true);
      useSkillStore.setState({ skills: [askKnowledge(), otherSkill()] });

      const prompt = useSkillStore.getState().getNotesageSkillDescriptionsForPrompt([]);

      expect(prompt).toContain('**ask-knowledge** (/skills/notesage-global/ask-knowledge/SKILL.md)');
      expect(prompt).toContain('has executable scripts in scripts/');
    });

    it('goes from the list the moment the flag is switched off', () => {
      setFlag(true);
      useSkillStore.setState({ skills: [askKnowledge(), otherSkill()] });

      setFlag(false);

      expect(useSkillStore.getState().skills.map((s) => s.name)).toEqual(['search-research']);
    });

    it('asks for a rescan when the flag is switched on, so the skill is found again', () => {
      expect(useSkillStore.getState().rescanCounter).toBe(0);

      setFlag(true);

      expect(useSkillStore.getState().rescanCounter).toBe(1);
    });

    it('never becomes a skill tool, or a listed skill, where the app runs the tool loop itself', () => {
      setFlag(true);
      useSkillStore.setState({ skills: [askKnowledge(), otherSkill()] });
      useSkillStore.getState().setSkillTools([skillTool('ask-knowledge'), skillTool('search-research')]);
      const store = useSkillStore.getState();

      expect(store.skillTools.map((t) => t.tool_name)).toEqual(['skill__search_research']);
      expect(store.getSkillToolByName('skill__ask_knowledge')).toBeUndefined();
      const names = store.getToolDefinitions().map((t) => t.name);
      expect(names).not.toContain('skill__ask_knowledge');
      // The built-in tool is what covers it there.
      expect(names).toContain('search_knowledge');
      // With its script tool withheld it would otherwise be listed as an
      // instruction-only skill in the direct-API prompt.
      expect(store.getSkillDescriptionsForPrompt([])).not.toContain('ask-knowledge');
    });

    it('is not listed in the direct-API prompt either when another skill is', () => {
      setFlag(true);
      useSkillStore.setState({
        skills: [askKnowledge(), skill({ name: 'review-document', source: 'notesage-global', projectRoot: null })],
      });

      const prompt = useSkillStore.getState().getSkillDescriptionsForPrompt([]);

      expect(prompt).toContain('review-document');
      expect(prompt).not.toContain('ask-knowledge');
    });
  });
});
