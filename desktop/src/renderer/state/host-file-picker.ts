// "Choose a file" on a paired screen: dialog.openFile / openFolder ask here, and <HostFilePicker> draws the menu and window.

export interface HostPick {
  kind: 'files' | 'folder';
  /** What was pressed; the "from where" menu opens beside it. */
  anchor?: Element | null;
  /** This device's own picker. Must run inside the press itself, or the browser refuses to open it. */
  fromDevice?: () => Promise<string[]>;
}
interface Asked extends HostPick { id: number; answer: (paths: string[]) => void }

let current: Asked | null = null;
let asks = 0;
/** Requests handed to this device's own picker. */
const uploading = new WeakSet<Asked>();
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((l) => l());

/** Resolves with the chosen paths on the computer; [] when cancelled. */
export function requestHostPick(pick: HostPick): Promise<string[]> {
  if (current && !uploading.has(current)) current.answer([]);
  // No page to draw it: this device's picker still works.
  if (listeners.size === 0) return pick.fromDevice?.() ?? Promise.resolve([]);
  return new Promise((resolve) => {
    const asked: Asked = {
      ...pick,
      id: ++asks,
      // This device's files may still be uploading when the next request comes: that one keeps waiting for them, off screen.
      fromDevice: pick.fromDevice && (() => { uploading.add(asked); return pick.fromDevice!(); }),
      answer: (paths) => {
        if (current === asked) { current = null; changed(); }
        resolve(paths);
      },
    };
    current = asked;
    changed();
  });
}

export const hostPick = {
  subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; },
  get: () => current,
};
