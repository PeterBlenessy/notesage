/**
 * The bundled `ask-knowledge` skill, and where it may be used.
 *
 * The skill lets an agent that runs on its own (an ACP agent such as Claude
 * Code, which has no app tools) search Knowledge by running a script through
 * its own shell. A chat whose tool loop the app runs has `search_knowledge`
 * for that, behind a permission that is remembered per AI connection
 * (`ask-permission.ts`). A skill script is approved for every connection at
 * once, so in those chats the skill is neither offered (the command bar's
 * picker) nor run (`tool-executor.ts` refuses it).
 *
 * Kept free of store imports so a component can use it without the skill
 * store.
 */

import type { Connection } from "@/lib/ai/connections";

/** The bundled skill that lets an external agent run the same search. */
export const KNOWLEDGE_SKILL_NAME = "ask-knowledge";

/**
 * Whether `skill` is the copy of the Knowledge skill the app ships
 * (`~/.notesage/skills/`, source `notesage-global`). A skill the user wrote
 * under the same name elsewhere is theirs, and none of the rules for the
 * bundled one apply to it.
 */
export function isBundledKnowledgeSkill(skill: { name: string; source: string }): boolean {
  return skill.name === KNOWLEDGE_SKILL_NAME && skill.source === "notesage-global";
}

/**
 * Whether a chat on `connection` is run by an agent with tools of its own,
 * rather than by the app's tool loop. Only such a chat uses the skill.
 *
 * Copilot is agent-managed too, but its tool calls come back to the app
 * (`useCopilotChat`), so it counts as the app's loop, as does a chat with no
 * connection at all.
 */
export function agentRunsItsOwnTools(connection: Connection | null | undefined): boolean {
  if (connection?.authMethod !== "agent_managed") return false;
  return !(
    connection.credentials.type === "agent_managed" &&
    connection.credentials.agentBinary === "copilot-language-server"
  );
}
