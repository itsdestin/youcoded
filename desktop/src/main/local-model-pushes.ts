// What screens hear about the local engine and its models: install and download progress, and each native chat's
// model state (the loading strip). Also loads a local model as its chat opens.
import { IPC } from '../shared/types';
import type { EngineModel } from '../shared/engine-types';
import type { NativeRuntime } from './create-runtime';
import type { RemoteServer } from './remote-server';

export interface LocalModelPushDeps {
  engineManager: NativeRuntime['engineManager'];
  modelManager: NativeRuntime['modelManager'];
  nativeHost: NativeRuntime['nativeHost'];
  remoteServer?: RemoteServer;
  send: (channel: string, ...args: any[]) => void;
  publish: (sessionId: string, channel: any, payload: any) => void;
}

export function wireLocalModelPushes(deps: LocalModelPushDeps) {
  const { engineManager, modelManager, nativeHost, remoteServer, send, publish } = deps;

  engineManager.on('install-progress', (p) => {
    send(IPC.ENGINE_INSTALL_PROGRESS, p);
    remoteServer?.broadcast({ type: 'engine:install-progress', payload: p });
  });
  engineManager.on('status-changed', () => {
    const s = engineManager.status();
    send(IPC.ENGINE_STATUS_CHANGED, s);
    remoteServer?.broadcast({ type: 'engine:status-changed', payload: s });
  });
  // The last chat on a model closing unloads it. releaseModel, not unloadModel: a model set to "keep loaded" stays.
  nativeHost.setModelReleasedHandler((modelId) => { void engineManager.releaseModel(modelId); });

  // Push a chat its model's state only when it changes.
  const lastState = new Map<string, string>(); // session id -> last pushed signature
  const pushState = (sessionId: string, m: Pick<EngineModel, 'id' | 'state' | 'sizeBytes' | 'loadedBytes' | 'loadExpectedMs' | 'unloadReason'>) => {
    const sig = `${m.id}:${m.state}:${m.loadedBytes ?? ''}:${m.loadExpectedMs ?? ''}:${m.unloadReason ?? ''}`;
    if (lastState.get(sessionId) === sig) return;
    lastState.set(sessionId, sig);
    const full = { sessionId, modelId: m.id, state: m.state, sizeBytes: m.sizeBytes, loadedBytes: m.loadedBytes ?? null, ...(m.loadExpectedMs ? { loadExpectedMs: m.loadExpectedMs } : {}), ...(m.unloadReason ? { unloadReason: m.unloadReason } : {}) };
    publish(sessionId, IPC.NATIVE_MODEL_STATE, full);
  };
  engineManager.on('models-changed', (models: EngineModel[]) => {
    for (const m of models) for (const sessionId of nativeHost.sessionsForModel(m.id)) pushState(sessionId, m);
  });
  // A chat opening on a model whose state is not changing would get no push. A model the engine does not list is a
  // cloud one (shown loaded, which clears the strip), except a local one the first poll has not listed yet.
  function pushCurrentState(sessionId: string, modelId: string, local = false): void {
    const m = engineManager.latestModels()?.find((x) => x.id === modelId);
    if (!m && local) return;
    pushState(sessionId, m ?? { id: modelId, state: 'loaded', sizeBytes: null, loadedBytes: undefined });
  }

  /** Load a local chat's model as it opens, then read the chat's opening in the background so the first reply starts
   *  fast. Local only: a cloud model id sent to the engine booted it and logged a false load error. */
  function warm(sessionId: string, switchedTo?: string): void {
    void nativeHost.localModelForSession(sessionId)
      .then((id) => (id ? engineManager.loadModel(id).then(() => {
        pushCurrentState(sessionId, id, true);
        return nativeHost.prewarmLocal(sessionId);
      }) : switchedTo ? pushCurrentState(sessionId, switchedTo) : undefined))
      .catch(() => { /* benign: engine not installed or boot failed, the first send says so */ });
  }
  nativeHost.on('model-changed', (e: { sessionId: string; model: string }) => {
    publish(e.sessionId, IPC.SESSION_LIVE, { sessionId: e.sessionId, kind: 'model', model: e.model });
    warm(e.sessionId, e.model);
  });

  modelManager.on('download-progress', (p) => {
    send(IPC.MODELS_DOWNLOAD_PROGRESS, p);
    remoteServer?.broadcast({ type: 'models:download-progress', payload: p });
    // A running engine does not see a download the app made until told; without this the model is pickable but fails
    // on first send (picking it retries if this fails).
    if (p.state === 'done') void engineManager.refreshModels().catch(() => { /* benign: the pick-time retry covers it */ });
  });

  return {
    warm,
    forget: (sessionId: string): void => { lastState.delete(sessionId); },
  };
}
