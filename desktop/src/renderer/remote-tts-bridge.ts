// window.claude.tts for the phone's page (the Android app, a paired phone, a remote browser). Its own module so remote-shim.ts stays inside its line budget.
//
// Three cases (card 267 task 9, owner's answer 2026-12-13):
//  - Android app, built-in chosen: the phone's own voice, through the host call (no download, offline). Its progress comes back as tts:event pushes.
//  - everything else the backend can do: a cloud voice. The sound is in the answer to tts:speak, group by group.
//  - a paired phone / remote browser: always the cloud case (the built-in voice only runs on a computer).
import type { TtsBridge, TtsEvent, PhoneTtsEvent, TtsSpeakResult, TtsStatus } from '../shared/tts-types';
import { hasAndroidHost, invokeAndroidHost } from './android-local-bridge';

export interface RemoteTtsDeps {
  invoke: (type: string, payload?: unknown) => Promise<any>;
  addListener: (type: string, cb: (payload: any) => void) => void;
  removeListener: (type: string, cb: (payload: any) => void) => void;
  /** True once this page is paired to a computer (then the phone's own backend and voice are not the ones in use). */
  isPaired: () => boolean;
}

export function createRemoteTtsBridge(d: RemoteTtsDeps): TtsBridge {
  const onPhone = () => hasAndroidHost() && !d.isPaired();
  return {
    status: async (): Promise<TtsStatus> => {
      const s: TtsStatus = await d.invoke('tts:status');
      if (!onPhone() || s.settings.mode !== 'builtin') return s;
      // The phone's own voice, if the phone has a speaking voice installed; else whatever the backend said (a cloud voice, or none).
      const host: { available?: boolean } | undefined = await invokeAndroidHost('tts:status').catch(() => undefined);
      return host?.available ? { ...s, route: 'phone' } : s;
    },
    download: () => d.invoke('tts:download'),
    remove: () => d.invoke('tts:remove'),
    speak: (req): Promise<TtsSpeakResult> => {
      if (req.via === 'phone' && onPhone()) {
        return invokeAndroidHost('tts:speak', { readId: req.readId, sentences: req.sentences, from: req.from })
          .then(() => ({ ok: true as const, via: 'builtin' as const }), (e: Error) => ({ ok: false as const, error: e.message, kind: 'failed' as const }));
      }
      const { via: _via, ...rest } = req;
      return d.invoke('tts:speak', rest);
    },
    stop: async (readId, via) => {
      if (via === 'phone' && onPhone()) await invokeAndroidHost('tts:stop', { readId }).catch(() => {});
      else await d.invoke('tts:stop', { readId }).catch(() => {});
      return { ok: true as const };
    },
    ack: () => { /* the phone's page plays what the answers carry; nothing is pushed to it */ },
    onEvent: (cb) => {
      const handler = (payload: PhoneTtsEvent | TtsEvent) => cb(payload);
      d.addListener('tts:event', handler);
      return () => d.removeListener('tts:event', handler);
    },
  };
}
