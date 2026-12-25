// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import Image from '@tiptap/extension-image';
import { Markdown } from 'tiptap-markdown';
import { mapExternalChangeToPM } from '@/lib/external-diff';

// Parsing the new content for an external-change diff must not load its images.

describe('mapExternalChangeToPM', () => {
  it('parses the new content in an inert document, so a remote image in it is never requested', () => {
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: [StarterKit, Image, Markdown.configure({ html: true, linkify: false })],
      content: '<p>Old text</p>',
    });

    // An <img> set as the innerHTML of an element of the page's own document
    // starts loading at once, attached or not. Record any that is.
    const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
    if (!descriptor?.set || !descriptor.get) throw new Error('innerHTML is not an accessor here');
    const setInnerHtml = descriptor.set;
    const liveImages: string[] = [];
    Object.defineProperty(Element.prototype, 'innerHTML', {
      ...descriptor,
      set(this: Element, value: string) {
        setInnerHtml.call(this, value);
        if (this.ownerDocument === document && this.ownerDocument.defaultView) {
          for (const img of Array.from(this.querySelectorAll('img'))) liveImages.push(img.getAttribute('src') ?? '');
        }
      },
    });

    let hunks: ReturnType<typeof mapExternalChangeToPM>;
    try {
      hunks = mapExternalChangeToPM(
        editor,
        'New text\n\n![tracker](https://tracker.example/pixel.png)\n\n<img src="https://tracker.example/raw.png">',
      );
    } finally {
      Object.defineProperty(Element.prototype, 'innerHTML', descriptor);
      editor.destroy();
    }

    expect(liveImages).toEqual([]);
    // The diff itself is still computed from the parsed content.
    expect(hunks.length).toBeGreaterThan(0);
    expect(hunks.some((hunk) => hunk.insertText.includes('New'))).toBe(true);
  });
});
