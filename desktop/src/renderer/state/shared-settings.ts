// Settings this screen keeps in its own storage that are the same on all a person's devices. Each is mirrored into the appearance
// file, which main syncs (main/synced-prefs). A screen keeps reading its own storage; it calls shareSetting after saving.
const SHARED = {
  'youcoded-statusbar-widgets': { key: 'statusbarWidgets', kind: 'json' },
  'youcoded-close-prompt-disabled': { key: 'closePromptOff', kind: 'flag' },
  'youcoded.projectView.showHidden': { key: 'showHiddenFiles', kind: 'flag' },
  'youcoded.projectView.fileView': { key: 'fileView', kind: 'text' },
  'youcoded-model-favorites': { key: 'modelFavorites', kind: 'json' },
  'youcoded-hidden-makers': { key: 'hiddenMakers', kind: 'json' },
} as const;
export type SharedStorageKey = keyof typeof SHARED;

/** Sent on `window` when a setting arrived from another window or device; `detail` is its storage key. */
export const SHARED_SETTING_EVENT = 'youcoded:shared-setting';

const appearance = (): { set?(p: Record<string, unknown>): unknown } | undefined => (window as any).claude?.appearance;
// WHY not a browser that is only looking at a computer: its own screen's choices are not that computer's.
const viewer = (): boolean => (window as any).__PLATFORM__ === 'browser';

function stored(at: SharedStorageKey): unknown {
  let raw: string | null;
  try { raw = localStorage.getItem(at); } catch { return undefined; }
  const { kind } = SHARED[at];
  if (kind === 'flag') return raw === '1';
  if (raw === null) return undefined;
  if (kind === 'text') return raw;
  try { return JSON.parse(raw); } catch { return undefined; }
}

/** Calls back when this setting was changed by another window or device. */
export function onSharedSetting(at: SharedStorageKey, fn: () => void): () => void {
  const heard = (e: Event) => { if ((e as CustomEvent).detail === at) fn(); };
  window.addEventListener(SHARED_SETTING_EVENT, heard);
  return () => window.removeEventListener(SHARED_SETTING_EVENT, heard);
}

/** The person changed this setting here (its storage is already written). */
export function shareSetting(at: SharedStorageKey): void {
  if (viewer()) return;
  const value = stored(at);
  if (value !== undefined) appearance()?.set?.({ [SHARED[at].key]: value });
}

/** Another window or device saved something: keep it in this screen's storage. */
export function takeSharedSettings(prefs: Record<string, unknown>): void {
  if (viewer()) return;
  for (const at of Object.keys(SHARED) as SharedStorageKey[]) {
    const { key, kind } = SHARED[at];
    const v = prefs[key];
    if (v === undefined || JSON.stringify(v) === JSON.stringify(stored(at))) continue;
    try {
      if (kind === 'flag') { if (v === true) localStorage.setItem(at, '1'); else localStorage.removeItem(at); } else localStorage.setItem(at, kind === 'text' ? String(v) : JSON.stringify(v));
    } catch { continue; /* benign: storage refused; this screen keeps what it has */ }
    window.dispatchEvent(new CustomEvent(SHARED_SETTING_EVENT, { detail: at }));
  }
}

/** At a window's start, with what the computer holds: take it, and give the computer what only this screen has. */
export function meetSharedSettings(prefs: Record<string, unknown> | null): void {
  if (viewer()) return;
  takeSharedSettings(prefs ?? {});
  for (const at of Object.keys(SHARED) as SharedStorageKey[]) {
    const v = stored(at);
    // a switch that is off was never touched: it stays unsent
    if (prefs?.[SHARED[at].key] === undefined && v !== undefined && v !== false) shareSetting(at);
  }
}
