// The four naming channels' bodies (table entries in ipc/session.ts, so a phone's rename passes the same gates): the
// naming preference, and who owns one conversation's name. A `sessionId` is a live desktop id (the session strip) or
// a saved conversation id (the Resume browser); the id map resolves the first and passes the second through.
import type { ModelBinding } from '../shared/provider-types';
import type { NativeRuntime } from './create-runtime';
import { checkNamingModel } from './naming-model-check';
import { sessionProviderFor } from './ipc/session';
import { emitConversationMetaChanged, resolveSessionName, setManualSessionName } from './conversations/service';

export interface NamingOpsDeps {
  runtime: Pick<NativeRuntime, 'namingSettings' | 'modelCatalog' | 'providerRegistry' | 'sessionNamer' | 'queueTitle' | 'publishNamingMode'>;
  sessionIdMap: Map<string, string>;
  /** Paint a new name on every screen, under the DESKTOP id the rows are keyed by. */
  onRenamed: (desktopId: string, name: string) => void;
}

export function createSessionNamingOps({ runtime, sessionIdMap, onRenamed }: NamingOpsDeps) {
  const { namingSettings, modelCatalog, providerRegistry, sessionNamer, queueTitle, publishNamingMode } = runtime;

  const get = async () => {
    const prefs = namingSettings.read();
    // Stored as a binding, not the picker's shape, so a picker change cannot reinterpret what is on disk.
    return {
      mode: prefs.mode,
      model: prefs.model
        ? { runtime: 'native' as const, providerId: prefs.model.providerId, modelId: prefs.model.modelId }
        : null,
    };
  };

  const set = async (value: unknown) => {
    const v = (value && typeof value === 'object' ? value : {}) as { mode?: unknown; model?: unknown };
    const choice = v.model as { runtime?: string; providerId?: string; modelId?: string } | null | undefined;
    try {
      let model: ModelBinding | null = null;
      if (choice && choice.providerId && choice.modelId) {
        // Naming runs through the provider registry, so a Claude-runtime model could never run.
        if (choice.runtime !== 'native') {
          return { ok: false, error: 'Pick a model from a provider you have set up.' };
        }
        // A model not in the list, or a list that fails to load, is refused: never swapped or stored unchecked.
        const problem = await checkNamingModel(async () => modelCatalog.get(await providerRegistry.list()), { providerId: choice.providerId, modelId: choice.modelId });
        if (problem) return { ok: false, error: problem };
        model = { providerId: choice.providerId, modelId: choice.modelId };
      }
      await namingSettings.update({ mode: v.mode, model });
      publishNamingMode();
      sessionNamer.invalidateAll(); // a name generated under the old setting must not land now
      return { ok: true };
    } catch (e: any) {
      return { ok: false, error: e?.message || 'Your naming settings were not saved.' };
    }
  };

  const title = async (sessionId: string, fallback: string) => {
    const resolved = sessionIdMap.get(sessionId) || sessionId;
    const provider = await sessionProviderFor(resolved);
    const { name, manual } = await resolveSessionName(provider, resolved, String(fallback ?? ''));
    return { title: name, manual };
  };

  const rename = async (sessionId: string, title: string) => {
    const resolved = sessionIdMap.get(sessionId) || sessionId;
    // The store is keyed by the resolved id, the broadcast by the desktop id; they differ for Claude Code.
    const desktopId = sessionIdMap.has(sessionId) ? sessionId : resolved;
    const provider = await sessionProviderFor(resolved);
    // Invalidate before queueing, so an automatic name in flight cannot land after this one.
    sessionNamer.invalidate(sessionId);
    sessionNamer.invalidate(resolved);
    return queueTitle(`${provider}/${resolved}`, async () => {
      try {
        const res = await setManualSessionName(provider, resolved, String(title ?? ''));
        if (!res.ok) return res;
        onRenamed(desktopId, res.name);
        emitConversationMetaChanged();
        return { ok: true, name: res.name };
      } catch (e: any) {
        return { ok: false, error: e?.message || 'The name was not saved.' };
      }
    });
  };

  return { get, set, title, rename };
}
