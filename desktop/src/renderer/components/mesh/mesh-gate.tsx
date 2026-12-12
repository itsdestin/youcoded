// The only part of the Mesh screens that is always loaded: two tiny gates that ask ONE cheap question and load the rest only on a yes.
//
// WHY (review F9, performance rule 2): users with the Mesh switched off must not load the QR library, the word list, the bug-report popup or any
// of the Devices screens, and must not pay for them on every render of the app. The answer is asked ONCE per session and remembered (a visiting browser's call is refused by the
// computer, which reads as "off" without a second trip). The screens themselves load lazily after a "yes".
import { lazy, memo, Suspense, useEffect, useState } from 'react';
import { isRemoteMode } from '../../platform';

/** 'failed' = switched on but the engine could not start (`startFailed`): only the Devices row says so (DevicesStartFailed); every other surface treats it as 'off'. */
type Answer = 'on' | 'failed' | 'off';
let asked: Promise<Answer> | null = null;
/** WHY remembered once seen: Remote access is hidden while Devices is on (HideWhenDevicesOn); a later visit to Settings should start from the true answer instead of showing Remote access for a moment first. Only a 'yes' is kept: an "off" may still be wrong in the first minute. */
let knownOn = false;
/** Is the Mesh on? One call per session; any failure, refusal, missing bridge or empty answer is "off" (an answer with nothing in it must not throw: `s?.on`). */
function meshAnswer(): Promise<Answer> {
  if (!asked) {
    const mesh = typeof window === 'undefined' ? undefined : window.claude?.mesh;
    asked = mesh ? mesh.state().then((s): Answer => (s?.on === true ? (s.startFailed ? 'failed' : 'on') : 'off'), (): Answer => 'off') : Promise.resolve<Answer>('off');
  }
  return asked;
}
/** Tests only: forget the remembered answer. */
export function forgetMeshAnswer(): void { asked = null; knownOn = false; }

const Failed = lazy(() => import('./DevicesStartFailed'));
const Row = lazy(() => import('./DevicesFlow').then((m) => ({ default: m.MeshDevicesRow })));
const Notices = lazy(() => import('./DeviceNotices'));
const Chip = lazy(() => import('./WatchChat').then((m) => ({ default: m.DeviceChip })));
const Strip = lazy(() => import('./WatchChat').then((m) => ({ default: m.WatchStrip })));
const CopyStrip = lazy(() => import('./ProjectCopyStrip').then((m) => ({ default: m.ProjectCopyStrip })));
const CopySwitcher = lazy(() => import('./ProjectCopySwitcher'));
const Offer = lazy(() => import('./DevicesFlow').then((m) => ({ default: m.MeshStaleOffer })));

/** How long after the page loaded a "the Mesh is off" answer may still be wrong, and how soon to ask again. WHY: the Mesh starts a little after the window does, so a window that asked in its first moments could be told "off"
 *  and then never ask again, leaving the device chip missing for the whole run. A person with the Mesh really off pays one tiny question at each of these moments, and only in the first minute. */
const RETRY_AT_MS = [4_000, 12_000, 30_000, 60_000];
function useAnswer(wanted: boolean): Answer {
  const [on, setOn] = useState<Answer>(knownOn ? 'on' : 'off');
  useEffect(() => {
    if (!wanted) return undefined;
    let live = true;
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const ask = (step: number): void => {
      void meshAnswer().then((v) => {
        if (!live) return;
        if (v === 'on') { knownOn = true; setOn('on'); return; }
        // WHY it keeps asking while 'failed' (like 'off'): the engine may still come up in the first minute, and the row then turns into the normal one
        if (v === 'failed') setOn('failed');
        if (step < RETRY_AT_MS.length) {
          asked = null; // forget the "off" so the next look really asks
          timers.push(setTimeout(() => ask(step + 1), RETRY_AT_MS[step] - (step > 0 ? RETRY_AT_MS[step - 1] : 0)));
        }
      });
    };
    ask(0);
    return () => { live = false; for (const t of timers) clearTimeout(t); };
  }, [wanted]);
  return on;
}
function useOn(wanted: boolean): boolean { return useAnswer(wanted) === 'on'; }

/** The Settings row's place: draws nothing, and loads nothing, unless the Mesh is on. */
export function MeshRowGate() {
  const a = useAnswer(true);
  return a === 'on' ? <Suspense fallback={null}><Row /></Suspense> : a === 'failed' ? <Suspense fallback={null}><Failed /></Suspense> : null;
}

/** The 30-day popup's place. `active` = Settings is open: the popup is only ever shown there (review F13), never over whatever the person is doing at launch. */
export const MeshStaleGate = memo(function MeshStaleGate({ active }: { active: boolean }) {
  const on = useOn(active);
  return on ? <Suspense fallback={null}><Offer active={active} /></Suspense> : null;
});

/** Tells the person of devices added or removed by another of their devices, in the app's usual floating notice. Draws nothing, and loads nothing, unless the Mesh is on. */
export function MeshNoticeGate() {
  const on = useOn(true);
  return on ? <Suspense fallback={null}><Notices /></Suspense> : null;
}

/** The status bar's device chip place (Destin, watching deck W-1/W-2: right of the model chip). Draws nothing, and loads nothing, unless the Mesh is on. */
export function MeshDeviceChipGate({ sessionId }: { sessionId: string | null }) {
  const on = useOn(true);
  return on ? <Suspense fallback={null}><Chip sessionId={sessionId} /></Suspense> : null;
}

/** The band above the message box for a chat another device runs (Destin, watching deck W-6..W-9). Draws nothing, and loads nothing, unless the Mesh is on. */
export function MeshWatchStripGate({ sessionId }: { sessionId: string | null }) {
  const on = useOn(true);
  return on ? <Suspense fallback={null}><Strip sessionId={sessionId} /></Suspense> : null;
}

/** The strip above the message box while this chat's project copies here. Draws nothing, and loads nothing, unless the Mesh is on. */
export function MeshCopyStripGate({ sessionId }: { sessionId: string | null }) {
  const on = useOn(true);
  return on ? <Suspense fallback={null}><CopyStrip sessionId={sessionId} /></Suspense> : null;
}

/** Follows project copies for the whole window and switches a finished chat to full abilities. Draws nothing, and loads nothing, unless the Mesh is on. */
export function MeshCopySwitchGate() {
  // WHY not in a remote browser or phone (review S3): the switch closes and opens tabs of a computer's chats; only a window that holds the chat runs it
  const on = useOn(!isRemoteMode());
  return on ? <Suspense fallback={null}><CopySwitcher /></Suspense> : null;
}

/** Settings' Remote access entry's place: draws its children unless Devices is on. WHY (DECISIONS §3, "the new system replaces today's remote access inside the apps ... do not show both"): once the Devices row is
 *  there, a second way in beside it would be two answers to one question. With the Mesh off, or failed to start (the row then only says so), Remote access stays exactly as it was. The code behind it is untouched. */
export function HideWhenDevicesOn({ remoteEnabled, children }: { /** Is remote access switched on right now? null = not read yet. WHY: someone who already has it on must keep the control to turn it off (the server keeps running), so it stays while on; it hides only when Devices is on AND remote access is off. */ remoteEnabled: boolean | null; children: React.ReactNode }) {
  const a = useAnswer(true);
  // WHY wait for the first answer when one is coming: without it Remote access drew, then vanished once the Mesh said "on" (a flash). With no bridge there is no answer coming, so it shows at once; an "off"/failed answer then shows it too.
  const bridge = typeof window !== 'undefined' && !!window.claude?.mesh;
  const [settled, setSettled] = useState(knownOn || !bridge);
  useEffect(() => { if (settled) return undefined; let live = true; void meshAnswer().then(() => { if (live) setSettled(true); }); return () => { live = false; }; }, [settled]);
  if (!settled) return null;
  return a === 'on' && remoteEnabled !== true ? null : <>{children}</>;
}
