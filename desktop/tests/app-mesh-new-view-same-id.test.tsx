// @vitest-environment jsdom
// A built-in chat keeps one tab id on every device. When this computer's copy stops being the chat (both went on while
// apart), its tab becomes a view of the other computer: what the tab showed before is another conversation and must go.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup } from '@testing-library/react';

vi.mock('@xterm/xterm', async () => (await import('./helpers/busy-app-probes')).fakeXtermModule());
vi.mock('@xterm/addon-fit', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('FitAddon'));
vi.mock('@xterm/addon-unicode11', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('Unicode11Addon'));
vi.mock('@xterm/addon-webgl', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('WebglAddon'));
// The harness learns which chat is on screen from this probe.
vi.mock('../src/renderer/components/ChatView', async (importOriginal) => {
  const real = await importOriginal<any>();
  return { ...real, default: (await import('./helpers/busy-app-probes')).probe(real.default, 'chat') };
});

import { mountBusyApp, FAKE_TIMERS, type BusyApp } from './helpers/busy-app';

let app: BusyApp;
/** What the computer answers for the chat once its tab is a view of the other device; null = the fake's own answer. */
let other: string[] | null = null;
let watched = '';
const line = (n: number, type: string, text: string) => ({ type, sessionId: watched, uuid: `o${n}`, timestamp: 10 + n, data: { text } });

async function mount(): Promise<BusyApp> {
  other = null;
  app = await mountBusyApp({
    sessions: 2,
    beforeMount: (claude) => {
      const session = claude.session;
      claude.session = new Proxy({}, {
        get: (_t, k: string) => k !== 'open' ? session[k] : (req: { sessionId: string }) => {
          if (!other || req.sessionId !== watched) return session.open(req);
          const events = other.map((text, i) => line(i, 'user-message', text));
          return Promise.resolve({ ok: true, epoch: 'watch', headSeq: 0, resume: 'page', before: [], after: [], facts: { working: false, attention: 'ok' }, page: { events, cursor: null, hasMore: false } });
        },
      });
    },
  });
  watched = app.sessionIds[1];
  return app;
}

const shown = () => document.body.textContent ?? '';
const say = async (text: string) => {
  await act(async () => { await app.emit('transcriptEvent', { type: 'user-message', sessionId: watched, uuid: text, timestamp: Date.now(), data: { text } }); });
  await app.wait(400);
};
/** The computer's two announcements: the old session ends as part of a hand-over, then the view is announced under the same id. */
const becomesAView = async () => {
  other = ['BASE words', 'DESKTOP words'];
  await act(async () => { await app.emit('sessionDestroyed', watched, 0, null, true, `native:${watched}`); });
  await app.wait(100);
  await act(async () => { await app.emit('sessionCreated', { id: watched, name: 'the chat', cwd: '/p', permissionMode: 'normal', skipPermissions: false, status: 'active', createdAt: 1, provider: 'native', replacesTab: watched }); });
  await app.wait(1500);
};

beforeEach(() => { vi.useFakeTimers({ toFake: [...FAKE_TIMERS] }); });
afterEach(() => {
  try { expect(app?.crashes() ?? []).toEqual([]); }
  finally { cleanup(); vi.useRealTimers(); }
});

describe('App: a tab that becomes a view of the chat on another device, under the same id', () => {
  for (const front of [true, false]) {
    it(`shows that device's messages and none of its own old ones (tab ${front ? 'in front' : 'behind'})`, async () => {
      await mount();
      if (front) await app.switchTo(watched); else await app.switchTo(app.sessionIds[0]);
      await say('BASE words');
      await say('LAPTOP words');
      await becomesAView();
      if (!front) await app.switchTo(watched);
      await app.wait(500);
      expect(shown()).toContain('DESKTOP words');
      expect(shown()).not.toContain('LAPTOP words');
      await say('NEXT words');
      expect(shown()).toContain('NEXT words');
    });
  }
  it('keeps the words typed in its box', async () => {
    await mount();
    await app.switchTo(watched);
    await app.type('half a thought');
    await becomesAView();
    expect(document.querySelector<HTMLTextAreaElement>('textarea.input-bar-textarea')!.value).toBe('half a thought');
  });
});
