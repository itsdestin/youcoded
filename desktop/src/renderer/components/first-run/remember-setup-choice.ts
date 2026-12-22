// What setup leaves for the new-chat forms. A provider picked in setup wins over saved choices; its saved model stays
// if still offered. Setup that finished by itself is nobody's choice: saved ones stay unless known not to work
// (the assistant default, last-used model and Assistant-settings default can all predate this setup).
import type { FirstRunState } from '../../../shared/first-run-types';
import { SESSION_DEFAULTS_CHANGED_EVENT } from '../../hooks/useSessionDefaults';
import type { ModelChoice } from '../model/ModelPicker';
import { defaultRuntime, forgetLastBinding, loadLastBinding, persistLastBinding, persistRuntimeDefault } from '../RuntimeBinding';

type Picked = { runtime: 'claude' } | { runtime: 'antigravity' } | { runtime: 'native'; providerId: string };
type Ended = Picked | 'by-itself';

/** The assistant the person picked, or that nobody picked one. Null while setup is still going. */
export function setupEndedOn(state: FirstRunState): Ended | null {
  if (state.currentStep !== 'LAUNCH_WIZARD' && state.currentStep !== 'COMPLETE') return null;
  if (state.authMode === 'none') return state.authComplete ? 'by-itself' : null;
  // The named ways in come first: `setupProvider` can be left over from an earlier setup.
  if (state.authMode === 'antigravity') return { runtime: 'antigravity' };
  if (state.authMode === 'oauth') return { runtime: 'claude' };
  if (state.authMode === 'chatgpt') return { runtime: 'native', providerId: 'chatgpt' };
  if (state.setupProvider) return { runtime: 'native', providerId: state.setupProvider };
  // Signed in with no provider named (a state saved by an older version): Claude Code.
  return state.authComplete ? { runtime: 'claude' } : null;
}

const api = () => (window as any).claude;

/** Fire and forget: nothing here may hold up the hand-over to the app. */
export function rememberSetupChoice(ended: Ended): void {
  if (ended === 'by-itself') { void dropWhatStoppedWorking().catch(() => { /* benign: what was saved stays, and the form says so itself when it cannot start */ }); return; }
  persistRuntimeDefault(ended.runtime);
  void settleSavedModels(ended).catch(() => { /* benign: the form then opens on the saved default model, as it did before */ });
}

type Saved = ModelChoice | null | undefined;
const readDefaultModel = async (): Promise<Saved> => (await api()?.defaults?.get?.())?.startModel;

/** `judged` is the default the decision was about; re-read, as a newer one may have been saved meanwhile. */
async function clearDefaultModel(judged: ModelChoice): Promise<void> {
  if (JSON.stringify(await readDefaultModel()) !== JSON.stringify(judged)) return;
  // null, not undefined: an undefined field is lost over a phone's connection.
  await api().defaults.set({ startModel: null, startModelLabel: null });
  window.dispatchEvent(new Event(SESSION_DEFAULTS_CHANGED_EVENT));
}

/** The ids a provider offers; empty = not known. Can take as long as the internet does. */
async function modelsOf(providerId: string): Promise<string[]> {
  const rows = await Promise.resolve().then(() => api()?.providers?.catalog?.()).catch(() => null /* benign: not known */);
  return Array.isArray(rows) ? rows.flatMap((r) => (r?.providerId === providerId && r.id ? [r.id as string] : [])) : [];
}

async function settleSavedModels(picked: Picked): Promise<void> {
  const providerId = 'providerId' in picked ? picked.providerId : null;
  // Saved before the models are known, or the form takes whichever provider is ready first.
  if (providerId && loadLastBinding()?.providerId !== providerId) persistLastBinding({ providerId, modelId: '' });
  // Before the model list: setup hands over in 1.5 s and the list can take far longer.
  let saved = await readDefaultModel().catch(() => null /* benign: not known, so not cleared */);
  if (saved && (saved.runtime !== picked.runtime || ('providerId' in saved && saved.providerId !== providerId))) { await clearDefaultModel(saved); saved = null; }
  if (!providerId) return; // Claude Code and Antigravity pick their own model
  const models = await modelsOf(providerId);
  if (!models.length) return;
  const last = loadLastBinding();
  if (last?.providerId === providerId && !models.includes(last.modelId)) persistLastBinding({ providerId, modelId: models[0] });
  if (saved && 'providerId' in saved && !models.includes(saved.modelId)) await clearDefaultModel(saved);
}

/** A saved choice that cannot start gives way to Claude Code. Each is judged alone, so a slow one holds up no other. */
async function dropWhatStoppedWorking(): Promise<void> {
  const last = loadLastBinding();
  const byDefault = defaultRuntime();
  await Promise.all([
    (async () => {
      const saved = await readDefaultModel();
      if (saved && await stoppedWorking(saved)) await clearDefaultModel(saved);
    })(),
    (async () => {
      if (byDefault === 'antigravity' && await stoppedWorking({ runtime: 'antigravity' })) persistRuntimeDefault('claude');
    })(),
    (async () => {
      if (!last || !await stoppedWorking({ runtime: 'native', ...last })) return;
      if (JSON.stringify(loadLastBinding()) !== JSON.stringify(last)) return; // another model was used meanwhile
      forgetLastBinding();
      if (byDefault !== 'antigravity') persistRuntimeDefault('claude');
    })(),
  ]);
}

/** True only on evidence; no answer or an empty list keeps the choice. A provider not ready or Antigravity signed out
 *  counts, though it may be passing: this runs as setup finishes, and the first chat must not open on an error. */
async function stoppedWorking(choice: ModelChoice): Promise<boolean> {
  if ('providerId' in choice) {
    const providers = await Promise.resolve().then(() => api()?.providers?.list?.()).catch(() => null /* benign: not known */);
    // Provider first: the model list can be slow.
    if (Array.isArray(providers) && providers.length && !providers.some((p) => p?.id === choice.providerId && p.ready)) return true;
    const models = choice.modelId ? await modelsOf(choice.providerId) : [];
    return models.length > 0 && !models.includes(choice.modelId);
  }
  if (choice.runtime !== 'antigravity') return false; // Claude Code is what setup just found
  // Refresh: nothing asks Antigravity at launch.
  const state = (await api()?.antigravity?.status?.({ refresh: true }))?.state;
  return state === 'signed-out' || state === 'not-installed';
}
