// The model a new automation starts on: the one a new chat would use, and Claude only where it can run.
import type { ModelChoice } from '../renderer/components/model/ModelPicker';
import { DEFAULT_AUTOMATION_MODEL, type ProposalContext } from './propose-automation';
import { RECOMMENDED_OPENROUTER_MODELS, chatgptPlanFamily } from './recommended-models';

type Provider = { id: string; type: string; ready: boolean };
type Model = { id: string; providerId: string; label?: string };
type Binding = { providerId: string; modelId: string };

/** A model to open on when the person has named none. Never just the catalog's first row, which can be a costly one:
 *  the last one used, then one with no per-use charge (ChatGPT plan, this computer), then the curated picks. */
export function startingModel<M extends Model>(providers: Provider[], catalog: M[], last: Binding | null): M | undefined {
  const type = new Map(providers.filter((p) => p.ready).map((p) => [p.id, p.type]));
  const usable = catalog.filter((m) => type.has(m.providerId));
  return usable.find((m) => m.providerId === last?.providerId && m.id === last?.modelId)
    ?? usable.find((m) => type.get(m.providerId) === 'chatgpt' && chatgptPlanFamily(m.id))
    ?? usable.find((m) => type.get(m.providerId) === 'local-engine')
    ?? RECOMMENDED_OPENROUTER_MODELS.map((id) => usable.find((m) => m.id === id && type.get(m.providerId) === 'openrouter')).find(Boolean)
    ?? usable[0];
}

export function pickAutomationModel(d: {
  /** The saved "new chats use" model, and the saved Claude alias. */
  startModel?: ModelChoice; claudeAlias?: string;
  claudeUsable: boolean; providers: Provider[]; catalog: Model[];
  /** The last model a chat was started on, and whether new chats open on the app's own models. */
  last: Binding | null; preferNative?: boolean;
}): ProposalContext['model'] {
  const claude = (alias: string): ProposalContext['model'] => {
    const word = alias.replace(/\[.*$/, '');
    return { name: `Claude ${word.charAt(0).toUpperCase()}${word.slice(1)}`, runsOn: { runtime: 'claude', modelId: alias }, subscription: true };
  };
  const native = (m: Model): ProposalContext['model'] => ({
    name: m.label || m.id, runsOn: { runtime: 'native', providerId: m.providerId, modelId: m.id },
    subscription: d.providers.find((p) => p.id === m.providerId)?.type === 'chatgpt',
  });
  const find = (b: Binding | null | undefined) => d.catalog.find((m) => m.providerId === b?.providerId && m.id === b?.modelId
    && d.providers.some((p) => p.id === m.providerId && p.ready));
  const saved = d.startModel;
  if (saved?.runtime === 'claude' && d.claudeUsable) return claude(saved.alias);
  // Automations cannot run on Antigravity, so a default there counts as no choice of model.
  const chosen = saved && 'providerId' in saved ? find(saved) : !saved && d.preferNative ? find(d.last) : undefined;
  if (chosen) return native(chosen);
  if (d.claudeUsable) return claude(d.claudeAlias || 'sonnet');
  const other = startingModel(d.providers, d.catalog, d.last);
  return other ? native(other) : DEFAULT_AUTOMATION_MODEL;
}
