// The Devices screens as the app shows them: the Settings row and the popup that walks the list, adding, joining, removing and the 30-day offer.
//
// WHY this is the only file here that calls window.claude.mesh: every screen below is DevicesViews.tsx handed a snapshot (`MeshState`);
// the engine's pairing is a conversation that moves on its own, so this draws whatever stage the pushed snapshot reports, instead
// of keeping a second copy of the stages. With the Mesh switch off the first answer is `{ on: false }` and the row never appears.
// Only things that are the PERSON's place in a screen (which screen they opened, what they typed, which boxes they ticked) live here.
import SettingsExplainer, { InfoIconButton } from '../SettingsExplainer';
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { memoWhileClosed } from '../memo-while-closed';
import DevicesStartFailed from './DevicesStartFailed';
import { Dialog, SettingRow } from '../ui';
import { useCurrentPlatform } from '../../platform';
import { BugReportPopup } from '../development/BugReportPopup';
import { useScreenOpen } from '../../shoot-mode';
import type { MeshAck, MeshFailure, MeshRemovePreview, MeshState } from '../../../shared/mesh-devices-types';
import { CameraScan, canScan, codeFromScan } from './CameraScan';
import { DirectAskBody, AddDeviceBody, type DeviceCog, FailureNotice, JoinScanBody, JoinTypeBody, MakeSuperHostBody, RemoveBody, RenameBody, StaleBody } from './DevicesViews';
import { ENGINE_STAGES, hostingScreen, joiningScreen, listScreen, type Screen } from './DevicesScreens';
import { BatteryAsk } from './BatteryAsk';
import { directWords, W } from './mesh-words';
import { useStillToUpdate } from './update-others';
import { OPEN_DEVICES_EVENT, takeOpenDevices, takeOpenJoin } from './open-devices';
import { OneJobText } from '../ui';

const ok: MeshAck = { ok: true };
const bridge = () => (typeof window === 'undefined' ? undefined : window.claude?.mesh);

/** One snapshot of the engine's state, refreshed while `active`. `null` = not asked yet.
 *  WHY one request at a time and newest answer wins (review F11): "who is on" can take a moment; a slow answer must neither pile up reads nor overwrite a newer one. */
function useMeshState(active: boolean): { state: MeshState | null; refresh: () => Promise<MeshState | null> } {
  const [state, setState] = useState<MeshState | null>(null);
  const alive = useRef(true);
  const started = useRef(0);
  const shown = useRef(0);
  const open = useRef<Promise<MeshState | null> | null>(null);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const retry = useRef(true); // one more try if the first read fails; after that the push
  const refresh = useCallback((): Promise<MeshState | null> => {
    // A call made while another is open gets that one's answer, plus one more afterwards so a change made just now is not missed.
    const b = bridge();
    if (!b) return Promise.resolve(null);
    const go = (): Promise<MeshState | null> => {
      const mine = ++started.current;
      // WHY a failed read is "off": a host that cannot answer has nothing to show, and inventing a state would be worse than hiding the row.
      const p = b.state().catch(() => { if (retry.current) { retry.current = false; setTimeout(() => { if (alive.current) void refresh(); }, 5_000); } return { on: false } as MeshState; }).then((s) => {
        if (alive.current && mine > shown.current) { shown.current = mine; setState(s); }
        return s;
      });
      return p;
    };
    const prior = open.current;
    const p: Promise<MeshState | null> = prior ? prior.then(go, go) : go();
    open.current = p;
    void p.finally(() => { if (open.current === p) open.current = null; });
    return p;
  }, []);
  useEffect(() => {
    if (!active) return;
    void refresh();
    // (a pushed state is newer than any read still open)
    return bridge()?.onStateChanged?.((s) => { shown.current = ++started.current; setState(s); });
  }, [active, refresh]);
  return { state, refresh };
}

const icon = (
  <svg className="w-4 h-4 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
    <rect x="2" y="5" width="13" height="10" rx="1.5" /><path d="M6 19h5M8.5 15v4" /><rect x="17" y="9" width="5" height="10" rx="1.2" />
  </svg>
);

/** The Settings row, under Backup & sync. Renders nothing at all unless the Mesh is switched on. */
export function MeshDevicesRow() {
  const [open, setOpen] = useState(false);
  const [startJoin, setStartJoin] = useState(false);
  const { state, refresh } = useMeshState(false);
  useEffect(() => { void refresh(); }, [refresh]);
  // WHY: another device added or removed one while the app was open: the row's count follows at once, with no reload (the open popup is pushed the state too).
  useEffect(() => bridge()?.onNoticesChanged?.(() => { void refresh(); }), [refresh]);
  // "Manage devices…" in a chat's device menu: open this popup (open-devices.ts). Checked once on arrival (Settings was not drawn when the request went out) and then live.
  useEffect(() => {
    const take = () => { if (takeOpenDevices()) { setStartJoin(takeOpenJoin()); setOpen(true); } };
    take();
    const on = take;
    window.addEventListener(OPEN_DEVICES_EVENT, on);
    return () => window.removeEventListener(OPEN_DEVICES_EVENT, on);
  }, []);
  useScreenOpen('settings/devices', () => setOpen(true)); // photo-only build: `shoot` opens it by name
  // WHY a stable callback + memoWhileClosed on the dialog (performance rule 2): a closed Devices popup does no work when Settings redraws.
  const closeDevices = useCallback(() => { setOpen(false); void refresh(); }, [refresh]);
  if (!state?.on) return null;
  // the Mesh went down while the app was open: the same row and words as when it cannot start
  if (state.startFailed) return <DevicesStartFailed startOpen={open} />;
  const others = (state.devices?.length ?? 1) - 1;
  const description = !state.inSet ? W.rowNone : others <= 0 ? W.rowOnly : W.rowSome(others);
  return (
    <>
      <SettingRow icon={icon} title={W.rowTitle} description={description} onClick={() => setOpen(true)} />
      <DevicesDialogMemo open={open} onClose={closeDevices} startJoin={startJoin} />
    </>
  );
}

type View = 'list' | 'add' | 'join-scan' | 'join-type' | 'remove' | 'rename' | 'super-confirm';

/** The same-wifi switch and, on Windows and Mac, the small window shown before it is turned ON. */
function useDirectSwitch(s: MeshState | null, refresh: () => Promise<MeshState | null>) {
  const [directBusy, setDirectBusy] = useState(false);
  const [directAsk, setDirectAsk] = useState(false);
  const os = useCurrentPlatform();
  useScreenOpen('settings/devices-direct-ask', () => setDirectAsk(true)); // photo-only: `shoot` opens the window by name
  const setDirect = async (enabled: boolean) => {
    setDirectBusy(true);
    try { await bridge()?.directSet?.(enabled); } catch (cause) { console.warn("[mesh] couldn't change the same-wifi setting:", cause instanceof Error ? cause.message : cause); } finally { setDirectBusy(false); await refresh(); }
  };
  const toggleDirect = async () => {
    if (!s?.direct) return;
    // WHY the window only when turning ON, and only here: those two systems ask their own network question the first time the app listens; the person is told why first. Cancel leaves it off.
    // WHY the system is asked again when the hook has not answered yet: a fast tap must not skip the window.
    let name: string | null | undefined = os;
    if (!name) { try { name = await (window.claude as { getPlatform?: () => Promise<string> } | undefined)?.getPlatform?.(); } catch { /* benign: no answer means no window; the switch then just turns on */ } }
    if (!s.direct.enabled && (name === 'win32' || name === 'darwin')) setDirectAsk(true);
    else void setDirect(!s.direct.enabled);
  };
  return { directBusy, directAsk, setDirectAsk, setDirect, toggleDirect };
}

/** WHY: when the shown code's time runs out the engine reports stage 'closed'; this makes the next code at once. The engine's addOpen is enough: it shuts
 *  the old meeting before opening the new one, so only one code is ever valid. Only while the Add screen is showing in a visible window; a failure stops it. */
function useCodeRenewal({ showing, expired, state, run }: { showing: boolean; expired: boolean; state: MeshState | null; run: (fn: () => Promise<MeshAck>) => Promise<MeshAck | null> }) {
  const renewing = useRef(false);
  const stillOnAdd = useRef(false);
  stillOnAdd.current = showing;
  const renewCode = async () => {
    if (renewing.current) return;
    renewing.current = true;
    try {
      const r = await run(() => bridge()!.addOpen());
      // The person left the Add screen while the new code was being made: close it again so no code stays open with nothing showing it.
      if (r && r.ok && !stillOnAdd.current) void bridge()?.addClose();
    } finally { renewing.current = false; }
  };
  const expiredHere = showing && expired;
  useEffect(() => {
    if (!expiredHere || (typeof document !== 'undefined' && document.hidden)) return;
    void renewCode();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- renewCode is rebuilt each render; the guard is `renewing`, the trigger is the stage turning 'closed'
  }, [expiredHere, state]);
}

/** Redraws while `active` so "Codes reset in 5m" and "Last on 2 minutes ago" keep moving: a push only says what changed. Asks the engine nothing. */
function useRedrawWhile(active: boolean): void {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!active) return undefined;
    const t = setInterval(() => { if (!document.hidden) setTick((n) => n + 1); }, 10_000);
    return () => clearInterval(t);
  }, [active]);
}

/** This device's cog. WHY it is there even for one device: Rename works alone; "Make super-host" is offered once there are two and this one can hold the role (a phone cannot). */
function deviceCog(s: MeshState | null, on: { rename: (current: string) => void; make: () => void; stop: () => void }): DeviceCog | undefined {
  const me = s?.devices?.find((d) => d.isThis);
  if (!me || s?.needsRepair) return undefined;
  return { canMake: !!me.canBeSuperHost && (s?.devices?.length ?? 0) >= 2, holdsRole: !!me.superHost, onRename: () => on.rename(me.name), onMake: on.make, onStop: on.stop };
}

const DevicesDialogMemo = memoWhileClosed(DevicesDialog);
/** The first setup screen's way into pairing: the same popup, opened on joining, with no list of devices behind it. `onPaired` once this device is in. */
export function SetupJoinDialog({ onClose, onPaired }: { onClose: () => void; onPaired: () => void }) {
  return <DevicesDialog open onClose={onClose} startJoin onPaired={onPaired} />;
}

function DevicesDialog({ open, onClose, startJoin = false, onPaired }: { open: boolean; onClose: () => void; startJoin?: boolean; /** Set on the setup screen only. */ onPaired?: () => void }) {
  const { state: s, refresh } = useMeshState(open);
  const [view, setView] = useState<View>(() => (onPaired ? (canScan() ? 'join-scan' : 'join-type') : 'list'));
  const [hostStep, setHostStep] = useState<'number' | 'counts'>('number');
  // the joining device's own two steps: compare the number, then (only when there is something to combine) the counts
  const [joinStep, setJoinStep] = useState<'number' | 'counts'>('number');
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<MeshFailure | null>(null);
  const [cameraOk, setCameraOk] = useState(true);
  const [preview, setPreview] = useState<MeshRemovePreview | null>(null);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [note, setNote] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [report, setReport] = useState(false);
  const [about, setAbout] = useState(false);
  useScreenOpen('settings/devices/about', () => setAbout(true)); // photo-only build
  const still = useStillToUpdate(s);
  const b = bridge();
  const { directBusy, directAsk, setDirectAsk, setDirect, toggleDirect } = useDirectSwitch(s, refresh);

  // WHY (review F15): an invitation still open in the engine when this popup opens at its list (a page reload lost the Add screen) is closed, so no code is left showing with no sign of it.
  const handledOpen = useRef(false);
  useEffect(() => {
    if (!open) { handledOpen.current = false; return; }
    if (!s || handledOpen.current) return;
    handledOpen.current = true;
    if (view === 'list' && s.hosting && (s.hosting.stage === 'waiting' || s.hosting.stage === 'closed')) void b?.addClose();
  }, [open, s, view, b]);

  // Closing the popup also closes anything open on the engine's side (a code that is showing, a join in progress).
  const close = () => {
    if (s?.hosting) void b?.addClose();
    // WHY not while "Finishing": the other device may already have added this one, so a cancel would drop only our half
    if (s?.joining && s.joining.stage !== 'adding') void b?.joinCancel();
    setView('list'); setHostStep('number'); setJoinStep('number'); setFailure(null); setPreview(null); setTicked(new Set()); setTyped(''); setNote(null);
    // (closed after it worked, by the ✕ as much as by Done: this device is in)
    if (onPaired && s?.joining?.stage === 'done') onPaired(); else onClose();
  };
  const toList = async () => {
    if (onPaired) return close();
    if (s?.hosting) await b?.addClose();
    if (s?.joining) await b?.joinCancel();
    setView('list'); setHostStep('number'); setJoinStep('number'); setFailure(null); setPreview(null); setTicked(new Set());
    await refresh();
  };
  /** Run one engine call with the busy flag; a refusal becomes the shown failure. */
  const run = async <T extends MeshAck | { ok: boolean; failure?: MeshFailure }>(fn: () => Promise<T>): Promise<T | null> => {
    setBusy(true); setFailure(null);
    try {
      const r = await fn();
      if (!r.ok) setFailure((r as { failure?: MeshFailure }).failure ?? { reason: 'error' });
      return r;
    } catch { setFailure({ reason: 'error' }); return null; } finally { setBusy(false); await refresh(); }
  };

  // ---- the person's actions
  const openAdd = async () => { setNote(null); setView('add'); await run(() => b!.addOpen()); };
  const openJoin = () => { setNote(null); setFailure(null); setJoinStep('number'); setCameraOk(canScan()); setView(canScan() ? 'join-scan' : 'join-type'); };
  // WHY: the "Pair again" window opens Devices already on the join screen, once per opening
  const joinedAtOpen = useRef(false);
  useEffect(() => {
    if (!open) { joinedAtOpen.current = false; return; }
    if (startJoin && !joinedAtOpen.current) { joinedAtOpen.current = true; openJoin(); }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per opening
  }, [open, startJoin]);
  const join = async (code: string) => { const r = await run(() => b!.join(code)); if (r && !r.ok) { setTyped(code); setView('join-type'); } };   // the code stays: a scanned one must survive for Try again
  // WHY the yes carries the pairing and the number the person SAW: main refuses a yes meant for a different or newer question (`question-changed`).
  const doAdd = async () => { const r = await run(() => b!.addDecide(true, { id: hosting?.id ?? '', number: hosting?.number ?? '' })); if (r?.ok) setView('list'); };
  const doRemove = async () => {
    if (!preview) return;
    const named = new Map([preview.device, ...preview.added].map((d) => [d.id, d.name]));
    const names = (ids: string[]) => ids.map((i) => named.get(i) ?? 'A device');
    const r = await run(() => b!.remove([preview.device.id, ...ticked]));
    if (r?.ok) {
      setNote((r as { pending: string[] }).pending.length ? W.removePending : null);
      setPreview(null); setTicked(new Set()); setView('list');
      return;
    }
    const f = r as { removed?: string[]; pending?: string[]; notRemoved?: string[] } | null;
    const gone = [...(f?.removed ?? []), ...(f?.pending ?? [])];
    if (gone.length) {
      // WHY back to the list with a plain sentence (review F10): some devices ARE gone, so the popup (which still lists them) would be wrong; the failure stays shown above the list.
      setNote(`${W.partialRemoved(names(gone), names(f?.notRemoved ?? []))}${f?.pending?.length ? ` ${W.removePending}` : ''}`);
      setPreview(null); setTicked(new Set()); setView('list');
    } else { setView('remove'); }
  };
  // WHY the number is sent: the yes is for the question (number, and any lists) the person saw; main refuses any other (`question-changed`).
  const doCombine = async () => { await run(() => Promise.resolve(b!.joinDecide(true, joining?.number ?? ''))); };
  const startRemove = async (id: string) => {
    setNote(null);
    const r = await run(() => b!.removePreview(id));
    if (r && r.ok) { setPreview((r as { preview: MeshRemovePreview }).preview); setTicked(new Set()); setView('remove'); }
  };

  // Super-host (phase 1: the screens; the three calls are stubs the engine answers in phase 2, so with no engine behind them nothing changes).
  const holderRow = s?.devices?.find((d) => d.superHost);
  const cog = deviceCog(s, {
    rename: (current) => { setNewName(current); setFailure(null); setView('rename'); },
    make: () => { setFailure(null); setView('super-confirm'); },
    stop: () => void run(async () => (await b?.removeSuperHost?.()) ?? ok),
  });
  const doRename = async () => { const r = await run(async () => (await b?.renameDevice?.(newName.trim())) ?? ok); if (r?.ok) setView('list'); };
  const doMake = async () => { const r = await run(async () => (await b?.makeSuperHost?.()) ?? ok); if (r?.ok) setView('list'); };
  const hosting = s?.hosting ?? null;
  const joining = s?.joining ?? null;
  useCodeRenewal({ showing: open && view === 'add', expired: hosting?.stage === 'closed' && !failure && !busy, state: s, run });
  useRedrawWhile(open);
  const now = Date.now();
  const reportBox = <BugReportPopup open={report} onClose={() => setReport(false)} context={{ surface: 'Devices' }} />;

  // ---- which screen: what the engine says is happening wins over the person's place in the list
  const report_ = () => setReport(true);
  const toPlace = () => { setFailure(null); setView('list'); };
  let screen: Screen;
  let onList = false;
  if (!s) {
    screen = { title: W.listTitle, size: 'panel', body: <OneJobText><p>Loading {W.loading}…</p></OneJobText> };
  } else if (joining) {
    screen = joiningScreen({
      joining, step: joinStep, busy, onReport: report_,
      onCounts: () => setJoinStep('counts'),
      onYes: () => void doCombine(),
      onNo: () => void run(() => Promise.resolve(b!.joinDecide(false))),
      onRetry: () => { void b?.joinCancel().then(() => { setFailure(null); setView(canScan() && cameraOk ? 'join-scan' : 'join-type'); return refresh(); }); },
      onDone: () => { void b?.joinCancel().then(() => { if (onPaired) { onPaired(); return null; } setNote(W.joinedNote); setView('list'); return refresh(); }); },
      onCancel: () => void toList(),
    });
  } else if (hosting && ENGINE_STAGES.includes(hosting.stage)) {
    screen = hostingScreen({
      hosting, step: hostStep, busy, onReport: report_, onCounts: () => setHostStep('counts'),
      onYes: () => void doAdd(), onNo: () => void run(() => b!.addDecide(false)), onDone: () => void toList(), onRetry: () => void openAdd(),
    });
  } else if (view === 'remove' && preview) {
    screen = { title: W.removeTitle(preview.device.name), size: 'panel', destructive: true, body: <RemoveBody preview={preview} ticked={ticked} busy={busy} failure={failure} onReport={report_}
      onTick={(id, on) => setTicked((t) => { const n = new Set(t); if (on) n.add(id); else n.delete(id); return n; })}
      onRemove={() => void doRemove()} onCancel={() => { setPreview(null); setTicked(new Set()); toPlace(); }} /> };
  } else if (view === 'rename') {
    screen = { title: W.renameTitle, size: 'prompt', body: <RenameBody value={newName} onChange={setNewName} busy={busy} onSave={() => void doRename()} onCancel={() => setView('list')} /> };
  } else if (view === 'super-confirm') {
    screen = { title: W.makeTitle, size: 'prompt', body: <MakeSuperHostBody holder={holderRow?.name ?? null} busy={busy} onMake={() => void doMake()} onCancel={() => setView('list')} /> };
  } else if (view === 'add') {
    // WHY no back arrow: the chosen Add-a-device drawing has none; the ✕ closes the popup and the open code with it
    screen = { title: W.addTitle, size: 'panel', body: hosting
      ? (hosting.stage === 'closed' && failure
        ? <FailureNotice failure={failure} onReport={report_} onRetry={() => void openAdd()} />
        : <AddDeviceBody hosting={hosting} now={now} />)
      : failure ? <FailureNotice failure={failure} onReport={report_} onRetry={() => void openAdd()} /> : <OneJobText><p>{W.addOpening}…</p></OneJobText> };
  } else if (view === 'join-scan') {
    screen = { title: W.joinTitle, size: 'panel', onBack: onPaired ? close : () => setView('list'),
      body: <JoinScanBody onType={() => setView('join-type')} camera={<CameraScan onCode={(raw) => void join(codeFromScan(raw))} onUnavailable={() => { setCameraOk(false); setView('join-type'); }} />} /> };
  } else if (view === 'join-type') {
    screen = { title: W.joinTypeTitle, size: 'panel', onBack: onPaired && !cameraOk ? close : () => setView(cameraOk ? 'join-scan' : 'list'),
      body: <JoinTypeBody value={typed} onChange={setTyped} busy={busy} failure={failure} onReport={report_} onJoin={() => void join(codeFromScan(typed))} /> };
  } else {
    onList = true;
    screen = listScreen({
      s, now, busy, note, still, failure, cog, directBusy, onReport: report_, bridge: b, run,
      onToggleDirect: () => void toggleDirect(), onRemove: (id) => void startRemove(id), onAdd: () => void openAdd(), onJoin: openJoin,
    });
  }
  const { title, size, destructive, onBack, footer } = screen;
  let body = screen.body;

  // WHY a trailing notice for every engine-driven screen: a refused yes or no (a question that changed, a device that left the list) must be SAID where the person pressed it;
  // the list, typing and remove screens already draw their own copy of `failure`.
  // WHY: a refused rename or role move is said on its own window, where the person pressed it.
  if (s && failure && (view === 'rename' || view === 'super-confirm')) body = <div className="space-y-3">{body}<FailureNotice failure={failure} onReport={() => setReport(true)} /></div>;
  const engineDriven = !!joining || (!!hosting && ENGINE_STAGES.includes(hosting.stage));
  if (s && failure && engineDriven && joining?.stage !== 'failed' && hosting?.stage !== 'ended') body = <div className="space-y-3">{body}<FailureNotice failure={failure} onReport={() => setReport(true)} /></div>;
  const showAbout = about && onList;
  return (
    <>
      <Dialog screen={showAbout ? 'settings/devices/about' : 'settings/devices'} open={open} onClose={() => { setAbout(false); close(); }} title={showAbout ? W.aboutTitle : title} size={size} destructive={destructive}
        onBack={showAbout ? () => setAbout(false) : onBack} footer={showAbout ? undefined : footer} headerActions={onList && !about ? <InfoIconButton onClick={() => setAbout(true)} /> : undefined}>
        {showAbout ? <SettingsExplainer intro={W.aboutIntro} sections={[{ heading: W.aboutHeading, paragraphs: [...W.aboutBody] }]} /> : body}
      </Dialog>
      {/* design-2 S-1: right after a pairing succeeds here (this device joined, or added one), a phone is asked once about running in the background */}
      <BatteryAsk trigger={joining?.stage === 'done' || hosting?.stage === 'added'} />
      <Dialog open={directAsk} onClose={() => setDirectAsk(false)} size="panel" title={directWords.askTitle} screen="settings/devices-direct-ask">
        <DirectAskBody onContinue={() => { setDirectAsk(false); void (async () => { try { await b?.setDirectAskShown?.(true); } catch (cause) { console.warn("[mesh] couldn't record the answer to the same-wifi window:", cause instanceof Error ? cause.message : cause); } await setDirect(true); })(); }} onCancel={() => setDirectAsk(false)} />
      </Dialog>
      {reportBox}
    </>
  );
}

/** The one-time "not on for 30 days" popup. Shown only while Settings is open (`active`), never over whatever the person is doing (review F13).
 *  Escape, ✕ or clicking away mean "ask me later" (it shows again next time Settings opens); only the Keep it button is final. */
export const MeshStaleOffer = memo(function MeshStaleOffer({ active }: { active: boolean }) {
  const { state: s, refresh } = useMeshState(false);
  useScreenOpen('settings/devices-stale', () => undefined); // photo-only build: the popup opens by itself from the state, so the opener has nothing to do
  const [later, setLater] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<MeshFailure | null>(null);
  const [report, setReport] = useState(false);
  // Each time Settings opens the offer is asked about afresh (the state is read again, so a device that came back on is not offered).
  useEffect(() => { if (active) { setLater(false); setFailure(null); void refresh(); } }, [active, refresh]);
  const offer = active && s?.on ? s.stale : null;
  const b = bridge();
  if (!offer || later || !b) return null;
  const keep = () => { void b.staleAnswer(offer.id, false); setLater(true); };
  const remove = async () => {
    setBusy(true); setFailure(null);
    try {
      const r = await b.staleAnswer(offer.id, true);
      if (r.ok) setLater(true); else setFailure((r as { failure?: MeshFailure }).failure ?? { reason: 'error' });
    } catch { setFailure({ reason: 'error' }); } finally { setBusy(false); }
  };
  return (
    <>
      <Dialog screen="settings/devices-stale" open onClose={() => setLater(true)} title={W.staleTitle(offer.name, offer.days)} size="panel" destructive>
        <div className="space-y-3">
          <StaleBody offer={offer} busy={busy} onKeep={keep} onRemove={() => void remove()} />
          {failure && <FailureNotice failure={failure} onReport={() => setReport(true)} />}
        </div>
      </Dialog>
      <BugReportPopup open={report} onClose={() => setReport(false)} context={{ surface: 'Devices' }} />
    </>
  );
});
