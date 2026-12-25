// @vitest-environment jsdom
// What a person SEES when they open an imported file in the app's file viewer, not the text on disk.
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import MarkdownContent from '../src/renderer/components/MarkdownContent';
import { chatMarkdown, indexMarkdown } from '../src/main/chat-import/markdown';
import type { Chat } from '../src/main/chat-import/parse-export';

afterEach(cleanup);

const chat = (title: string, first: string): Chat => ({
  source: 'claude', id: 'abc-123', title, created: Date.parse('2024-05-02T10:00:00Z'), branched: false,
  messages: [{ fromYou: true, text: first }, { fromYou: false, text: 'Under-proofed.' }],
});
const shown = (md: string) => render(<MarkdownContent content={md} />).container;

describe('an imported chat in the file viewer', () => {
  it('shows no bookkeeping line, in a chat or in the index', () => {
    expect(shown(chatMarkdown(chat('Bread', 'Why?'))).textContent).not.toContain('imported-chat');
    cleanup();
    expect(shown(indexMarkdown([{ source: 'claude', file: 'Claude/a.md', title: 'Bread', date: '2024-05-02' }])).textContent)
      .not.toContain('imported-chat');
  });

  // WHY: a path drawn as code looks like a link and does nothing when clicked.
  it('writes each file path in the index as plain text', () => {
    const view = shown(indexMarkdown([{ source: 'claude', file: 'Claude/2024-05-02 my_bread_*.md', title: 'Bread', date: '2024-05-02' }]));
    expect(view.querySelector('code, a')).toBeNull();
    expect(view.textContent).toContain('Bread (Claude/2024-05-02 my_bread_*.md)');
  });

  it('counts one chat as one, and an unnamed chat is named by its words, not its code marks', () => {
    const md = chatMarkdown(chat('', '```js\nprint(1)\n```'));
    expect(shown(md).querySelector('h1')?.textContent).toBe('print(1)');
    cleanup();
    expect(shown(indexMarkdown([{ source: 'claude', file: 'Claude/a.md', title: 'Bread', date: '2024-05-02' }])).textContent)
      .toContain('1 chat brought over');
  });

  it('an unnamed chat that starts with code does not turn the rest of the chat into code', () => {
    const view = shown(chatMarkdown(chat('', '```\nprint(1)\n```')));
    expect([...view.querySelectorAll('h2')].map((h) => h.textContent)).toEqual(['You', 'Claude']);
  });

});
