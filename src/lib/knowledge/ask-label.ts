/**
 * How a `search_knowledge` request is put to the user: on the permission
 * card, on the row in the chat history, and on the tool-call line.
 *
 * Kept apart from `ask.ts`, which words the answer for a model in English and
 * knows nothing about the app's language.
 */

import { t } from "@/lib/i18n";
import { ASK_TOOL_NAME } from "./ask";

/** Long enough to recognise the question, short enough for a card title. */
const MAX_SHOWN_CHARS = 80;

function shown(value: unknown): string {
  if (typeof value !== "string") return "";
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > MAX_SHOWN_CHARS ? `${flat.slice(0, MAX_SHOWN_CHARS - 1).trimEnd()}…` : flat;
}

export function isKnowledgeAskTool(name: string): boolean {
  return name.toLowerCase() === ASK_TOOL_NAME;
}

export interface KnowledgeAskDescription {
  /** What is being asked: "Search your knowledge for …". */
  title: string;
  /** What allowing it means for where the user's text goes. */
  note: string;
}

/** The request in the user's words, from the arguments a model sent. */
export function describeKnowledgeAsk(args: Record<string, unknown> | undefined): KnowledgeAskDescription {
  const query = shown(args?.query);
  const topic = shown(args?.topic);
  let title: string;
  if (query && topic) title = t("knowledge.ask.permissionBoth", { query, topic });
  else if (query) title = t("knowledge.ask.permissionQuery", { query });
  else if (topic) title = t("knowledge.ask.permissionTopic", { topic });
  else title = t("knowledge.ask.permission");
  return { title, note: t("knowledge.ask.permissionNote") };
}

/** The tool-call line while (and after) the search runs. */
export function knowledgeAskLabel(args: Record<string, unknown> | undefined): string {
  const query = shown(args?.query) || shown(args?.topic);
  return query ? t("knowledge.ask.labelQuery", { query }) : t("knowledge.ask.label");
}
