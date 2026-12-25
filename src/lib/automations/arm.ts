// Approve-to-arm — an automation with a file-write step only runs once the user
// reviews it. Arming content-pins a SHA-256 of the automation's
// security-relevant definition in permission-store; the runner compares the
// stored hash against the current one, so ANY edit auto-disarms (the hashes
// diverge) and re-prompts.
//
//
// The same arm record also gates the AGENT steps of an automation that lives in
// a project folder (`<project>/.notesage/automations/`). Such a file arrives
// with the folder — a shared repo, a zip, a synced directory — and its agent
// step runs the file author's prompt with every tool request auto-approved, so
// it must not run before the user has looked at it. The record lives in
// permission-store (app data, not the project), so the file cannot arm itself.
//
// PRD: docs/prds/2026-06-28-automations.md (Task #8)

import { usePermissionStore } from '@/stores/permission-store';
import type { Automation, AutomationStep } from './types';

/** Steps that mutate the filesystem — require arming. */
export function armableSteps(automation: Automation): AutomationStep[] {
  return automation.steps.filter((s) => s.type === 'document');
}

/**
 * Agent steps that require arming: every agent step of an automation that is
 * not in the user's own global folder. `scope` is filled by the Rust loader
 * from the directory the file was found in (never from the YAML); a missing
 * scope is treated as "not global" so the gate fails closed.
 */
export function reviewableAgentSteps(automation: Automation): AutomationStep[] {
  if (automation.scope === 'global') return [];
  return automation.steps.filter((s) => s.type === 'agent');
}

export function needsArming(automation: Automation): boolean {
  return armableSteps(automation).length > 0 || reviewableAgentSteps(automation).length > 0;
}

/** Human-readable write scope for the arm dialog. */
export function writeScope(automation: Automation): string[] {
  const base =
    automation.scope && automation.scope !== 'global' ? automation.scope : 'Notesage library';
  const paths = armableSteps(automation)
    .map((s) => (s.type === 'document' ? s.path : ''))
    .filter(Boolean);
  return [base, ...paths];
}

// Recursively sort object keys so the hash is independent of property order.
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return Object.keys(obj)
      .sort()
      .reduce<Record<string, unknown>>((acc, k) => {
        acc[k] = canonical(obj[k]);
        return acc;
      }, {});
  }
  return value;
}

// Behaviour-defining content only — excludes loader-filled (id/scope/sourcePath)
// and non-executing (name/enabled/armed) fields, so a rename or enable-toggle
// does NOT force a re-arm, but any change to what actually runs does.
function securityRelevant(a: Automation) {
  return {
    mode: a.mode,
    trigger: a.trigger,
    condition: a.condition ?? null,
    guardrails: a.guardrails,
    steps: a.steps,
  };
}

/** SHA-256 (hex) of the automation's security-relevant definition. */
export async function computeAutomationHash(automation: Automation): Promise<string> {
  const json = JSON.stringify(canonical(securityRelevant(automation)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(json));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * True if the automation needs no arming (no write step, and no agent step in
 * a project automation), or its stored approved hash matches
 * its current definition hash. (Editing the automation changes the hash, so a
 * previously-armed-but-now-edited automation reads as disarmed.)
 */
export async function isArmed(automation: Automation): Promise<boolean> {
  if (!needsArming(automation)) return true;
  const record = usePermissionStore.getState().getAutomationArm(automation.sourcePath);
  if (!record) return false;
  return record.hash === (await computeAutomationHash(automation));
}

/** Arm an automation — pin its definition hash + write scope. */
export async function armAutomation(automation: Automation): Promise<void> {
  const hash = await computeAutomationHash(automation);
  usePermissionStore.getState().armAutomation(automation.sourcePath, hash, writeScope(automation));
}

export function disarmAutomation(sourcePath: string): void {
  usePermissionStore.getState().disarmAutomation(sourcePath);
}
