// @vitest-environment jsdom
// Unsaved typing in a project's instructions / memory editor survives the app closing, on the same
// draft storage as the file viewer (draft-recovery.ts). Password and key files are never kept.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { ContextFile } from '../src/shared/project-context-types';
import { ContextEditorOverlay } from '../src/renderer/components/project-view/ContextEditorOverlay';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';
import { flushRecoveryDrafts, recoveryDraftIds } from '../src/renderer/state/draft-recovery';
import { rememberDraft, takeDraft } from '../src/renderer/components/artifact-views/draft-store';
import { resetUnsavedEditorsForTests } from '../src/renderer/state/unsaved-editors';

// This test setup's jsdom has no working localStorage; a Map-backed one stands in.
const disk = new Map<string, string>();
Object.defineProperty(window, 'localStorage', { configurable: true, value: {
  getItem: (k: string) => disk.get(k) ?? null, setItem: (k: string, v: string) => { disk.set(k, String(v)); },
  removeItem: (k: string) => { disk.delete(k); }, clear: () => disk.clear(),
  key: (i: number) => [...disk.keys()][i] ?? null, get length() { return disk.size; },
} });

const file: ContextFile = {
  id: 'project:/tmp/CLAUDE.md', scope: 'project', kind: 'claude-md',
  label: 'CLAUDE.md', absolutePath: '/tmp/CLAUDE.md', timing: 'always',
  editable: true, blastRadius: 'project', size: '4.1 KB',
};
const globalFile: ContextFile = { ...file, scope: 'global', blastRadius: 'global' };
const CHANGED = 'This file changed on disk while you were editing.';

let onDisk = 'as opened';
const write = vi.fn();
beforeEach(() => {
  sessionStorage.clear(); disk.clear(); onDisk = 'as opened';
  write.mockReset().mockResolvedValue({ ok: true });
  (window as any).claude = { project: { readContextFile: vi.fn(async () => ({ ok: true, content: onDisk })), writeContextFile: write } };
});
afterEach(() => { cleanup(); resetUnsavedEditorsForTests(); flushRecoveryDrafts(); sessionStorage.clear(); disk.clear(); });

const press = (name: string) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
const box = () => screen.queryByRole('textbox', { name: 'Edit CLAUDE.md' }) as HTMLTextAreaElement | null;
const type = (value: string) => fireEvent.change(box()!, { target: { value } });
async function open(over: ContextFile = file) {
  const onClose = vi.fn();
  render(<EscCloseProvider><ContextEditorOverlay project={{ path: '/tmp' }} file={over} onClose={onClose} /></EscCloseProvider>);
  await act(async () => {});
  return onClose;
}
/** Type, then lose the window without saving or closing, as a crash or shutdown does. */
async function typeAndDie(text: string, over: ContextFile = file) {
  await open(over);
  await press('Edit');
  type(text);
  flushRecoveryDrafts();
  cleanup();
  resetUnsavedEditorsForTests();
  sessionStorage.clear();
}

describe('context editor drafts', () => {
  it('offers the typing back in the editor', async () => {
    await typeAndDie('half written');
    await open();
    expect(box()).toHaveValue('half written');
    expect(screen.queryByText(CHANGED)).toBeNull();
    await press('Save');
    expect(write).toHaveBeenCalledWith('/tmp', '/tmp/CLAUDE.md', 'half written');
    flushRecoveryDrafts();
    expect(recoveryDraftIds('file:')).toEqual([]);
  });

  it.each([
    ['Cancel', async () => { await press('Cancel'); }],
    ['Discard on leaving', async () => { await press('Close'); await press('Discard'); }],
    ['typing it back to the file', async () => { type('as opened'); }],
  ])('%s drops the draft', async (_name, drop) => {
    await typeAndDie('half written');
    await open();
    await drop();
    flushRecoveryDrafts();
    expect(recoveryDraftIds('file:')).toEqual([]);
  });

  it('is gone after 7 days', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await typeAndDie('old words');
      vi.setSystemTime(Date.now() + 8 * 24 * 60 * 60 * 1000);
      await open();
      expect(box()).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it('says the file changed, and neither Save nor the newer text is lost, until told', async () => {
    await typeAndDie('my old draft');
    onDisk = 'the assistant wrote this since';
    await open();
    expect(screen.getByText(CHANGED)).toBeInTheDocument();
    expect(box()).toHaveValue('my old draft');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    // Still flagged after a second crash, even with more typing on top.
    type('my old draft, more');
    flushRecoveryDrafts(); cleanup(); resetUnsavedEditorsForTests(); sessionStorage.clear();
    await open();
    expect(screen.getByText(CHANGED)).toBeInTheDocument();
    expect(write).not.toHaveBeenCalled();
    await press('Keep mine');
    expect(write).toHaveBeenCalledWith('/tmp', '/tmp/CLAUDE.md', 'my old draft, more');
  });

  it('"Use the saved file" shows the newer text and drops the draft', async () => {
    await typeAndDie('my old draft');
    onDisk = 'newer';
    await open();
    await press('Use the saved file');
    expect(screen.getByRole('dialog').textContent).toContain('newer');
    flushRecoveryDrafts();
    expect(recoveryDraftIds('file:')).toEqual([]);
  });

  it.each(['Cancel', 'Use the saved file'])('after "%s", new typing is not flagged as older than the file', async (way) => {
    await typeAndDie('my old draft');
    onDisk = 'newer';
    await open();
    await press(way);
    await press('Edit');
    type('typed over the newer text');
    flushRecoveryDrafts(); cleanup(); resetUnsavedEditorsForTests(); sessionStorage.clear();
    await open();
    expect(box()).toHaveValue('typed over the newer text');
    expect(screen.queryByText(CHANGED)).toBeNull();
  });

  it('keeps nothing when the computer says the file is a link to a password or key file', async () => {
    (window as any).claude.project.readContextFile = vi.fn(async () => ({ ok: true, content: onDisk, secret: true }));
    await typeAndDie('SECRET=1');
    expect(recoveryDraftIds('file:')).toEqual([]);
  });

  it('"Keep mine" on a global file still asks to Confirm', async () => {
    await typeAndDie('my old draft', globalFile);
    onDisk = 'newer';
    await open(globalFile);
    await press('Keep mine');
    expect(write).not.toHaveBeenCalled();
    await press('Confirm');
    expect(write).toHaveBeenCalledWith('/tmp', '/tmp/CLAUDE.md', 'my old draft');
  });
});

describe('password and key files are never kept in drafts', () => {
  const keep = (path: string) => {
    rememberDraft(`${path}|k`, { draft: 'SECRET=1', mtimeMs: 1, path });
    flushRecoveryDrafts();
    const kept = JSON.stringify([...disk.values(), ...Object.values({ ...sessionStorage })]).includes('SECRET=1')
      || !!takeDraft(`${path}|k`);
    disk.clear(); sessionStorage.clear();
    return kept;
  };
  it.each([
    '/home/a/p/.env', '/home/a/p/.env.local', '/home/a/p/prod.env', '/home/a/p/.envrc', '/home/a/.ssh/config', '/home/a/p/id_rsa',
    '/home/a/p/server.pem', '/home/a/p/tls.key', '/home/a/.npmrc', '/home/a/.netrc', '/home/a/.git-credentials', '/home/a/.claude.json',
    '/home/a/.docker/config.json', '/home/a/.config/gcloud/x.json', '/Users/a/p/passwords.csv', 'C:\\Users\\a\\p\\secrets.yaml',
  ])('%s', (path) => { expect(keep(path)).toBe(false); });
  it.each([
    '/home/a/p/notes.md', '/home/a/p/.env.example', '/home/a/.claude/CLAUDE.md', '/home/a/.claude/projects/x/memory/MEMORY.md',
    '/tmp/CLAUDE.md', 'C:\\Users\\a\\p\\keys.md',
  ])('but %s is', (path) => { expect(keep(path)).toBe(true); });
});
