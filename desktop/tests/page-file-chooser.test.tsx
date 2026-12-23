// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { PageFileChooser, type FileChooserMode } from '../src/renderer/components/pages/PageFileChooser';

const page = { id: 'personal:budget', name: 'Budget' } as any;

beforeEach(() => {
  vi.stubGlobal('matchMedia', vi.fn((media: string) => ({ matches: false, media, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('claude', { pages: { listFolder: vi.fn(async () => ({ ok: true, entries: [{ name: 'Bills.csv', kind: 'file', size: 10 }] })) } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function list(mode: FileChooserMode) {
  render(<PageFileChooser page={page} mode={mode} onChoose={() => {}} onClose={() => {}} />);
  return (await screen.findByRole('listbox')).parentElement!;
}

describe('PageFileChooser', () => {
  // The popup is at most 700px tall: a full-height file list pushed the "File name" box of a save below the fold.
  it('keeps the file list short when saving, so the name box is in view', async () => {
    // styling-hook: jsdom has no layout; this height keeps the File name box in view
    expect(await list({ kind: 'save', ask: 'a', suggestedName: 'Budget.csv' })).toHaveClass('max-h-56');
    expect(screen.getByLabelText('File name')).toHaveValue('Budget.csv');
  });

  it('gives the list the room when only choosing a file', async () => {
    // styling-hook: jsdom has no layout; this height keeps the File name box in view
    expect(await list({ kind: 'open', ask: 'a' })).toHaveClass('max-h-104');
  });
});
