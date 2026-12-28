// The local model manager (Settings → Local models), one entry each for both doors. The download-progress push
// is sent from ipc-handlers.ts. The singular `model:*` channels are a different family (model.ts).
import { IPC } from '../../shared/backend-contract';
import { defineChannel, type MainChannelDef } from './channel-def';

// A phone cannot pick a folder on this computer's drives, so it is refused without running the write.
const foldersRefusal = { kind: 'reply' as const, payload: { ok: false, error: 'Model folders are changed on the computer. This screen only shows them.' } };

export const modelsChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.MODELS_CURATED, kind: 'handle', handler: (_p, ctx) => ctx.runtime ? ctx.runtime.modelManager.curatedList() : [] }),
  defineChannel({ name: IPC.MODELS_SEARCH, kind: 'handle', handler: ({ query }, ctx) => ctx.runtime ? ctx.runtime.modelManager.search(query) : [] }),
  defineChannel({ name: IPC.MODELS_QUANTS, kind: 'handle', handler: ({ repo }, ctx) => ctx.runtime ? ctx.runtime.modelManager.quants(repo) : [] }),
  defineChannel({ name: IPC.MODELS_DOWNLOAD, kind: 'handle', handler: ({ repo, quant }, ctx) => ctx.runtime ? ctx.runtime.modelManager.download(repo, quant) : null }),
  defineChannel({ name: IPC.MODELS_DOWNLOAD_CANCEL, kind: 'handle', handler: ({ downloadId }, ctx) => { ctx.runtime?.modelManager.cancel(downloadId); return true as const; } }),
  defineChannel({ name: IPC.MODELS_DELETE, kind: 'handle', handler: async ({ id, shownFiles }, ctx) => { await ctx.runtime?.engineManager.deleteModel(id, Array.isArray(shownFiles) ? shownFiles.filter((n): n is string => typeof n === 'string') : undefined); return true as const; } }),
  defineChannel({ name: IPC.MODELS_INSTALLED, kind: 'handle', handler: (_p, ctx) => ctx.runtime ? ctx.runtime.engineManager.installedModels() : [] }),
  // Resumes from the manifest beside the .partial: no Hugging Face round trip.
  defineChannel({ name: IPC.MODELS_RESUME, kind: 'handle', handler: ({ modelId }, ctx) => ctx.runtime ? ctx.runtime.modelManager.resume(modelId) : { downloadId: '' } }),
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
