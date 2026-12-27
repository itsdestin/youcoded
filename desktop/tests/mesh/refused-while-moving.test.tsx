// @vitest-environment jsdom
// Words refused while a chat moves (this computer's window or a browser on it, and a window or phone WATCHING the computer): they come back into the box whole, with their files, after any draft already there,
// and nothing is sent until the person presses Send again. The real message box and send code; the computers are stand-ins except where a tab watches one (real watch protocol).
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
vi.setConfig({ testTimeout: 60_000 });
import { queueBrowserStorage } from '../helpers/queue-browser-storage';
import { ChatProvider } from '../../src/renderer/state/chat-context';
import { SkillProvider } from '../../src/renderer/state/skill-context';
import InputBar from '../../src/renderer/components/InputBar';
import { applyWatchState, resetWatchStates } from '../../src/renderer/state/watch-state';
import { resetChatDraftForTests, shareDraft, syncTabs } from '../../src/renderer/state/chat-draft';
import { AudienceFills } from '../../src/main/audience-fill';
import { RemoteChats, bindRemoteChats } from '../../src/main/mesh-remote-chats';
import { IPC } from '../../src/shared/backend-contract';
import { settle, watchWorld } from './watch-world';

// jsdom brings its own Uint8Array, which Node's Buffers are not: the mesh's key code checks for it.
vi.hoisted(() => { globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor; });
class NoopResizeObserver { observe() {} unobserve() {} disconnect() {} }
const UUID_A = '11111111-1111-4111-8111-111111111111'; const UUID_B = '22222222-2222-4222-8222-222222222222';

beforeEach(() => { Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true }); (global as any).ResizeObserver = NoopResizeObserver; });
afterEach(() => { cleanup(); resetChatDraftForTests(); resetWatchStates(); bindRemoteChats(null); vi.restoreAllMocks(); });

type Kind = 'claude' | 'native';
/** What each tab of this window reaches: `held` = its chat is moving; `ran` = what a program was actually given, by tab. */
function computers(rc?: () => RemoteChats) {
  const held = new Set<string>(); const ran: string[] = []; const asked: string[] = [];
  const watched = (s: string) => !!rc?.().owns(s);
  const queue = async (s: string, a: any) => {
    if (watched(s)) return rc!().queueAction(s, a);
    asked.push(`queue ${s} ${a.kind}`);
    if (a.kind === 'identity') return { status: 'identity', identity: { queueId: UUID_A, sendEpoch: UUID_B } };
    if (held.has(s)) return { status: 'rejected', retryable: true, heldFor: 'Laptop', message: 'moving' };
    ran.push(`${s}: ${a.payload.originalText}`);
    return { status: 'queued', itemId: a.payload.sendId, sendId: a.payload.sendId };
  };
  const send = async (s: string, text: string, files: string[], id: string) => {
    if (watched(s)) return rc!().nativeSend(s, text, files ?? [], id);
    asked.push(`native ${s}`);
    if (held.has(s)) return { status: 'failed', reason: 'moving', to: 'Laptop' };
    ran.push(`${s}: ${text}`);
    return { status: 'sent' };
  };
  (window as any).claude = {
    native: { supported: true, send },
    session: { sendInput: vi.fn(), queue: { action: queue }, sendOutcomes: async (s: string, ids: string[]) => (watched(s) ? rc!().sendOutcomes(s, ids) : { epoch: null, outcomes: {}, ...(held.has(s) ? { held: true } : {}) }) },
    mesh: { state: async () => ({ on: true, devices: [] }), onNoticesChanged: () => () => undefined, uploadAttachment: async () => ({ ok: true, path: '/host/notes.txt' }) },
    skills: { list: vi.fn().mockResolvedValue([]), getFavorites: vi.fn().mockResolvedValue([]), getChips: vi.fn().mockResolvedValue([]), getCuratedDefaults: vi.fn().mockResolvedValue([]) },
  };
  return { held, ran, asked };
}

const view = (tab: string, kind: Kind) => <ChatProvider><SkillProvider><InputBar sessionId={tab} provider={kind} /></SkillProvider></ChatProvider>;
const box = () => screen.getByRole('textbox') as HTMLTextAreaElement;
const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const press = async (words: string) => {
  await act(async () => { fireEvent.change(box(), { target: { value: words } }); });
  await act(async () => { fireEvent.keyDown(box(), { key: 'Enter' }); await settle(); });
  await wait(400);
};
function show(kind: Kind, tab = 'old') { syncTabs([tab]); const r = render(view(tab, kind)); return (next: string, listed = [next]) => { syncTabs(listed); r.rerender(view(next, kind)); }; }


const WORDS = 'first line\nsecond line, with @nothing';
const attach = () => act(async () => { window.dispatchEvent(new CustomEvent('buddy:attach-file', { detail: { filePath: '/here/notes.txt' } })); await settle(); });
const chip = () => screen.queryByText(/notes\.txt/);
const type = (v: string) => act(async () => { fireEvent.change(box(), { target: { value: v } }); });

for (const kind of ['claude', 'native'] as const) {
  describe(`${kind}: the computer's own window (a browser with Remote access is answered the same way)`, () => {
    it('the words and the file come back whole, and nothing is sent until Send is pressed again', async () => {
      const c = computers(); show(kind); c.held.add('old');
      await attach();
      await press(WORDS);
      await vi.waitFor(() => expect(box().value).toBe(WORDS));
      expect(chip()).toBeInTheDocument();
      c.held.delete('old');
      await wait(1_500);
      expect(c.ran).toEqual([]);
      await press(box().value);
      expect(c.ran).toHaveLength(1);
      expect(c.ran[0]).toContain('second line');
    });
  });

  describe(`${kind}: watching another computer (a second computer, or a phone in the Mesh)`, () => {
    async function watching() {
      const w = await watchWorld(['host', 'watcher']);
      const host = w.devs.host;
      host.chat.hosted.set('chat-1', 'claim-1'); host.chat.running.set('chat-1', { sessionId: 'run-1', instance: 'a' });
      let moving = false;
      const rc = new RemoteChats({ fills: new AudienceFills(), toWindow: (_w, channel, args) => { if (channel === IPC.SESSION_WATCH_STATE) for (const e of args as any[]) applyWatchState(e); }, isLocalSession: () => false, defaultWindowId: () => 7 });
      bindRemoteChats(rc);
      const c = computers(() => rc);
      host.chat.onCall = ({ channel, payload }) => {
        const p = payload as any;
        if (channel === 'session:send-outcomes') return { epoch: null, outcomes: {} };
        if (channel === 'native:send') { if (moving) return { status: 'failed', reason: 'moving', to: 'Laptop' }; c.ran.push(`run-1: ${p.text}`); return { status: 'sent' }; }
        if (p.action.kind === 'identity') return moving ? { status: 'rejected', retryable: true, heldFor: 'Laptop', message: 'moving' } : { status: 'identity', identity: { queueId: UUID_A, sendEpoch: UUID_B } };
        c.ran.push(`run-1: ${p.action.payload.originalText}`); return { status: 'queued', itemId: 'i', sendId: p.action.payload.sendId };
      };
      const showing = rc.show(w.devs.watcher.watching.client.watch(host.hex, 'chat-1'), {}); await settle(); await showing;
      const swap = show(kind, 'run-1');
      const left = async () => { host.chat.hosted.delete('chat-1'); host.watching.router.chatMoved('chat-1'); await act(async () => { await settle(); }); };
      const goes = async () => { await wait(1_200); return c.ran; };
      return { ...c, swap, left, goes, setMoving: (v: boolean) => { moving = v; } };
    }
    it('the running computer says it is moving: words and file come back, follow the chat into the new tab, unsent', async () => {
      const x = await watching(); x.setMoving(true);
      await attach();
      await press(WORDS);
      await vi.waitFor(() => expect(box().value).toBe(WORDS));
      expect(chip()).toBeInTheDocument();
      shareDraft('run-1', 'new'); x.swap('new');
      expect(box().value).toBe(WORDS);
      expect(chip()).toBeInTheDocument();
      expect(await x.goes()).toEqual([]);
    });
    it('the chat is no longer there: words and file come back, unsent', async () => {
      const x = await watching(); await x.left();
      await attach();
      await press(WORDS);
      await vi.waitFor(() => expect(box().value).toBe(WORDS));
      expect(chip()).toBeInTheDocument();
      shareDraft('run-1', 'new'); x.swap('new');
      expect(box().value).toBe(WORDS);
      expect(await x.goes()).toEqual([]);
    });
    it('the chat is no longer there and a new draft was started: the draft is not overwritten and the refused words are not lost', async () => {
      const x = await watching(); await x.left();
      await type(WORDS);
      await act(async () => { fireEvent.keyDown(box(), { key: 'Enter' }); });
      await type('a new draft');
      // settle: the refusal must have come back before the swap, and must not overwrite the draft
      await wait(600);
      await act(async () => { shareDraft('run-1', 'new'); x.swap('new'); });
      const all = `${box().value}\n${document.body.textContent}`;
      await vi.waitFor(() => expect(all).toContain('a new draft'));
      expect(box().value).toContain('second line');
      expect(await x.goes()).toEqual([]);
    });
  });
}
