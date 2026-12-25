/**
 * Remembering a yes to `search_knowledge`, per AI connection.
 *
 * Another built-in tool's "always" is remembered for the connection and
 * project it was said in, and its "for this session" by name alone. This one
 * differs in what a yes gives away — claims and quotes from the user's
 * documents are sent to the provider the chat is talking to, whatever the
 * project. A yes said in a chat with a local model must not let a chat with
 * a cloud provider search without asking, so both "for this session" and
 * "always" are remembered for the connection they were said to (in every
 * project), and nothing is remembered for a turn whose connection is not
 * known.
 *
 * Kept on top of the permission store rather than in it: the store reads an
 * entry stored with no connection as "any connection" (the legacy bucket),
 * and its session set has no connection at all, which is exactly what must
 * not happen here.
 */

import { usePermissionStore, type PermissionTier } from "@/stores/permission-store";
import { ASK_TOOL_NAME } from "./ask";

/** The session set is keyed by name only; this makes the name per connection. */
function sessionKey(connectionId: string): string {
  return `${ASK_TOOL_NAME}@${connectionId}`;
}

/** Whether a chat on `connectionId` may search Knowledge without asking. */
export function knowledgeAskTier(connectionId: string | null | undefined): PermissionTier {
  if (!connectionId) return "none";
  const state = usePermissionStore.getState();
  // Exact connection only: an entry for another connection, or for none, is
  // not a yes for this one.
  if (state.toolCallAlways.some((a) => a.toolName === ASK_TOOL_NAME && a.connectionId === connectionId)) {
    return "always";
  }
  return state.toolCallSession.has(sessionKey(connectionId)) ? "session" : "none";
}

/** Remember the user's answer for `connectionId`. "Once" is not remembered. */
export function rememberKnowledgeAsk(
  decision: "session" | "always",
  connectionId: string | null | undefined,
): void {
  // No connection to remember it for: the answer covers this one call.
  if (!connectionId) return;
  const store = usePermissionStore.getState();
  if (decision === "session") store.allowToolSession(sessionKey(connectionId));
  else store.allowToolAlways(ASK_TOOL_NAME, connectionId, null);
}
