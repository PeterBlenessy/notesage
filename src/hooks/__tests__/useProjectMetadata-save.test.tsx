// @vitest-environment jsdom

/**
 * Saving `project.json`. The window applies a project's AI lock from memory,
 * but everything outside it (Knowledge reading in the background, an agent's
 * own knowledge search) reads the lock from the file. So a change to the lock
 * is written at once, and a write that fails is said out loud.
 */

import '@/test/tauri-mock';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

vi.mock('@/lib/logger', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), perf: vi.fn() },
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), dismiss: vi.fn() },
}));

vi.mock('@/lib/tauri', () => ({
  tauriApi: {
    pathExists: vi.fn(),
    readFile: vi.fn(),
    writeFile: vi.fn(),
    createDirectory: vi.fn(),
    renamePath: vi.fn(),
    icloudEnsureDownloaded: vi.fn(),
  },
}));

import { METADATA_SAVE_DEBOUNCE_MS, useProjectMetadata } from '../useProjectMetadata';
import { useProjectMetadataStore, createDefaultMetadata, type ProjectMetadata } from '@/stores/project-metadata-store';
import { useWorkspaceStore } from '@/stores/workspace-store';
import { tauriApi } from '@/lib/tauri';
import { toast } from 'sonner';

const api = vi.mocked(tauriApi);

const PROJECT = '/notes/Client';
const FILE = `${PROJECT}/.notesage/project.json`;

const store = () => useProjectMetadataStore.getState();

/** Every write to the project's settings file, in order (a refused one included). */
function written(): ProjectMetadata[] {
  return api.writeFile.mock.calls.filter(([path]) => path === FILE).map(([, json]) => JSON.parse(json as string) as ProjectMetadata);
}

async function tick(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  api.writeFile.mockReset().mockResolvedValue(undefined);
  useWorkspaceStore.setState({ projects: [] });
  useProjectMetadataStore.setState({
    metadataMap: { [PROJECT]: createDefaultMetadata('Client') },
    dirtyPaths: new Set(),
    unavailablePaths: new Set(),
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('saving project settings', () => {
  it('waits for the typing to stop before writing an ordinary edit', async () => {
    renderHook(() => useProjectMetadata());

    act(() => store().updateMetadata(PROJECT, { description: 'A' }));
    await tick(METADATA_SAVE_DEBOUNCE_MS - 100);
    act(() => store().updateMetadata(PROJECT, { description: 'AB' }));
    await tick(METADATA_SAVE_DEBOUNCE_MS - 100);
    expect(written()).toEqual([]);

    await tick(100);
    expect(written().map((m) => m.description)).toEqual(['AB']);
    expect(store().isDirty(PROJECT)).toBe(false);
  });

  it('writes a new AI lock at once', async () => {
    renderHook(() => useProjectMetadata());

    act(() => store().setAiLock(PROJECT, 'conn-local'));
    await tick(0);

    expect(written()).toHaveLength(1);
    expect(written()[0].aiLock?.connectionId).toBe('conn-local');
    expect(store().isDirty(PROJECT)).toBe(false);
  });

  it('writes a lock that is moved to another connection, and one that is taken away, at once', async () => {
    renderHook(() => useProjectMetadata());
    act(() => store().setAiLock(PROJECT, 'conn-local'));
    await tick(0);

    act(() => store().setAiLock(PROJECT, 'conn-cloud'));
    await tick(0);
    expect(written()[1].aiLock?.connectionId).toBe('conn-cloud');

    act(() => store().clearAiLock(PROJECT));
    await tick(0);
    expect(written()).toHaveLength(3);
    expect(written()[2]).not.toHaveProperty('aiLock');
  });

  it('goes back to waiting once the lock is on disk', async () => {
    renderHook(() => useProjectMetadata());
    act(() => store().setAiLock(PROJECT, 'conn-local'));
    await tick(0);
    expect(written()).toHaveLength(1);

    act(() => store().updateMetadata(PROJECT, { description: 'Later' }));
    await tick(METADATA_SAVE_DEBOUNCE_MS - 1);
    expect(written()).toHaveLength(1);
    await tick(1);
    expect(written()).toHaveLength(2);
    expect(written()[1]).toMatchObject({ description: 'Later', aiLock: { connectionId: 'conn-local' } });
  });

  it('does not make an edit wait that arrives together with a lock', async () => {
    renderHook(() => useProjectMetadata());

    act(() => {
      store().updateMetadata(PROJECT, { description: 'Typed just before locking' });
      store().setAiLock(PROJECT, 'conn-local');
    });
    await tick(0);

    expect(written()).toHaveLength(1);
    expect(written()[0]).toMatchObject({ description: 'Typed just before locking', aiLock: { connectionId: 'conn-local' } });
  });

  it('keeps an edit made while the file was being written, and writes it too', async () => {
    let finishFirst: () => void = () => {};
    api.writeFile.mockImplementationOnce(() => new Promise<void>((resolve) => { finishFirst = resolve; }));
    renderHook(() => useProjectMetadata());

    act(() => store().setAiLock(PROJECT, 'conn-local'));
    await tick(0);
    expect(api.writeFile).toHaveBeenCalledTimes(1);

    // The lock is taken away again before the first write has finished.
    act(() => store().clearAiLock(PROJECT));
    await act(async () => {
      finishFirst();
      await vi.advanceTimersByTimeAsync(0);
    });

    // The first write did not mark the settings as saved: they are not.
    expect(written()).toHaveLength(2);
    expect(written()[1]).not.toHaveProperty('aiLock');
    expect(store().isDirty(PROJECT)).toBe(false);
  });

  it('says so when the settings cannot be written, and offers to try again', async () => {
    api.writeFile.mockRejectedValueOnce(new Error('disk full'));
    renderHook(() => useProjectMetadata());

    act(() => store().setAiLock(PROJECT, 'conn-local'));
    await tick(0);

    expect(store().isDirty(PROJECT)).toBe(true);
    expect(toast.error).toHaveBeenCalledTimes(1);
    const [text, options] = vi.mocked(toast.error).mock.calls[0];
    expect(text).toContain('Couldn\'t save the settings for “Client”');
    expect(text).toContain('AI lock');
    expect(text).not.toContain('disk full');

    // Trying again writes what the settings are now.
    const retry = (options as unknown as { action: { onClick: () => void } }).action.onClick;
    await act(async () => {
      retry();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(written()).toHaveLength(2);
    expect(written()[1].aiLock?.connectionId).toBe('conn-local');
    expect(store().isDirty(PROJECT)).toBe(false);
    expect(toast.dismiss).toHaveBeenCalledWith(`project-metadata-save-failed:${PROJECT}`);
  });

  it('never writes the stand-in of settings that could not be read', async () => {
    renderHook(() => useProjectMetadata());

    act(() => store().setMetadataUnavailable(PROJECT, 'not downloaded'));
    act(() => store().setAiLock(PROJECT, 'conn-local'));
    await tick(METADATA_SAVE_DEBOUNCE_MS);

    expect(written()).toEqual([]);
  });
});
