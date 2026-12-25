/**
 * @vitest-environment jsdom
 *
 * PDF export hands the backend what it needs to find the document's images.
 *
 * The editor shows an image relative to the folder of the document it is in
 * (`resolveImageSrc`). The export runs in the backend, which only knows that
 * folder if the hook tells it: without `documentPath` a note outside any
 * project has no folder to look in, and an image next to a note in a
 * subfolder of a project is looked for in the wrong place.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { Editor } from '@tiptap/core';

import { setMockInvokeHandler } from '@/test/tauri-mock';

vi.mock('@tauri-apps/plugin-dialog', () => ({
  save: vi.fn(async () => '/out/trip.pdf'),
}));

vi.mock('@/lib/excalidraw-export', () => ({
  exportDrawingToSvg: vi.fn(),
}));

vi.mock('@/lib/markdown', () => ({
  getMarkdownFromEditor: () => '![photo](images/photo.png)',
}));

import { useExportOperations } from '../useExportOperations';
import { useEditorStore } from '@/stores/editor-store';
import { useWorkspaceStore } from '@/stores/workspace-store';
import type { ExportOptions } from '@/components/ExportDialog';

const PDF_OPTIONS: ExportOptions = {
  format: 'pdf',
  template: 'clean',
  includeToc: false,
  includePageNumbers: false,
  pageSize: 'a4',
  pptxTemplate: 'default',
};

/** An editor with no chart, drawing or diagram nodes to pre-render. */
const editorStub = {
  state: { doc: { descendants: () => undefined } },
} as unknown as Editor;

function openDocument(filePath: string): void {
  const fileName = filePath.split('/').pop() ?? filePath;
  useEditorStore.setState({
    openDocuments: [
      { id: 'doc-1', filePath, fileName, frontmatter: null },
    ] as unknown as ReturnType<typeof useEditorStore.getState>['openDocuments'],
    activeTabId: 'doc-1',
  });
}

async function exportPdfArgs(): Promise<Record<string, unknown>> {
  let received: Record<string, unknown> | undefined;
  setMockInvokeHandler('export_pdf', (args) => {
    received = args;
    return [37, 80, 68, 70];
  });
  setMockInvokeHandler('save_binary_file', () => undefined);

  const { result } = renderHook(() => useExportOperations(editorStub));
  await act(async () => {
    await result.current.exportPdf(PDF_OPTIONS);
  });

  expect(received).toBeDefined();
  return received as Record<string, unknown>;
}

describe('useExportOperations: PDF export', () => {
  beforeEach(() => {
    useWorkspaceStore.setState({
      projects: [{ path: '/Users/me/project' }],
    } as unknown as Partial<ReturnType<typeof useWorkspaceStore.getState>>);
  });

  it('tells the backend which document is exported, and its project', async () => {
    openDocument('/Users/me/project/notes/trip.md');

    const args = await exportPdfArgs();

    expect(args.markdown).toBe('![photo](images/photo.png)');
    expect(args.documentPath).toBe('/Users/me/project/notes/trip.md');
    expect(args.projectRoot).toBe('/Users/me/project');
  });

  it('still names the document when it belongs to no project', async () => {
    openDocument('/Users/me/Desktop/loose.md');

    const args = await exportPdfArgs();

    expect(args.documentPath).toBe('/Users/me/Desktop/loose.md');
    expect(args.projectRoot).toBeUndefined();
  });
});
