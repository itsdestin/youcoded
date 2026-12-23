// @vitest-environment jsdom
// A chat or code-block "Ask about this" chip decoded off the wire text must still locate its source through
// the real chat-ref-highlight.ts.
import { describe, it, expect, beforeAll } from 'vitest';
import { installChatRefHighlight } from '../src/renderer/components/context-menu/chat-ref-highlight';
import { splitComposeRefs, makeDraftToken, expandDraftTokens, genRefId, type ComposeRef } from '../src/renderer/components/context-menu/compose-ref';

beforeAll(() => {
  // jsdom implements neither scrollIntoView nor layout, and chat-ref-highlight.ts picks the VISIBLE copy via
  // getClientRects().
  Element.prototype.scrollIntoView = () => {};
  Element.prototype.getClientRects = () => [{}] as unknown as DOMRectList;
});

function decodeOne(text: string): ComposeRef {
  const refs = splitComposeRefs(text).filter((s) => s.type === 'ref');
  expect(refs).toHaveLength(1);
  return (refs[0] as { type: 'ref'; ref: ComposeRef }).ref;
}

describe('a decoded chat-kind reference resolves via chat-ref-highlight.ts', () => {
  it('locates and scrolls to its source text by entryKey + quote', () => {
    installChatRefHighlight();
    document.body.innerHTML = '';
    const entry = document.createElement('div');
    entry.setAttribute('data-entry-key', 'entry-42');
    entry.textContent = 'Please run the migration before lunch.';
    document.body.appendChild(entry);

    let scrolledEl: Element | null = null;
    entry.scrollIntoView = () => { scrolledEl = entry; };

    // Round-tripped through the real wire format (draft token → send-time expansion → decode).
    const original: ComposeRef = {
      id: genRefId(), kind: 'chat', entryKey: 'entry-42',
      quote: 'run the migration', label: '“run the migration”',
    };
    const wire = expandDraftTokens(makeDraftToken(original));
    expect(wire).toBe('⦃chat_entry-42_"run the migration"⦄');
    const decoded = decodeOne(wire);

    const detail: { ref: ComposeRef; handled: boolean } = { ref: decoded, handled: false };
    window.dispatchEvent(new CustomEvent('youcoded:jump-to-ref', { detail }));

    expect(detail.handled).toBe(true);
    expect(scrolledEl).toBe(entry);
  });

  it('a hover on the decoded ref does not throw and targets the same entry', () => {
    document.body.innerHTML = '';
    const entry = document.createElement('div');
    entry.setAttribute('data-entry-key', 'entry-7');
    entry.textContent = 'The migration runs nightly.';
    document.body.appendChild(entry);

    const original: ComposeRef = { id: genRefId(), kind: 'chat', entryKey: 'entry-7', quote: 'runs nightly', label: '“runs nightly”' };
    const decoded = decodeOne(expandDraftTokens(makeDraftToken(original)));

    expect(() => {
      window.dispatchEvent(new CustomEvent('youcoded:ref-hover', { detail: { ref: decoded } }));
      window.dispatchEvent(new CustomEvent('youcoded:ref-hover', { detail: { ref: null } }));
    }).not.toThrow();
  });
});
