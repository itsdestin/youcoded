// channel-table.ts — the ONE table of app features that both doors serve.
//
// WHY (2026-09-29 one-core R2): every feature used to be written twice — an ipcMain handler in
// ipc-handlers.ts for the desktop's own windows, and a `case` in remote-server.ts for a phone —
// and the two drifted (a phone answering differently, or not at all). The table holds each
// feature ONCE: a name, a handler that takes one payload object, and the policy a phone is
// held to. The desktop door registers every entry with Electron; the phone door looks a
// message up here BEFORE its old switch. R2 ships the mechanism EMPTY: with zero entries neither
// door does anything new. R3 moves real channels in, one family at a time.
//
// The entry shape (ChannelDef) lives in shared/backend-contract.ts next to the channel names; a
// family's entries are written with defineChannel (channel-def.ts) in main/ipc/<family>.ts.
//
// WHY (2026-09-30 one-core R3-1): the table now holds its first six families (tags, folders,
// defaults, modes, analytics, settings). To move a family: add its request/response rows to
// ChannelTypes, write main/ipc/<family>.ts, list it below, then delete its ipcMain.handle blocks
// in ipc-handlers.ts and its `case`s in remote-server.ts. Never leave a case behind: the table
// answers first on the phone, so a leftover case is dead code that looks alive.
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
import { queueChannels } from './queue';
import { promptAnswerChannels } from './prompt-answer';
import { peerActionChannels } from './peer-actions';
import { nativeChannels } from './native';
import { permissionsChannels } from './permissions';
import { specialistsChannels } from './specialists';
import { modelChannels } from './model';
import { handoffChannels } from './handoff';
import { providerChannels } from './provider';
import { chatgptChannels } from './chatgpt';
import { openrouterChannels } from './openrouter';
import { claudeCodeChannels } from './claude-code';
import { searchChannels } from './search';
import { engineChannels } from './engine';
import { modelsChannels } from './models';
import { artifactsChannels } from './artifacts';
import { projectChannels } from './project';
import { chatsearchChannels } from './chatsearch';
import { gitChannels } from './git';
import { pagesChannels } from './pages';
import { filesChannels } from './files';
import { docCommentsChannels } from './doc-comments';
import { appearanceChannels } from './appearance';
import { gameChannels } from './game';
import { uiChannels } from './ui';
import { browserChannels } from './browser';
import { appChannels } from './app';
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
import { meshChannels } from './mesh';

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
  ...queueChannels,
  ...promptAnswerChannels,
  ...peerActionChannels,
  ...nativeChannels,
  ...permissionsChannels,
  ...specialistsChannels,
  ...modelChannels,
  ...handoffChannels,
  ...providerChannels,
  ...chatgptChannels,
  ...openrouterChannels,
  ...claudeCodeChannels,
  ...searchChannels,
  ...engineChannels,
  ...modelsChannels,
  ...artifactsChannels,
  ...projectChannels,
  ...chatsearchChannels,
  ...gitChannels,
  ...pagesChannels,
  ...filesChannels,
  ...docCommentsChannels,
  ...appearanceChannels,
  ...gameChannels,
  ...uiChannels,
  ...browserChannels,
  ...appChannels,
  ...shellChannels,
  ...windowChannels,
  ...detachChannels,
  ...buddyChannels,
  ...integrationsChannels,
  ...remoteAdminChannels,
  ...voiceChannels,
  ...socialChannels,
  ...officeChannels,
  ...networkChannels,
  ...meshChannels,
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
    // WHY (2026-09-30 one-core R3-7): a phone-only entry (file:upload) is never registered on the computer.
    if (def.remoteOnly) continue;
    // afterReply: setImmediate runs after the microtask that sends the invoke's answer, so a callback registered by the
    // handler runs once the answer is out (session:open lets the held pushes through then).
    const ctxFor = (event: any): MainChannelCtx => ({ door: 'desktop', runtime: getRuntime(), windowId: event?.sender?.id, sender: event?.sender, broadcast, desktop: getDesktop?.(), afterReply: (fn) => { setImmediate(fn); } });
    if (def.kind === 'handle') {
      ipc.handle(def.name, (event, payload) => def.handler(payload, ctxFor(event)));
    } else if (def.kind === 'on') {
      ipc.on(def.name, (event, payload) => {
        // An ipcMain.on listener that throws would surface as an uncaught main-process exception.
        // WHY the handler is called directly, not through Promise.resolve().then (2026-09-30 one-core
        // R3-4): keystrokes and terminal resizes are `on` channels and arrive at typing speed; the extra
        // promise and microtask hop per message is overhead they never had, and it let a message queue
        // behind other microtasks. A synchronous throw and a rejected promise are both caught here.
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

/** Runs one table entry for a phone. The single place a phone's policy is applied, so a family
 *  moved into the table cannot forget it: desktop-only and phone-refused channels answer their
 *  declared refusal without the handler ever running. */
export async function serveRemoteChannel(
  def: MainChannelDef, payload: unknown, ctx: MainChannelCtx,
  /** WHY `owner` (2026-10-14, Android clean rebuild P1): the Android app's own page, signed in to the backend running
   *  on the same phone (remote-server.ts local mode), is that backend's owner, not a visitor. It gets what a window
   *  gets: `desktopOnly` ("this device's own", e.g. first-run sign-in) and phone refusals (`remoteAllowed:false`)
   *  do not refuse it, and neither do folder gates or the over-the-network size caps. Electron calls inside such a
   *  handler reach the headless stand-in (headless/electron-headless.ts). Reply/error shaping still applies,
   *  because the page reading the answer is the same shim a phone browser runs. */
  opts: { owner?: boolean } = {},
): Promise<RemoteOutcome> {
  const owner = opts.owner === true;
  // WHY first and for every kind: a mesh peer (a paired device of the same set) is a third kind of caller. It may run ONLY the entries that say `peerAllowed`; everything
  // else is refused by name before any other policy applies, so a table entry added later can never be reached from another device by accident.
  if (ctx.peer === true && def.peerAllowed !== true) return { reply: true, payload: { ok: false, error: `This is not available from another of your devices (${def.name}).`, unsupported: true, peerRefused: true } };
  // Destin, watching deck W-13: full parity. A peer that got past the line above is on the entry's own allow-list, so a phone-refusal (`remoteAllowed:false`) does not apply to it:
  // that is how a new call can be open to a paired device and still closed to a phone (the phone-open list is Destin's to change).
  if (((def.desktopOnly || def.remoteAllowed === false) && !owner && ctx.peer !== true) || def.kind === 'push') {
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
  // WHY the guard runs inside the try (2026-09-30 one-core R3-7): the file gates look folders up on disk and
  // can throw; that must answer like the handler throwing, never leave the phone's request hanging.
  try {
    if (def.remoteGuard && !owner) {
      const refused = await def.remoteGuard(payload, ctx);
      if (refused !== undefined) return { reply: true, payload: refused };
    }
    const phonePayload = def.remotePayload && !owner ? await def.remotePayload(payload, ctx) : payload;
    const result = await def.handler(phonePayload, ctx);
    return { reply: true, payload: def.remoteReply ? def.remoteReply(result, phonePayload) : result };
  } catch (error) {
    // A phone has no rejected-invoke channel, so a throw becomes what the entry declares
    // (remoteOnError: the soft answer its caller expects), else {ok:false,error} carrying
    // TABLE_ERROR_FLAG, which the phone's page turns back into a rejection for ANY channel.
    // WHY log the soft path (2026-09-30 one-core R3-2): remoteOnError hides the failure from the
    // caller by design; without a line here a failing folder read was undiagnosable.
    // WHY String(error) for a non-Error throw (2026-09-30 one-core R3-7, R3-6 review): the old phone cases
    // sent String(err); the table's generic sentence hid a library's thrown string. Checked: no handler
    // throws a string that carries a secret (non-Error throws here are codes or short sentences).
    const message = error instanceof Error ? error.message : String(error);
    if (def.remoteOnError) {
      console.warn(`[channel-table] ${def.name} failed (phone got its soft answer):`, message);
      return { reply: true, payload: def.remoteOnError(error, payload) };
    }
    return { reply: true, payload: { ok: false, error: message, [TABLE_ERROR_FLAG]: true } };
  }
}
