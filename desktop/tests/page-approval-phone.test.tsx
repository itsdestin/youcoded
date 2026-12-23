// @vitest-environment jsdom
// What a phone cannot finish is said on the card BEFORE the person types or presses anything: main refuses keys and
// programs from a phone (the Android app's own page included), so the card must not offer them there.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup, screen } from '@testing-library/react';
import { PageApproval } from '../src/renderer/components/pages/page-connections';
import { setConnectionMode } from '../src/renderer/platform';
import type { PageSummary } from '../src/shared/pages-types';

const w = window as unknown as { claude?: unknown; __PLATFORM__?: string };
afterEach(() => { cleanup(); delete w.claude; delete w.__PLATFORM__; setConnectionMode('local'); });

const page = (connections: PageSummary['connections']): PageSummary => ({
  id: 'personal:x', name: 'Bills', description: '', icon: 'page', home: { kind: 'personal' }, pinned: false, updatedAt: '', htmlStamp: 1, connections,
});
const program = { id: 'run', kind: 'program' as const, file: 'bills.mjs', approved: false };
const key = { id: 'k', kind: 'key' as const, service: 'Weather', address: 'api.weather.example', access: 'lookup' as const, approved: false };
const folder = { id: 'f', kind: 'files' as const, level: 'folder' as const, access: 'read' as const, approved: false };

const screens: Array<[string, () => void]> = [
  ['the Android app on its own', () => { w.__PLATFORM__ = 'android'; w.claude = { capabilities: { pageFiles: false } }; }],
  ['a paired phone', () => { setConnectionMode('remote'); w.claude = { capabilities: { pageFiles: true } }; }],
];

describe.each(screens)('%s', (_name, set) => {
  it('does not offer Allow for a program', () => {
    set();
    render(<PageApproval page={page([program])} onNotNow={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Allow and open' })).toBeNull();
    expect(screen.getByRole('button', { name: /Finish on your computer/ })).toBeDisabled();
    expect(screen.getByText('A program can only be allowed on your computer. Open this page there.')).toBeInTheDocument();
  });
  it('does not ask for a key to be typed', () => {
    set();
    render(<PageApproval page={page([key])} onNotNow={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
    expect(screen.getByRole('button', { name: /Finish on your computer/ })).toBeDisabled();
  });
});

describe('a paired phone and a folder', () => {
  it('says the folder is chosen on the computer, instead of a greyed Allow that can never light up', () => {
    setConnectionMode('remote'); w.claude = { capabilities: { pageFiles: true } };
    render(<PageApproval page={page([folder])} onNotNow={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Allow and open' })).toBeNull();
    expect(screen.getByRole('button', { name: /Finish on your computer/ })).toBeDisabled();
  });
});

describe('a program this computer cannot run', () => {
  it('says why under the program, before Allow', () => {
    w.claude = {};
    render(<PageApproval page={page([{ ...program, file: 'a.py', cannotRun: 'Python was not found on this computer, so this program cannot run.' }])} onNotNow={() => {}} />);
    expect(screen.getByText('Python was not found on this computer, so this program cannot run.')).toBeInTheDocument();
  });
});

// Someone else's page cannot be drawn in the Android app (no wall), so its card must not collect a yes first.
describe('the Android app and a page from someone else', () => {
  it('says where it opens instead of offering Allow', () => {
    w.__PLATFORM__ = 'android'; w.claude = { capabilities: { pageFiles: false } };
    const chats = { id: 'c', kind: 'chats' as const, access: 'lookup' as const, scope: { all: true as const }, approved: false };
    render(<PageApproval page={{ ...page([chats]), foreign: true }} onNotNow={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Allow and open' })).toBeNull();
    expect(screen.getByRole('button', { name: /Finish on your computer/ })).toBeDisabled();
    expect(screen.getByText('This page came from someone else. For now it can only be opened on your computer.')).toBeInTheDocument();
  });
  it('asks for no tick that could not be used', () => {
    setConnectionMode('remote'); w.claude = { capabilities: { pageFiles: true, wall: true }, wall: { open: () => {} } };
    render(<PageApproval page={{ ...page([program]), foreign: true }} onNotNow={() => {}} />);
    expect(screen.getByText(/Nobody has reviewed this program/)).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });
});
