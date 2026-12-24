// @vitest-environment jsdom
// Ask Your Assistant in a chat another device runs: that device has none of the comments, so the message carries their words and places.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { commentsAsText, pathInChatFolder } from '../src/renderer/components/comments/comments-as-text';
import { CommentsFloatingActions } from '../src/renderer/components/comments/CommentsFloatingActions';
import { setChatCopyFolder } from '../src/renderer/utils/chat-shell';

const comment = { id: 'c1', quote: 'the sync\nstep', text: 'say how long', startLine: 3, endLine: 5, replies: [{ text: 'about a minute?' }], resolved: false } as never;
vi.mock('../src/renderer/state/doc-comments-store', () => ({ basenameOf: (p: string) => p.split('/').pop(), useDocComments: () => ({ comments: [comment] }) }));
afterEach(() => { cleanup(); setChatCopyFolder('w', null); });

describe('comments written out for another device', () => {
  it('names the file as the chat’s folder does, then each comment with its place, quote and replies', () => {
    expect(pathInChatFolder('app/docs/a.md', '/home/me/sync', '/home/me/sync/app')).toBe('docs/a.md');
    expect(pathInChatFolder('docs/a.md', '/home/me/sync/app', '/home/me/sync/app')).toBe('docs/a.md');
    expect(commentsAsText('docs/a.md', [comment, { id: 'c2', quote: '12', text: 'wrong', cell: 'B4', sheet: 'Costs', replies: [] } as never])).toBe(
      'Please work through these comments on docs/a.md:\n1. lines 3-5, at "the sync step": say how long\n   Reply: about a minute?\n2. cell B4 on Costs, at "12": wrong');
  });
  it('the button sends those words for a watched chat, and the chip for a chat of this device', () => {
    setChatCopyFolder('w', '/home/me/sync/app');
    const heard: any[] = [];
    const listen = (e: Event) => heard.push((e as CustomEvent).detail);
    window.addEventListener('youcoded:compose-send-comments', listen);
    const r = render(<CommentsFloatingActions path="docs/a.md" projectRoot="/home/me/sync/app" watchedSession="w" />);
    fireEvent.click(screen.getByRole('button'));
    expect(heard[0].text).toContain('comments on docs/a.md:\n1. lines 3-5');
    r.rerender(<CommentsFloatingActions path="docs/a.md" projectRoot="/home/me/sync/app" />);
    fireEvent.click(screen.getByRole('button'));
    expect(heard[1].refs[0].commentIds).toEqual(['c1']);
    window.removeEventListener('youcoded:compose-send-comments', listen);
  });
});
