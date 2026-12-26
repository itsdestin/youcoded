// Shared set-up for the model-picker tests: one fake `window.claude`, one in-memory favourites store, and the few
// ways a person drives the list (open it, type in the search box) and reads it (which models are listed, in what order).
import { vi } from 'vitest';
import { fireEvent, screen } from '@testing-library/react';
import { DESKTOP_WINDOW_CAPABILITIES } from '../../src/shared/capabilities';

/** What the pretend computer answers with. Tests change it between steps ("a model finished downloading"). */
export const world: { providers: any[]; catalog: any[] } = { providers: [], catalog: [] };

let store: Record<string, string> = {};
const favoriteStorage = {
  getItem: (key: string) => store[key] ?? null,
  setItem: (key: string, value: string) => { store[key] = value; },
  removeItem: (key: string) => { delete store[key]; },
  clear: () => { store = {}; },
};

/** Empty world, empty favourites, no bridge. Call from beforeEach. */
export function resetWorld() {
  store = {};
  world.providers = [];
  world.catalog = [];
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: favoriteStorage });
  delete (window as any).claude;
}

type BridgeOptions = {
  capabilities?: typeof DESKTOP_WINDOW_CAPABILITIES;
  list?: ReturnType<typeof vi.fn>;
  catalog?: ReturnType<typeof vi.fn>;
  refreshCatalog?: ReturnType<typeof vi.fn>;
  /** Present only for a native-session popup. */
  native?: object;
};

/** Installs the fake `window.claude` and returns handles for the things a test watches: how often the catalog was
 *  asked for, and the download-progress subscription. */
export function installBridge(options: BridgeOptions = {}) {
  let subscribers: Array<(p: any) => void> = [];
  let unsubscribes = 0;
  const list = options.list ?? vi.fn(async () => world.providers);
  const catalog = options.catalog ?? vi.fn(async () => world.catalog);
  (window as any).claude = {
    capabilities: options.capabilities ?? DESKTOP_WINDOW_CAPABILITIES,
    providers: { list, catalog, ...(options.refreshCatalog ? { refreshCatalog: options.refreshCatalog } : {}) },
    models: {
      onDownloadProgress: (cb: (p: any) => void) => {
        subscribers.push(cb);
        return () => { unsubscribes += 1; subscribers = subscribers.filter((s) => s !== cb); };
      },
    },
    ...(options.native ? { native: options.native } : {}),
  };
  return {
    list,
    catalog,
    catalogCalls: () => catalog.mock.calls.length,
    listening: () => subscribers.length,
    unsubscribed: () => unsubscribes,
    /** The download-progress push the Local Models screen also listens to. */
    pushDownload: (state: string) => subscribers.forEach((cb) => cb({ downloadId: 'd1', state })),
  };
}

export const openPanel = async () => fireEvent.click(await screen.findByRole('button', { name: /^Model:/ }));
export const searchBox = () => screen.findByLabelText('Search all models');
export async function typeSearch(query: string) {
  fireEvent.change(await searchBox(), { target: { value: query } });
}

/** Every model row in the open list (the favourite stars are separate buttons and carry no source). */
export function modelRows(): HTMLButtonElement[] {
  const panel = document.querySelector('[data-model-picker-portal]') ?? document.body;
  return [...panel.querySelectorAll('button')].filter((b) => b.textContent?.includes(' · ')) as HTMLButtonElement[];
}
/** The model names in list order (what a person reads top to bottom), without the source after the dot. */
export const rowNames = () => modelRows().map((b) => (b.textContent ?? '').split(' · ')[0].replace(/\s+/g, ' ').trim());
export const rowFor = (name: string) => modelRows().find((b) => (b.textContent ?? '').startsWith(name));
