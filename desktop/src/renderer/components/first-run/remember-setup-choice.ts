// What setup leaves behind for the new-chat forms: the assistant the person picked in it, on a model it has.
//
// WHY one place: the forms read three saved things (the default assistant, the last-used model, and the default model from Assistant
// settings), and any of them can be older than this setup.
// The rules:
//  - A provider pressed in setup is the person's own choice and wins, even over a saved model of another provider that still works.
//  - On that provider, a saved model that still works stays; otherwise its first model.
//  - Setup that finished by itself (Claude Code was signed in already) is nobody's choice: a saved one stays, unless it is known not to work
//    any more. Everything can still be in place then, because a full first run looks only at whether its own notes are there (first-run.ts).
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
  if (ended === 'by-itself') { void dropWhatStoppedWorking().catch(() => { /* benign: what was saved stays, and the form says so itself when it cannot start */ }); return; }
  persistRuntimeDefault(ended.runtime);
  void settleSavedModels(ended).catch(() => { /* benign: the form then opens on the saved default model, as it did before */ });
}

type Saved = ModelChoice | null | undefined;
const readDefaultModel = async (): Promise<Saved> => (await api()?.defaults?.get?.())?.startModel;

/** `judged`: the default model the decision was about. WHY read again: a slow list can answer after the person has saved another one. */
async function clearDefaultModel(judged: ModelChoice): Promise<void> {
  if (JSON.stringify(await readDefaultModel()) !== JSON.stringify(judged)) return;
  // WHY null and not undefined: an undefined field is lost on the way to the saved file over a phone's connection.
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
  // WHY the provider is saved before its models are known: with none remembered the form takes the first ready provider, which can be
  // another one. Without a model it takes this provider's first as soon as the list is in (RuntimeBinding).
  if (providerId && loadLastBinding()?.providerId !== providerId) persistLastBinding({ providerId, modelId: '' });
  // WHY before the model list: setup hands over after 1.5 s and the list can take far longer. Only "is this model still offered" needs it.
  let saved = await readDefaultModel().catch(() => null /* benign: not known, so not cleared */);
  if (saved && (saved.runtime !== picked.runtime || ('providerId' in saved && saved.providerId !== providerId))) { await clearDefaultModel(saved); saved = null; }
  if (!providerId) return; // Claude Code and Antigravity pick their own model
  const models = await modelsOf(providerId);
  if (!models.length) return;
  const last = loadLastBinding();
  if (last?.providerId === providerId && !models.includes(last.modelId)) persistLastBinding({ providerId, modelId: models[0] });
  if (saved && 'providerId' in saved && !models.includes(saved.modelId)) await clearDefaultModel(saved);
}

/** Setup found Claude Code signed in: a saved choice that can no longer start gives way to it. Each is judged by itself, so a slow answer about one holds up no other. */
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

/**
 * True only when something says so. No answer, a failed one or an empty list proves nothing, and then the choice is kept.
 * WHY a provider that is listed but not ready, and Antigravity signed out, count as "stopped" (final review M6, weighed 2026-12-21 and
 * kept): this runs only right after setup finished by itself, and the person's first chat must work. A saved choice that cannot start
 * at that moment would open their first chat on an error; Claude Code, which setup just found working, starts. The cost is that a
 * passing state (a key being checked, a sign-in that lapsed) also gives way, and the person picks the other assistant again.
 */
async function stoppedWorking(choice: ModelChoice): Promise<boolean> {
  if ('providerId' in choice) {
    const providers = await Promise.resolve().then(() => api()?.providers?.list?.()).catch(() => null /* benign: not known */);
    // WHY the provider first: that answer is on this computer; the model list can be slow.
    if (Array.isArray(providers) && providers.length && !providers.some((p) => p?.id === choice.providerId && p.ready)) return true;
    const models = choice.modelId ? await modelsOf(choice.providerId) : [];
    return models.length > 0 && !models.includes(choice.modelId);
  }
  if (choice.runtime !== 'antigravity') return false; // Claude Code is what setup just found
  // WHY asked afresh: nothing asks Antigravity at launch, and here it is the person's own saved choice.
  const state = (await api()?.antigravity?.status?.({ refresh: true }))?.state;
  return state === 'signed-out' || state === 'not-installed';
}
