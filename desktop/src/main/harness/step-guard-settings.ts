import { NativeHome } from '../native-home';
import { normalizeSpendPause } from '../../shared/spend-pause';

const CONFIG_FILE = 'config.json';

export function normalizeStepGuard(value: unknown): number | null {
  // Fail closed to unset: stale config must not interrupt a long session.
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

export class StepGuardSettings {
  constructor(private readonly home: NativeHome) {}

  read(): number | null {
    return normalizeStepGuard(this.readNative('stepGuard'));
  }

  readSpendPause(): number | null {
    return normalizeSpendPause(this.readNative('spendPause'));
  }

  /** The Full auto automatic check. On unless switched off; off is Full auto exactly as before it. */
  readAutoCheck(): boolean {
    return this.readNative('autoCheck') !== false;
  }

  async updateAutoCheck(on: boolean): Promise<boolean> {
    await this.writeNative('autoCheck', on ? null : false);
    return on;
  }

  private readNative(key: string): unknown {
    const config = this.home.readJson(CONFIG_FILE);
    if (!config || typeof config !== 'object') return null;
    const native = (config as { native?: unknown }).native;
    if (!native || typeof native !== 'object') return null;
    return (native as Record<string, unknown>)[key];
  }

  async update(value: unknown): Promise<number | null> {
    // Validate first so bad IPC cannot clear a valid preference.
    if (value !== null && normalizeStepGuard(value) === null) {
      throw new TypeError('Step guard must be null or a positive safe integer');
    }
    return this.writeNative('stepGuard', normalizeStepGuard(value));
  }

  async updateSpendPause(value: unknown): Promise<number | null> {
    if (value !== null && normalizeSpendPause(value) === null) {
      throw new TypeError('Spending pause must be null or a dollar amount of at least 0.01');
    }
    return this.writeNative('spendPause', normalizeSpendPause(value));
  }

  private async writeNative<T extends number | false>(key: string, next: T | null): Promise<T | null> {
    await this.home.mutateJson(CONFIG_FILE, (current) => {
      const config = current && typeof current === 'object'
        ? { ...(current as Record<string, unknown>) }
        : { v: 1 } as Record<string, unknown>;
      const native = config.native && typeof config.native === 'object'
        ? { ...(config.native as Record<string, unknown>) }
        : {};
      if (next === null) delete native[key];
      else native[key] = next;
      config.native = native;
      return config;
    });
    return next;
  }
}
