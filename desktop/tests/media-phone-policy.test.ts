// @vitest-environment jsdom
// media-phone-policy.test.ts — who may do what with made media, on each kind of screen (card 267 task 11, technical design §11, the "allow" column).
// Three screens: the computer's own window, the Android app on its own phone backend, and a paired phone / remote browser. Every row is pinned twice: the
// channel the backend refuses or serves, and the button the screen shows or hides (so a refused call is never a dead button).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CHANNEL_TABLE } from '../src/main/ipc/channel-table';
import { serveRemoteChannel } from '../src/main/ipc/channel-table';
import { ANDROID_LOCAL_CAPABILITIES, DESKTOP_WINDOW_CAPABILITIES, REMOTE_SCREEN_CAPABILITIES, type Capabilities } from '../src/shared/capabilities';

const caps = vi.hoisted(() => ({ current: null as unknown as Capabilities }));
vi.mock('../src/renderer/platform', () => ({ getCapabilities: () => caps.current, isAndroid: () => false, isRemoteMode: () => false, getPlatform: () => 'electron' }));
import { canOpenMedia, canRevealMedia } from '../src/renderer/components/media/media-actions';

const byName = (n: string) => CHANNEL_TABLE.find((d) => d.name === n)!;
/** The design's table, channel by channel: does a paired phone / remote browser get through? */
const PHONE_ALLOWED: Record<string, boolean> = {
  'media:answer': true, 'media:info': true, 'media:read': true, 'media:clear-unconfirmed': true, 'media:stop-video': true,
  'tts:status': true, 'tts:speak': true, 'tts:stop': true,
  'media:open-file': false, 'media:reveal-file': false, 'media:save-as': false, 'media:prefs-get': false, 'media:prefs-set': false,
  'tts:download': false, 'tts:ack': false, 'tts:remove': false, 'recording:save': false, 'recording:delete': false,
};

describe('the media channels on a paired phone or remote browser', () => {
  for (const [name, allowed] of Object.entries(PHONE_ALLOWED)) {
    it(`${name} is ${allowed ? 'open' : 'refused'}`, () => {
      const d = byName(name);
      expect(d, `${name} is in the table`).toBeTruthy();
      expect(!d.desktopOnly && d.remoteAllowed !== false).toBe(allowed);
    });
  }

  it('every media, tts and recording channel is in the pinned table (a new one must be decided)', () => {
    const live = CHANNEL_TABLE.map((d) => d.name).filter((n) => /^(media|tts|recording):/.test(n) && n !== 'tts:chunk').sort();
    expect(live).toEqual(Object.keys(PHONE_ALLOWED).sort());
  });

  it('the Android app\'s own page (the backend\'s owner) is not refused open-file, even though a paired phone is', async () => {
    const def = byName('media:open-file');
    const ctx: any = { door: 'remote' };
    const visitor: any = await serveRemoteChannel(def, {}, ctx, { owner: false });
    expect(visitor.payload.unsupported).toBe(true);
    const owner: any = await serveRemoteChannel(def, {}, ctx, { owner: true }).catch((e) => ({ threw: e }));
    // it reached the handler (which then has no media support in this test), instead of the refusal
    expect(owner.payload?.unsupported).not.toBe(true);
  });
});

describe('what each screen shows under a made file', () => {
  beforeEach(() => { (window as any).claude = { media: { openFile: async () => ({ ok: true }), revealFile: async () => ({ ok: true }) } }; });

  it('the computer: Open and View in folder', () => {
    caps.current = DESKTOP_WINDOW_CAPABILITIES;
    expect([canOpenMedia(), canRevealMedia()]).toEqual([true, true]);
  });
  it('the Android app: Open only (the Files app cannot see the app\'s private folder, so there is no honest View in folder)', () => {
    caps.current = ANDROID_LOCAL_CAPABILITIES;
    expect([canOpenMedia(), canRevealMedia()]).toEqual([true, false]);
  });
  it('a paired phone or remote browser: neither (the files are on the computer)', () => {
    caps.current = REMOTE_SCREEN_CAPABILITIES;
    expect([canOpenMedia(), canRevealMedia()]).toEqual([false, false]);
  });
  it('no button when the bridge has no such call', () => {
    caps.current = ANDROID_LOCAL_CAPABILITIES; (window as any).claude = { media: {} };
    expect(canOpenMedia()).toBe(false);
  });
});

describe('the new capability', () => {
  it('is true only for the computer\'s own window and the Android app\'s own backend', () => {
    expect([DESKTOP_WINDOW_CAPABILITIES.mediaOwner, ANDROID_LOCAL_CAPABILITIES.mediaOwner, REMOTE_SCREEN_CAPABILITIES.mediaOwner]).toEqual([true, true, false]);
  });
});
