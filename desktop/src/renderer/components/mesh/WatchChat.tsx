// WatchChat.tsx — what a chat shows when it RUNS on one of the person's other devices (Mesh "Chats on every device", watching deck W-1..W-9, chats-3 O-2).
// Two pieces, both built only from the app's own shared parts (nothing here is a look-alike):
//   * DeviceChip: the status-bar chip naming the device the chat runs on, drawn exactly like the bar's other chips.
//   * WatchStrip: the thin StatusStrip above the message box (dot, one short line, button at the right) the way "isn't downloaded yet · Resume download" is drawn;
//     "Continue here" opens the same confirmation the device chip uses (MoveDialog).
// WHY lazy: mesh-gate.tsx loads this file only when the Mesh is on, so a person with it off loads none of it (review F9).
import { isRemoteMode } from '../../platform';
import { useUpdateNeededTab } from '../../state/update-needed-tabs';
import { meshKindOf, phoneCannotRun } from '../../../shared/mesh-chat-kind';
import { useCallback, useEffect, useState, useSyncExternalStore, useRef } from 'react';
import { Button, Menu, MenuNote, MenuRadioItem, StatusStrip, ErrorState } from '../ui';
import { useWatchState, type WatchState } from '../../state/watch-state';
import { dropEngineStuck, setChatStuck, useChatStuck } from '../../state/chat-stuck';
import { StuckStrip } from './StuckStrip';
import { BugReportPopup } from '../development/BugReportPopup';
import { isGone, subscribeEnded } from '../../state/chat-draft';
import { useNotSent, clearNotSent } from '../../state/watch-not-sent';
import type { MeshChatFact, MeshContinueResult, MeshDeviceRow } from '../../../shared/mesh-devices-types';
import { MonitorIcon } from './MonitorIcon';
import { watchWords as T, moveWords as M, deviceLabel, failureWords, problemWords } from './mesh-words';
import { MoveDialog, SignInHere } from './MoveChat';
import { SIGN_IN_STOP_EVENT, TalkOnlyOfferFlow, type OfferTarget } from './TalkOnlyOffer';
import { reportContinueFailure } from './continue-failure';
import { requestOpenDevices } from './open-devices';
import { useScreenOpen } from '../../shoot-mode';
import { useReach } from './reach';
import { followMeshState } from './mesh-state';
import { useSessionChat } from './session-chat';
import { useSyncProblems } from '../../state/sync-problems';
import { ChatTroubleChip } from './ChatTrouble';

const bridge = () => (typeof window === 'undefined' ? undefined : window.claude?.mesh);

/** The person's devices, asked on mount and again whenever `again` changes (a watched chat's state moved), then as pushed. null = not asked yet or the Mesh is not answering. */
function useDevices(again: unknown): MeshDeviceRow[] | null {
  const [rows, setRows] = useState<MeshDeviceRow[] | null>(null);
  // WHY a failed or empty read is "no devices": a host that cannot answer has nothing to name, and the chip would rather hide than guess a name.
  useEffect(() => followMeshState((s) => setRows(s?.on && s.inSet ? (s.devices ?? []) : null), () => setRows(null)), [again]);
  return rows;
}

/** Paired with at least one OTHER device that has finished joining (Destin: "shows for every chat once this device is paired with at least one other"). */
const pairedWithOthers = (rows: MeshDeviceRow[] | null): boolean => !!rows && rows.some((d) => !d.isThis && !d.pending && !d.updateNeeded);

/**
 * The device chip: monitor icon + the name of the device the chat runs on; "Phone (offline)" when that device is off. Tapping it opens the menu of the person's devices
 * (watching deck 2, T-3 pick a): every paired device is a row, the one the chat runs on is the chosen row, any other device that is ON can be picked, one that is OFF is greyed
 * "(offline)" and cannot, and the last row after the tapered line is "Manage devices…". Picking asks first (MoveChat.tsx: what the move would cost, if anything).
 * Destin, watching deck W-1/W-2: "directly to the right of the model chip", phone and computer. Same recipe as the model chip (bg-panel, edge-dim, rounded-sm).
 * WHY the shared `Menu` (T-3b: "the highlight on the device rows looks janky/inconsistent with other menus. look at corner margins"): the rows, the hover, the chosen row and the panel's
 * margins are the shared ones, not a drawing of our own. It opens ABOVE the chip (`side="up"`): the bar is at the foot of the window.
 */
export function DeviceChip({ sessionId, runtime }: { sessionId: string | null; runtime?: string }) {
  const watch = useWatchState(sessionId);
  const ownChat = useSessionChat(sessionId ?? '');
  const [open, setOpen] = useState(false);
  const rows = useDevices(`${watch?.state ?? ''}|${open}`); // WHY `open`: opening the menu asks again, so a device that came on or went off since the chip was drawn is shown as it is now
  const [picked, setPicked] = useState<MeshDeviceRow | null>(null);
  const reach = useReach();
  // photo-only build: `shoot` opens the move popup by name, for the first device the chat is not on that is on (this one first, for a chat on another device)
  useScreenOpen('chat/mesh-move-confirm', () => { const t = rows?.find((d) => !d.pending && !d.updateNeeded && (d.isThis || d.online) && d.id !== (watch ? watch.hostDevice : rows.find((x) => x.isThis)?.id)); if (t) setPicked(t); });
  // WHY (two-computer try F): an old tab of a chat that moved away has no session here and no watch yet; "This computer" would be false, and picking a device from it would move nothing
  const gone = useSyncExternalStore(subscribeEnded, () => !!sessionId && isGone(sessionId));
  const hidden = !sessionId || !pairedWithOthers(rows) || (gone && !watch);
  // WHY forgotten when the chip goes or shows another tab: a move swaps the tab under this component, and a kept pick put the same "Move to" popup back up over the chat that had just moved
  const [pickedFor, setPickedFor] = useState(sessionId);
  if (picked && (hidden || pickedFor !== sessionId)) setPicked(null);
  if (pickedFor !== sessionId) setPickedFor(sessionId);
  if (hidden) return null;
  const host = watch ? rows!.find((d) => d.id === watch.hostDevice) : rows!.find((d) => d.isThis);
  const name = host?.name ?? T.otherDevice;
  const off = watch?.state === 'host-offline' && reach === 'known';
  // WHY the shared rule: the Resume rows name devices the same way ("This computer" for this device, "(offline)" beside a device that is off).
  // the chip never says "(offline)": the bar above the message box already does
  const label = deviceLabel({ name, isThis: !watch, offline: false });
  // a device that cannot run this chat is not a choice (the one it runs on stays, chosen)
  const paired = rows!.filter((d) => !d.pending && !d.updateNeeded && (d.id === host?.id || !phoneCannotRun(d.platform, meshKindOf(runtime))));
  return (
    <>
      <ChatTroubleChip chatId={watch?.chatId ?? ownChat} />
      <Menu open={open} onOpenChange={setOpen} side="up" label={M.menuLabel} className="min-w-56"
        trigger={(
          <button type="button" data-device-chip="" onClick={() => setOpen((o) => !o)} aria-haspopup="menu" aria-expanded={open}
            className="flex items-center gap-1.5 px-1.5 py-0.5 rounded-sm bg-panel border border-edge-dim cursor-pointer hover:border-edge hover:bg-inset transition-colors max-w-56"
            aria-label={watch ? `This chat runs on ${name}${off ? ', which is offline' : ''}. Devices` : 'This chat runs on this device. Devices'}>
            <MonitorIcon />
            <span className="truncate min-w-0">{label}</span>
          </button>
        )}>
        {/* WHY said once for the list: with no network the greyed rows cannot say "(offline)", and a greyed row needs its reason */}
        {reach === 'offline' && paired.some((d) => !d.isThis && !d.online) && <MenuNote>{T.offlineHere}</MenuNote>}
        {paired.map((d) => {
          const here = d.id === host?.id;
          // A device that is off cannot be picked; this device is "on" for itself.
          const on = d.isThis || d.online;
          return (
            <MenuRadioItem key={d.id} checked={here} showCurrent disabled={!on && !here} onSelect={() => { if (!here) setPicked(d); }}>
              <span className="flex items-center gap-1.5 min-w-0"><MonitorIcon /><span className="truncate">{deviceLabel({ name: d.name, isThis: d.isThis, offline: !on && reach === 'known' })}</span></span>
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
const NOT_HOSTED_SHOWS_FOR_MS = 60_000;
function useDelayed(on: boolean, ms: number): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!on) { setShown(false); return undefined; }
    const t = window.setTimeout(() => setShown(true), ms);
    return () => window.clearTimeout(t);
  }, [on, ms]);
  return on && shown;
}


/** What the Mesh's list says about the watched chat. Undefined until answered; null when the list has no such chat. */
// WHY only this chat is asked for: it is asked again at every change, and reading every chat the person has each time froze the app's main process.
// A tab whose chat id is not known reads the whole list and is matched by the version a start-failed record names.
function useWatchedFact(chatId: string | undefined, version: string | undefined): MeshChatFact | null | undefined {
  const [seen, setSeen] = useState<{ of: string; fact: MeshChatFact | null }>();
  const of = chatId ?? version;
  useEffect(() => {
    const b = bridge();
    if (!b?.chats || !of) return undefined;
    // WHY a visiting browser reads through its own call: the list is closed to it, and it gets only an open chat's failure record
    const read = (): Promise<MeshChatFact[]> => (isRemoteMode() ? (chatId && b.visitRecord ? b.visitRecord(chatId).then((f) => (f ? [f as MeshChatFact] : [])) : Promise.resolve([])) : b.chats(chatId));
    let live = true;
    const ask = (): void => { void read().then((facts) => { if (live) setSeen({ of, fact: facts.find((f) => (chatId ? f.chatId === chatId : f.startFailed?.version === version)) ?? null }); }, () => undefined /* benign: asked again at the next change */); };
    ask();
    const off = b.onNoticesChanged?.(ask);
    return () => { live = false; off?.(); };
  }, [chatId, version, of]);
  return seen && seen.of === of ? seen.fact : undefined;
}

/** A watched copy left in place because this device's program did not start: the Mesh's record of why drives the strip. */
function useStartFailed(sessionId: string | null, version: string | undefined, fact: MeshChatFact | null | undefined): void {
  useEffect(() => {
    // no longer watched: the chat runs here (or left), so what the record said about it goes
    if (sessionId && !version) dropEngineStuck(sessionId);
    if (!sessionId || !version || fact === undefined) return;
    const s = fact?.startFailed?.version === version ? fact.startFailed : undefined;
    if (!fact || !s) { dropEngineStuck(sessionId); return; }
    const known = { chatId: fact.chatId, from: s.from, engine: true as const };
    setChatStuck(sessionId, s.signedOut ? { kind: 'signed-out', ...known } : s.missing ? { kind: 'missing', missing: s.missing, ...known } : { kind: 'failed', detail: s.detail, ...known });
  }, [sessionId, version, fact]);
}

/** The band above the message box for a watched chat. Draws nothing when everything is normal (live, or not a watched chat). */
export function WatchStrip({ sessionId }: { sessionId: string | null }) {
  const watch = useWatchState(sessionId);
  const stuck = useChatStuck(sessionId);
  const fact = useWatchedFact(watch?.chatId, watch?.version);
  useStartFailed(sessionId, watch?.version, fact);
  const marked = useUpdateNeededTab(sessionId);
  const watchedMarked = !!watch?.chatId && !!fact?.updateNeeded;
  // speaks before everything else: nothing this build offers to do with the chat would be right
  if (marked || watchedMarked) return <div className="px-2 sm:px-3 pb-1.5" data-watch-strip=""><StatusStrip tone="warn" action={<Button variant="primary" size="sm" className="shrink-0" onClick={() => window.dispatchEvent(new CustomEvent('youcoded:open-update'))}>{T.update}</Button>}>{T.updateNeeded}</StatusStrip></div>;
  // a chat that moved here and cannot run speaks first: it is this device's own chat now
  if (stuck && sessionId) return <StuckStrip sessionId={sessionId} stuck={stuck} />;
  // WHY split: a chat this device runs itself must cost nothing here, so the part that asks for the device list only exists for a watched chat.
  if (watch) return sessionId ? <WatchStripBody sessionId={sessionId} watch={watch} behindBy={fact?.behindBy} /> : null;
  return sessionId ? <NewerFilesElsewhere sessionId={sessionId} /> : null;
}

/** This chat's project has newer files on a device that is off (owner q10#Q-2). Not a fault: nothing to do but turn that device on. */
function NewerFilesElsewhere({ sessionId }: { sessionId: string }) {
  const { projects, deviceNames } = useSyncProblems();
  const behind = projects.filter((p) => p.items.some((i) => i.reason === 'newer-files-elsewhere'));
  // the tab is only looked up while some project is behind at all
  return behind.length ? <NewerFilesLine sessionId={sessionId} behind={behind} deviceNames={deviceNames} /> : null;
}

function NewerFilesLine({ sessionId, behind, deviceNames }: { sessionId: string; behind: ReturnType<typeof useSyncProblems>['projects']; deviceNames: ReadonlyMap<string, string> }) {
  const chatId = useSessionChat(sessionId);
  const item = chatId ? behind.find((p) => p.chatIds?.includes(chatId))?.items.find((i) => i.reason === 'newer-files-elsewhere') : undefined;
  if (!item) return null;
  return <div className="px-2 sm:px-3 pb-1.5" data-watch-strip=""><StatusStrip>{problemWords.newerElsewhere(item.device ? deviceNames.get(item.device) : undefined)}.</StatusStrip></div>;
}

/** The chat's own computer could not start it: said here too, with that computer asked again by "Try again". */
function DidNotStart({ host, chatId, detail, onContinueHere }: { host: string; chatId?: string; detail: string; onContinueHere?: () => void }) {
  const [report, setReport] = useState(false);
  const [busy, setBusy] = useState(false);
  const words = failureWords({ reason: 'cannot-start' }, host);
  const tryAgain = async () => {
    setBusy(true);
    // a person opening the chat is what starts it there; a second failure comes back through the chat's own state
    try { await bridge()?.openChat?.(chatId!); }
    catch (cause) { console.warn("[mesh] couldn't ask for the chat again:", cause instanceof Error ? cause.message : cause); reportContinueFailure({ reason: 'error' }, 'WatchChat.didNotStart'); }
    finally { setBusy(false); }
  };
  return (
    <>
      <ErrorState variant="inline" detailsUnderRow message={'message' in words ? words.message : ''} details={detail} busy={busy}
        onRetry={chatId ? () => void tryAgain() : undefined} onReportBug={() => setReport(true)} moreActions={onContinueHere ? [{ label: T.continueHere, onClick: onContinueHere }] : []} />
      <BugReportPopup open={report} onClose={() => setReport(false)} context={{ surface: 'Chat', error: detail }} />
    </>
  );
}

function WatchStripBody({ sessionId, watch, behindBy }: { sessionId: string; watch: WatchState; behindBy?: number }) {
  const notSent = useNotSent(sessionId);
  const reach = useReach();
  const rows = useDevices(watch?.state);
  // WHY the same confirmation as the chip menu and the Resume list (DECISIONS §4: nothing takes a chat over without the explanation of what differs, with Continue here / Cancel)
  const [moving, setMoving] = useState(false);
  const [offer, setOffer] = useState<OfferTarget | null>(null);
  const [atConfirm, setAtConfirm] = useState(false);
  // A chat that came back live (or a different chat) leaves nothing to say; the note about an unsent message goes with it.
  useEffect(() => { if (watch?.state === 'live' && sessionId) clearNotSent(sessionId); }, [watch?.state, sessionId]);
  // WHY also on any answer after being away: the computer may be back without running the chat (it restarted), and "went offline" is then no longer true
  const wentAway = useRef<string | null>(null);
  useEffect(() => {
    if (watch?.state === 'host-offline') wentAway.current = sessionId;
    else if (wentAway.current === sessionId && (watch?.state === 'gone' || watch?.state === 'not-hosted')) {
      wentAway.current = null;
      if (notSent === 'host-offline' || notSent === 'connecting') clearNotSent(sessionId);
    }
  }, [watch?.state, sessionId, notSent]);
  const connectingShown = useDelayed(watch?.state === 'connecting', CONNECTING_SHOWS_AFTER_MS);
  // WHY bounded: nothing promises the other device will ever be found to run it; after this the strip goes, and typing asks again
  const gaveUp = useDelayed(watch?.state === 'not-hosted', NOT_HOSTED_SHOWS_FOR_MS);

  const version = watch?.version;
  const thisDevice = rows?.find((d) => d.isThis);
  const host = rows?.find((d) => d.id === watch.hostDevice)?.name ?? T.otherDevice;
  // the engine started the chat here itself: the watched copy is closed in its place (a plain close of the watch; nothing is told to the other devices), and the new chat appears as any started chat does
  const offerStarted = useCallback(() => { if (sessionId) { clearNotSent(sessionId); void window.claude.session.destroy(sessionId, { only: 'view' }); } }, [sessionId]);
  // WHY every refusal goes to the app's own notice, signed-out with its Sign in again action (U6): the engine's sentence for it is about the OTHER device, and here it is this one
  const offerFailed = useCallback((failure: Extract<MeshContinueResult, { ok: false }>['failure']) => reportContinueFailure(failure, 'WatchChat.talkOnlyOffer'), []);
  const closeOffer = useCallback(() => setOffer(null), []);
  // WHY (two-computer run 4): the copy finished but this device has no Claude sign-in, so the chat stayed where it was; the sign-in sentence is shown here, in the tab that stayed
  const [signInStop, setSignInStop] = useState<false | 'signed-out' | 'claude-missing'>(false);
  useEffect(() => {
    const on = (e: Event) => { const d = (e as CustomEvent<{ sessionId?: string; why?: 'signed-out' | 'claude-missing' }>).detail; if (d?.sessionId === sessionId) setSignInStop(d.why ?? 'signed-out'); };
    window.addEventListener(SIGN_IN_STOP_EVENT, on);
    return () => window.removeEventListener(SIGN_IN_STOP_EVENT, on);
  }, [sessionId]);
  // photo-only: the offer, opened by its name
  useScreenOpen('chat/talk-offer', () => { setAtConfirm(false); if (version) setOffer({ version }); });
  useScreenOpen('chat/project-copy', () => { setAtConfirm(true); if (version) setOffer({ version }); });
  const wrap = (node: React.ReactNode) => <>{signInStop && <SignInHere missing={signInStop === 'claude-missing'} onClose={() => setSignInStop(false)} />}<div className="px-2 sm:px-3 pb-1.5" data-watch-strip="">{node}</div><TalkOnlyOfferFlow target={offer} onClose={closeOffer} onStarted={offerStarted} onFailed={offerFailed} hostName={host} startAtConfirm={atConfirm} sessionId={sessionId} />{moving && thisDevice && rows && <MoveDialog sessionId={sessionId} watch={watch} devices={rows} target={thisDevice} behindBy={behindBy} onClose={() => setMoving(false)} />}</>;
  // no button at all where this device cannot run the chat: the strip then only says what happened
  const button = watch.stays ? undefined : <Button variant="primary" size="sm" className="shrink-0" disabled={!thisDevice} onClick={() => setMoving(true)}>{T.continueHere}</Button>;

  const s = watch.state;
  if (s === 'gone' && watch.didNotStart) return wrap(<DidNotStart host={host} chatId={watch.chatId} detail={watch.didNotStart} onContinueHere={watch.stays || !thisDevice ? undefined : () => setMoving(true)} />);
  // A message that did not go because the device dropped is the most specific thing to say, so it speaks before the general "is offline".
  if (notSent && s !== 'live') {
    // DRAFT: "Not sent." alone, and followed by the offline sentence, where naming the other device would be a guess.
    if (notSent === 'host-offline') return wrap(<StatusStrip tone="warn" action={button}>{reach === 'known' ? T.notSent(host) : reach === 'offline' ? `Not sent. ${T.offlineHere}` : 'Not sent.'}</StatusStrip>);
    if (notSent === 'connecting') return wrap(<StatusStrip tone="warn">{T.stillConnecting(host)}</StatusStrip>);
    // WHY no button and no claim for 'no-answer': the device may well have got it; only "did not confirm" is known.
    if (notSent === 'no-answer') return wrap(<StatusStrip tone="warn">{T.notConfirmed(host)}</StatusStrip>);
  }
  // the other device cannot show this chat (unreadable, too large, not running it): the typed message did not go, and continuing here is the way out
  if (notSent === 'gone' || notSent === 'not-hosted') return wrap(<StatusStrip tone="warn" action={button}>{T.notConfirmed(host)}</StatusStrip>);
  if (s === 'host-offline' && reach !== 'starting') return wrap(<StatusStrip tone="warn" action={button}>{reach === 'known' ? (behindBy ? `${T.behindOffline(host, behindBy)}.` : T.offline(host)) : reach === 'offline' ? T.offlineHere : 'Waiting'}</StatusStrip>);
  if (s === 'update-needed') return wrap(<StatusStrip tone="warn" action={<Button variant="primary" size="sm" className="shrink-0" onClick={() => window.dispatchEvent(new CustomEvent('youcoded:open-update'))}>{T.update}</Button>}>{T.updateNeeded}</StatusStrip>);
  // WHY no bar for 'gone': closing a chat closes it on every device, and one whose program merely stopped starts again when opened or typed into. 'not-hosted' = main is still looking for where it runs.
  if ((s === 'not-hosted' && !gaveUp) || (s === 'connecting' && connectingShown)) return wrap(<StatusStrip tone="busy">{T.connecting(host)}</StatusStrip>);
  // WHY the offer is kept even when the strip itself draws nothing: it is open only because the person asked, and it must not vanish with the strip (the state can settle to 'live' while it is up)
  return <>{signInStop && <SignInHere missing={signInStop === 'claude-missing'} onClose={() => setSignInStop(false)} />}{offer ? <TalkOnlyOfferFlow target={offer} onClose={closeOffer} onStarted={offerStarted} onFailed={offerFailed} hostName={host} startAtConfirm={atConfirm} sessionId={sessionId} /> : null}</>;
}
