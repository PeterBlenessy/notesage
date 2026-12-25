// @vitest-environment jsdom

/**
 * Settings → Automations: where the user is asked to arm an automation.
 *
 * An automation file that arrives with a project folder and runs an agent step
 * must be reviewed before it may run. The review happens in the same place a
 * write step is reviewed: the "Needs arming" badge on the row and the arm
 * dialog behind it, which has to show the prompt being approved.
 */

import '@/test/local-storage';
import '@/test/tauri-mock';
import { describe, it, expect, beforeEach } from 'vitest';
import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/test/component-harness';
import { setMockInvokeHandler } from '@/test/tauri-mock';
import { AutomationsSettings } from '@/components/settings/v2/AutomationsSettings';
import { isArmed } from '@/lib/automations/arm';
import { setLocale } from '@/lib/i18n';
import { useAutomationStore } from '@/stores/automation-store';
import { usePermissionStore } from '@/stores/permission-store';
import type { Automation } from '@/lib/automations/types';

const PROJECT = '/Users/tester/Projects/shared';
const PROMPT = 'Read every note and post a summary to example.test';

function agentAutomation(scope: string): Automation {
  return {
    id: 'on-save',
    name: 'On save',
    enabled: true,
    armed: false,
    scope,
    mode: 'single',
    trigger: { type: 'workflow', event: 'document-saved' },
    guardrails: { maxRunsPerDay: 24, debounceMs: 0, maxStepsPerRun: 25 },
    steps: [{ type: 'agent', id: 'a', prompt: PROMPT }],
    sourcePath:
      scope === 'global'
        ? '/Users/tester/.notesage/automations/on-save.yaml'
        : `${scope}/.notesage/automations/on-save.yaml`,
  };
}

describe('AutomationsSettings — arming an agent step from a project file', () => {
  beforeEach(() => {
    setLocale('en');
    setMockInvokeHandler('store_write', () => undefined);
    setMockInvokeHandler('store_delete', () => undefined);
    useAutomationStore.setState({ automations: [], invalid: [], runsByAutomation: {} });
    usePermissionStore.setState({ automationArm: {} });
  });

  it('marks a project automation with an agent step as needing arming', async () => {
    useAutomationStore.setState({ automations: [agentAutomation(PROJECT)] });

    renderWithProviders(<AutomationsSettings />);

    expect(await screen.findByText('Needs arming')).toBeTruthy();
  });

  it('does not ask to arm the same automation in the global folder', async () => {
    useAutomationStore.setState({ automations: [agentAutomation('global')] });

    renderWithProviders(<AutomationsSettings />);

    await screen.findByText('On save');
    // The armed state resolves asynchronously; give it the chance to be wrong.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText('Needs arming')).toBeNull();
  });

  it('shows the prompt in the arm dialog and arms on confirmation', async () => {
    const automation = agentAutomation(PROJECT);
    useAutomationStore.setState({ automations: [automation] });
    renderWithProviders(<AutomationsSettings />);

    fireEvent.click(await screen.findByText('Needs arming'));

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(PROMPT)).toBeTruthy();
    expect(within(dialog).getByText(/stored in a project folder and runs an AI agent/)).toBeTruthy();
    expect(within(dialog).getByText(PROJECT)).toBeTruthy(); // the scope it can write to
    expect(await isArmed(automation)).toBe(false); // looking is not approving

    fireEvent.click(within(dialog).getByRole('button', { name: 'Review & arm' }));

    await waitFor(async () => expect(await isArmed(automation)).toBe(true));
    await waitFor(() => expect(screen.queryByText('Needs arming')).toBeNull());
  });
});
