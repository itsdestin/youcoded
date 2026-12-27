// desktop/src/main/naming-settings.ts
//
// The session-naming mode and the AI naming model, in ~/.youcoded/config.json `naming`. Written through
// NativeHome.mutateJson because the dev and installed apps share the file. The model is deliberately
// per-machine (providerId is device-local), so it must not sync.
import path from 'node:path';
import { NativeHome } from './native-home';
import { notePrefsChanged } from './synced-prefs/bus';
import type { ModelBinding } from '../shared/provider-types';

const CONFIG_FILE = 'config.json';

/** Off: never generate or update (manual rename still works). Basic: quote the opening request, no model
 *  call. AI: ask a model on the 1 / 3 / every-25 schedule. */
type NamingMode = 'off' | 'basic' | 'ai';

export interface NamingPreferences {
  mode: NamingMode;
  /** null = use the conversation's own model. Only meaningful in AI mode. */
  model: ModelBinding | null;
}

/** Basic by default: free, so no surprise provider charge. */
export const DEFAULT_NAMING: NamingPreferences = { mode: 'basic', model: null };

const MODES: ReadonlySet<string> = new Set(['off', 'basic', 'ai']);

function normalizeMode(value: unknown): NamingMode | null {
  return typeof value === 'string' && MODES.has(value) ? (value as NamingMode) : null;
}

function normalizeBinding(value: unknown): ModelBinding | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as { providerId?: unknown; modelId?: unknown };
  if (typeof v.providerId !== 'string' || !v.providerId) return null;
  if (typeof v.modelId !== 'string' || !v.modelId) return null;
  return { providerId: v.providerId, modelId: v.modelId };
}

export class NamingSettings {
  constructor(private readonly home: NativeHome) {}

  get file(): string { return path.join(this.home.root, CONFIG_FILE); }

  read(): NamingPreferences {
    const config = this.home.readJson(CONFIG_FILE);
    const section = config && typeof config === 'object'
      ? (config as { naming?: unknown }).naming : null;
    if (!section || typeof section !== 'object') return { ...DEFAULT_NAMING };
    const s = section as { mode?: unknown; model?: unknown };
    // Unknown mode falls back to the default, never silently to Off.
    return { mode: normalizeMode(s.mode) ?? DEFAULT_NAMING.mode, model: normalizeBinding(s.model) };
  }

  async update(value: unknown): Promise<NamingPreferences> {
    // Validate before mutating: fail at the IPC boundary, never half-apply.
    const v = (value && typeof value === 'object' ? value : {}) as { mode?: unknown; model?: unknown };
    const mode = normalizeMode(v.mode);
    if (!mode) throw new TypeError('Session naming mode must be off, basic or ai');
    // Unusable binding means "conversation model": never invent a provider to bill.
    const model = normalizeBinding(v.model);
    const next: NamingPreferences = { mode, model };
    await this.home.mutateJson(CONFIG_FILE, (current) => {
      const config = current && typeof current === 'object'
        ? { ...(current as Record<string, unknown>) }
        : { v: 1 } as Record<string, unknown>;
      config.naming = model ? { mode, model } : { mode };
      return config;
    });
    notePrefsChanged();
    return next;
  }
}
