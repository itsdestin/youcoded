// Each chat's context size and thinking level: held in memory, saved per chat, and described for the model popup.
import { log } from '../logger';
import { trackWrite } from './tracked-write';
import type { ModelBinding } from '../../shared/provider-types';
import type { SessionContext } from '../../shared/types';
import type { NativeHome } from '../native-home';
import { ContextSizeStore } from './context-size-store';
import { EffortStore } from './reasoning/store';
import { planFor } from './reasoning/wire';
import { clampLevel } from './reasoning/effort';
import type { SessionReasoningWiring } from './reasoning/session-policy';
import type { ChatEffort, EffortChoices, ReasoningFacts } from '../../shared/reasoning-types';
import { CONTEXT_MODE_NOMINAL, type ContextMode } from '../../shared/context-preferences';
import type { ProfileProviderType } from './capability-profile';

export class ChatModelSettings {
  // ChatGPT/OpenRouter chats only.
  private contextModes = new Map<string, ContextMode>();
  private contextSizes?: ContextSizeStore;
  // Absent = Auto. Helpers read their parent's.
  private effortFor = new Map<string, ChatEffort>();
  private efforts?: EffortStore;
  // Loaded once per model, because the session record is built synchronously.
  private reasoningFacts = new Map<string, ReasoningFacts | null>();
  private contextSizeWrites = new Set<Promise<void>>(); // size saves still in flight; resume waits for them
  private effortWrites = new Set<Promise<void>>(); // thinking-level saves still in flight; resume waits for them too

  constructor(
    nativeHome: NativeHome | undefined,
    private readonly isLive: (sessionId: string) => boolean,
    private readonly lookup: (binding: ModelBinding) => Promise<ReasoningFacts | null>,
    /** The chat's model popup is out of date. */
    private readonly onChoicesChanged: (sessionId: string) => void = () => {},
  ) {
    this.contextSizes = nativeHome ? new ContextSizeStore(nativeHome) : undefined;
    this.efforts = nativeHome ? new EffortStore(nativeHome) : undefined;
  }

  contextMode(sessionId: string): ContextMode | undefined { return this.contextModes.get(sessionId); }

  /** In memory only; null drops it. */
  holdContextMode(sessionId: string, mode: ContextMode | null): void {
    if (mode) this.contextModes.set(sessionId, mode); else this.contextModes.delete(sessionId);
  }

  savedContextMode(sessionId: string): ContextMode | null { return this.contextSizes?.get(sessionId) ?? null; }

  /** Waits for saves still in flight, so a quick reopen does not read the old values. */
  async savesSettled(): Promise<void> {
    if (this.contextSizeWrites.size) await Promise.all([...this.contextSizeWrites]);
    if (this.effortWrites.size) await Promise.all([...this.effortWrites]);
  }

  forget(sessionId: string): void {
    this.contextModes.delete(sessionId);
    this.effortFor.delete(sessionId);
  }

  /** Keeps a chat's size in memory and saves it when it differs from `saved` (disk's value). */
  rememberContextMode(sessionId: string, mode: ContextMode | undefined, saved: ContextMode | null): void {
    if (!mode) return;
    this.contextModes.set(sessionId, mode);
    if (mode === saved) return;
    if (!this.contextSizes) return;
    trackWrite(this.contextSizeWrites, this.contextSizes.set(sessionId, () => this.contextModes.get(sessionId) ?? mode)).catch((err) => {
      log('WARN', 'NativeSessionHost', 'could not save the chat\u2019s context size; a reopen will start from the default', { sessionId, error: String(err) });
    });
  }

  private effortOf(sessionId: string): ChatEffort {
    const known = this.effortFor.get(sessionId);
    if (known) return known;
    const saved = this.efforts?.get(sessionId) ?? 'auto';
    // Cached only while live: a helper outliving its parent would otherwise put the entry back.
    if (this.isLive(sessionId)) this.effortFor.set(sessionId, saved);
    return saved;
  }

  /** The model's facts and this chat's current choice, read at request time. A helper passes its parent's id. */
  reasoningWiring(ownerId: string): SessionReasoningWiring {
    return {
      factsFor: (binding) => this.loadReasoningFacts(binding),
      chatEffort: () => this.effortOf(ownerId),
      onLevelsLearned: (binding, levels) => {
        const key = `${binding.providerId}\u0000${binding.modelId}`;
        const facts = this.reasoningFacts.get(key);
        if (!facts) return;
        // Held until restart, for every chat on this model: offering a level that was refused and would be
        // swapped for another says something untrue about what is sent.
        this.reasoningFacts.set(key, { ...facts, levels });
        this.onChoicesChanged(ownerId);
      },
    };
  }

  async loadReasoningFacts(binding: ModelBinding): Promise<ReasoningFacts | null> {
    const key = `${binding.providerId}\u0000${binding.modelId}`;
    const cached = this.reasoningFacts.get(key);
    if (cached) return cached;
    let facts: ReasoningFacts | null = null;
    try { facts = await this.lookup(binding); } catch { facts = null; }
    // "Not said" may only mean the catalog has not loaded, so it is not cached.
    if (facts) this.reasoningFacts.set(key, facts);
    return facts;
  }

  /** The picker's Effort row. `chosen` is what is actually sent (clamped to the model); the saved choice is kept. */
  effortInfo(sessionId: string, b: ModelBinding): EffortChoices | null {
    const facts = this.reasoningFacts.get(`${b.providerId}\u0000${b.modelId}`);
    const saved = this.effortOf(sessionId);
    // Unknown model: nothing is sent, so nothing is claimed.
    if (!facts) return { chosen: 'auto', levels: [], canTurnOff: false };
    const plan = planFor(facts, saved);
    // "auto" shows as the provider's default level; a plain on/off model keeps "auto".
    const chosen: ChatEffort = plan.kind === 'off' ? 'off' : plan.kind === 'level' ? plan.level
      : facts.defaultsOff && facts.canTurnOff ? 'off'
      : facts.defaultLevel && facts.levels.length > 0 ? clampLevel(facts.defaultLevel, facts.levels) : 'auto';
    return { chosen, levels: facts.levels, canTurnOff: facts.canTurnOff };
  }

  /** Applies at the next step and is saved. Unsupported levels are clamped by the request. */
  chooseEffort(sessionId: string, effort: ChatEffort): void {
    this.effortFor.set(sessionId, effort);
    if (this.efforts) trackWrite(this.effortWrites, this.efforts.set(sessionId, () => this.effortFor.get(sessionId) ?? effort)).catch((err) => {
      log('WARN', 'NativeSessionHost', 'could not save the chat\u2019s thinking level; a reopen will start on the model\u2019s default', { sessionId, error: String(err) });
    });
  }

  /** The Context popup's facts. `capped`: the model holds less than the size picked. `local` and `fixed` sizes are not
   *  chosen here. */
  contextSizeInfo(sessionId: string, type: ProfileProviderType | undefined, window: number | null): SessionContext['contextSize'] {
    const mode = this.contextModes.get(sessionId);
    if (type === 'local-engine') return { kind: 'local' };
    if (!mode || (type !== 'chatgpt' && type !== 'openrouter')) return { kind: 'fixed' };
    return { kind: 'chosen', mode, capped: window != null && window < CONTEXT_MODE_NOMINAL[mode] };
  }
}
