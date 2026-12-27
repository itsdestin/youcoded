// The local model manager (Settings → Local models), one entry each for both doors. The download-progress push
// is sent from ipc-handlers.ts. The singular `model:*` channels are a different family (model.ts).
import { IPC } from '../../shared/backend-contract';
import { firstRunStateDir } from '../first-run';
import { clearSetupDownloadFor, ensureSetupRunner, readSetupDownload } from '../first-run-local';
import { defineChannel, type MainChannelCtx, type MainChannelDef } from './channel-def';

// A phone cannot pick a folder on this computer's drives, so it is refused without running the write.
const foldersRefusal = { kind: 'reply' as const, payload: { ok: false, error: 'Model folders are changed on the computer. This screen only shows them.' } };

// A model downloaded with no engine cannot be picked anywhere. Download and Resume are the person's own press, so
// they fetch the engine too; its progress shows on the engine card. Not awaited.
function fetchEngineToo(ctx: MainChannelCtx): void {
  const engine = ctx.runtime?.engineManager;
  if (engine) void ensureSetupRunner({ installed: () => engine.registryHook().installed(), install: () => engine.install() });
}

export const modelsChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.MODELS_CURATED, kind: 'handle', handler: (_p, ctx) => ctx.runtime ? ctx.runtime.modelManager.curatedList() : [] }),
  defineChannel({ name: IPC.MODELS_SEARCH, kind: 'handle', handler: ({ query }, ctx) => ctx.runtime ? ctx.runtime.modelManager.search(query) : [] }),
  defineChannel({ name: IPC.MODELS_QUANTS, kind: 'handle', handler: ({ repo }, ctx) => ctx.runtime ? ctx.runtime.modelManager.quants(repo) : [] }),
  defineChannel({ name: IPC.MODELS_DOWNLOAD, kind: 'handle', handler: async ({ repo, quant }, ctx) => {
    if (!ctx.runtime) return null;
    const started = await ctx.runtime.modelManager.download(repo, quant);
    fetchEngineToo(ctx);
    return started;
  } }),
  defineChannel({ name: IPC.MODELS_DOWNLOAD_CANCEL, kind: 'handle', handler: ({ downloadId }, ctx) => { ctx.runtime?.modelManager.cancel(downloadId); return true as const; } }),
  defineChannel({ name: IPC.MODELS_DELETE, kind: 'handle', handler: async ({ id, shownFiles }, ctx) => {
    ctx.runtime?.engineManager.refuseWhileAnswering(id);
    await ctx.runtime?.modelManager?.cancelFor(id);
    // Read before the files go: the setup record names a repo and quant, not this id.
    const setupDir = firstRunStateDir();
    const setupRow = readSetupDownload(setupDir)
      // benign: an unreadable list only leaves the setup band to clear itself later; the delete must still run.
      ? (await ctx.runtime?.engineManager.installedModels().catch(() => []))?.find((m) => m.id === id)
      : undefined;
    await ctx.runtime?.engineManager.deleteModel(id, Array.isArray(shownFiles) ? shownFiles.filter((n): n is string => typeof n === 'string') : undefined);
    clearSetupDownloadFor(setupDir, setupRow);
    return true as const;
  } }),
  defineChannel({ name: IPC.MODELS_INSTALLED, kind: 'handle', handler: (_p, ctx) => ctx.runtime ? ctx.runtime.modelManager.installedModels() : [] }),
  // Resumes from the manifest beside the .partial: no Hugging Face round trip.
  defineChannel({ name: IPC.MODELS_RESUME, kind: 'handle', handler: async ({ modelId }, ctx) => {
    if (!ctx.runtime) return { downloadId: '' };
    const started = await ctx.runtime.modelManager.resume(modelId);
    fetchEngineToo(ctx);
    return started;
  } }),
  // The STORED settings, so the dialog can also show "Applies after the current reply" and the last load error.
  defineChannel({ name: IPC.MODELS_SETTINGS, kind: 'handle', handler: ({ modelId }, ctx) => ctx.runtime ? ctx.runtime.engineManager.modelSettings(modelId) : null }),
  // Rejections THROW with the reason the dialog shows. The engine is left alone until the reply ends.
  defineChannel({ name: IPC.MODELS_SET_SETTINGS, kind: 'handle', handler: ({ modelId, patch }, ctx) => ctx.runtime ? ctx.runtime.engineManager.setModelSettings(modelId, patch ?? {}) : null }),
  defineChannel({ name: IPC.MODELS_SETTINGS_FACTS, kind: 'handle', handler: ({ modelId }, ctx) => ctx.runtime ? ctx.runtime.engineManager.modelSettingsFacts(modelId) : null }),
  defineChannel({ name: IPC.MODELS_UNDO_LAST_CHANGE, kind: 'handle', handler: ({ modelId }, ctx) => ctx.runtime ? ctx.runtime.engineManager.undoLastChange(modelId) : null }),
  defineChannel({ name: IPC.MODELS_SPEED_TEST, kind: 'handle', handler: ({ modelId }, ctx) => ctx.runtime ? ctx.runtime.engineManager.speedTest(modelId) : null }),
  defineChannel({ name: IPC.MODELS_FOLDERS, kind: 'handle', handler: (p, ctx) => ctx.runtime ? ctx.runtime.modelManager.modelFolders({ probe: !!(p && (p as { probe?: boolean }).probe) }) : [] }),
  defineChannel({ name: IPC.MODELS_ADD_FOLDER, kind: 'handle', remoteAllowed: false, refusal: foldersRefusal, handler: ({ path }, ctx) => ctx.runtime ? ctx.runtime.modelManager.addFolder(path) : [] }),
  defineChannel({ name: IPC.MODELS_REMOVE_FOLDER, kind: 'handle', remoteAllowed: false, refusal: foldersRefusal, handler: ({ path }, ctx) => ctx.runtime ? ctx.runtime.modelManager.removeFolder(path) : [] }),
  defineChannel({ name: IPC.MODELS_SET_DOWNLOAD_FOLDER, kind: 'handle', remoteAllowed: false, refusal: foldersRefusal, handler: ({ path }, ctx) => ctx.runtime ? ctx.runtime.modelManager.setDownloadFolder(path ?? null) : [] }),
  defineChannel({ name: IPC.MODELS_ADD_VISION, kind: 'handle', handler: ({ modelId }, ctx) => ctx.runtime ? ctx.runtime.modelManager.addVision(modelId) : null }),
  defineChannel({
    name: IPC.MODELS_MEMORY_CHECK, kind: 'handle',
    handler: ({ modelId }, ctx) => ctx.runtime ? ctx.runtime.modelManager.memoryCheck(modelId) : { verdict: 'ok' as const, headline: '', detail: '' },
  }),
  defineChannel({ name: IPC.MODELS_LOAD, kind: 'handle', handler: async ({ modelId, sessionId }, ctx) => {
    await ctx.runtime?.engineManager.loadModel(modelId);
    // Re-read the chat in the background so its next reply does not wait. Not awaited.
    if (typeof sessionId === 'string' && sessionId) void ctx.runtime?.nativeHost.prewarmLocal(sessionId).catch(() => {});
    return true as const;
  } }),
];
