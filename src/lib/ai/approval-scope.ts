// The scope of a tool-call approval in a chat whose tool loop the app runs
// (direct API, Copilot chat, Copilot background tasks), and the two rules that
// go with it:
//
//   - "Allow always" is stored with the connection the turn goes to and the
//     project of the conversation that owns it, and looked up with the same
//     pair. Nothing is stored without a scope: an entry with no connection and
//     no project means "any" to the store, which is how one click used to
//     approve a tool in every project and for every connection.
//   - A skill script is approved by the content of the script, never by the
//     name of the tool that runs it.

import { tauriApi } from '@/lib/tauri';
import {
  usePermissionStore,
  approvalProjectScope,
  type PermissionTier,
} from '@/stores/permission-store';
import type { ToolCallDecision } from '@/stores/tool-permission-store';
import {
  isSkillScriptTool,
  resolveSkillScriptTarget,
  type SkillScriptTarget,
} from '@/lib/tool-executor';

/** Where an approval applies. */
export interface ApprovalScope {
  /** The AI connection the turn is sent to; `null` when it is not known. */
  connectionId: string | null;
  /** Primary project root, or `NO_PROJECT_SCOPE`. Never `null`. */
  projectRoot: string;
}

/**
 * Scope for a turn sent to `connectionId` from a conversation (or task) with
 * these project paths. Pass the paths of the conversation that OWNS the turn,
 * not of the one in the foreground.
 */
export function approvalScope(
  connectionId: string | null | undefined,
  projectPaths: readonly string[] | null | undefined,
): ApprovalScope {
  return {
    connectionId: connectionId || null,
    projectRoot: approvalProjectScope(projectPaths),
  };
}

/**
 * Remember an "Allow always" for an ordinary tool. With no connection to
 * store it under it is kept for the session instead, as "Allow for session"
 * would be: nothing is persisted without a scope.
 */
export function rememberToolAlways(toolName: string, scope: ApprovalScope): void {
  const store = usePermissionStore.getState();
  if (scope.connectionId) store.allowToolAlways(toolName, scope.connectionId, scope.projectRoot);
  else store.allowToolSession(toolName);
}

/**
 * Remember an "Allow always" for a skill script: pinned to the script body
 * that was approved (`contentHash`) and stored with the scope. Same
 * no-connection rule as {@link rememberToolAlways}.
 */
export function rememberSkillScriptAlways(
  skillName: string,
  scope: ApprovalScope,
  contentHash: string,
): void {
  const store = usePermissionStore.getState();
  if (scope.connectionId) {
    store.allowSkillScriptAlways(skillName, scope.connectionId, scope.projectRoot, contentHash);
  } else {
    store.allowSkillScriptSession(skillName);
  }
}

/** What is known about a skill-script tool call before it may run. */
export interface SkillScriptApproval {
  /** The script the call would run; `null` for an unknown skill or script. */
  target: SkillScriptTarget | null;
  /** SHA-256 of that script's body now; undefined when it could not be read. */
  hash: string | undefined;
  /**
   * `'always'` only when the user approved this exact body in this scope,
   * `'session'` when they allowed the skill for the session. `'none'` when
   * there is no script or no hash: no stored approval can apply to a call
   * that cannot be pinned.
   */
  tier: PermissionTier;
}

/**
 * Check a tool call that runs a skill script (`execute_skill_script` or a
 * generated `skill__…` tool) against the content-pinned approvals. Returns
 * `null` for any other tool. Pass the returned `hash` to `executeToolCall` as
 * `expectedSkillScriptHash`, so the backend refuses a body that changed
 * between this check and the run.
 */
export async function checkSkillScriptApproval(
  name: string,
  args: Record<string, unknown>,
  scope: ApprovalScope,
): Promise<SkillScriptApproval | null> {
  if (!isSkillScriptTool(name)) return null;
  const target = resolveSkillScriptTarget(name, args);
  let hash: string | undefined;
  if (target) {
    try {
      hash = (await tauriApi.hashSkillScript(target.skillPath, target.script)) || undefined;
    } catch {
      hash = undefined;
    }
  }
  const tier = target && hash
    ? usePermissionStore
        .getState()
        .isSkillScriptAllowed(target.skillName, scope.connectionId, scope.projectRoot, hash)
    : 'none';
  return { target, hash, tier };
}

/**
 * Remember the user's answer to a skill-script card. "Once" is not
 * remembered, and without a resolved script and hash there is nothing to pin,
 * so the answer covers that one call.
 */
export function rememberSkillScriptDecision(
  decision: ToolCallDecision,
  approval: SkillScriptApproval,
  scope: ApprovalScope,
): void {
  if (!approval.target || !approval.hash) return;
  if (decision === 'session') {
    usePermissionStore.getState().allowSkillScriptSession(approval.target.skillName);
  } else if (decision === 'always') {
    rememberSkillScriptAlways(approval.target.skillName, scope, approval.hash);
  }
}
