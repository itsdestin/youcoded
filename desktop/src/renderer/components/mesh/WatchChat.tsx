// WatchChat.tsx — what a chat shows when it RUNS on one of the person's other devices (Mesh "Chats on every device", watching deck W-1..W-9, chats-3 O-2).
// Two pieces, both built only from the app's own shared parts (nothing here is a look-alike):
//   * DeviceChip: the status-bar chip naming the device the chat runs on, drawn exactly like the bar's other chips.
//   * WatchStrip: the thin StatusStrip above the message box (dot, one short line, button at the right) the way "isn't downloaded yet · Resume download" is drawn;
//     "Continue here" runs the engine's takeover and shows the standard busy strip, then the standard error box with Try again if it fails.
// WHY lazy: mesh-gate.tsx loads this file only when the Mesh is on, so a person with it off loads none of it (review F9).
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, StatusStrip } from '../ui';
import { BugReportPopup } from '../development/BugReportPopup';
import { useWatchState, type WatchState } from '../../state/watch-state';
import { useNotSent, clearNotSent } from '../../state/watch-not-sent';
import { claudeAliasForModelId } from '../../../shared/model-ids';
import type { MeshAck, MeshContinueResult, MeshDeviceRow, MeshResumeTarget } from '../../../shared/mesh-devices-types';
import { MonitorIcon } from './MonitorIcon';
import { FailureNotice } from './DevicesViews';
import { watchWords as T, deviceLabel } from './mesh-words';

const bridge = () => (typeof window === 'undefined' ? undefined : window.claude?.mesh);

/** The person's devices, asked once on mount and again whenever `again` changes (a watched chat's state moved). null = not asked yet or the Mesh is not answering. */
function useDevices(again: unknown): MeshDeviceRow[] | null {
  const [rows, setRows] = useState<MeshDeviceRow[] | null>(null);
  useEffect(() => {
    let live = true;
    const b = bridge();
    if (!b) return undefined;
    // WHY a failed or empty read is "no devices": a host that cannot answer has nothing to name, and the chip would rather hide than guess a name.
    void b.state().then((s) => { if (live) setRows(s?.on && s.inSet ? (s.devices ?? []) : null); }, () => { if (live) setRows(null); });
    return () => { live = false; };
  }, [again]);
  return rows;
}

/** Paired with at least one OTHER device that has finished joining (Destin: "shows for every chat once this device is paired with at least one other"). */
const pairedWithOthers = (rows: MeshDeviceRow[] | null): boolean => !!rows && rows.some((d) => !d.isThis && !d.pending);

/**
 * The device chip: monitor icon + the name of the device the chat runs on; "Phone (offline)" when that device is off.
 * Destin, watching deck W-1/W-2: "directly to the right of the model chip", phone and computer. Same recipe as the model chip (bg-panel, edge-dim, rounded-sm).
 * SEAM: a menu of the person's devices is being designed (W-3: "a menu of my devices that lets me change and view what is hosted where"). Until it is approved this is a plain
 * `span`, not a button, so nothing invites a tap that does nothing. The menu replaces this span with the trigger; the label logic above it stays.
 */
export function DeviceChip({ sessionId }: { sessionId: string | null }) {
  const watch = useWatchState(sessionId);
  const rows = useDevices(watch?.state);
  if (!sessionId || !pairedWithOthers(rows)) return null;
  const host = watch ? rows!.find((d) => d.id === watch.hostDevice) : rows!.find((d) => d.isThis);
  const name = host?.name ?? T.otherDevice;
  const off = watch?.state === 'host-offline';
  // WHY the shared rule: the Resume rows name devices the same way ("This computer" for this device, "(offline)" beside a device that is off).
  const label = deviceLabel({ name, isThis: !watch, offline: off });
  return (
    <span data-device-chip="" className="flex items-center gap-1.5 px-1.5 py-0.5 rounded-sm bg-panel border border-edge-dim max-w-[14rem]" aria-label={watch ? `This chat runs on ${name}${off ? ', which is offline' : ''}` : 'This chat runs on this device'}>
      <MonitorIcon />
      <span className="truncate min-w-0">{label}</span>
    </span>
  );
}

/** A state that has lasted this long is worth saying; a connection that opens in a blink never flashes a strip (the chat is usable while it opens). */
const CONNECTING_SHOWS_AFTER_MS = 1500;
function useDelayed(on: boolean, ms: number): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!on) { setShown(false); return undefined; }
    const t = window.setTimeout(() => setShown(true), ms);
    return () => window.clearTimeout(t);
  }, [on, ms]);
  return on && shown;
}

/**
 * Resume a chat that is this device's now, through the app's own resume (App.tsx handleResumeSession, the call the Resume list makes), under the id the engine gave,
 * with the chat's own last model. `replace` is the watched copy; App closes it once the local chat is up. Resolves to whether the local chat started.
 */
function resumeHere(claudeSessionId: string, t: MeshResumeTarget, replace: string): Promise<boolean> {
  return new Promise((resolve) => {
    window.dispatchEvent(new CustomEvent('youcoded:resume-session', { detail: {
      claudeSessionId, projectSlug: t.projectSlug, projectPath: t.projectPath, provider: t.provider,
      model: t.provider === 'claude' && t.model ? (claudeAliasForModelId(t.model) ?? undefined) : undefined,
      replaceSessionId: replace, onResult: resolve,
    } }));
  });
}

type Doing = { kind: 'busy' } | { kind: 'failed'; ack: Extract<MeshContinueResult, { ok: false }> } | { kind: 'done' } | null;

/** The band above the message box for a watched chat. Draws nothing when everything is normal (live, or not a watched chat). */
export function WatchStrip({ sessionId }: { sessionId: string | null }) {
  const watch = useWatchState(sessionId);
  // WHY split: a chat this device runs itself must cost nothing here, so the part that asks for the device list only exists for a watched chat.
  return watch && sessionId ? <WatchStripBody sessionId={sessionId} watch={watch} /> : null;
}

function WatchStripBody({ sessionId, watch }: { sessionId: string; watch: WatchState }) {
  const notSent = useNotSent(sessionId);
  const rows = useDevices(watch?.state);
  const [doing, setDoing] = useState<Doing>(null);
  const [report, setReport] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  // A chat that came back live (or a different chat) leaves nothing to say; the note about an unsent message goes with it.
  useEffect(() => { if (watch?.state === 'live' && sessionId) clearNotSent(sessionId); }, [watch?.state, sessionId]);
  const connectingShown = useDelayed(watch?.state === 'connecting', CONNECTING_SHOWS_AFTER_MS);

  const version = watch?.version;
  const continueHere = useCallback(async () => {
    const b = bridge();
    if (!b || !version) return;
    setDoing({ kind: 'busy' });
    let ack: MeshContinueResult;
    // WHY a thrown call is the engine's plain 'error': no cause is known, so none is named (docs/error-message-standards.md).
    try { ack = await b.continueHere({ version }); } catch { ack = { ok: false, failure: { reason: 'error' } }; }
    if (!alive.current) return;
    if (!ack.ok) { setDoing({ kind: 'failed', ack }); return; }
    if (sessionId) clearNotSent(sessionId);
    // WHY the window switches here (not just a sentence): the chat now runs on this device, so it is resumed locally exactly like a chat picked in Resume, and the watched copy is closed in its place.
    // With no project folder named there is nothing to resume in: say so plainly rather than claim a switch that did not happen.
    if (!ack.resume || !sessionId) { setDoing({ kind: 'failed', ack: { ok: false, failure: { reason: 'error' } } }); return; }
    const switched = await resumeHere(ack.sessionId, ack.resume, sessionId);
    if (!alive.current) return;
    // A resume that did not start has already raised the app's own "Couldn't resume" notice with Try again; the strip goes back to offering Continue here (a second press just resumes, the chat is already this device's).
    setDoing(switched ? { kind: 'done' } : null);
  }, [version, sessionId]);

  const host = rows?.find((d) => d.id === watch.hostDevice)?.name ?? T.otherDevice;
  const wrap = (node: React.ReactNode) => <div className="px-2 sm:px-3 pb-1.5" data-watch-strip="">{node}</div>;
  const button = <Button variant="primary" size="sm" className="shrink-0" onClick={() => void continueHere()}>{T.continueHere}</Button>;

  if (doing?.kind === 'busy') return wrap(<StatusStrip tone="busy">{T.continuing}</StatusStrip>);
  if (doing?.kind === 'failed') {
    return wrap(<>
      <FailureNotice failure={doing.ack.failure} onRetry={() => void continueHere()} onReport={() => setReport(true)} />
      <BugReportPopup open={report} onClose={() => setReport(false)} context={{ surface: 'Chat on another device' }} />
    </>);
  }
  if (doing?.kind === 'done') return wrap(<StatusStrip tone="ok">{T.continued}</StatusStrip>);

  const s = watch.state;
  // A message that did not go because the device dropped is the most specific thing to say, so it speaks before the general "is offline".
  if (notSent && s !== 'live') {
    if (notSent === 'host-offline') return wrap(<StatusStrip tone="warn" action={button}>{T.notSent(host)}</StatusStrip>);
    if (notSent === 'connecting') return wrap(<StatusStrip tone="warn">{T.stillConnecting(host)}</StatusStrip>);
    // WHY no button and no claim for 'no-answer': the device may well have got it; only "did not confirm" is known.
    if (notSent === 'no-answer') return wrap(<StatusStrip tone="warn">{T.notConfirmed(host)}</StatusStrip>);
  }
  if (s === 'host-offline') return wrap(<StatusStrip tone="warn" action={button}>{T.offline(host)}</StatusStrip>);
  if (s === 'update-needed') return wrap(<StatusStrip tone="warn">{T.updateNeeded}</StatusStrip>);
  if (s === 'not-hosted' || s === 'gone') return wrap(<StatusStrip tone="idle">{T.closed(host)}</StatusStrip>);
  if (s === 'connecting' && connectingShown) return wrap(<StatusStrip tone="busy">{T.connecting(host)}</StatusStrip>);
  return null;
}
