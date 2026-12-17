// What setup leaves behind for the new-chat forms: the assistant the person picked in it, and no saved model that cannot start.
//
// WHY one place: the forms read three saved things (the default assistant, the last-used model, and the default model from Assistant
// settings), and any of them can be older than this setup.
// Two rules: only a person's own pick changes the default, and a saved model that still works is never cleared or replaced, whoever finished
// setup. Setup can appear with everything still in place: a full first run looks only at whether its own notes are there (first-run.ts).
import type { FirstRunState } from '../../../shared/first-run-types';
import { SESSION_DEFAULTS_CHANGED_EVENT } from '../../hooks/useSessionDefaults';
import type { ModelChoice } from '../model/ModelPicker';
import { normalizeClaudeStatus, unavailableReason, type CatalogRow, type ProviderRow } from '../model/availability';
import { forgetLastBinding, loadLastBinding, persistLastBinding, persistRuntimeDefault } from '../RuntimeBinding';

type Ended = { runtime: 'claude' } | { runtime: 'antigravity' } | { runtime: 'native'; providerId: string };
interface Lists { providers: ProviderRow[]; catalog: CatalogRow[] }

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
  void settleSavedModels(ended).catch(() => { /* benign: what was saved stays, and the form says so itself when it cannot start */ });
}

async function settleSavedModels(ended: Ended): Promise<void> {
  let lists: Promise<Lists> | null = null;
  const read = () => (lists ??= readLists());
  // WHY the last-used model first: the app reads it again when setup hands over, 1.5 s from now.
  if ('providerId' in ended) {
    const known = await read();
    const last = loadLastBinding();
    const stopped = !!last && await noLongerWorks({ runtime: 'native', ...last }, ended, known);
    if (stopped) forgetLastBinding(); // with none remembered, the form takes the ready provider's first model
    const first = known.catalog.find((m) => m.providerId === ended.providerId && m.id);
    if (first && (!last || stopped)) persistLastBinding({ providerId: ended.providerId, modelId: first.id });
  }
  const saved = (await api()?.defaults?.get?.())?.startModel as ModelChoice | null | undefined;
  if (!saved || !await noLongerWorks(saved, ended, await read())) return;
  // WHY null and not undefined: an undefined field is lost on the way to the saved file over a phone's connection.
  await api().defaults.set({ startModel: null, startModelLabel: null });
  window.dispatchEvent(new Event(SESSION_DEFAULTS_CHANGED_EVENT));
}

/** Both lists, each empty when it could not be read. Neither read starts Antigravity. */
async function readLists(): Promise<Lists> {
  const rows = async (name: 'list' | 'catalog') => {
    const answer = await Promise.resolve().then(() => api()?.providers?.[name]?.()).catch(() => null /* benign: not known, see noLongerWorks */);
    return Array.isArray(answer) ? answer : [];
  };
  const [providers, catalog] = await Promise.all([rows('list'), rows('catalog')]);
  return { providers, catalog };
}

/** True only when something says so (the model menu's own judgement). An empty or failed list is not an answer, and proves nothing. */
async function noLongerWorks(choice: ModelChoice, ended: Ended, { providers, catalog }: Lists): Promise<boolean> {
  if ('providerId' in choice) {
    const listed = catalog.some((m) => m.providerId === choice.providerId);
    // Just set up, so ready whatever a provider list read a moment too early says: only its models can rule this one out.
    if ('providerId' in ended && ended.providerId === choice.providerId) return listed && !catalog.some((m) => m.providerId === choice.providerId && m.id === choice.modelId);
    if (!providers.length || (!listed && providers.some((p) => p.id === choice.providerId && p.ready))) return false;
    return unavailableReason(choice, { providers, catalog, claudeStatus: null }) !== null;
  }
  if (choice.runtime === ended.runtime) return false;
  const claudeStatus = choice.runtime === 'claude' ? normalizeClaudeStatus(await Promise.resolve(api()?.claudeCode?.status?.()).catch(() => null /* benign: not known */)) : null;
  return unavailableReason(choice, { providers, catalog, claudeStatus }) !== null;
}
