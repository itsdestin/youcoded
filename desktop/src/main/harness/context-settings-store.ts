import { NativeHome } from '../native-home';
import { DEFAULT_CONTEXT_PREFERENCES, type ContextPreferences } from '../../shared/context-preferences';

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function normalize(value: unknown): ContextPreferences {
  const context = record(value);
  return {
    // Keep explicit older choices.
    openrouter: context.openrouter === 'standard' || context.openrouter === 'medium' || context.openrouter === 'long' ? context.openrouter : DEFAULT_CONTEXT_PREFERENCES.openrouter,
    chatgpt: context.chatgpt === 'standard' || context.chatgpt === 'medium' || context.chatgpt === 'long' ? context.chatgpt : DEFAULT_CONTEXT_PREFERENCES.chatgpt,
  };
}

export class ContextSettingsStore {
  constructor(private readonly home: NativeHome) {}

  read(): ContextPreferences {
    return normalize(record(record(this.home.readJson('config.json')).native).context);
  }

  async update(patch: unknown): Promise<ContextPreferences> {
    // Validate and copy before the lock: bad IPC input must not mutate config.
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new TypeError('Context preferences must be an object');
    const validated: Partial<ContextPreferences> = {};
    for (const [key, value] of Object.entries(patch)) {
      if ((key !== 'openrouter' && key !== 'chatgpt') || (value !== 'standard' && value !== 'medium' && value !== 'long')) {
        throw new TypeError('Context preferences accept only openrouter and chatgpt with standard, medium or long');
      }
      validated[key] = value;
    }
    let committed = { ...DEFAULT_CONTEXT_PREFERENCES };
    await this.home.mutateJson('config.json', current => {
      const config = record(current);
      const native = record(config.native);
      // Merge inside the lock so concurrent patches compose. Never touches an active session.
      committed = { ...normalize(native.context), ...validated };
      return { ...config, native: { ...native, context: committed } };
    });
    return committed;
  }
}
