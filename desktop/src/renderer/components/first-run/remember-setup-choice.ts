// What setup leaves behind for the new-chat forms: the assistant it ended on, with a model that exists.
//
// WHY one place: the forms read three saved things (the default assistant, the last-used model, and the default model from Assistant
// settings), and any of them can still name an assistant from before this setup. Setup appears only when nothing from before works any
// more, so an old answer that disagrees would open the first chat on something that cannot start.
import type { FirstRunState } from '../../../shared/first-run-types';
import { SESSION_DEFAULTS_CHANGED_EVENT } from '../../hooks/useSessionDefaults';
import type { ModelChoice } from '../model/ModelPicker';
import { forgetLastBinding, loadLastBinding, persistLastBinding, persistRuntimeDefault } from '../RuntimeBinding';

type Ended = { runtime: 'claude' } | { runtime: 'antigravity' } | { runtime: 'native'; providerId: string };

/** Null while setup is still going, or when its last step does not say which assistant it was. */
export function setupEndedOn(state: FirstRunState): Ended | null {
  if (state.currentStep !== 'LAUNCH_WIZARD' && state.currentStep !== 'COMPLETE') return null;
  // WHY the named ways in come before `setupProvider`: that field can be left over from an earlier setup.
  if (state.authMode === 'antigravity') return { runtime: 'antigravity' };
  if (state.authMode === 'oauth') return { runtime: 'claude' };
  if (state.authMode === 'chatgpt') return { runtime: 'native', providerId: 'chatgpt' };
  if (state.setupProvider) return { runtime: 'native', providerId: state.setupProvider };
  // Signed in with no way in named: setup found Claude Code already signed in, or took a key for it (first-run.ts detectAll, handleApiKeySubmit).
  return state.authComplete ? { runtime: 'claude' } : null;
}

const api = () => (window as any).claude;

/** Fire and forget: nothing here may hold up the hand-over to the app, so a list or a save that fails is left to the forms. */
export function rememberSetupChoice(ended: Ended): void {
  persistRuntimeDefault(ended.runtime);
  if (!('providerId' in ended)) { // Claude Code and Antigravity pick their own model
    void dropOldDefaultModel(ended, []).catch(() => { /* benign: the form then opens on the old default, as it did before */ });
    return;
  }
  const { providerId } = ended;
  if (loadLastBinding()?.providerId !== providerId) forgetLastBinding(); // with none remembered, the form takes the ready provider's first model
  void Promise.resolve()
    .then(() => api()?.providers?.catalog?.() as Promise<Array<{ id?: string; providerId?: string }>> | undefined)
    .catch(() => undefined /* benign: without a list the form picks by itself */)
    .then((rows) => {
      const models = Array.isArray(rows) ? rows.flatMap((r) => (r?.providerId === providerId && r.id ? [r.id] : [])) : [];
      if (models[0]) persistLastBinding({ providerId, modelId: models[0] });
      return dropOldDefaultModel(ended, models);
    }).catch(() => { /* benign: as above */ });
}

/** `models`: what the provider offers; empty = not known, and then a saved model of that provider is left alone. */
async function dropOldDefaultModel(ended: Ended, models: string[]): Promise<void> {
  const saved = (await api()?.defaults?.get?.())?.startModel as ModelChoice | null | undefined;
  if (!saved) return;
  const stillRight = saved.runtime === ended.runtime
    && (!('providerId' in saved) || !('providerId' in ended) || (saved.providerId === ended.providerId && (!models.length || models.includes(saved.modelId))));
  if (stillRight) return;
  // WHY null and not undefined: an undefined field is lost on the way to the saved file over a phone's connection.
  await api().defaults.set({ startModel: null, startModelLabel: null });
  window.dispatchEvent(new Event(SESSION_DEFAULTS_CHANGED_EVENT));
}
