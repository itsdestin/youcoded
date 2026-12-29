// The only part of the Mesh screens that is always loaded: two tiny gates that ask ONE cheap question and load the rest only on a yes.
//
// WHY (review F9, performance rule 2): users with the Mesh switched off must not load the QR library, the word list, the bug-report popup or any
// of the Devices screens, and must not pay for them on every render of the app. The answer is asked ONCE per session and remembered (a visiting browser's call is refused by the
// computer, which reads as "off" without a second trip). The screens themselves load lazily after a "yes".
import { lazy, memo, Suspense, useEffect, useState, type ReactNode } from 'react';
import type { NewSessionFormState } from '../NewSessionForm';
import { isRemoteMode } from '../../platform';

/** 'failed' = switched on but the engine could not start (`startFailed`): only the Devices row says so (DevicesStartFailed); every other surface treats it as 'off'. */
type Answer = 'on' | 'failed' | 'off';
let asked: Promise<Answer> | null = null;
/** Is the Mesh on? One call per session; any failure, refusal, missing bridge or empty answer is "off" (an answer with nothing in it must not throw: `s?.on`). */
function meshAnswer(): Promise<Answer> {
  if (!asked) {
    const mesh = typeof window === 'undefined' ? undefined : window.claude?.mesh;
    asked = mesh ? mesh.state().then((s): Answer => (s?.on === true ? (s.startFailed ? 'failed' : 'on') : 'off'), (): Answer => 'off') : Promise.resolve<Answer>('off');
  }
  return asked;
}
/** Tests only: forget the remembered answer. */
export function forgetMeshAnswer(): void { asked = null; }

const Runs = lazy(() => import('./RunsOn'));
const Failed = lazy(() => import('./DevicesStartFailed'));
const Row = lazy(() => import('./DevicesFlow').then((m) => ({ default: m.MeshDevicesRow })));
const Notices = lazy(() => import('./DeviceNotices'));
const UpdateOthers = lazy(() => import('./UpdateOthersBar'));
const Chip = lazy(() => import('./WatchChat').then((m) => ({ default: m.DeviceChip })));
const Strip = lazy(() => import('./WatchChat').then((m) => ({ default: m.WatchStrip })));
const Ask = lazy(() => import('./ContinueAsk'));
const CopyStrip = lazy(() => import('./ProjectCopyStrip').then((m) => ({ default: m.ProjectCopyStrip })));
const CopySwitcher = lazy(() => import('./ProjectCopySwitcher'));
const Offer = lazy(() => import('./DevicesFlow').then((m) => ({ default: m.MeshStaleOffer })));

/** How long after the page loaded a "the Mesh is off" answer may still be wrong, and how soon to ask again. WHY: the Mesh starts a little after the window does, so a window that asked in its first moments could be told "off"
 *  and then never ask again, leaving the device chip missing for the whole run. A person with the Mesh really off pays one tiny question at each of these moments, and only in the first minute. */
const RETRY_AT_MS = [4_000, 12_000, 30_000, 60_000];
function useAnswer(wanted: boolean): Answer {
  const [on, setOn] = useState<Answer>('off');
  useEffect(() => {
    if (!wanted) return undefined;
    let live = true;
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const ask = (step: number): void => {
      void meshAnswer().then((v) => {
        if (!live) return;
        if (v === 'on') { setOn('on'); return; }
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
export function useMeshOn(wanted: boolean): boolean { return useAnswer(wanted) === 'on'; }

/** The Settings row's place: draws nothing, and loads nothing, unless the Mesh is on. */
export function MeshRowGate() {
  const a = useAnswer(true);
  return a === 'on' ? <Suspense fallback={null}><Row /></Suspense> : a === 'failed' ? <Suspense fallback={null}><Failed /></Suspense> : null;
}

/** The 30-day popup's place. `active` = Settings is open: the popup is only ever shown there (review F13), never over whatever the person is doing at launch. */
export const MeshStaleGate = memo(function MeshStaleGate({ active }: { active: boolean }) {
  const on = useMeshOn(active);
  return on ? <Suspense fallback={null}><Offer active={active} /></Suspense> : null;
});

/** Tells the person of devices added or removed by another of their devices, in the app's usual floating notice. Draws nothing, and loads nothing, unless the Mesh is on. */
export function MeshNoticeGate() {
  const on = useMeshOn(true);
  return on ? <Suspense fallback={null}><Notices /></Suspense> : null;
}

/** Above the message box, in its own room (never over anything). Draws nothing, and loads nothing, unless the Mesh is on. */
export function MeshUpdateOthersGate() {
  const on = useMeshOn(true);
  return on ? <Suspense fallback={null}><UpdateOthers /></Suspense> : null;
}

/** The status bar's device chip place (Destin, watching deck W-1/W-2: right of the model chip). Draws nothing, and loads nothing, unless the Mesh is on. */
export function MeshDeviceChipGate({ sessionId, runtime }: { sessionId: string | null; runtime?: string }) {
  const on = useMeshOn(true);
  return on ? <Suspense fallback={null}><Chip sessionId={sessionId} runtime={runtime} /></Suspense> : null;
}

/** "Continue this chat here?" for an open chat that takes nothing. Loads nothing unless the Mesh is on. */
export function MeshContinueAskGate() {
  const on = useMeshOn(true);
  return on ? <Suspense fallback={null}><Ask /></Suspense> : null;
}

/** The band above the message box for a chat another device runs (Destin, watching deck W-6..W-9). Draws nothing, and loads nothing, unless the Mesh is on. */
export function MeshWatchStripGate({ sessionId }: { sessionId: string | null }) {
  const on = useMeshOn(true);
  return on ? <Suspense fallback={null}><Strip sessionId={sessionId} /></Suspense> : null;
}

/** The strip above the message box while this chat's project copies here. Draws nothing, and loads nothing, unless the Mesh is on. */
export function MeshCopyStripGate({ sessionId }: { sessionId: string | null }) {
  const on = useMeshOn(true);
  return on ? <Suspense fallback={null}><CopyStrip sessionId={sessionId} /></Suspense> : null;
}

/** Follows project copies for the whole window and switches a finished chat to full abilities. Draws nothing, and loads nothing, unless the Mesh is on. */
export function MeshCopySwitchGate() {
  // WHY not in a remote browser or phone (review S3): the switch closes and opens tabs of a computer's chats; only a window that holds the chat runs it
  const on = useMeshOn(!isRemoteMode());
  return on ? <Suspense fallback={null}><CopySwitcher /></Suspense> : null;
}

/** "Runs on" above the new-chat form's rows. With the Mesh off, exactly the rows it was given. */
export function MeshRunsOn({ form, children }: { form: NewSessionFormState; children: ReactNode }) {
  const on = useMeshOn(true);
  return on ? <Suspense fallback={children}><Runs form={form}>{children}</Runs></Suspense> : <>{children}</>;
}
