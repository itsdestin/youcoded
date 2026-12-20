// window.claude.tts for the phone's page (the Android app, a paired phone, a remote browser). Its own module so remote-shim.ts stays inside its line budget.
//
// Rebuilt 2026-12-13 (card 267, read-aloud tiers): this bridge is now ONLY the backend's half — status, the built-in voice's download/remove, and cloud
// readings (the sound is in the answer to tts:speak, group by group; a remote door can receive no pushed audio). This device's own voice no longer passes through
// here: the page speaks it itself (components/read-aloud/device-voice.ts), through the app host's speech:* calls inside the phone apps.
// The one thing it still carries is the phone app's `speech:event` pushes (which sentence its engine is on, done, error), so the store hears them like any other event.
import type { TtsBridge, TtsEvent, DeviceTtsEvent } from '../shared/tts-types';

export interface RemoteTtsDeps {
  invoke: (type: string, payload?: unknown) => Promise<any>;
  addListener: (type: string, cb: (payload: any) => void) => void;
  removeListener: (type: string, cb: (payload: any) => void) => void;
}

export function createRemoteTtsBridge(d: RemoteTtsDeps): TtsBridge {
  return {
    status: () => d.invoke('tts:status'),
    download: (engine) => d.invoke('tts:download', engine ? { engine } : undefined),
    remove: (engine) => d.invoke('tts:remove', engine ? { engine } : undefined),
    speak: (req) => d.invoke('tts:speak', req),
    stop: async (readId) => { await d.invoke('tts:stop', { readId }).catch(() => {}); return { ok: true as const }; },
    ack: () => { /* the phone's page plays what the answers carry; nothing is pushed to it */ },
    onEvent: (cb) => {
      const handler = (payload: DeviceTtsEvent | TtsEvent) => cb(payload);
      d.addListener('speech:event', handler);
      return () => d.removeListener('speech:event', handler);
    },
  };
}
