// What setup leaves behind for the new-chat forms: the assistant the person picked in it, on a model it has.
//
// WHY one place: the forms read three saved things (the default assistant, the last-used model, and the default model from Assistant
// settings), and any of them can be older than this setup.
// The rules:
//  - A provider pressed in setup is the person's own choice and wins, even over a saved model of another provider that still works.
//  - On that provider, a saved model that still works stays; otherwise its first model.
//  - Setup that finished by itself is nobody's choice: nothing saved is touched. It can appear with everything still in place, because a
//    full first run looks only at whether its own notes are there (first-run.ts).
import type { FirstRunState } from '../../../shared/first-run-types';
import { SESSION_DEFAULTS_CHANGED_EVENT } from '../../hooks/useSessionDefaults';
import type { ModelChoice } from '../model/ModelPicker';
import { loadLastBinding, persistLastBinding, persistRuntimeDefault } from '../RuntimeBinding';

type Ended = { runtime: 'claude' } | { runtime: 'antigravity' } | { runtime: 'native'; providerId: string };

/** The assistant the person picked. Null while setup is still going, and when it finished by itself (Claude Code was signed in already). */
export function setupEndedOn(state: FirstRunState): Ended | null {
  if (state.currentStep !== 'LAUNCH_WIZARD' && state.currentStep !== 'COMPLETE') return null;
  if (state.authMode === 'none') return null;
  // WHY the named ways in come before `setupProvider`: that field can be left over from an earlier setup.
  if (state.authMode === 'antigravity') return { runtime: 'antigravity' };
  if (state.authMode === 'oauth') return { runtime: 'claude' };
  if (state.authMode === 'chatgpt') return { runtime: 'native', providerId: 'chatgpt' };
  if (state.setupProvider) return { runtime: 'native', providerId: state.setupProvider };
  // A key with no provider named is one for Claude Code (first-run.ts handleApiKeySubmit).
  return state.authComplete ? { runtime: 'claude' } : null;
}

const api = () => (window as any).claude;

/** Fire and forget: nothing here may hold up the hand-over to the app, so a list or a save that fails is left to the forms. */
export function rememberSetupChoice(ended: Ended): void {
  persistRuntimeDefault(ended.runtime);
  void settleSavedModels(ended).catch(() => { /* benign: the form then opens on the saved default model, as it did before */ });
}

async function settleSavedModels(ended: Ended): Promise<void> {
  let models: string[] = []; // what the picked provider offers; empty = not known (Claude Code and Antigravity pick their own)
  if ('providerId' in ended) {
    const { providerId } = ended;
    // WHY the provider is saved before its models are known: with none remembered the form takes the first ready provider, which can be
    // another one. Without a model it takes this provider's first as soon as the list is in (RuntimeBinding).
    if (loadLastBinding()?.providerId !== providerId) persistLastBinding({ providerId, modelId: '' });
    const rows = await Promise.resolve().then(() => api()?.providers?.catalog?.()).catch(() => null /* benign: not known */);
    models = Array.isArray(rows) ? rows.flatMap((r) => (r?.providerId === providerId && r.id ? [r.id as string] : [])) : [];
    if (models[0] && !models.includes(loadLastBinding()?.modelId ?? '')) persistLastBinding({ providerId, modelId: models[0] });
  }
  const saved = (await api()?.defaults?.get?.())?.startModel as ModelChoice | null | undefined;
  if (!saved) return;
  const ofThisChoice = saved.runtime === ended.runtime
    && (!('providerId' in saved) || !('providerId' in ended) || (saved.providerId === ended.providerId && (!models.length || models.includes(saved.modelId))));
  if (ofThisChoice) return;
  // WHY null and not undefined: an undefined field is lost on the way to the saved file over a phone's connection.
  await api().defaults.set({ startModel: null, startModelLabel: null });
  window.dispatchEvent(new Event(SESSION_DEFAULTS_CHANGED_EVENT));
}
