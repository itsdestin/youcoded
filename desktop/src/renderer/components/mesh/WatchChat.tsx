// WatchChat.tsx — what a chat shows when it RUNS on one of the person's other devices (Mesh "Chats on every device", watching deck W-1..W-9, chats-3 O-2).
// Two pieces, both built only from the app's own shared parts (nothing here is a look-alike):
//   * DeviceChip: the status-bar chip naming the device the chat runs on, drawn exactly like the bar's other chips.
//   * WatchStrip: the thin StatusStrip above the message box (dot, one short line, button at the right) the way "isn't downloaded yet · Resume download" is drawn;
//     "Continue here" runs the engine's takeover and shows the standard busy strip, then the standard error box with Try again if it fails.
// WHY lazy: mesh-gate.tsx loads this file only when the Mesh is on, so a person with it off loads none of it (review F9).
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Menu, MenuRadioItem, StatusStrip } from '../ui';
import { BugReportPopup } from '../development/BugReportPopup';
import { useWatchState, type WatchState } from '../../state/watch-state';
import { useNotSent, clearNotSent } from '../../state/watch-not-sent';
import type { MeshContinueResult, MeshDeviceRow } from '../../../shared/mesh-devices-types';
import { MonitorIcon } from './MonitorIcon';
import { FailureNotice } from './DevicesViews';
import { watchWords as T, moveWords as M, deviceLabel } from './mesh-words';
import { MoveDialog, resumeHere } from './MoveChat';
import { TalkOnlyOfferFlow, type OfferTarget } from './TalkOnlyOffer';
import { reportContinueFailure } from './continue-failure';
import { requestOpenDevices } from './open-devices';
import { useScreenOpen } from '../../shoot-mode';

const bridge = () => (typeof window === 'undefined' ? undefined : window.claude?.mesh);

/** The person's devices, asked once on mount and again whenever `again` changes (a watched chat's state moved). null = not asked yet or the Mesh is not answering. */
function useDevices(again: unknown): MeshDeviceRow[] | null {
  const [rows, setRows] = useState<MeshDeviceRow[] | null>(null);
  useEffect(() => {
    let live = true;
    const b = bridge();
    if (!b) return undefined;
    // WHY a failed or empty read is "no devices": a host that cannot answer has nothing to name, and the chip would rather hide than guess a name.
    const ask = (): void => { void b.state().then((s) => { if (live) setRows(s?.on && s.inSet ? (s.devices ?? []) : null); }, () => { if (live) setRows(null); }); };
    ask();
    // WHY also on the app's poke (a device added or removed, a chat moved): the chip's list was read once and kept saying the old devices until something else about the chat changed.
    const off = b.onNoticesChanged?.(ask);
    return () => { live = false; off?.(); };
  }, [again]);
  return rows;
}

/** Paired with at least one OTHER device that has finished joining (Destin: "shows for every chat once this device is paired with at least one other"). */
const pairedWithOthers = (rows: MeshDeviceRow[] | null): boolean => !!rows && rows.some((d) => !d.isThis && !d.pending);

/**
 * The device chip: monitor icon + the name of the device the chat runs on; "Phone (offline)" when that device is off. Tapping it opens the menu of the person's devices
 * (watching deck 2, T-3 pick a): every paired device is a row, the one the chat runs on is the chosen row, any other device that is ON can be picked, one that is OFF is greyed
 * "(offline)" and cannot, and the last row after the tapered line is "Manage devices…". Picking asks first (MoveChat.tsx: what the move would cost, if anything).
 * Destin, watching deck W-1/W-2: "directly to the right of the model chip", phone and computer. Same recipe as the model chip (bg-panel, edge-dim, rounded-sm).
 * WHY the shared `Menu` (T-3b: "the highlight on the device rows looks janky/inconsistent with other menus. look at corner margins"): the rows, the hover, the chosen row and the panel's
 * margins are the shared ones, not a drawing of our own. It opens ABOVE the chip (`side="up"`): the bar is at the foot of the window.
 */
export function DeviceChip({ sessionId }: { sessionId: string | null }) {
  const watch = useWatchState(sessionId);
  const [open, setOpen] = useState(false);
  const rows = useDevices(`${watch?.state ?? ''}|${open}`); // WHY `open`: opening the menu asks again, so a device that came on or went off since the chip was drawn is shown as it is now
  const [picked, setPicked] = useState<MeshDeviceRow | null>(null);
  // photo-only build: `shoot` opens the move popup by name, for the first device the chat is not on that is on (this one first, for a chat on another device)
  useScreenOpen('chat/mesh-move-confirm', () => { const t = rows?.find((d) => !d.pending && (d.isThis || d.online) && d.id !== (watch ? watch.hostDevice : rows.find((x) => x.isThis)?.id)); if (t) setPicked(t); });
  if (!sessionId || !pairedWithOthers(rows)) return null;
  const host = watch ? rows!.find((d) => d.id === watch.hostDevice) : rows!.find((d) => d.isThis);
  const name = host?.name ?? T.otherDevice;
  const off = watch?.state === 'host-offline';
  // WHY the shared rule: the Resume rows name devices the same way ("This computer" for this device, "(offline)" beside a device that is off).
  const label = deviceLabel({ name, isThis: !watch, offline: off });
  const paired = rows!.filter((d) => !d.pending);
  return (
    <>
      <Menu open={open} onOpenChange={setOpen} side="up" label={M.menuLabel} className="min-w-56"
        trigger={(
          <button type="button" data-device-chip="" onClick={() => setOpen((o) => !o)} aria-haspopup="menu" aria-expanded={open}
            className="flex items-center gap-1.5 px-1.5 py-0.5 rounded-sm bg-panel border border-edge-dim cursor-pointer hover:border-edge hover:bg-inset transition-colors max-w-[14rem]"
            aria-label={watch ? `This chat runs on ${name}${off ? ', which is offline' : ''}. Devices` : 'This chat runs on this device. Devices'}>
            <MonitorIcon />
            <span className="truncate min-w-0">{label}</span>
          </button>
        )}>
        {paired.map((d) => {
          const here = d.id === host?.id;
          // A device that is off cannot be picked; this device is "on" for itself.
          const on = d.isThis || d.online;
          return (
            <MenuRadioItem key={d.id} checked={here} showCurrent disabled={!on && !here} onSelect={() => { if (!here) setPicked(d); }}>
              <span className="flex items-center gap-1.5 min-w-0"><MonitorIcon /><span className="truncate">{deviceLabel({ name: d.name, isThis: d.isThis, offline: !on })}</span></span>
            </MenuRadioItem>
          );
        })}
        {/* WHY the tapered line: guide "an action at the foot of a pick list is separated from the choices by the tapered line". */}
        <div aria-hidden className="h-px mx-2 my-1" style={{ background: 'linear-gradient(to right, transparent, var(--edge-card) 8%, var(--edge-card) 92%, transparent)' }} />
        <MenuRadioItem checked={false} showCurrent onSelect={requestOpenDevices}><span className="block text-center text-fg-muted">{M.manage}</span></MenuRadioItem>
      </Menu>
      {picked && <MoveDialog sessionId={sessionId} watch={watch} devices={rows!} target={picked} onClose={() => setPicked(null)} />}
    </>
  );
}

/** A state that has lasted this long is worth saying; a connection that opens in a blink never flashes a strip (the chat is usable while it opens). */
const CONNECTING_SHOWS_AFTER_MS = 1500;
const BUSY_SHOWS_AFTER_MS = 300;
function useDelayed(on: boolean, ms: number): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!on) { setShown(false); return undefined; }
    const t = window.setTimeout(() => setShown(true), ms);
    return () => window.clearTimeout(t);
  }, [on, ms]);
  return on && shown;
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
  const [offer, setOffer] = useState<OfferTarget | null>(null);
  const [atConfirm, setAtConfirm] = useState(false);
  const [report, setReport] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  // A chat that came back live (or a different chat) leaves nothing to say; the note about an unsent message goes with it.
  useEffect(() => { if (watch?.state === 'live' && sessionId) clearNotSent(sessionId); }, [watch?.state, sessionId]);
  const connectingShown = useDelayed(watch?.state === 'connecting', CONNECTING_SHOWS_AFTER_MS);
  // WHY a short wait shows no bar (Destin: a bar for a blink is noise): the takeover is normally quick, so the busy line appears only if it lasts past 300 ms; until then the strip stays as it was with its button off.
  const busyShown = useDelayed(doing?.kind === 'busy', BUSY_SHOWS_AFTER_MS);

  const version = watch?.version;
  const continueHere = useCallback(async () => {
    const b = bridge();
    if (!b || !version) return;
    setDoing({ kind: 'busy' });
    let ack: MeshContinueResult;
    // WHY a thrown call is the engine's plain 'error': no cause is known, so none is named (docs/error-message-standards.md).
    try { ack = await b.continueHere({ version }); } catch { ack = { ok: false, failure: { reason: 'error' } }; }
    if (!alive.current) return;
    // WHY the offer instead of a failure (owner deck mesh-sync-talk-only-offer): a chat whose project is not on this device can still continue here; the person is asked, and Cancel changes nothing
    if (!ack.ok && ack.failure.reason === 'project-missing') { setDoing(null); setOffer({ version }); return; }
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
  // the engine started the chat here itself: the watched copy is closed in its place (a plain close of the watch; nothing is told to the other devices), and the new chat appears as any started chat does
  const offerStarted = useCallback(() => { if (sessionId) { clearNotSent(sessionId); void window.claude.session.destroy(sessionId); } setDoing({ kind: 'done' }); }, [sessionId]);
  // WHY signed-out goes to the app's own expired-sign-in notice (U6): the engine's sentence for it is about the OTHER device, and here it is this one
  const offerFailed = useCallback((failure: Extract<MeshContinueResult, { ok: false }>['failure']) => { if (failure.reason === 'signed-out') { reportContinueFailure(failure, 'WatchChat.talkOnlyOffer'); return; } setDoing({ kind: 'failed', ack: { ok: false, failure } }); }, []);
  const closeOffer = useCallback(() => setOffer(null), []);
  // photo-only: the offer, opened by its name
  useScreenOpen('chat/talk-offer', () => { setAtConfirm(false); if (version) setOffer({ version }); });
  useScreenOpen('chat/project-copy', () => { setAtConfirm(true); if (version) setOffer({ version }); });
  const wrap = (node: React.ReactNode) => <><div className="px-2 sm:px-3 pb-1.5" data-watch-strip="">{node}</div><TalkOnlyOfferFlow target={offer} onClose={closeOffer} onStarted={offerStarted} onFailed={offerFailed} hostName={host} startAtConfirm={atConfirm} /></>;
  const button = <Button variant="primary" size="sm" className="shrink-0" disabled={doing?.kind === 'busy'} onClick={() => void continueHere()}>{T.continueHere}</Button>;

  if (doing?.kind === 'busy' && busyShown) return wrap(<StatusStrip tone="busy">{T.continuing}</StatusStrip>);
  if (doing?.kind === 'failed') {
    return wrap(<>
      <FailureNotice failure={doing.ack.failure} deviceName={host} onRetry={() => void continueHere()} onReport={() => setReport(true)} />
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
  // WHY the button (Destin: a chat that was NOT marked complete stays, with an offer to run it here): a chat whose device stopped serving it, but was not ended, can be carried on from this device's copy.
  // A chat that WAS marked complete or deleted never reaches this line: main closes the tab (mesh-remote-chats.ts afterState).
  if (s === 'not-hosted' || s === 'gone') return wrap(<StatusStrip tone="idle" action={button}>{T.closed(host)}</StatusStrip>);
  if (s === 'connecting' && connectingShown) return wrap(<StatusStrip tone="busy">{T.connecting(host)}</StatusStrip>);
  // WHY the offer is kept even when the strip itself draws nothing: it is open only because the person asked, and it must not vanish with the strip (the state can settle to 'live' while it is up)
  return offer ? <TalkOnlyOfferFlow target={offer} onClose={closeOffer} onStarted={offerStarted} onFailed={offerFailed} hostName={host} startAtConfirm={atConfirm} /> : null;
}
