import { MARKETPLACE_API_HOST } from '../../state/marketplace-api-client';
import type { MockStore } from './mock-store';
import { YOUCODED_COMMANDS, expandWithAliases } from '../../../main/youcoded-commands';
import { CC_BUILTIN_COMMANDS } from '../../../main/cc-builtin-commands';
import { getPlatform, isRemoteMode } from '../../platform';
import {
  ANDROID_LOCAL_CAPABILITIES,
  IOS_LOCAL_CAPABILITIES,
  DESKTOP_WINDOW_CAPABILITIES,
  PROTOCOL_VERSION,
  REMOTE_SCREEN_CAPABILITIES,
} from '../../../shared/capabilities';
import { createNamingPreview } from './naming-preview';
import { createBrowserMock } from './browser-mock';
import { createAutomationsMock } from './automations-mock';
import { createPageShareMock } from './page-share-mock';
import { createMeshMock } from './mesh-mock';
import { mockMediaInfo, mockMediaRead } from './fixtures/media/media-mock';
import { createAlertsMock } from './mock/alerts';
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
import { createConnectionsMock } from './mock/connections';
import { HAND_WRITTEN } from './mock/hand-written';
import { withCatchAll, NAMESPACES, applyFailSwitch, applyStallSwitch } from './mock/catch-all';
import { setLatency, getLatency, delay } from './mock/latency';
import { createDocCommentsMock } from './mock/doc-comments';
import { createPagesMock } from './mock/pages';
import { createOfficeMock } from './mock/office';
import { createUsageViewMock } from './mock/usage-view';

export { HAND_WRITTEN, setLatency, getLatency };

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
  const { artifacts, project, folders, fs, git, chatsearch, chatImport } = filesMocks;
  const { syncSpaces, sync, remote } = syncMocks;
  const { session, permissions, detach, tags, windowNs } = sessionsMocks;
  const { native, on, specialists, assistants, linkedAgents, summarySubs, modes } = liveMocks;
  const { defaults, firstRun, shell, buddy, perfMock, update, devMock } = systemMocks;
  const { providers, models, engine } = modelsMocks;
  const { theme, appearance, skills, marketplace, integrations } = marketMocks;

  return {
    // Marketplace feedback, PARTIAL on purpose: withCatchAll takes only the keys `impl` owns, so the rest of
    // the namespace still falls through. Without these the catch-all's `[]` reads as a failed vote. The HTTP
    // side is fixtures/marketplace/worker-api-mock.ts.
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
    // Only behind ?pastedPicture=1: there is no clipboard or file picker here.
    ...(typeof location !== 'undefined' && new URLSearchParams(location.search).get('pastedPicture') === '1' ? { dialog: {
      openFile: async () => ['/home/you/uploads/pasted-image.png'],
      openFolder: async () => null, openSound: async () => null,
      saveClipboardImage: async () => '/home/you/uploads/pasted-image.png',
    } } : {}),
    // Only behind ?shared=photo|text: something another phone app shared in (there is no Share menu here). Otherwise
    // "nothing": the catch-all's `[]` reads as a shared item with no files.
    android: typeof location !== 'undefined' && new URLSearchParams(location.search).get('shared')
      ? createSharedMock(new URLSearchParams(location.search).get('shared') === 'text')
      : { takeShared: async () => null },
    session, providers, permissions, models, engine, defaults, native, detach, tags, on, theme, firstRun, alerts: createAlertsMock(),
    artifacts, chatImport, syncSpaces, sync, project, account, social, appearance, specialists, assistants, linkedAgents, shell,
    // Only the buddy chat view: it draws every dot from main's merged summary; the main window computes its
    // own.
    ...(typeof location !== 'undefined' && new URLSearchParams(location.search).get('view') === 'buddy-chat' ? { attention: { presence: () => {}, getSummary: async () => {
      const colours = ['green', 'red', 'blue', 'amber'];
      const perSession: Record<string, { status: string }> = {};
      store.getState().sessions.forEach((x: any, i: number) => { perSession[x.id] = { status: colours[i] ?? 'gray' }; });
      return { anyNeedsAttention: true, perSession };
    } } } : { attention: { presence: (p: { sessionId: string | null }) => { if (p?.sessionId === 'wb-6' && !unseen.opened) { unseen.opened = true; summarySubs.forEach((say) => say()); } } } }),
    skills, commands: { list: async () => [...expandWithAliases(YOUCODED_COMMANDS), ...CC_BUILTIN_COMMANDS].map((c) => ({ ...c })) }, marketplace, folders, fs, modes, git, chatsearch, window: windowNs, arcade, buddy, voice, chatgpt, antigravity, openrouter, claudeCode, network, search, mcp: createConnectionsMock(store, activeScenario), performance: perfMock,
    update, integrations, dev: devMock, voiceVocabulary, ...(remote ? { remote } : {}),
    // Only with `?github=code`: a fixed one-time code for the "Connect GitHub" modal; without it GitHub stays unavailable.
    ...(typeof location !== 'undefined' && new URLSearchParams(location.search).get('github') === 'code' ? { github: {
      status: async () => ({ installed: true, authed: false }),
      connectStart: async () => ({ userCode: 'WDJB-MJHT', verificationUri: 'https://github.com/login/device', expiresAt: Date.now() + 15 * 60_000 }),
      connectCancel: async () => ({ ok: true }),
      onConnectDone: () => () => {},
      disconnect: async () => ({ ok: true }),
    } } : {}),
    pages: createPagesMock(activeScenario),
    // The built-in Automations page's fake (automations-mock.ts).
    automations: createAutomationsMock(activeScenario),
    // Pages sharing: every pageshare:* channel answers with sample states (page-share-mock.ts).
    pageShare: createPageShareMock(),
    office: createOfficeMock(activeScenario === 'empty'),
    usage: createUsageViewMock(activeScenario === 'empty'),
    docComments: createDocCommentsMock(activeScenario === 'empty'),
    // The Mesh's Devices screens: off unless the workbench is asked for a state (`?mesh=list`), as a real user with the switch off.
    mesh: createMeshMock(typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('mesh')),
    // Mirrors main/media/wiring.ts's shapes. Open / View in folder / Save as answer {ok:true}.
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

function createSharedMock(textOnly: boolean) {
  let taken = false;
  return {
    takeShared: async () => {
      if (taken) return null;
      taken = true;
      return textOnly ? { text: 'https://example.com/an-article-worth-reading', files: [] }
        : { text: '', files: [{ path: '/home/you/uploads/holiday-photo.jpg', name: 'holiday-photo.jpg', url: '/shared/mock' }] };
    },
    sharedPaths: async (files: { path: string }[]) => files.map((f) => f.path),
  };
}

export function createMockShim(store: MockStore): Window['claude'] {
  const impls = handWritten(store);

  const bridge: Record<string, unknown> = {
    // The workbench answers `capabilities` as the host it is filming would (remote, Android, or desktop);
    // the conservative defaults describe an old host.
    capabilities: isRemoteMode() ? { ...REMOTE_SCREEN_CAPABILITIES, sessionRecord: true, nativeSessions: true, chatgptAccount: true, pageFiles: true }
      : getPlatform() === 'android'
        // `?pages=0`: the iPhone's first App Store version, without Pages.
        ? typeof location !== 'undefined' && new URLSearchParams(location.search).get('ios') === '1' ? IOS_LOCAL_CAPABILITIES   // `?ios=1`: the iPhone app
          : { ...ANDROID_LOCAL_CAPABILITIES, ...(typeof location !== 'undefined' && new URLSearchParams(location.search).get('pages') === '0' ? { pages: false } : {}) }
        // WHY wall: false: the workbench is an ordinary browser tab with no `ycwall:` address, so its pages and
        // previews keep their in-page frames.
        : { ...DESKTOP_WINDOW_CAPABILITIES, wall: false },
    protocolVersion: PROTOCOL_VERSION,
    devLabel: 'Session Naming · Workbench',
    sessionNaming: createNamingPreview((id, title) => {
      store.setState((s) => ({ ...s,
        sessions: s.sessions.map((row) => row.id === id ? { ...row, name: title } : row),
        past: s.past.map((row) => row.sessionId === id ? { ...row, name: title } : row),
      }));
      window.dispatchEvent(new CustomEvent('youcoded:session-renamed', { detail: { id, title } }));
    }, { wait: () => delay(undefined), refuseWrites: () => store.refuseWrites }),

    // Top-level CALLABLE members, not namespaces. The catch-all would degrade them to `[]`, the wrong answer
    // for most (getIncognito must be a boolean). preload.ts is the authority for the list, not useIpc.ts.
    // `?os=win32|darwin` pictures the computer-only screens of those systems (the same-wifi network window); anything else is Linux as before
    // WHY the window check: node-only tests have no window
    getPlatform: async () => { const o = typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('os'); return (o === 'win32' || o === 'darwin' ? o : 'linux') as 'win32' | 'darwin' | 'linux'; },
    getFavorites: async () => [],
    setFavorites: async () => undefined,
    // `?incognito=1`: start hidden from friends.
    getIncognito: async () => typeof location !== 'undefined' && new URLSearchParams(location.search).get('incognito') === '1',
    setIncognito: async () => undefined,
    fireRemoteAttentionChanged: () => undefined,
    off: () => {},
  };
  // Union with the impl keys, or a hand-written namespace missing from NAMESPACES is silently replaced by
  // an empty catch-all and returns `[]`.
  // `?tailscale=off`: the phone says its Tailscale is off.
  if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('tailscale') === 'off') impls.android = { tailscaleStatus: async () => ({ on: false }) };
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
      // Memoized for stable identity, as in withCatchAll.
      if (!unknownNs.has(key)) unknownNs.set(key, withCatchAll(key, {}));
      return unknownNs.get(key);
    },
    // No `has` trap, as in withCatchAll.
  }) as unknown as Window['claude'];
}
