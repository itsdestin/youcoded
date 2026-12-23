// @vitest-environment jsdom
// One editor per file when the file panel and an Office tab spell its path differently (a linked
// folder; on Windows, forward against back slashes). Main answers the same token for both.
import React, { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { ArtifactProvider } from '../../src/renderer/state/ArtifactContext';
import { initialArtifactState } from '../../src/renderer/state/artifact-tracker';
import { OfficeView } from '../../src/renderer/components/office/OfficeView';
import { OfficeInlineEditor } from '../../src/renderer/components/office/OfficeInlineEditor';
import { officeTabsNow, openDoc, resetOfficeStoreForTests, saveStateFor } from '../../src/renderer/components/office/office-store';
import { resetOfficeAvailabilityForTests } from '../../src/renderer/components/office/office-availability';
import type { OfficeBridge, OfficeFile, OfficeStatus } from '../../src/shared/office-types';

const TAB: OfficeFile = { path: '/home/you/plan.docx', name: 'plan.docx', kind: 'document', folder: 'you', at: '2026-09-28T00:00:00Z' };
const PANEL_PATH = '/home/you/linked/plan.docx';
const READY: OfficeStatus = { available: true, recent: [], project: null };

function withOffice() {
  const office = {
    status: vi.fn(async () => READY),
    open: vi.fn(async () => ({ ok: true as const, token: 't1', origin: 'office://t1' })),
    invoke: vi.fn(async () => null),
    close: vi.fn(async () => {}),
  };
  (window as unknown as { claude: unknown }).claude = { office: office as unknown as OfficeBridge };
  return office;
}

const dispatch = vi.fn();
const ended = vi.fn();

function Panel() {
  const [editing, setEditing] = useState(true);
  if (!editing) return null;
  const props = { absolutePath: PANEL_PATH, artifactId: '', onCancelEdit: () => { ended(); setEditing(false); } };
  return <OfficeInlineEditor {...(props as unknown as React.ComponentProps<typeof OfficeInlineEditor>)} />;
}

function Both({ tab, panel }: { tab: boolean; panel: boolean }) {
  return (
    <ArtifactProvider value={{ state: initialArtifactState, dispatch }}>
      <div data-testid="panel">{panel && <Panel />}</div>
      <div data-testid="office">{tab && <OfficeView />}</div>
    </ArtifactProvider>
  );
}

const editors = (c: HTMLElement) => [...c.querySelectorAll('iframe')].filter((f) => f.getAttribute('src'));
const inBox = (c: HTMLElement, box: string) => editors(c).filter((f) => f.closest(`[data-testid="${box}"]`));
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const rpc = (frame: HTMLIFrameElement, cmd: string, args: object = {}) =>
  act(() => { window.dispatchEvent(new MessageEvent('message', { data: { yc: 'rpc', id: Math.random(), cmd, args }, origin: 'office://t1', source: frame.contentWindow })); });

// WHY resend until it registers: the frame's message listener is attached in an effect after the render that set
// the src, and jsdom can swap the frame's window then; under load one early message is lost.
const typed = (frame: HTMLIFrameElement) => waitFor(() => { rpc(frame, 'set_document_modified', { modified: true }); expect(saveStateFor(PANEL_PATH).phase).toBe('unsaved'); });

beforeEach(() => { Element.prototype.scrollIntoView = vi.fn(); resetOfficeStoreForTests(); resetOfficeAvailabilityForTests(); dispatch.mockClear(); ended.mockClear(); });
afterEach(() => { cleanup(); delete (window as unknown as { claude?: unknown }).claude; });

describe('one editor per file, whatever the path is spelled like', () => {
  it('Edit in the file panel on a file already in an Office tab shows that tab', async () => {
    const office = withOffice();
    act(() => openDoc(TAB));
    const r = render(<Both tab panel={false} />);
    await waitFor(() => expect(inBox(r.container, 'office')).toHaveLength(1));
    r.rerender(<Both tab panel />);
    await waitFor(() => expect(ended).toHaveBeenCalledTimes(1));
    expect(editors(r.container)).toHaveLength(1);
    expect(officeTabsNow().active).toBe(TAB.path);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'PAGE_OPENED' }));
    expect(office.close).toHaveBeenCalledTimes(1); // only the panel's share
  });

  it('opening a file the panel is editing saves and ends the panel editor, then loads the tab', async () => {
    const office = withOffice();
    const r = render(<Both tab={false} panel />);
    await waitFor(() => expect(inBox(r.container, 'panel')).toHaveLength(1));
    const panel = inBox(r.container, 'panel')[0];
    // Typing in the panel that autosave has not written yet.
    await typed(panel);
    const posted = vi.spyOn(panel.contentWindow!, 'postMessage').mockImplementation(() => {});
    act(() => openDoc(TAB));
    r.rerender(<Both tab panel />);
    await waitFor(() => expect(posted).toHaveBeenCalledWith({ type: 'yc:office-save' }, 'office://t1'));
    await settle();
    // Not loaded yet, and the panel not ended: the save has not landed.
    expect(ended).not.toHaveBeenCalled();
    expect(inBox(r.container, 'office')).toHaveLength(0);
    rpc(panel, 'save_file');
    await waitFor(() => expect(inBox(r.container, 'office')).toHaveLength(1));
    expect(ended).toHaveBeenCalledTimes(1);
    expect(editors(r.container)).toHaveLength(1);
    // The closing editor lets its last work land before it tells main, so this can follow the new frame.
    await waitFor(() => expect(office.close).toHaveBeenCalledTimes(1));
  });

  it('a panel editor that cannot save stays, and the tab gives way to it', async () => {
    const office = withOffice();
    office.invoke.mockImplementation((async (_t: string, cmd: string) => { if (cmd === 'save_file') throw new Error('The disk is full.'); return null; }) as never);
    const r = render(<Both tab={false} panel />);
    await waitFor(() => expect(inBox(r.container, 'panel')).toHaveLength(1));
    const panel = inBox(r.container, 'panel')[0];
    await typed(panel);
    vi.spyOn(panel.contentWindow!, 'postMessage').mockImplementation(((m: { type?: string }) => {
      if (m.type === 'yc:office-save') queueMicrotask(() => rpc(panel, 'save_file'));
    }) as never);
    act(() => openDoc(TAB));
    r.rerender(<Both tab panel />);
    await waitFor(() => expect(officeTabsNow().docs).toHaveLength(0));
    await settle();
    expect(ended).not.toHaveBeenCalled();
    expect(editors(r.container)).toEqual([panel]);
    expect(dispatch).toHaveBeenCalledWith({ type: 'PAGE_VIEW_CLOSED' });
    expect(office.close).toHaveBeenCalledTimes(1);
  });

  it('a tab closed while the panel is still saving leaves the panel the only editor', async () => {
    const office = withOffice();
    const r = render(<Both tab={false} panel />);
    await waitFor(() => expect(inBox(r.container, 'panel')).toHaveLength(1));
    const panel = inBox(r.container, 'panel')[0];
    await typed(panel);
    const posted = vi.spyOn(panel.contentWindow!, 'postMessage').mockImplementation(() => {});
    act(() => openDoc(TAB));
    r.rerender(<Both tab panel />);
    await waitFor(() => expect(posted).toHaveBeenCalledWith({ type: 'yc:office-save' }, 'office://t1'));
    r.rerender(<Both tab={false} panel />);
    await settle();
    act(() => openDoc(TAB));
    r.rerender(<Both tab panel />);
    await settle();
    // Still saving: the reopened tab must wait for it too, not start a second editor.
    expect(inBox(r.container, 'office')).toHaveLength(0);
    expect(ended).not.toHaveBeenCalled();
    expect(office.open).toHaveBeenCalledTimes(3);
  });
});
