// @vitest-environment jsdom
// Presses that must not fail quietly or lose work: Delete page and the other presses in Page settings, and Put
// back while the page's latest changes are still waiting to be saved.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PageSettingsDialog } from '../src/renderer/components/pages/PageSettings';
import { PageChatPane } from '../src/renderer/components/pages/PageChatPane';
import { ShareFlow } from '../src/renderer/components/pages/sharing/PageSharing';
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

describe('Page settings, a press that fails', () => {
  const site = { ...page, openSites: ['example.test'], connections: [{ id: 'c', kind: 'public', address: 'https://example.test', origin: 'https://example.test', approved: true }] };
  const open = async (p: any) => { (window as any).claude.pageShare = { state: async () => ({ ok: true, mode: 'none' }), notes: async () => ({ ok: false }) }; render(<PageSettingsDialog page={p} onClose={() => {}} onConnect={() => {}} />); await act(async () => {}); };
  const press = async (name: string | RegExp) => { fireEvent.click(screen.getByRole('button', { name })); await act(async () => {}); };

  it('says the connection could not be removed, and keeps the question up', async () => {
    pages.removeConnection = vi.fn(async () => { throw new Error('EBUSY'); });
    await open(site);
    await press('Remove');
    await press('Remove');
    expect(screen.getByText('This connection could not be removed.')).toBeInTheDocument();
    await press('Try again');
    expect(pages.removeConnection).toHaveBeenCalledTimes(2);
  });

  it('says the website could not be taken off the list', async () => {
    pages.forgetOpenSite = vi.fn(async () => { throw new Error('EBUSY'); });
    await open(site);
    await press('Ask before opening example.test');
    expect(screen.getByText('That website could not be removed from the list.')).toBeInTheDocument();
  });

  it('does not keep an old delete failure after Keep it', async () => {
    await open(page);
    await press('Delete page');
    await press('Delete');
    await press('Keep it');
    await press('Delete page');
    expect(screen.queryByText('This page could not be deleted.')).not.toBeInTheDocument();
  });
});

describe('Sharing, trying again on a page that is too large', () => {
  it('throws away the copy it replaces', async () => {
    let n = 0;
    const discard = vi.fn(async () => ({ ok: true }));
    (window as any).claude.pageShare = { prepare: async () => ({ ok: true, prepId: `prep-${++n}`, changes: [], notIncluded: [], entries: [], size: 1, tooBig: true, largeFiles: [] }), discard };
    render(<ShareFlow pageId="p:money" name="Money" onClose={() => {}} />);
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await act(async () => {});
    expect(discard).toHaveBeenCalledWith('prep-1');
  });
});
