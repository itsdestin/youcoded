import { MARKETPLACE_API_HOST } from '../../state/marketplace-api-client';
import type { MockStore } from './mock-store';
import { YOUCODED_COMMANDS, expandWithAliases } from '../../../main/youcoded-commands';
import { CC_BUILTIN_COMMANDS } from '../../../main/cc-builtin-commands';
import { getPlatform, isRemoteMode } from '../../platform';
import {
  ANDROID_LOCAL_CAPABILITIES,
  DESKTOP_WINDOW_CAPABILITIES,
  PROTOCOL_VERSION,
  REMOTE_SCREEN_CAPABILITIES,
} from '../../../shared/capabilities';
import { createNamingPreview } from './naming-preview';
import { createBrowserMock } from './browser-mock';
import { mockMediaInfo, mockMediaRead } from './fixtures/media/media-mock';
import { createContext } from './mock/context';
import { createVoiceNamespaces } from './mock/voice';
import { createSocialMocks } from './mock/social';
import { createAccountMocks } from './mock/accounts';
import { createFileMocks } from './mock/files';
import { createSyncMocks } from './mock/sync';
import { createSessionMocks } from './mock/sessions';
import { createLiveMocks } from './mock/live';
import { createSystemMocks } from './mock/system';
import { createModelMocks } from './mock/models';
import { createMarketMocks } from './mock/market';
import { HAND_WRITTEN } from './mock/hand-written';
import { withCatchAll, NAMESPACES, applyFailSwitch, applyStallSwitch } from './mock/catch-all';
import { setLatency, getLatency, delay } from './mock/latency';
import { createDocCommentsMock } from './mock/doc-comments';
import { createPagesMock } from './mock/pages';
import { createOfficeMock } from './mock/office';
import { createVoiceMock } from './mock/voice-engine';

export { HAND_WRITTEN, setLatency, getLatency, createVoiceMock };

/** Every namespace the fake answers by hand, built from the files in ./mock. */
function handWritten(store: MockStore): Record<string, Record<string, unknown>> {
  const ctx = createContext(store);
  const voiceMocks = createVoiceNamespaces(ctx);
  const socialMocks = createSocialMocks(ctx);
  const accountsMocks = createAccountMocks(ctx);
  const filesMocks = createFileMocks(ctx);
  const syncMocks = createSyncMocks(ctx);
  const sessionsMocks = createSessionMocks(ctx, accountsMocks, filesMocks);
  const liveMocks = createLiveMocks(ctx, sessionsMocks, syncMocks);
  const systemMocks = createSystemMocks(ctx);
  const modelsMocks = createModelMocks(ctx, accountsMocks, systemMocks);
  const marketMocks = createMarketMocks(ctx);
  const { unseen, activeScenario } = ctx;
  const { voice, voiceVocabulary, ttsMock } = voiceMocks;
  const { account, social, arcade } = socialMocks;
  const { chatgpt, antigravity, openrouter, claudeCode, network, search } = accountsMocks;
  const { artifacts, project, folders, fs, git, chatsearch } = filesMocks;
  const { syncSpaces, sync, remote } = syncMocks;
  const { session, permissions, detach, tags, windowNs } = sessionsMocks;
  const { native, on, specialists, summarySubs, modes } = liveMocks;
  const { defaults, firstRun, shell, buddy, perfMock, update, devMock } = systemMocks;
  const { providers, models, engine } = modelsMocks;
  const { theme, appearance, skills, marketplace, integrations } = marketMocks;

  return {
    // Marketplace feedback (overhaul §1.7). PARTIAL on purpose: only these three
    // are hand-written; `install`, `likeTheme` and
    // `reportItem` keep falling through to the catch-all, because withCatchAll takes
    // from `impl` only the keys it hasOwnProperty — a partial namespace does not
    // shadow the rest.
    //
    // They exist at all because the catch-all answers `[]`, and FeedbackSection
    // correctly reads a non-{ok:true} response as a failure — so without these
    // every vote in the workbench would render "Couldn't save your vote".
    // The HTTP side is answered by fixtures/marketplace/worker-api-mock.ts;
    // these just wrap it in the ApiResult envelope main would return, so the
    // component's real success/failure handling runs.
    marketplaceApi: {
      thumb: async (input: { plugin_id: string; value: 'up' | 'down' | null }) => {
        const r = await fetch(`${MARKETPLACE_API_HOST}/thumbs`, { method: 'POST', body: JSON.stringify(input) });
        const v = (await r.json()) as { vote: 'up' | 'down' | null; thumbs_up: number; thumbs_down: number };
        return { ok: true as const, value: { vote: v.vote, thumbs_up: v.thumbs_up, thumbs_down: v.thumbs_down } };
      },
      myThumb: async (pluginId: string) => {
        const r = await fetch(`${MARKETPLACE_API_HOST}/thumbs/${encodeURIComponent(pluginId)}`);
        return { ok: true as const, value: (await r.json()) as { vote: 'up' | 'down' | null; thumbs_up: number; thumbs_down: number } };
      },
      comment: async (input: { plugin_id: string; text: string }) => {
        const r = await fetch(`${MARKETPLACE_API_HOST}/comments`, { method: 'POST', body: JSON.stringify(input) });
        const v = (await r.json()) as { id: string; hidden: boolean };
        return { ok: true as const, value: { id: v.id, hidden: v.hidden } };
      },
    },
    // WHY only behind ?pastedPicture=1 (card #134): the phone-paste review screen needs a picture to land in the message box,
    // and the workbench has no clipboard or file picker. Both routes answer with the same practice picture path.
    ...(typeof location !== 'undefined' && new URLSearchParams(location.search).get('pastedPicture') === '1' ? { dialog: {
      openFile: async () => ['/home/you/uploads/pasted-image.png'],
      openFolder: async () => null, openSound: async () => null,
      saveClipboardImage: async () => '/home/you/uploads/pasted-image.png',
    } } : {}),
    session, providers, permissions, models, engine, defaults, native, detach, tags, on, theme, firstRun,
    artifacts, syncSpaces, sync, project, account, social, appearance, specialists, shell,
    // WHY only on the buddy chat view (buddy rebuild, 2026-10-25): the buddy draws every dot from main's merged summary, and its
    // review needs each colour on screen. The main window computes its own dots and is left exactly as it was.
    ...(typeof location !== 'undefined' && new URLSearchParams(location.search).get('view') === 'buddy-chat' ? { attention: { presence: () => {}, getSummary: async () => {
      const colours = ['green', 'red', 'blue', 'amber'];
      const perSession: Record<string, { status: string }> = {};
      store.getState().sessions.forEach((x: any, i: number) => { perSession[x.id] = { status: colours[i] ?? 'gray' }; });
      return { anyNeedsAttention: true, perSession };
    } } } : { attention: { presence: (p: { sessionId: string | null }) => { if (p?.sessionId === 'wb-6' && !unseen.opened) { unseen.opened = true; summarySubs.forEach((say) => say()); } } } }),
    skills, commands: { list: async () => [...expandWithAliases(YOUCODED_COMMANDS), ...CC_BUILTIN_COMMANDS].map((c) => ({ ...c })) }, marketplace, folders, fs, modes, git, chatsearch, window: windowNs, arcade, buddy, voice, chatgpt, antigravity, openrouter, claudeCode, network, search, performance: perfMock,
    update, integrations, dev: devMock, voiceVocabulary, ...(remote ? { remote } : {}),
    pages: createPagesMock(activeScenario),
    office: createOfficeMock(activeScenario === 'empty'),
    docComments: createDocCommentsMock(activeScenario === 'empty'),
    // Card #267: every media channel is real now (main/media/wiring.ts), so these mirror their shapes; nothing here is mock-only any more.
    // (Open / View in folder / Save as answer {ok:true} as main does; the real ones act on the computer's files.)
    media: {
      answer: async () => ({ ok: true }),
      info: async (sessionId: string, mediaId: string) => mockMediaInfo(sessionId, mediaId),
      read: async (sessionId: string, mediaId: string) => mockMediaRead(sessionId, mediaId),
      openFile: async () => ({ ok: true }),
      revealFile: async () => ({ ok: true }),
      saveAs: async () => ({ ok: true }),
      clearUnconfirmed: async () => ({ ok: true }),
      stopVideo: async () => ({ ok: true }),
      saveRecording: async (_s: string, wav: Uint8Array) => ({ ok: true, path: '/home/you/project/Recordings/Recording 2026-12-13 14.05.09.wav', name: 'Recording 2026-12-13 14.05.09.wav', durationSec: Math.max(0, (wav.length - 44) / 32000) }),
      deleteRecording: async () => ({ ok: true }),
      recordingAvailable: true,
      prefsGet: () => ttsMock.prefsGet(),
      prefsSet: (p: Record<string, unknown>) => ttsMock.prefsSet(p),
    },
    tts: ttsMock.tts,
    browser: createBrowserMock(() => store.getState().sessions.map((x: any) => x.id)),
  } as unknown as Record<string, Record<string, unknown>>;
}

export function createMockShim(store: MockStore): Window['claude'] {
  const impls = handWritten(store);

  const bridge: Record<string, unknown> = {
    // WHY (one-core R4-1): the workbench stands in for whichever screen it is filming, so it answers `capabilities` the way
    // that screen's host would: a phone browser or paired Android app (?connection=remote), the Android app's own runtime
    // (?platform=android), or the computer's window. The app asks capabilities, so the same screens render as before.
    // WHY explicit host answers: the conservative defaults describe an old host,
    // not the current backend whose account/settings this fixture displays.
    capabilities: isRemoteMode() ? { ...REMOTE_SCREEN_CAPABILITIES, sessionRecord: true, nativeSessions: true, chatgptAccount: true }
      : getPlatform() === 'android'
        // `?pages=0`: the iPhone's first App Store version, where Pages are hidden and Marketplace takes their tab.
        ? { ...ANDROID_LOCAL_CAPABILITIES, ...(typeof location !== 'undefined' && new URLSearchParams(location.search).get('pages') === '0' ? { pages: false } : {}) }
        : { ...DESKTOP_WINDOW_CAPABILITIES },
    protocolVersion: PROTOCOL_VERSION,
    devLabel: 'Session Naming · Workbench',
    sessionNaming: createNamingPreview((id, title) => {
      store.setState((s) => ({ ...s,
        sessions: s.sessions.map((row) => row.id === id ? { ...row, name: title } : row),
        past: s.past.map((row) => row.sessionId === id ? { ...row, name: title } : row),
      }));
      window.dispatchEvent(new CustomEvent('youcoded:session-renamed', { detail: { id, title } }));
    }, { wait: () => delay(undefined), refuseWrites: () => store.refuseWrites }),

    // Top-level CALLABLE bridge members — NOT namespaces. The catch-all is
    // callable now, so a missing one degrades instead of crashing; these are
    // hand-written anyway because a bare `[]` is the wrong ANSWER for most of
    // them (getIncognito must be a boolean).
    //
    // Enumerated from preload.ts, which is the authority — deriving this list
    // from useIpc.ts instead is what missed getIncognito/setIncognito and the
    // three chat-snapshot members, and a missing getIncognito took the whole
    // app down at boot with "is not a function".
    // Verified 2026-07-29: preload.ts:372,518,523,525,586,808,810,900-905.
    getPlatform: async () => 'linux' as const,
    getFavorites: async () => [],
    setFavorites: async () => undefined,
    // `?incognito=1` (games-social round 2): start hidden from friends, for the incognito state.
    getIncognito: async () => typeof location !== 'undefined' && new URLSearchParams(location.search).get('incognito') === '1',
    setIncognito: async () => undefined,
    fireRemoteAttentionChanged: () => undefined,
    off: () => {},
  };
  // Union, NOT just NAMESPACES: a hand-written namespace missing from that list
  // would otherwise be silently REPLACED by an empty catch-all, and the symptom
  // is not "channel missing" but "channel returns []" — which is how a
  // hand-written syncSpaces.status still crashed Project View with
  // "Cannot read properties of undefined (reading 'find')". Driving the impl
  // keys means a new namespace works the moment it is written.
  applyFailSwitch(impls);
  applyStallSwitch(impls);
  for (const ns of new Set([...NAMESPACES, ...Object.keys(impls)])) {
    bridge[ns] = withCatchAll(ns, impls[ns] ?? {});
  }

  const unknownNs = new Map<string, unknown>();
  return new Proxy(bridge, {
    get(target, prop) {
      if (typeof prop === 'symbol' || prop === 'then') return undefined;
      const key = prop as string;
      if (key in target) return (target as any)[key];
      // Memoized for the same identity-stability reason as above.
      if (!unknownNs.has(key)) unknownNs.set(key, withCatchAll(key, {}));
      return unknownNs.get(key);
    },
    // Same reasoning as withCatchAll: no `has` trap.
  }) as unknown as Window['claude'];
}
