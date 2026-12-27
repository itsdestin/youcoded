// channel-table.ts — the ONE table of app features that both doors serve.
//
// Each feature once: a name, a handler taking one payload, and the phone policy. The desktop
// door registers every entry with Electron; the phone door looks here before its own switch.
// Entries live in main/ipc/<family>.ts (defineChannel); never leave a matching `case` in
// remote-server.ts, since the table answers first.
import { TABLE_ERROR_FLAG, type ChannelCtx } from '../../shared/backend-contract';
import type { RemoteNativeRuntime } from '../create-runtime';
import type { DesktopServices, MainChannelCtx, MainChannelDef } from './channel-def';
import { tagsChannels } from './tags';
import { foldersChannels } from './folders';
import { defaultsChannels } from './defaults';
import { modesChannels } from './modes';
import { analyticsChannels } from './analytics';
import { settingsChannels } from './settings';
import { devChannels } from './dev';
import { updateChannels } from './update';
import { accountChannels } from './account';
import { skillsChannels } from './skills';
import { marketplaceChannels } from './marketplace';
import { themeMarketplaceChannels } from './theme-marketplace';
import { firstRunChannels } from './first-run';
import { syncChannels } from './sync';
import { syncSpacesChannels } from './sync-spaces';
import { githubChannels } from './github';
import { sessionChannels } from './session';
import { chatExportChannels } from './chat-export';
import { queueChannels } from './queue';
import { promptAnswerChannels } from './prompt-answer';
import { peerActionChannels } from './peer-actions';
import { nativeChannels } from './native';
import { permissionsChannels } from './permissions';
import { specialistsChannels } from './specialists';
import { assistantsChannels } from './assistants';
import { linkedAgentsChannels } from './linked-agents';
import { modelChannels } from './model';
import { handoffChannels } from './handoff';
import { providerChannels } from './provider';
import { chatgptChannels } from './chatgpt';
import { openrouterChannels } from './openrouter';
import { antigravityChannels } from './antigravity';
import { claudeCodeChannels } from './claude-code';
import { searchChannels } from './search';
import { mcpChannels } from './mcp';
import { engineChannels } from './engine';
import { modelsChannels } from './models';
import { artifactsChannels } from './artifacts';
import { projectChannels } from './project';
import { chatsearchChannels } from './chatsearch';
import { gitChannels } from './git';
import { pagesChannels } from './pages';
import { pageSharingChannels } from './page-sharing';
import { wallChannels } from './wall';
import { automationsChannels } from './automations';
import { filesChannels } from './files';
import { docCommentsChannels } from './doc-comments';
import { appearanceChannels } from './appearance';
import { gameChannels } from './game';
import { uiChannels } from './ui';
import { browserChannels } from './browser';
import { mediaChannels } from './media';
import { ttsChannels } from './tts';
import { appChannels } from './app';
import { alertChannels } from './alerts';
import { shellChannels } from './shell';
import { windowChannels } from './window';
import { detachChannels } from './detach';
import { buddyChannels } from './buddy';
import { integrationsChannels } from './integrations';
import { remoteAdminChannels } from './remote-admin';
import { voiceChannels } from './voice';
import { socialChannels } from './social';
import { officeChannels } from './office';
import { networkChannels } from './network';
import { usageChannels } from './usage';
import { chatImportChannels } from './chat-import';
import { meshChannels, meshVisitChannels } from './mesh';

export type { MainChannelCtx, MainChannelDef } from './channel-def';

/** Every channel both doors serve. Mutable so a test can place a test-only entry and remove it again. */
export const CHANNEL_TABLE: MainChannelDef[] = [
  ...tagsChannels,
  ...foldersChannels,
  ...defaultsChannels,
  ...modesChannels,
  ...analyticsChannels,
  ...settingsChannels,
  ...devChannels,
  ...updateChannels,
  ...accountChannels,
  ...skillsChannels,
  ...marketplaceChannels,
  ...themeMarketplaceChannels,
  ...firstRunChannels,
  ...syncChannels,
  ...syncSpacesChannels,
  ...githubChannels,
  ...sessionChannels,
  ...chatExportChannels,
  ...queueChannels,
  ...promptAnswerChannels,
  ...peerActionChannels,
  ...nativeChannels,
  ...permissionsChannels,
  ...specialistsChannels,
  ...assistantsChannels,
  ...linkedAgentsChannels,
  ...modelChannels,
  ...handoffChannels,
  ...providerChannels,
  ...chatgptChannels,
  ...openrouterChannels,
  ...antigravityChannels,
  ...claudeCodeChannels,
  ...searchChannels,
  ...mcpChannels,
  ...engineChannels,
  ...modelsChannels,
  ...artifactsChannels,
  ...projectChannels,
  ...chatsearchChannels,
  ...gitChannels,
  ...pagesChannels,
  ...pageSharingChannels,
  ...wallChannels,
  ...automationsChannels,
  ...filesChannels,
  ...docCommentsChannels,
  ...appearanceChannels,
  ...gameChannels,
  ...uiChannels,
  ...browserChannels,
  ...mediaChannels,
  ...ttsChannels,
  ...appChannels,
  ...alertChannels,
  ...shellChannels,
  ...windowChannels,
  ...detachChannels,
  ...buddyChannels,
  ...integrationsChannels,
  ...remoteAdminChannels,
  ...voiceChannels,
  ...socialChannels,
  ...officeChannels,
  ...chatImportChannels,
  ...networkChannels,
  ...usageChannels,
  ...meshChannels,
  ...meshVisitChannels,
];

let indexed: { size: number; byName: Map<string, MainChannelDef> } | null = null;
/** The entry for a channel name, or undefined. The lookup map is rebuilt only when the table's size changed. */
export function findChannel(name: string): MainChannelDef | undefined {
  if (!indexed || indexed.size !== CHANNEL_TABLE.length) {
    indexed = { size: CHANNEL_TABLE.length, byName: new Map(CHANNEL_TABLE.map((d) => [d.name, d])) };
  }
  return indexed.byName.get(name);
}

// ── Desktop door ───────────────────────────────────────────────────────────────

/** The two Electron registration calls the desktop door needs (a fake stands in for tests). */
interface IpcMainLike {
  handle(channel: string, listener: (event: any, ...args: any[]) => unknown): void;
  on(channel: string, listener: (event: any, ...args: any[]) => void): void;
}

/** Register every table entry with Electron. `handle` entries answer with the handler's own value
 *  (a throw rejects the invoke, exactly as a hand-written ipcMain.handle does); `on` entries are
 *  fire-and-forget; `push` entries have no receiver and register nothing. */
export function registerDesktopChannels(
  ipc: IpcMainLike,
  getRuntime: () => RemoteNativeRuntime | null,
  /** Tell every window and every phone (see ChannelCtx.broadcast). */
  broadcast: ChannelCtx['broadcast'],
  /** What only this computer's process holds (see DesktopServices). */
  getDesktop?: () => DesktopServices | undefined,
): void {
  const seen = new Set<string>();
  for (const def of CHANNEL_TABLE) {
    if (seen.has(def.name)) throw new Error(`channel table lists ${def.name} twice`);
    seen.add(def.name);
    if (def.remoteOnly) continue;
    // afterReply: setImmediate runs after the invoke's answer is sent (session:open relies on it).
    const ctxFor = (event: any): MainChannelCtx => ({ door: 'desktop', runtime: getRuntime(), windowId: event?.sender?.id, sender: event?.sender, broadcast, desktop: getDesktop?.(), afterReply: (fn) => { setImmediate(fn); } });
    if (def.kind === 'handle') {
      ipc.handle(def.name, (event, payload) => def.handler(payload, ctxFor(event)));
    } else if (def.kind === 'on') {
      ipc.on(def.name, (event, payload) => {
        // An ipcMain.on listener that throws would surface as an uncaught main-process exception.
        // Called directly, not via Promise.resolve(): keystrokes come through here and the
        // extra microtask hop costs and reorders.
        const warn = (error: unknown) => console.warn(`[channel-table] ${def.name} failed:`, error instanceof Error ? error.message : error);
        try {
          const result = def.handler(payload, ctxFor(event));
          if (result && typeof (result as PromiseLike<unknown>).then === 'function') (result as Promise<unknown>).catch(warn);
        } catch (error) { warn(error); }
      });
    }
  }
}

// ── Phone door ─────────────────────────────────────────────────────────────────

/** What the phone door should send back for one message. `reply: false` = send nothing. */
type RemoteOutcome = { reply: false } | { reply: true; payload: unknown };

/** The single place a phone's policy is applied: refused channels never run their handler. */
export async function serveRemoteChannel(
  def: MainChannelDef, payload: unknown, ctx: MainChannelCtx,
  /** `owner`: the Android app's own page on this phone (local mode) gets what a window gets:
   *  no refusals, gates or size caps. Reply/error shaping still applies. */
  opts: { owner?: boolean } = {},
): Promise<RemoteOutcome> {
  const owner = opts.owner === true;
  // WHY first and for every kind: a mesh peer (a paired device of the same set) is a third kind of caller. It may run ONLY the entries that say `peerAllowed`; everything
  // else is refused by name before any other policy applies, so a table entry added later can never be reached from another device by accident.
  if (ctx.peer === true && def.peerAllowed !== true) return { reply: true, payload: { ok: false, error: `This is not available from another of your devices (${def.name}).`, unsupported: true, peerRefused: true } };
  // Destin, watching deck W-13: full parity. A peer that got past the line above is on the entry's own allow-list, so a phone-refusal (`remoteAllowed:false`) does not apply to it:
  // that is how a new call can be open to a paired device and still closed to a phone (the phone-open list is Destin's to change).
  if ((def.desktopOnly || def.remoteAllowed === false) && !owner && ctx.peer !== true) {
    const refusal = def.refusal ?? { kind: 'unsupported' as const };
    if (refusal.kind === 'silent') return { reply: false };
    if (refusal.kind === 'reply') return { reply: true, payload: refusal.payload };
    return {
      reply: true,
      payload: { ok: false, error: `This feature isn't available over remote access yet (${def.name}).`, unsupported: true },
    };
  }
  if (def.kind === 'on') {
    try { await def.handler(payload, ctx); } catch (error) {
      console.warn(`[channel-table] ${def.name} failed:`, error instanceof Error ? error.message : error);
    }
    return { reply: false };
  }
  // The guard is inside the try: a throwing gate must still answer the phone.
  try {
    if (def.remoteGuard && !owner) {
      const refused = await def.remoteGuard(payload, ctx);
      if (refused !== undefined) return { reply: true, payload: refused };
    }
    const phonePayload = def.remotePayload && !owner ? await def.remotePayload(payload, ctx) : payload;
    const result = await def.handler(phonePayload, ctx);
    return { reply: true, payload: def.remoteReply ? def.remoteReply(result, phonePayload) : result };
  } catch (error) {
    // A phone has no rejected-invoke: answer remoteOnError, else {ok:false} with
    // TABLE_ERROR_FLAG (the page turns it into a rejection). The soft path is logged, as it
    // hides the failure from the caller.
    const message = error instanceof Error ? error.message : String(error);
    if (def.remoteOnError) {
      console.warn(`[channel-table] ${def.name} failed (phone got its soft answer):`, message);
      return { reply: true, payload: def.remoteOnError(error, payload) };
    }
    return { reply: true, payload: { ok: false, error: message, [TABLE_ERROR_FLAG]: true } };
  }
}
