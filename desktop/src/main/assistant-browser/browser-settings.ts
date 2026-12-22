// The Browser's saved choices, in userData/assistant-browser/preferences.json: per install, because the
// dev and installed apps share config.json and the allowed sites belong to this browser's storage.
// Cached in memory; one process owns the file.
import { atomicWrite } from '../atomic-write';
import { readStoreFileAsync } from '../store-file';
import * as path from 'path';
import { BROWSER_KINDS, type BrowserKind } from './browser-discovery';

import type { BrowserPreferences, BrowserSettingsPatch } from '../../shared/browser-types';
export type { BrowserPreferences, BrowserSettingsPatch } from '../../shared/browser-types';

export const DEFAULT_BROWSER_PREFERENCES: BrowserPreferences = {
  showWindow: false,
  useMyChrome: false,
  preferredBrowser: null,
  alwaysAllowedSites: [],
  alwaysAllowedFormSites: [],
  explainerSeen: false,
};

const MAX_SITES = 500;

/** Validate an untrusted (IPC or hand-edited) value; unknown fields fall back. */
export function sanitizeBrowserPreferences(raw: unknown): BrowserPreferences {
  const r = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const sites = Array.isArray(r.alwaysAllowedSites)
    ? [...new Set(r.alwaysAllowedSites.filter((s): s is string => typeof s === 'string' && isHostName(s)).map((s) => s.toLowerCase()))].slice(0, MAX_SITES)
    : [];
  // WHY a separate list: "may click and type here" must never double as "may submit forms here".
  const formSites = Array.isArray(r.alwaysAllowedFormSites)
    ? [...new Set(r.alwaysAllowedFormSites.filter((s): s is string => typeof s === 'string' && isHostName(s)).map((s) => foldHost(s)))].slice(0, MAX_SITES)
    : [];
  return {
    showWindow: typeof r.showWindow === 'boolean' ? r.showWindow : DEFAULT_BROWSER_PREFERENCES.showWindow,
    useMyChrome: typeof r.useMyChrome === 'boolean' ? r.useMyChrome : DEFAULT_BROWSER_PREFERENCES.useMyChrome,
    preferredBrowser: BROWSER_KINDS.includes(r.preferredBrowser as BrowserKind) ? r.preferredBrowser as BrowserKind : null,
    alwaysAllowedSites: sites,
    alwaysAllowedFormSites: formSites,
    explainerSeen: typeof r.explainerSeen === 'boolean' ? r.explainerSeen : false,
  };
}

/** Lower-case and drop a leading "www." so www.example.com and example.com are one site for form asks. */
// WHY the trailing dots too: shared/site-key.ts (siteKeyFor) drops them, and `example.com.` must be the same site in both lists.
export function foldHost(h: string): string { return h.toLowerCase().replace(/\.+$/, '').replace(/^www\./, ''); }

function isHostName(s: string): boolean {
  return s.length > 0 && s.length <= 253 && /^[A-Za-z0-9.\-:[\]]+$/.test(s);
}


export function validatePatch(patch: unknown): BrowserSettingsPatch {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new TypeError('Browser settings must be an object');
  const p = patch as Record<string, unknown>;
  const out: BrowserSettingsPatch = {};
  for (const k of Object.keys(p)) {
    if (k === 'showWindow' || k === 'useMyChrome' || k === 'explainerSeen') {
      if (typeof p[k] !== 'boolean') throw new TypeError(`${k} must be true or false`);
      out[k] = p[k] as boolean;
    } else if (k === 'preferredBrowser') {
      if (p[k] !== null && !BROWSER_KINDS.includes(p[k] as BrowserKind)) throw new TypeError('Unknown browser');
      out.preferredBrowser = p[k] as BrowserKind | null;
    } else {
      throw new TypeError(`Unknown browser setting: ${k}`);
    }
  }
  return out;
}

export class BrowserSettings {
  private cache: BrowserPreferences | null = null;
  private loading: Promise<BrowserPreferences> | null = null;
  private writing: Promise<void> = Promise.resolve();
  private readonly file: string;

  constructor(rootDir: string) {
    this.file = path.join(rootDir, 'preferences.json');
  }

  /** Defaults when the file cannot be read right now; not cached, so the next read tries again. */
  async read(): Promise<BrowserPreferences> {
    try { return await this.load(); } catch (e) {
      console.warn('[browser-settings] could not read the saved choices:', e);
      return { ...DEFAULT_BROWSER_PREFERENCES };
    }
  }

  // Every change starts here, not from read(): saving on top of stand-in defaults would erase the real file.
  private async load(): Promise<BrowserPreferences> {
    if (this.cache) return this.cache;
    if (!this.loading) {
      this.loading = (async () => {
        this.cache = sanitizeBrowserPreferences(await readStoreFileAsync(this.file));
        return this.cache;
      })().finally(() => { this.loading = null; });
    }
    return this.loading;
  }

  async update(patch: unknown): Promise<BrowserPreferences> {
    const valid = validatePatch(patch);
    return this.write({ ...(await this.load()), ...valid });
  }

  async allowSite(host: string): Promise<BrowserPreferences> {
    const cur = await this.load();
    const h = host.toLowerCase();
    if (cur.alwaysAllowedSites.includes(h)) return cur;
    return this.write({ ...cur, alwaysAllowedSites: [...cur.alwaysAllowedSites, h] });
  }

  async allowFormSite(host: string): Promise<BrowserPreferences> {
    const cur = await this.load();
    const h = foldHost(host);
    if (cur.alwaysAllowedFormSites.includes(h)) return cur;
    return this.write({ ...cur, alwaysAllowedFormSites: [...cur.alwaysAllowedFormSites, h] });
  }

  async removeSite(host: string, form = false): Promise<BrowserPreferences> {
    const cur = await this.load();
    if (form) {
      const f = foldHost(String(host));
      return this.write({ ...cur, alwaysAllowedFormSites: cur.alwaysAllowedFormSites.filter((s) => s !== f) });
    }
    const h = String(host).toLowerCase();
    return this.write({ ...cur, alwaysAllowedSites: cur.alwaysAllowedSites.filter((s) => s !== h) });
  }

  private async write(next: BrowserPreferences): Promise<BrowserPreferences> {
    const clean = sanitizeBrowserPreferences(next);
    this.cache = clean;
    // Serialize writes so a slow earlier write can never land after a later one.
    this.writing = this.writing.catch(() => undefined).then(async () => {
      await atomicWrite(this.file, JSON.stringify(clean, null, 2));
    });
    await this.writing;
    return clean;
  }
}
