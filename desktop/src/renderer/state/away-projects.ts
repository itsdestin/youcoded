// The projects kept on the person's other devices (not on this one), as the Projects screen lists them, and what a row or the page does with one.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { MeshOtherProject } from '../../shared/mesh-devices-types';

/** How often the list is asked again while someone is looking: a device can come on, and a copy can finish with no event. */
const AGAIN_MS = 5_000;

/** `null` = not answered yet (a device with no projects of its own shows nothing until then). Off (`on` false) is an empty list, asking nothing. */
export function useAwayProjects(on: boolean, poll: boolean, reload: unknown): MeshOtherProject[] | null {
  const [away, setAway] = useState<MeshOtherProject[] | null>(null);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const ask = useCallback(() => {
    const call = window.claude?.mesh?.otherProjects;
    if (!call) { setAway([]); return; }
    // WHY a failed ask keeps what was known: the next one is seconds away, and no row is better than a made-up one
    void call().then((list) => { if (live.current) setAway(Array.isArray(list) ? list : []); }, () => { if (live.current) setAway((was) => was ?? []); });
  }, []);
  useEffect(() => { if (on) ask(); }, [on, ask, reload]);
  useEffect(() => {
    if (!on || !poll) return undefined;
    const t = setInterval(ask, AGAIN_MS);
    return () => clearInterval(t);
  }, [on, poll, ask]);
  return on ? away : [];
}

/** The devices a project is on, for "Only on …". */
export function awayDevices(p: MeshOtherProject): string {
  const names = p.devices.map((d) => d.name);
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0] ?? '';
}
