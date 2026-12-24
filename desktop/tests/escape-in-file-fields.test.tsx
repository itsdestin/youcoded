// @vitest-environment jsdom
// Escape inside a comment box acts on the box, never on the file or panel around it.
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import { EscCloseProvider, useEscClose } from '../src/renderer/hooks/use-esc-close';
import { ReplyField } from '../src/renderer/components/comments/ReplyField';
import { CommentComposer } from '../src/renderer/components/comments/CommentComposer';
import { InlineEditField } from '../src/renderer/components/comments/CommentActions';
import { ProjectHero } from '../src/renderer/components/project-view/ProjectHero';
import { CodeEditorView } from '../src/renderer/components/artifact-views/CodeEditorView';
import { openEditorSearch } from '../src/renderer/components/artifact-views/cm/editor-registry';
import { ThemeProvider } from '../src/renderer/state/theme-context';

afterEach(cleanup);

/** Stands in for the file overlay: it is on the Escape stack. */
function Overlay({ onClose, children }: { onClose: () => void; children: React.ReactNode }) {
  useEscClose(true, onClose);
  return <div>{children}</div>;
}

const inOverlay = (onClose: () => void, ui: React.ReactNode) =>
  render(<EscCloseProvider><Overlay onClose={onClose}>{ui}</Overlay></EscCloseProvider>);

const escape = (el: Element) => fireEvent.keyDown(el, { key: 'Escape' });
const focus = (el: HTMLElement) => act(() => { el.focus(); });

describe('Escape inside a comment field', () => {
  it('leaves a reply box with its text, and only the next press closes the screen', () => {
    const onClose = vi.fn();
    inOverlay(onClose, <ReplyField onSend={vi.fn()} />);
    const box = screen.getByRole('textbox', { name: 'Reply' }) as HTMLTextAreaElement;
    focus(box);
    fireEvent.change(box, { target: { value: 'half a thought' } });

    escape(box);
    expect(onClose).not.toHaveBeenCalled();
    expect(box.value).toBe('half a thought');
    expect(document.activeElement).not.toBe(box);

    escape(document.body);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('runs the box\'s own Escape when it has one', () => {
    const onClose = vi.fn();
    const onEscape = vi.fn();
    inOverlay(onClose, (
      <CommentComposer value="" onChange={vi.fn()} onSubmit={vi.fn()} onEscape={onEscape}
        placeholder="Add" ariaLabel="New comment" sendLabel="Post" />
    ));
    const box = screen.getByRole('textbox', { name: 'New comment' });
    focus(box);
    escape(box);
    expect(onEscape).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('cancels only the edit of a comment', () => {
    const onClose = vi.fn();
    const onCancel = vi.fn();
    inOverlay(onClose, <InlineEditField text="old" onSave={vi.fn()} onCancel={onCancel} onRequestDelete={vi.fn()} />);
    const box = screen.getByRole('textbox');
    escape(box);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('Escape inside a Projects field', () => {
  function hero(onClose: () => void) {
    const rename = vi.fn(async () => true);
    const setDescription = vi.fn(async () => true);
    (window as any).claude = { folders: { rename, setDescription } };
    inOverlay(onClose, (
      <ProjectHero
        project={{ path: '/p/demo', name: 'demo' } as any}
        description="old words"
        stats={{ files: 1, conversations: 1, contextFiles: 0, activeLabel: 'today' }}
        repo={null} sync={null} canRemove
        onOpenSwitcher={vi.fn()} onNewConversation={vi.fn()} onTurnOnSync={vi.fn()}
        onSyncNow={vi.fn()} onRenamed={vi.fn()} onRemove={vi.fn()}
      />
    ));
    return { rename, setDescription };
  }

  it('cancels a rename without leaving Projects or saving', () => {
    const onClose = vi.fn();
    const { rename } = hero(onClose);
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    const field = screen.getByRole('textbox', { name: 'Project nickname' });
    fireEvent.change(field, { target: { value: 'other' } });
    escape(field);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole('textbox', { name: 'Project nickname' })).toBeNull();
    expect(rename).not.toHaveBeenCalled();
  });

  it('cancels a description edit without leaving Projects or saving', () => {
    const onClose = vi.fn();
    const { setDescription } = hero(onClose);
    fireEvent.click(screen.getByRole('button', { name: /old words/ }));
    const field = screen.getByRole('textbox', { name: 'Project description' });
    fireEvent.change(field, { target: { value: 'new words' } });
    escape(field);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole('textbox', { name: 'Project description' })).toBeNull();
    expect(setDescription).not.toHaveBeenCalled();
  });
});

describe('Escape while code search is open', () => {
  it('closes the search, not the file', async () => {
    const onClose = vi.fn();
    const { container } = inOverlay(onClose, (
      <ThemeProvider><CodeEditorView path="/p/a.txt" absolutePath="/p/a.txt" isEditable content="hello" projectRoot="/p" /></ThemeProvider>
    ));
    await act(async () => { openEditorSearch(container); });
    await vi.waitFor(() => expect(container.querySelector('.cm-search')).not.toBeNull());
    // A browser focuses the search box when CodeMirror selects it; jsdom's select() does not.
    const find = container.querySelector('.cm-search input') as HTMLInputElement;
    focus(find);
    escape(find);
    expect(onClose).not.toHaveBeenCalled();
    expect(container.querySelector('.cm-search')).toBeNull();
    escape(document.body);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // The files panel stays open beside the chat: Escape typed in the message box is not the search's to take.
  it('leaves Escape alone once focus has moved out of the file', async () => {
    const onClose = vi.fn();
    const { container } = inOverlay(onClose, (
      <ThemeProvider>
        <textarea aria-label="Message" />
        <CodeEditorView path="/p/a.txt" absolutePath="/p/a.txt" isEditable content="hello" projectRoot="/p" />
      </ThemeProvider>
    ));
    await act(async () => { openEditorSearch(container); });
    await vi.waitFor(() => expect(container.querySelector('.cm-search')).not.toBeNull());
    const message = screen.getByRole('textbox', { name: 'Message' });
    focus(message);
    escape(message);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.cm-search')).not.toBeNull();
  });
});
