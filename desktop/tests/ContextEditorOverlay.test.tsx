// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { ContextFile } from '../src/shared/project-context-types';
import { ContextEditorOverlay } from '../src/renderer/components/project-view/ContextEditorOverlay';

const file: ContextFile = {
  id: 'project:/tmp/CLAUDE.md', scope: 'project', kind: 'claude-md',
  label: 'CLAUDE.md', absolutePath: '/tmp/CLAUDE.md', timing: 'always',
  editable: true, blastRadius: 'project', size: '4.1 KB',
};
afterEach(cleanup);

// WHY: project-only metadata may disappear visually, but global edit scope
// still needs its stronger warning and existing metadata treatment.
it('omits the project-file metadata row but retains its plain edit explanation', () => {
  (window as any).claude = { project: { readContextFile: vi.fn().mockResolvedValue({ ok: true, content: '# Instructions' }) } };
  render(<ContextEditorOverlay project={{ path: '/tmp' }} file={file} onClose={() => {}} />);
  const dialog = screen.getByRole('dialog');
  expect(dialog.textContent).toContain('Project instructions');
  expect(dialog.textContent).not.toContain('4.1 KB');
  const explanation = screen.getByText(/Editing this changes how your assistant behaves/).closest('div')!;
  expect(explanation.className).not.toContain('bg-inset');
});
it('keeps the global-file metadata and warning untouched', () => {
  (window as any).claude = { project: { readContextFile: vi.fn().mockResolvedValue({ ok: true, content: '# Instructions' }) } };
  render(<ContextEditorOverlay project={{ path: '/tmp' }} file={{ ...file, id: 'global:/tmp/CLAUDE.md', scope: 'global', blastRadius: 'global' }} onClose={() => {}} />);
  const dialog = screen.getByRole('dialog');
  expect(dialog.textContent).toContain('4.1 KB');
  expect(dialog.textContent).toContain('Global file — affects every project.');
});

it('is titled in plain words, with the file name kept small beside them', () => {
  (window as any).claude = { project: { readContextFile: vi.fn().mockResolvedValue({ ok: true, content: '' }) } };
  render(<ContextEditorOverlay project={{ path: '/tmp' }} file={file} onClose={() => {}} />);
  expect(screen.getByText('CLAUDE.md').parentElement!.textContent).toBe('Project instructions CLAUDE.md');
  cleanup();
  render(<ContextEditorOverlay project={{ path: '/tmp' }} file={{ ...file, scope: 'global', blastRadius: 'global' }} onClose={() => {}} />);
  expect(screen.getByText('CLAUDE.md').parentElement!.textContent).toBe('Global instructions CLAUDE.md');
});

// Copy path says so when the copy fails, and ticks "Copied" when it works.
import { fireEvent, act } from '@testing-library/react';
import { APP_NOTICE_EVENT } from '../src/renderer/utils/announce';
// Edit is disabled until the file has been read.
async function startEditing() {
  const button = await screen.findByRole('button', { name: 'Edit' });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
}

describe('ContextEditorOverlay — Copy path', () => {
  const clip = (writeText: () => Promise<void>, legacy: boolean) => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    (document as any).execCommand = vi.fn(() => legacy);
  };
  let got: string[]; const on = (e: Event) => got.push((e as CustomEvent).detail.message);
  beforeEach(() => { got = []; window.addEventListener(APP_NOTICE_EVENT, on); vi.spyOn(console, 'warn').mockImplementation(() => {}); (window as any).claude = { project: { readContextFile: vi.fn().mockResolvedValue({ ok: true, content: '# x' }) } }; });
  afterEach(() => { window.removeEventListener(APP_NOTICE_EVENT, on); delete (navigator as any).clipboard; delete (document as any).execCommand; vi.restoreAllMocks(); });
  const press = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: /Copy path/ })); });

  it('says so when neither way of copying works', async () => {
    clip(() => Promise.reject(new Error('denied')), false);
    render(<ContextEditorOverlay project={{ path: '/tmp' }} file={file} onClose={() => {}} />);
    await press();
    await vi.waitFor(() => expect(got).toEqual(["Couldn't copy the path."]));
  });
  it('a copy that works ticks "Copied" and says nothing', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    clip(writeText, false);
    render(<ContextEditorOverlay project={{ path: '/tmp' }} file={file} onClose={() => {}} />);
    await press();
    await vi.waitFor(() => expect(screen.getByRole('button', { name: /Copied/ })).toBeInTheDocument());
    expect(writeText).toHaveBeenCalledWith('/tmp/CLAUDE.md');
    expect(got).toEqual([]);
  });
});

describe('ContextEditorOverlay — editing', () => {
  async function edit(text: string, over: Partial<ContextFile> = {}) {
    const read = vi.fn().mockResolvedValue({ ok: true, content: 'as opened' });
    const write = vi.fn().mockResolvedValue({ ok: true });
    const onClose = vi.fn();
    (window as any).claude = { project: { readContextFile: read, writeContextFile: write } };
    render(<ContextEditorOverlay project={{ path: '/tmp' }} file={{ ...file, ...over }} onClose={onClose} />);
    await startEditing();
    const box = screen.getByRole('textbox', { name: 'Edit CLAUDE.md' });
    fireEvent.change(box, { target: { value: text } });
    return { read, write, onClose, box };
  }
  const press = (name: string | RegExp) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });

  it('Save writes the typed text and closes', async () => {
    const { write, onClose } = await edit('typed');
    await press('Save');
    expect(write).toHaveBeenCalledWith('/tmp', '/tmp/CLAUDE.md', 'typed');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('closing with nothing changed asks nothing', async () => {
    const { onClose } = await edit('as opened');
    await press('Close');
    expect(onClose).toHaveBeenCalledOnce();
  });
});

import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';
describe('ContextEditorOverlay — nothing is lost silently', () => {
  async function edit(over: Partial<ContextFile> = {}) {
    const read = vi.fn().mockResolvedValue({ ok: true, content: 'as opened' });
    const write = vi.fn().mockResolvedValue({ ok: true });
    const onClose = vi.fn();
    (window as any).claude = { project: { readContextFile: read, writeContextFile: write } };
    render(<EscCloseProvider><ContextEditorOverlay project={{ path: '/tmp' }} file={{ ...file, ...over }} onClose={onClose} /></EscCloseProvider>);
    await startEditing();
    fireEvent.change(screen.getByRole('textbox', { name: 'Edit CLAUDE.md' }), { target: { value: 'typed' } });
    return { read, write, onClose };
  }
  const press = (name: string) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
  const escape = () => act(async () => { fireEvent.keyDown(window, { key: 'Escape' }); });

  it.each([['the close button', () => press('Close')], ['Escape', escape]])('%s asks before dropping typed text', async (_n, leave) => {
    const { onClose } = await edit();
    await leave();
    await press('Keep editing');
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox', { name: 'Edit CLAUDE.md' })).toHaveValue('typed');
    await leave();
    await press('Discard');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('Save does not write over a file that changed since it was opened, until told to', async () => {
    const { read, write, onClose } = await edit();
    read.mockResolvedValue({ ok: true, content: 'the assistant wrote this' });
    await press('Save');
    expect(write).not.toHaveBeenCalled();
    expect(screen.getByText('This file changed on disk while you were editing.')).toBeInTheDocument();
    await press('Keep mine');
    expect(write).toHaveBeenCalledWith('/tmp', '/tmp/CLAUDE.md', 'typed');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("the prompt's Save on a global file stops at its Confirm step", async () => {
    const { write } = await edit({ scope: 'global', blastRadius: 'global' });
    await press('Close');
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Save' }).at(-1)!); });
    expect(write).not.toHaveBeenCalled();
    await press('Confirm');
    expect(write).toHaveBeenCalledOnce();
  });
});

// WHY: Projects' scrolling body is masked, which traps a popup drawn inside it under the phone's "Projects" head.
it('is drawn over the whole window, not inside the screen that opened it', () => {
  (window as any).claude = { project: { readContextFile: vi.fn().mockResolvedValue({ ok: true, content: 'x' }) } };
  const { container } = render(<ContextEditorOverlay project={{ path: '/tmp' }} file={file} onClose={() => {}} />);
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  expect(screen.getByRole('dialog')).toBeInTheDocument();
});

describe('ContextEditorOverlay — a file that is gone or closed to us', () => {
  it.each([
    ['moved or deleted', 'not-a-context-file', 'This file was moved or deleted.'],
    ['not allowed', "EACCES: permission denied, open '/tmp/CLAUDE.md'", 'This computer didn’t allow YouCoded to read this file.'],
  ])('says so in words when it is %s', async (_name, error, words) => {
    (window as any).claude = { project: { readContextFile: vi.fn().mockResolvedValue({ ok: false, error }) } };
    render(<ContextEditorOverlay project={{ path: '/tmp' }} file={file} onClose={() => {}} />);
    expect(await screen.findByText(words)).toBeInTheDocument();
  });

  it('tells you to copy your text when it disappears before Save', async () => {
    const read = vi.fn().mockResolvedValueOnce({ ok: true, content: 'a' }).mockResolvedValue({ ok: false, error: 'not-a-context-file' });
    (window as any).claude = { project: { readContextFile: read, writeContextFile: vi.fn() } };
    render(<ContextEditorOverlay project={{ path: '/tmp' }} file={file} onClose={() => {}} />);
    await startEditing();
    fireEvent.change(screen.getByRole('textbox', { name: 'Edit CLAUDE.md' }), { target: { value: 'b' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Save/ })); });
    expect(await screen.findByText('This file was moved or deleted. Copy your text before closing.')).toBeInTheDocument();
  });
});

import { discardUnsaved, unsavedEditsNow, resetUnsavedEditorsForTests } from '../src/renderer/state/unsaved-editors';
describe('ContextEditorOverlay — quit, close and line endings', () => {
  afterEach(() => resetUnsavedEditorsForTests());
  async function open(onDisk: string) {
    const read = vi.fn().mockResolvedValue({ ok: true, content: onDisk });
    const write = vi.fn().mockResolvedValue({ ok: true });
    (window as any).claude = { project: { readContextFile: read, writeContextFile: write } };
    render(<ContextEditorOverlay project={{ path: '/tmp' }} file={file} onClose={() => {}} />);
    await startEditing();
    const box = screen.getByRole('textbox', { name: 'Edit CLAUDE.md' }) as HTMLTextAreaElement;
    const type = (value: string) => fireEvent.change(box, { target: { value } });
    return { write, type };
  }
  const leaving = () => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; };

  it('holds a quit, a window close and a reload while text is unsaved', async () => {
    const { type } = await open('as opened');
    expect(leaving()).toBe(false);
    type('typed');
    expect(leaving()).toBe(true);
    expect(unsavedEditsNow().map((e) => e.name)).toEqual(['CLAUDE.md']);
    await act(() => discardUnsaved(unsavedEditsNow()));
    // Discarded: back to reading what is on disk.
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByRole('dialog').textContent).toContain('as opened');
    expect(leaving()).toBe(false);
    expect(unsavedEditsNow()).toEqual([]);
  });

  it('keeps Windows line endings, and typing then undoing is not a change', async () => {
    const { write, type } = await open('one\r\ntwo\r\n');
    type('one\ntwo\nx');
    type('one\ntwo\n');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    type('one\n2\n');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
    expect(write).toHaveBeenCalledWith('/tmp', '/tmp/CLAUDE.md', 'one\r\n2\r\n');
  });
});
