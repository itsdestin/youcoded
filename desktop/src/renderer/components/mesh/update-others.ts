// After the update: which other devices of the old GitHub sync still have to be updated (old and new do not sync together).
// Which of them already were cannot be known, so a device is left out only once it is paired.
import { useEffect, useState } from 'react';
import { isRemoteMode } from '../../platform';
import { isWorkbenchMode } from '../../workbench-mode';
import { followMeshState } from './mesh-state';
import type { MeshState } from '../../../shared/mesh-devices-types';

/** Devices not seen for longer are likely gone. */
const SEEN_WITHIN_MS = 60 * 24 * 3600_000;
const list = (names: string[]): string => (names.length < 2 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);
// DRAFT words, not yet approved.
const sentence = (names: string[]): string => `Also update YouCoded on ${list(names)}. Chats and files sync again once ${names.length > 1 ? 'they are' : 'it is'} updated and paired.`;

/** The sentence while it still applies, else null. `given`: a screen that already follows the state passes it on. */
export function useStillToUpdate(given?: MeshState | null): string | null {
  const [followed, setFollowed] = useState<MeshState | undefined>(undefined);
  const [text, setText] = useState<string | null>(null);
  // (the practice app shows it on its own screens only)
  const off = isRemoteMode() || (isWorkbenchMode() && new URLSearchParams(location.search).get('updateOthers') !== '1');
  const own = given === undefined && !off;
  useEffect(() => (own ? followMeshState(setFollowed) : undefined), [own]);
  const state = given === undefined ? followed : given;
  useEffect(() => {
    if (off || !state?.on || state.startFailed || state.switchBlocked) { setText(null); return undefined; }
    let live = true;
    void (async () => {
      const known = (await window.claude.syncSpaces?.listDevices?.()) ?? [];
      // without knowing which row is this device, it could be named as one to update
      if (!known.some((d) => d.self)) return;
      const paired = new Set((state.devices ?? []).map((d) => d.name.toLowerCase()));
      const names = [...new Set(known.filter((d) => !d.self && d.lastSeen > Date.now() - SEEN_WITHIN_MS && !paired.has(d.name.toLowerCase())).map((d) => d.name))];
      if (live) setText(names.length ? sentence(names) : null);
    })().catch((cause) => console.warn("[mesh] couldn't check which devices still need the update:", cause instanceof Error ? cause.message : cause));
    return () => { live = false; };
  }, [off, state]);
  return text;
}
