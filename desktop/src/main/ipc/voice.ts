// voice.ts — voice typing: voice:status / download / start / stop / cancel / mic-access, and voice:audio (the stream of
// microphone slices). The computer's own microphone and speech engine only.
//
// The microphone prompt lives HERE: on macOS an Electron app that touches the microphone without asking is killed,
// with no dialog, so `voice:start` asks first.
import { systemPreferences } from 'electron';
import { IPC } from '../../shared/backend-contract';
import { getVoiceService, getVoiceVocabularyStore } from '../voice/voice-handlers';
import { MIC_REFUSED_SENTENCE, type VoiceService } from '../voice/voice-service';
import { defineChannel, type MainChannelDef } from './channel-def';

const service = (): VoiceService => { const s = getVoiceService(); if (!s) throw new Error('voice typing is not ready'); return s; };
const senderId = (ctx: { sender?: { id: number } }): number => ctx.sender?.id ?? -1;

export const voiceChannels: MainChannelDef[] = [
  // WHY: the phone has a different recognizer; never pretend it saved desktop hints.
  defineChannel({ name: IPC.VOICE_VOCABULARY_GET, kind: 'handle', desktopOnly: true, handler: () => getVoiceVocabularyStore().read() }),
  defineChannel({ name: IPC.VOICE_VOCABULARY_SAVE, kind: 'handle', desktopOnly: true, handler: ({ phrases }) => getVoiceVocabularyStore().save(phrases) }),
  defineChannel({ name: IPC.VOICE_STATUS, kind: 'handle', desktopOnly: true, handler: (_p, ctx) => service().status(senderId(ctx)) }),
  // Starts the download, or with `cancel` stops the running one.
  defineChannel({ name: IPC.VOICE_DOWNLOAD, kind: 'handle', desktopOnly: true, handler: async (p, ctx) => ((p as { cancel?: boolean } | undefined)?.cancel ? service().cancelDownload() : service().download(senderId(ctx))) }),
  defineChannel({
    name: IPC.VOICE_START, kind: 'handle', desktopOnly: true,
    handler: async (_p, ctx) => {
      // macOS only: raises the one-time microphone dialog and waits.
      if (process.platform === 'darwin') {
        const granted = await systemPreferences.askForMediaAccess('microphone');
        if (!granted) throw new Error(MIC_REFUSED_SENTENCE);
      }
      // Read here; service.start then copies and reserves ownership without yielding.
      const phrases = await getVoiceVocabularyStore().read();
      await service().start(senderId(ctx), phrases);
    },
  }),
  defineChannel({ name: IPC.VOICE_STOP, kind: 'handle', desktopOnly: true, handler: () => { service().stop(); } }),
  defineChannel({ name: IPC.VOICE_CANCEL, kind: 'handle', desktopOnly: true, handler: () => { service().cancel(); } }),
  // macOS and Windows: Windows' privacy switch otherwise looks like "no microphone". Linux has no such API, so
  // "unknown" and the renderer asks the browser layer for devices.
  defineChannel({
    name: IPC.VOICE_MIC_ACCESS, kind: 'handle', desktopOnly: true,
    handler: () => {
      if (process.platform !== 'darwin' && process.platform !== 'win32') return 'unknown' as const;
      const status = systemPreferences.getMediaAccessStatus('microphone');
      if (status === 'granted') return 'granted' as const;
      // 'restricted' is macOS parental controls / MDM: the person cannot grant it themselves, which the user experiences as a refusal.
      if (status === 'denied' || status === 'restricted') return 'denied' as const;
      if (status === 'not-determined') return 'not-determined' as const;
      return 'unknown' as const;
    },
  }),
  // Fire-and-forget: 10 slices a second while the mic is open. `on`, not `handle`, because a reply per slice would cost more than the audio.
  defineChannel({
    name: IPC.VOICE_AUDIO, kind: 'on', desktopOnly: true,
    handler: ({ chunk, rms }, ctx) => { getVoiceService()?.pushAudio(senderId(ctx), chunk, rms); },
  }),
];
