// Update settings, in the `updates` section of ~/.youcoded/config.json. The dev instance and the installed
// app share that file, so writes go through NativeHome's locked mutateJson.
//
// Beta "unset" is not "off": someone who installed a beta must keep being offered betas (/releases/latest
// hides pre-releases), so unset follows the running build.
import fs from 'fs';
import path from 'path';
import { NativeHome } from './native-home';
import { isPreRelease } from './update-release-status';

const CONFIG_FILE = 'config.json';

export interface UpdatePreferences {
  /** null = never chosen. The running build decides — see resolveBetaChannel. */
  betaChannel: boolean | null;
  /** Download and install on quit. Absent or unreadable ⇒ true. */
  autoInstall: boolean;
}

export const DEFAULT_UPDATE_PREFERENCES: UpdatePreferences = { betaChannel: null, autoInstall: true };

function parsePreferences(config: unknown): UpdatePreferences {
  const section = config && typeof config === 'object'
    ? (config as { updates?: unknown }).updates : null;
  if (!section || typeof section !== 'object') return { ...DEFAULT_UPDATE_PREFERENCES };
  const s = section as { betaChannel?: unknown; autoInstall?: unknown };
  return {
    // A garbled value is not a choice: fall back to what a fresh install does.
    betaChannel: typeof s.betaChannel === 'boolean' ? s.betaChannel : null,
    autoInstall: typeof s.autoInstall === 'boolean' ? s.autoInstall : true,
  };
}

export function resolveBetaChannel(saved: boolean | null, runningVersion: string): boolean {
  return saved ?? isPreRelease(runningVersion);
}

export class UpdateSettings {
  constructor(private readonly home: NativeHome) {}

  read(): UpdatePreferences {
    return parsePreferences(this.home.readJson(CONFIG_FILE));
  }

  /** Async read for check and quit paths. Only a missing file gives defaults; other failures REJECT
   *  so automatic installs are never silently re-enabled. */
  async readAsync(): Promise<UpdatePreferences> {
    let raw: string;
    try {
      raw = await fs.promises.readFile(path.join(this.home.root, CONFIG_FILE), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return { ...DEFAULT_UPDATE_PREFERENCES };
      throw e;
    }
    return parsePreferences(JSON.parse(raw));
  }

  resolve(runningVersion: string): boolean {
    return resolveBetaChannel(this.read().betaChannel, runningVersion);
  }

  async setBetaChannel(value: unknown): Promise<void> {
    if (typeof value !== 'boolean') throw new TypeError('Beta channel must be true or false');
    await this.writeUpdatesKey('betaChannel', value);
  }

  async setAutoInstall(value: unknown): Promise<void> {
    if (typeof value !== 'boolean') throw new TypeError('Install updates automatically must be true or false');
    await this.writeUpdatesKey('autoInstall', value);
  }

  // Locked, and keeps every other key.
  private async writeUpdatesKey(key: 'betaChannel' | 'autoInstall', value: boolean): Promise<void> {
    await this.home.mutateJson(CONFIG_FILE, (current) => {
      const config = current && typeof current === 'object'
        ? { ...(current as Record<string, unknown>) }
        : { v: 1 } as Record<string, unknown>;
      const updates = config.updates && typeof config.updates === 'object'
        ? { ...(config.updates as Record<string, unknown>) }
        : {};
      updates[key] = value;
      config.updates = updates;
      return config;
    });
  }
}
