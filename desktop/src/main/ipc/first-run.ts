// Setup and message-box band channels, all `desktopOnly`: first-run is this computer's own setup.
// main.ts creates the wizard and binds it (bindFirstRunManager); registerIpcHandlers binds the rest
// (bindFirstRunNative). The `first-run:state` push lives in main.ts: it shares a request's name.
import type { FirstRunManager, FirstRunNativeDeps, OpenRouterSignInAuth } from '../first-run';
import type { ChatGptAuth } from '../providers/chatgpt-auth';
import type { ProviderRegistry } from '../providers/provider-registry';
import type { ClaudeAccount } from '../providers/claude-account';
import type { EngineManager } from '../engine/engine-manager';
import type { ModelManager } from '../models/model-manager';
import type { DownloadProgress } from '../../shared/model-manager-types';
import type { EngineInstallProgress } from '../../shared/engine-types';
import { IPC } from '../../shared/backend-contract';
import { firstRunStateDir, markSetupCompleted } from '../first-run';
import { clearSetupDownload, computeSetupDownloadStatus, pickSuggestedModel, readSetupDownload } from '../first-run-local';
import { log } from '../logger';
import { splitEngineOutput } from '../../shared/engine-output';
import { defineChannel, type MainChannelDef } from './channel-def';

interface NativeBinding {
  nativeDeps: FirstRunNativeDeps;
  openRouterSignIn: OpenRouterSignInAuth;
  providerRegistry: Pick<ProviderRegistry, 'list'>;
  claudeAccount: Pick<ClaudeAccount, 'status'>;
  engineManager: Pick<EngineManager, 'installedModels' | 'status' | 'install' | 'on'>;
  modelManager: Pick<ModelManager, 'resume' | 'quants' | 'download' | 'on'>;
}
interface ManagerBinding {
  /** The wizard's manager, or null when no wizard is running. */
  getManager: () => FirstRunManager | null;
  /** What first-run:state answers (main.ts owns the late "is auth still usable?" check). */
  getState: () => unknown;
  /** Null = the ChatGPT sign-in arm is off (the late sign-in's kill-switch gate). */
  chatgptAuth: ChatGptAuth | null;
}

let native: NativeBinding | null = null;
let wizard: ManagerBinding | null = null;
/** Progress of the setup download, per model file, for the band's rate and minutes-left. */
const setupLive = new Map<string, { latest: DownloadProgress; first: { at: number; bytes: number } }>();

/** Why the last engine install failed, and whether the band has had its one automatic retry this launch. */
let engineError: string | null = null;
let engineRetried = false;

/** The engine install's failure arrives as a progress line, which is what the band then shows. */
function installEngine(engine: NativeBinding['engineManager']): void {
  void engine.install().catch((e) => log('WARN', 'FirstRun', 'Engine install failed', { error: String(e) }));
}

/** Called once by registerIpcHandlers with what it builds (providers, engine, models, deps). */
export function bindFirstRunNative(next: NativeBinding): void {
  native = next;
  engineError = null;
  engineRetried = false;
  // Also hears the install setup itself started, before any band was asked for.
  next.engineManager.on('install-progress', (p: EngineInstallProgress) => { engineError = p.kind === 'error' ? p.message : null; });
  // The band reads this after setup, so the listener is registered on every launch.
  next.modelManager.on('download-progress', (p: DownloadProgress) => {
    const key = `${p.repo}::${p.quant}`;
    const prev = setupLive.get(key);
    // The rate is measured from this attempt's first event, so a resume starts a fresh clock.
    const first = prev && prev.latest.downloadId === p.downloadId ? prev.first : { at: Date.now(), bytes: p.receivedBytes };
    setupLive.set(key, { latest: p, first });
  });
}

/** Called by main.ts once the wizard (or its late sign-in stand-in) is decided. */
export function bindFirstRunManager(next: ManagerBinding): void { wizard = next; }

function nativeDeps(): NativeBinding {
  if (!native) throw new Error('Setup is not ready yet.');
  return native;
}
const manager = (): FirstRunManager | null => wizard?.getManager() ?? null;

export const firstRunChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.FIRST_RUN_STATE, kind: 'handle', desktopOnly: true, handler: () => (wizard ? wizard.getState() : { currentStep: 'COMPLETE' }) as any }),
  defineChannel({
    name: IPC.FIRST_RUN_RETRY, kind: 'handle', desktopOnly: true,
    handler: async () => {
      try { await manager()?.retry(); }
      catch (e) { log('ERROR', 'FirstRun', 'Retry failed', { error: String(e) }); }
    },
  }),
  defineChannel({
    name: IPC.FIRST_RUN_START_AUTH, kind: 'handle', desktopOnly: true,
    handler: async ({ mode }, ctx) => {
      const m = manager();
      if (!m) return;
      try {
        if (mode === 'oauth') {
          // claude auth login opens the browser itself — don't double-open
          await m.handleOAuthLogin();
        } else if (mode === 'chatgpt' && wizard?.chatgptAuth) {
          // handleChatGptLogin reports signIn()'s own throws in lastError. WHY gated on chatgptAuth
          // (null when the kill switch is on): else a tab still opens and port 1455 is bound with it off.
          await m.handleChatGptLogin(wizard.chatgptAuth);
        } else if (mode === 'openrouter') {
          // Opens the browser and waits; handleOpenRouterLogin writes its own lastError.
          await m.handleOpenRouterLogin(nativeDeps().openRouterSignIn);
        } else if (mode === 'antigravity' && ctx.runtime) {
          // The same account the Settings card uses, so a sign-in finished here is signed in everywhere.
          await m.handleAntigravityLogin(ctx.runtime.agy.account);
        }
      } catch (e) { log('ERROR', 'FirstRun', 'Auth failed', { error: String(e) }); }
    },
  }),
  defineChannel({
    name: IPC.FIRST_RUN_SUBMIT_API_KEY, kind: 'handle', desktopOnly: true,
    handler: async ({ key, service }) => {
      const m = manager();
      // The key screen always names a service; a request without one is ignored.
      if (!m || !service) return;
      try { await m.handleNativeApiKey(key, service, nativeDeps().nativeDeps); } catch (e) { log('ERROR', 'FirstRun', 'API key submit failed', { error: String(e) }); }
    },
  }),
  defineChannel({
    // The sign-in wait screen's Cancel.
    name: IPC.FIRST_RUN_CANCEL_AUTH, kind: 'handle', desktopOnly: true,
    handler: async () => {
      try { await manager()?.cancelAuth(); }
      catch (e) { log('ERROR', 'FirstRun', 'Cancel sign-in failed', { error: String(e) }); }
    },
  }),
  defineChannel({
    name: IPC.FIRST_RUN_SKIP, kind: 'handle', desktopOnly: true,
    handler: async () => {
      // One writer for the setup-completed flag (first-run.ts): it is the only place that knows WHERE
      // the wizard's files live, so a dev instance pointed at a scratch folder cannot write the
      // installed app's config. Then move the state machine so the renderer's onStateChanged fires.
      await markSetupCompleted();
      manager()?.skip();
    },
  }),
  // The wizard's suggestion for this computer's memory, from the curated list.
  defineChannel({
    name: IPC.FIRST_RUN_LOCAL_SETUP, kind: 'handle', desktopOnly: true,
    handler: async () => {
      try {
        const os: typeof import('os') = require('os');
        return { suggested: pickSuggestedModel(await nativeDeps().nativeDeps.models.curatedList(), os.totalmem()) };
      } catch (e) {
        log('ERROR', 'FirstRun', 'Local setup suggestion failed', { error: String(e) });
        return null;
      }
    },
  }),
  defineChannel({
    name: IPC.FIRST_RUN_CONNECT_LOCAL_APP, kind: 'handle', desktopOnly: true,
    handler: async ({ baseUrl, name }) => {
      const m = manager();
      if (!m) return { ok: false, message: 'Setup is not running.' };
      return m.handleConnectLocalApp(baseUrl, name, nativeDeps().nativeDeps);
    },
  }),
  // The band for the download setup finished on. Null unless that download is unfinished and
  // nothing else can answer yet (computeSetupDownloadStatus).
  defineChannel({
    name: IPC.FIRST_RUN_LOCAL_DOWNLOAD, kind: 'handle', desktopOnly: true,
    handler: async () => {
      try {
        const { providerRegistry, claudeAccount, engineManager } = nativeDeps();
        const dir = firstRunStateDir();
        const record = readSetupDownload(dir);
        if (!record) return null;
        const [providers, claude, installed] = await Promise.all([
          providerRegistry.list().catch(() => []),
          claudeAccount.status().catch(() => ({ state: 'unknown' as const })),
          engineManager.installedModels().catch(() => null),
        ]);
        const otherUsable = providers.some((p) => p.ready && p.id !== 'local') || claude.state === 'signed-in';
        const { installed: engineInstalled, installing, installProgress } = engineManager.status();
        const percent = installProgress?.kind === 'download' && installProgress.totalBytes
          ? Math.min(100, Math.round((installProgress.receivedBytes / installProgress.totalBytes) * 100)) : 0;
        const status = computeSetupDownloadStatus({
          record, otherUsable, installed, now: Date.now(),
          live: setupLive.get(`${record.repo}::${record.quant}`) ?? null,
          engine: { installed: engineInstalled, installing: installing === true, percent, error: engineError && splitEngineOutput(engineError).line },
        });
        // Finished, deleted, or no longer the only way to answer: the band never returns for it.
        if (otherUsable || status === 'gone' || status?.state === 'done') { clearSetupDownload(dir); return null; }
        // The model is here but its engine is not (the install failed, or the app closed during it).
        if (status?.state === 'engine' && !installing && !engineRetried) { engineRetried = true; installEngine(engineManager); }
        return status;
      } catch {
        return null; // a band that cannot be read is a band not shown
      }
    },
  }),
  defineChannel({
    name: IPC.FIRST_RUN_RESUME_LOCAL_DOWNLOAD, kind: 'handle', desktopOnly: true,
    handler: async () => {
      const { engineManager, modelManager } = nativeDeps();
      const record = readSetupDownload(firstRunStateDir());
      if (!record) return;
      const row = (await engineManager.installedModels()).find((m) => m.repo === record.repo && m.quant === record.quant);
      if (row?.status === 'complete') { if (!engineManager.status().installed) installEngine(engineManager); return; }
      if (row?.status === 'unfinished') { await modelManager.resume(row.id); return; }
      // No part-file to resume (a failed check deletes it): start it again, never a press that does nothing.
      const quant = (await modelManager.quants(record.repo)).find((q) => q.quant === record.quant);
      if (!quant) throw new Error('That model is no longer listed. Choose another in Assistant settings → Local models.');
      await modelManager.download(record.repo, quant);
    },
  }),
];
