// The four naming channels' bodies (table entries in ipc/session.ts). A `sessionId` is a live desktop id or
// a saved conversation id; storeIdOf resolves the first and passes the second through.
import fs from 'fs';
import path from 'path';
import type { ModelBinding } from '../shared/provider-types';
import type { NativeRuntime } from './create-runtime';
import { checkNamingModel } from './naming-model-check';
import { normalizeManualName } from './conversations/naming-core';
import { sessionProviderFor } from './ipc/session';
import { emitConversationMetaChanged, resolveSessionName, setManualSessionName } from './conversations/service';

export interface NamingOpsDeps {
  runtime: Pick<NativeRuntime, 'namingSettings' | 'modelCatalog' | 'providerRegistry' | 'sessionNamer' | 'queueTitle' | 'publishNamingMode'>;
  /** The id the chat is saved under; null when it ended before it had one. */
  storeIdOf: (sessionId: string) => string | null;
  /** A plain terminal: no conversation, so nothing of it is ever saved. */
  isShell: (sessionId: string) => boolean;
  /** Paint a new name on every screen, under the DESKTOP id the rows are keyed by. */
  onRenamed: (desktopId: string, name: string) => void;
  /** ~/.claude/topics: Claude Code's terminal status line reads a chat's name from here. */
  topicDir: string;
}

export function createSessionNamingOps({ runtime, storeIdOf, isShell, onRenamed, topicDir }: NamingOpsDeps) {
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
    const resolved = storeIdOf(sessionId) ?? sessionId;
    const provider = await sessionProviderFor(resolved);
    const { name, manual } = await resolveSessionName(provider, resolved, String(fallback ?? ''));
    return { title: name, manual };
  };

  // Without this the status line keeps the old automatic name: it never reads the app's store.
  const writeTopic = async (claudeId: string, name: string) => {
    if (!/^[\w-]+$/.test(claudeId)) return; // the id comes from a screen and becomes a file name
    try {
      await fs.promises.mkdir(topicDir, { recursive: true });
      await fs.promises.writeFile(path.join(topicDir, `topic-${claudeId}`), `${name}\n`);
    } catch {
      // benign: the name is saved; only the terminal's status line stays behind
    }
  };

  const rename = async (sessionId: string, title: string) => {
    // A terminal has no conversation: a stored name would become a Resume row that can never be opened.
    if (isShell(sessionId)) {
      const name = normalizeManualName(String(title ?? ''));
      if (!name) return { ok: false, error: 'Enter a name.' };
      onRenamed(sessionId, name);
      return { ok: true, name };
    }
    // The store is keyed by the resolved id, the broadcast by the id the screen asked with; they differ for Claude Code.
    const resolved = storeIdOf(sessionId);
    if (resolved === null) return { ok: false, error: "This session ended before anything was saved, so it can't be renamed." };
    const provider = await sessionProviderFor(resolved);
    // Invalidate before queueing, so an automatic name in flight cannot land after this one.
    sessionNamer.invalidate(sessionId);
    sessionNamer.invalidate(resolved);
    return queueTitle(`${provider}/${resolved}`, async () => {
      try {
        const res = await setManualSessionName(provider, resolved, String(title ?? ''));
        if (!res.ok) return res;
        onRenamed(sessionId, res.name);
        emitConversationMetaChanged();
        if (provider === 'claude') await writeTopic(resolved, res.name);
        return { ok: true, name: res.name };
      } catch (e: any) {
        return { ok: false, error: e?.message || 'The name was not saved.' };
      }
    });
  };

  return { get, set, title, rename };
}
