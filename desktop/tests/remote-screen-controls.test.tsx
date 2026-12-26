// @vitest-environment jsdom
// Two controls seen from a phone: a file row's remove button on a touch screen, and the backup sign-in, which opens
// its window on the computer rather than here.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import SyncSetupWizard from '../src/renderer/components/SyncSetupWizard';
import { ArtifactListItem } from '../src/renderer/components/session-drawer/file-row';

let remote = false;
vi.mock('../src/renderer/platform', async (orig) => ({ ...(await orig<object>()), isRemoteMode: () => remote }));
vi.mock('../src/renderer/components/ArtifactThumbnail', () => ({ ArtifactThumbnail: () => null }));

afterEach(() => { cleanup(); remote = false; delete (window as any).claude; });

describe('a file row', () => {
  // Invisible but tappable is how a tap meant to open a file removed it from the list.
  it('shows its remove button on touch screens, which have no hover', () => {
    const artifact = { id: 'a', path: 'notes.md', versions: [] } as any;
    render(<ArtifactListItem artifact={artifact} projectRoot="/p" sessionId="s" isActive={false} isDeleted={false} onSelectId={() => {}} onRemoveId={() => {}} />);
    // styling-hook: a stylesheet selector shows the button on touch screens through this class
    expect(screen.getByRole('button', { name: /^Remove notes.md from this list/ }).className).toContain('touch-reveal');
  });
});

describe('the backup sign-in from a phone or browser', () => {
  it.each([[true, /opens on your computer/], [false, /A browser window opens for you to sign in/]])('remote=%s says where the window opens', async (isRemote, sentence) => {
    remote = isRemote;
    (window as any).claude = { sync: { setup: {
      checkPrereqs: async () => ({ rcloneInstalled: true, ghInstalled: true, ghAuthenticated: false }),
      authGithub: vi.fn(() => new Promise(() => {})),
    } } };
    render(<SyncSetupWizard initialType="github" existingBackends={[]} onComplete={vi.fn()} onClose={() => {}} />);
    expect(await screen.findByText(sentence)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in to GitHub' }));
    expect(screen.getByText(isRemote ? /finish signing in on your computer/ : /finish signing in, in your browser/)).toBeTruthy();
  });
});
