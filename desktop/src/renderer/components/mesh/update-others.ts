// Once, after the update: which other devices of the old GitHub sync still have to be updated (old and new do not sync together).
// Which of them already were cannot be known, so a device is left out only once it is paired.
import { announce } from '../../utils/announce';
import { isRemoteMode } from '../../platform';

const TOLD = 'youcoded.told-to-update-others';
/** Devices not seen for longer are likely gone. */
const SEEN_WITHIN_MS = 60 * 24 * 3600_000;

const list = (names: string[]): string => (names.length < 2 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

export async function tellToUpdateOthers(): Promise<void> {
  if (isRemoteMode() || localStorage.getItem(TOLD)) return;
  const state = await window.claude.mesh?.state?.();
  if (!state?.on || state.startFailed || state.switchBlocked) return;
  const known = (await window.claude.syncSpaces?.listDevices?.()) ?? [];
  // Without knowing which row is this device, it could be named as one to update.
  if (!known.some((d) => d.self)) return;
  const others = known.filter((d) => !d.self && d.lastSeen > Date.now() - SEEN_WITHIN_MS);
  if (others.length === 0 || localStorage.getItem(TOLD)) return;
  localStorage.setItem(TOLD, '1');
  const paired = new Set((state.devices ?? []).map((d) => d.name.toLowerCase()));
  const names = [...new Set(others.map((d) => d.name).filter((n) => !paired.has(n.toLowerCase())))];
  if (names.length === 0) return;
  // DRAFT words, not yet approved.
  announce(`Also update YouCoded on ${list(names)}. Chats and files sync again once ${names.length > 1 ? 'they are' : 'it is'} updated and paired.`, { untilClosed: true });
}
