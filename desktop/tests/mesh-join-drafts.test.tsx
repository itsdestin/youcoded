// @vitest-environment jsdom
// Words typed and not sent survive a closed tab and a restart, with no other device involved.
import { describe, it, expect, afterEach, vi, beforeAll } from 'vitest';
import { act, cleanup } from '@testing-library/react';
import { writeComposerDraft, readComposerDraft, noteDraftConversation, bringBackDrafts } from '../src/renderer/components/composer-draft-recovery';
import { keepDraftForChat, claimDraftForChat, draftKeyOf, moveDraft, resetChatDraftForTests } from '../src/renderer/state/chat-draft';
import { mountBusyApp, fireBridge, FAKE_TIMERS } from './helpers/busy-app';

vi.mock('@xterm/xterm', async () => (await import('./helpers/busy-app-probes')).fakeXtermModule());
vi.mock('@xterm/addon-fit', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('FitAddon'));
vi.mock('@xterm/addon-unicode11', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('Unicode11Addon'));
vi.mock('@xterm/addon-webgl', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('WebglAddon'));
vi.mock('../src/renderer/components/ChatView', async (importOriginal) => {
  const real = await importOriginal<any>();
  return { ...real, default: (await import('./helpers/busy-app-probes')).probe(real.default, 'chat') };
});
vi.mock('../src/renderer/components/TerminalView', async (importOriginal) => {
  const real = await importOriginal<any>();
  return { ...real, default: (await import('./helpers/busy-app-probes')).probe(real.default, 'terminal') };
});
(Element.prototype as any).scrollIntoView ??= () => {};
beforeAll(async () => { await import('../src/renderer/App'); }, 120_000);
afterEach(() => { cleanup(); vi.useRealTimers(); resetChatDraftForTests(); window.sessionStorage.clear(); window.localStorage?.clear?.(); });

describe('unsent words', () => {
  it('left in a closed chat are in the box of the resumed one, when no box is on screen to move them', () => {
    noteDraftConversation('old', 'conv');
    writeComposerDraft('composer:old', { text: 'unsent words', attachments: [] });
    keepDraftForChat('conv', 'old');
    claimDraftForChat('conv', 'new');
    bringBackDrafts('conv', 'new', moveDraft);
    expect(readComposerDraft(`composer:${draftKeyOf('new')}`)?.text).toBe('unsent words');
  });

  it('come back in the chat the computer reopens by itself after a restart', async () => {
    noteDraftConversation('before-restart', 'conv-quit');
    writeComposerDraft('composer:before-restart', { text: 'typed before quitting', attachments: [] });
    vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
    const app = await mountBusyApp({ sessions: 2 });
    await act(async () => { fireBridge('sessionCreated', { id: 'reopened', name: 'Reopened', cwd: '/home/destin/busy-app', permissionMode: 'normal', skipPermissions: false, status: 'active', createdAt: 1_753_800_000_000, provider: 'claude', model: 'claude-sonnet-4-6', resumeSessionId: 'conv-quit' }); });
    await app.wait(500);
    await app.switchTo('reopened');
    expect(document.querySelector<HTMLTextAreaElement>('#root textarea.input-bar-textarea')!.value).toBe('typed before quitting');
  });
});
