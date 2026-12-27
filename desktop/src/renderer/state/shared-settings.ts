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

const appearance = (): { get?(): Promise<Record<string, unknown> | null>; set?(p: Record<string, unknown>): unknown; onSync?(cb: (p: Record<string, unknown>) => void): () => void } | undefined => (window as any).claude?.appearance;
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

/** The person changed this setting here (its storage is already written). */
export function shareSetting(at: SharedStorageKey): void {
  if (viewer()) return;
  const value = stored(at);
  if (value !== undefined) appearance()?.set?.({ [SHARED[at].key]: value });
}

function take(prefs: Record<string, unknown>): void {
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

/** Once per window: take what the computer holds, give it what only this screen has, and follow later changes. */
export function startSharedSettings(): () => void {
  const api = appearance();
  if (viewer() || !api?.get) return () => {};
  void api.get().then((prefs) => {
    take(prefs ?? {});
    for (const at of Object.keys(SHARED) as SharedStorageKey[]) {
      const v = stored(at);
      // a switch that is off was never touched: it stays unsent
      if (prefs?.[SHARED[at].key] === undefined && v !== undefined && v !== false) shareSetting(at);
    }
  }).catch(() => {}); // benign: asked again when the window next opens
  return api.onSync?.((p) => take(p ?? {})) ?? (() => {});
}
