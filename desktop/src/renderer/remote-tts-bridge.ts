// window.claude.tts for the phone's page, apart from remote-shim.ts. Only the computer's half (status, voice download,
// cloud readings); this device's own voice is spoken by the page (read-aloud/device-voice.ts). Also forwards `speech:event`.
import type { TtsBridge, TtsEvent, DeviceTtsEvent } from '../shared/tts-types';

export interface RemoteTtsDeps {
  invoke: (type: string, payload?: unknown) => Promise<any>;
  addListener: (type: string, cb: (payload: any) => void) => void;
  removeListener: (type: string, cb: (payload: any) => void) => void;
}

export function createRemoteTtsBridge(d: RemoteTtsDeps): TtsBridge {
  return {
    status: () => d.invoke('tts:status'),
    download: (lang) => d.invoke('tts:download', { lang }),
    cancelDownload: (lang) => d.invoke('tts:download', { lang, cancel: true }),
    speak: (req) => d.invoke('tts:speak', req),
    stop: async (readId) => { await d.invoke('tts:stop', { readId }).catch(() => {}); return { ok: true as const }; }, // benign: stopping is best effort; the page already considers the reading over
    ack: () => { },  // nothing is pushed to the phone's page
    onEvent: (cb) => {
      const handler = (payload: DeviceTtsEvent | TtsEvent) => cb(payload);
      d.addListener('speech:event', handler);
      return () => d.removeListener('speech:event', handler);
    },
  };
}
