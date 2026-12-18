import { NativeHome } from '../native-home';

const CONFIG_FILE = 'config.json';

/** WHY an env override: the same task has to run with the setting on and off for
 *  testing without clicking through Settings. "0"/"off"/"false" or "1"/"on"/"true". */
function envOverride(): boolean | null {
  const v = process.env.YOUCODED_REMEMBER_THINKING?.trim().toLowerCase();
  if (v === '0' || v === 'off' || v === 'false') return false;
  if (v === '1' || v === 'on' || v === 'true') return true;
  return null;
}

/** "Remember the model's thinking" (Settings → Assistant). Default ON.
 *  Stored in config.json under `native.rememberThinking`, beside the step guard.
 *  `read()` hits the file every call on purpose: the session asks at request time,
 *  so flipping the setting takes effect on the very next request of a running chat. */
export class ThinkingMemorySettings {
  constructor(private readonly home: NativeHome) {}

  read(): boolean {
    const forced = envOverride();
    if (forced !== null) return forced;
    const config = this.home.readJson(CONFIG_FILE);
    const native = config && typeof config === 'object' ? (config as { native?: unknown }).native : undefined;
    const value = native && typeof native === 'object' ? (native as { rememberThinking?: unknown }).rememberThinking : undefined;
    // WHY only an explicit false turns it off: stale or hand-edited junk must not silently disable it.
    return value !== false;
  }

  async update(value: unknown): Promise<boolean> {
    if (typeof value !== 'boolean') throw new TypeError('Remember thinking must be true or false');
    await this.home.mutateJson(CONFIG_FILE, (current) => {
      const config = current && typeof current === 'object'
        ? { ...(current as Record<string, unknown>) } : { v: 1 } as Record<string, unknown>;
      const native = config.native && typeof config.native === 'object'
        ? { ...(config.native as Record<string, unknown>) } : {};
      if (value) delete native.rememberThinking; else native.rememberThinking = false;
      config.native = native;
      return config;
    });
    return value;
  }
}
