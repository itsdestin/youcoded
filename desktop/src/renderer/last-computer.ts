// The computer the Android app last used, to go back to after a restart. Address only; the password stays in the app's
// encrypted store (PairedDeviceStore). A separate key from `youcoded-remote-target`, which every Android launch wipes.
const KEY = 'youcoded-last-computer';

export interface LastComputer { host: string; port: number }

export function rememberLastComputer(host: string, port: number): void {
  try { localStorage.setItem(KEY, JSON.stringify({ host, port })); } catch { /* storage blocked: the person picks again */ }
}

export function forgetLastComputer(): void {
  try { localStorage.removeItem(KEY); } catch { /* nothing to forget */ }
}

export function lastComputer(): LastComputer | null {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    return v && typeof v.host === 'string' && typeof v.port === 'number' ? { host: v.host, port: v.port } : null;
  } catch {
    return null;
  }
}
