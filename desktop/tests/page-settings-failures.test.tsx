// @vitest-environment jsdom
// Two presses that must not fail quietly or lose work: Delete page, and Put back while the page's latest
// changes are still waiting to be saved.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PageSettingsDialog } from '../src/renderer/components/pages/PageSettings';
import { PageChatPane } from '../src/renderer/components/pages/PageChatPane';
import { ChatProvider } from '../src/renderer/state/chat-context';

vi.mock('../src/renderer/components/InputBar', async () => {
  const React = await import('react');
  return { default: React.forwardRef(() => null) };
});
vi.mock('../src/renderer/components/ChatView', () => ({ default: () => null }));

const page = { id: 'p:money', name: 'Money', description: '', icon: 'page', home: { kind: 'personal' as const }, pinned: false, updatedAt: '', htmlStamp: 1, connections: [], openSites: [] } as any;
let pages: Record<string, ReturnType<typeof vi.fn>>;

beforeEach(() => {
  (globalThis as any).ResizeObserver = class { observe() {} disconnect() {} };
  Element.prototype.scrollIntoView = () => {};
  pages = {
    deletePage: vi.fn(async () => { throw new Error('EBUSY'); }),
    versions: vi.fn(async () => ({ ok: true, versions: [{ at: 1, label: 'make it blue', change: 'page' }] })),
    restoreVersion: vi.fn(async () => ({ ok: true, versions: [] })),
  };
  (window as any).claude = { capabilities: {}, pages };
});
afterEach(() => { cleanup(); delete (window as any).claude; });

describe('Delete page', () => {
  it('says so when the page could not be deleted', async () => {
    render(<PageSettingsDialog page={page} onClose={() => {}} onConnect={() => {}} />);
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Delete page' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await act(async () => {});
    expect(screen.getByText('This page could not be deleted.')).toBeInTheDocument();
  });
});

describe('Put back with changes still unsaved', () => {
  it('puts nothing back, says why, and lets the page save again', async () => {
    const after = vi.fn();
    const noop = () => {};
    render(<ChatProvider><PageChatPane page={page} sessionId={null} sessionName="n" status="idle" error={null} chats={[]}
      onListChats={noop} onOpenChat={noop} onNewChat={noop} onRetry={noop} onHide={noop}
      beforePutBack={async () => false} afterPutBack={after} /></ChatProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'Earlier versions of Money' }));
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Put back' }));
    await act(async () => {});
    expect(pages.restoreVersion).not.toHaveBeenCalled();
    expect(after).toHaveBeenCalledWith(false);
    expect(screen.getByText(/not saved yet, so nothing was put back/)).toBeInTheDocument();
  });
});

describe('Page settings, opened for another page', () => {
  it('starts on the page’s settings, not on the last page’s Sharing screen', async () => {
    (window as any).claude.pageShare = { state: async () => ({ ok: true, mode: 'link', url: 'https://example.test/x', version: 1, installs: null, unpublished: false }), notes: async () => ({ ok: false }) };
    const dialog = (p: any) => <PageSettingsDialog page={p} onClose={() => {}} onConnect={() => {}} />;
    const view = render(dialog(page));
    fireEvent.click(await screen.findByText('Shared with a link'));
    expect(screen.queryByText('What it can reach')).not.toBeInTheDocument();
    view.rerender(dialog(null));
    view.rerender(dialog({ ...page, id: 'p:other', name: 'Other' }));
    await act(async () => {});
    expect(screen.getByText('What it can reach')).toBeInTheDocument();
  });
});
