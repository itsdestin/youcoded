// The Devices screens as the app shows them: the Settings row and the popup that walks the list, adding, joining, removing and the 30-day offer.
//
// WHY this is the only file here that calls window.claude.mesh: every screen below is DevicesViews.tsx handed a snapshot (`MeshState`);
// the engine's pairing is a conversation that moves on its own, so this polls one snapshot and draws whatever stage it reports, instead
// of keeping a second copy of the stages. With the Mesh switch off the first answer is `{ on: false }` and the row never appears.
// Only things that are the PERSON's place in a screen (which screen they opened, what they typed, which boxes they ticked) live here.
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { memoWhileClosed } from '../memo-while-closed';
import { Dialog, SettingRow } from '../ui';
import { deviceNoun, useCurrentPlatform } from '../../platform';
import { BugReportPopup } from '../development/BugReportPopup';
import { useScreenOpen } from '../../shoot-mode';
import type { MeshAck, MeshFailure, MeshRemovePreview, MeshState } from '../../../shared/mesh-devices-types';
import { CameraScan, canScan, codeFromScan } from './CameraScan';
import { SwitchRow, DirectAskBody, DirectRow, AddDeviceBody, CountsBody, DeviceListBody, type DeviceCog, FailureNotice, JoinScanBody, JoinTypeBody, NumberAskBody, MakeSuperHostBody, NumberWaitBody, RemoveBody, RenameBody, StaleBody } from './DevicesViews';
import { BatteryAsk } from './BatteryAsk';
import { clockWords, directWords, nothingToCombine, switchWords, W } from './mesh-words';
import { OPEN_DEVICES_EVENT, takeOpenDevices, takeOpenJoin } from './open-devices';
import { OneJobCard, OneJobText, Button, Callout, SectionLabel } from '../ui';

const POLL_MS = 1500;
const ok: MeshAck = { ok: true };
const bridge = () => (typeof window === 'undefined' ? undefined : window.claude?.mesh);

/** One snapshot of the engine's state, refreshed while `active`. `null` = not asked yet.
 *  WHY one request at a time and newest answer wins (review F11): "who is on" can take a moment; a slow answer must neither pile up polls nor overwrite a newer one. */
function useMeshState(active: boolean): { state: MeshState | null; refresh: () => Promise<MeshState | null> } {
  const [state, setState] = useState<MeshState | null>(null);
  const alive = useRef(true);
  const started = useRef(0);
  const shown = useRef(0);
  const open = useRef<Promise<MeshState | null> | null>(null);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const refresh = useCallback(() => {
    // A call made while another is open gets that one's answer, plus one more afterwards so a change made just now is not missed.
    const b = bridge();
    if (!b) return Promise.resolve(null);
    const go = (): Promise<MeshState | null> => {
      const mine = ++started.current;
      // WHY a failed read is "off": a host that cannot answer has nothing to show, and inventing a state would be worse than hiding the row.
      const p = b.state().catch(() => ({ on: false }) as MeshState).then((s) => {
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
  const ticking = useRef(false);
  useEffect(() => {
    if (!active) return;
    void refresh();
    // WHY: skip the re-read while the window is hidden, so nothing ticks when nobody is looking
    // (tests/visible-intervals.test.ts); the next visible tick catches up.
    const t = setInterval(() => { if (document.hidden || ticking.current) return; ticking.current = true; void refresh().finally(() => { ticking.current = false; }); }, POLL_MS);
    return () => clearInterval(t);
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
  // WHY: another device added or removed one while the app was open: the row's count follows at once, with no reload (the open popup already re-reads every 1.5 s).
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

const DevicesDialogMemo = memoWhileClosed(DevicesDialog);
function DevicesDialog({ open, onClose, startJoin = false }: { open: boolean; onClose: () => void; startJoin?: boolean }) {
  const { state: s, refresh } = useMeshState(open);
  const [view, setView] = useState<View>('list');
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
  // design-2 S-4/S-5: the same-wifi switch, and (Windows and Mac only) the small window shown before it is turned ON
  const [directBusy, setDirectBusy] = useState(false);
  const [directAsk, setDirectAsk] = useState(false);
  const os = useCurrentPlatform();
  useScreenOpen('settings/devices-direct-ask', () => setDirectAsk(true)); // photo-only: `shoot` opens the window by name
  const b = bridge();
  const setDirect = async (enabled: boolean) => {
    setDirectBusy(true);
    try { await b?.directSet?.(enabled); } catch (cause) { console.warn("[mesh] couldn't change the same-wifi setting:", cause instanceof Error ? cause.message : cause); } finally { setDirectBusy(false); await refresh(); }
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
    if (s?.joining) void b?.joinCancel();
    setView('list'); setHostStep('number'); setJoinStep('number'); setFailure(null); setPreview(null); setTicked(new Set()); setTyped(''); setNote(null);
    onClose();
  };
  const toList = async () => {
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
  const join = async (code: string) => { const r = await run(() => b!.join(code)); if (r && !r.ok) setView('join-type'); };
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
  const thisRow = s?.devices?.find((d) => d.isThis);
  const holderRow = s?.devices?.find((d) => d.superHost);
  const holdsRole = !!thisRow?.superHost;
  // WHY the cog even for one device: Rename works alone; "Make super-host" is offered once there are two devices and this one can hold the role (a phone cannot).
  const cog: DeviceCog | undefined = thisRow && !s?.needsRepair ? {
    canMake: !!thisRow.canBeSuperHost && (s?.devices?.length ?? 0) >= 2, holdsRole,
    onRename: () => { setNewName(thisRow.name); setFailure(null); setView('rename'); },
    onMake: () => { setFailure(null); setView('super-confirm'); },
    onStop: () => void run(async () => (await b?.removeSuperHost?.()) ?? ok),
  } : undefined;
  const doRename = async () => { const r = await run(async () => (await b?.renameDevice?.(newName.trim())) ?? ok); if (r?.ok) setView('list'); };
  const doMake = async () => { const r = await run(async () => (await b?.makeSuperHost?.()) ?? ok); if (r?.ok) setView('list'); };
  const hosting = s?.hosting ?? null;
  const joining = s?.joining ?? null;
  // Destin, devices built-screens deck, R-3, 2026-12-07: when the shown code's time runs out the engine reports stage 'closed'; this makes the next code at once.
  // WHY the engine's addOpen is enough: it shuts the old meeting before opening the new one (service.openPairingViaRelay), so only one code is ever valid.
  // WHY only while the Add screen is showing: the effect below needs `open`, view 'add' and a visible window; no background loop exists. A failure stops it (no retry loop): the person presses Try again.
  const renewing = useRef(false);
  const stillOnAdd = useRef(false);
  stillOnAdd.current = open && view === 'add';
  const renewCode = async () => {
    if (renewing.current) return;
    renewing.current = true;
    try {
      const r = await run(() => b!.addOpen());
      // The person left the Add screen while the new code was being made: close it again so no code stays open with nothing showing it.
      if (r && r.ok && !stillOnAdd.current) void b?.addClose();
    } finally { renewing.current = false; }
  };
  const expiredHere = open && view === 'add' && hosting?.stage === 'closed' && !failure && !busy;
  useEffect(() => {
    if (!expiredHere || (typeof document !== 'undefined' && document.hidden)) return;
    void renewCode();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- renewCode is rebuilt each render; the guard is `renewing`, the trigger is the stage turning 'closed'
  }, [expiredHere, s]);
  const now = Date.now();
  const reportBox = <BugReportPopup open={report} onClose={() => setReport(false)} context={{ surface: 'Devices' }} />;
  const nameOfWho = hosting?.who?.name ?? 'The new device';

  // ---- which screen: what the engine says is happening wins over the person's place in the list
  let title: string = W.listTitle;
  let size: 'panel' | 'prompt' = 'panel';
  let destructive = false;
  let onBack: (() => void) | undefined;
  let footer: React.ReactNode;
  let body: React.ReactNode;

  if (!s) {
    body = <OneJobText><p>Loading {W.loading}…</p></OneJobText>;
  } else if (joining) {
    // This device is joining another set.
    const counting = joining.stage === 'combine' && joinStep === 'counts' && !!joining.combine;
    title = counting ? W.combineTitle : joining.stage === 'combine' || joining.stage === 'confirm' ? W.askTitle : W.waitTitle;
    size = counting ? 'panel' : 'prompt';
    if (joining.stage === 'failed') {
      body = <FailureNotice failure={joining.failure ?? { reason: 'error' }} onReport={() => setReport(true)} onRetry={() => { void b?.joinCancel().then(() => { setFailure(null); setView(canScan() && cameraOk ? 'join-scan' : 'join-type'); return refresh(); }); }} />;
    } else if (joining.stage === 'done') {
      body = <OneJobCard actions={<Button onClick={() => { void b?.joinCancel().then(() => { setNote(W.joinedNote); setView('list'); return refresh(); }); }}>{W.done}</Button>}><OneJobText><p>{W.joinedNote}</p></OneJobText></OneJobCard>;
    } else if (counting) {
      body = <CountsBody mine={joining.combine!.mine} theirs={joining.combine!.theirs} busy={busy}
        onYes={() => void doCombine()} onCancel={() => void run(() => Promise.resolve(b!.joinDecide(false)))} />;
    } else if (joining.stage === 'combine' || joining.stage === 'confirm') {
      const c = joining.stage === 'combine' ? joining.combine : undefined;
      body = <NumberAskBody name={joining.hostName} number={joining.number ?? ''} network={joining.network} busy={busy}
        onAdd={() => (c && !nothingToCombine(c.mine, c.theirs) ? setJoinStep('counts') : void doCombine())} onCancel={() => void run(() => Promise.resolve(b!.joinDecide(false)))} />;
    } else {
      body = <NumberWaitBody number={joining.number ?? null} onCancel={joining.stage === 'adding' ? undefined : () => void toList()} waiting={joining.stage === 'connecting' ? W.connecting : joining.stage === 'adding' ? W.finishing : W.waitUnder} />;
    }
  } else if (hosting && (hosting.stage === 'asking' || hosting.stage === 'waiting-agree' || hosting.stage === 'added' || hosting.stage === 'declined')) {
    // A device typed this device's code.
    if (hosting.stage === 'asking' && hostStep === 'counts' && hosting.combine) {
      title = W.combineTitle;
      body = <CountsBody mine={hosting.combine.mine} theirs={hosting.combine.theirs} busy={busy}
        onYes={() => void doAdd()} onCancel={() => void run(() => b!.addDecide(false))} />;
    } else if (hosting.stage === 'asking') {
      title = W.askTitle; size = 'prompt';
      body = <NumberAskBody name={nameOfWho} number={hosting.number ?? ''} network={hosting.network} busy={busy}
        onAdd={() => (hosting.combine && !nothingToCombine(hosting.combine.mine, hosting.combine.theirs) ? setHostStep('counts') : void doAdd())} onCancel={() => void run(() => b!.addDecide(false))} />;
    } else if (hosting.stage === 'waiting-agree') {
      title = W.waitTitle; size = 'prompt';
      // WHY the number stays: the person at the new device is comparing against it right now
      body = <NumberWaitBody number={hosting.number ?? null} waiting={W.waitAgree(nameOfWho)} />;
    } else if (hosting.stage === 'added') {
      title = W.addTitle; size = 'prompt';
      body = <OneJobCard actions={<Button onClick={() => void toList()}>{W.done}</Button>}><OneJobText><p>{W.addedNote(nameOfWho)}</p></OneJobText></OneJobCard>;
    } else {
      title = W.addTitle; size = 'prompt';
      body = <FailureNotice failure={{ reason: 'declined-here' }} onReport={() => setReport(true)} onRetry={() => void toList()} />;
    }
  } else if (view === 'remove' && preview) {
    title = W.removeTitle(preview.device.name); destructive = true;
    body = <RemoveBody preview={preview} ticked={ticked} busy={busy} failure={failure} onReport={() => setReport(true)}
      onTick={(id, on) => setTicked((t) => { const n = new Set(t); if (on) n.add(id); else n.delete(id); return n; })}
      onRemove={() => void doRemove()} onCancel={() => { setPreview(null); setTicked(new Set()); setFailure(null); setView('list'); }} />;
  } else if (view === 'rename') {
    title = W.renameTitle; size = 'prompt';
    body = <RenameBody value={newName} onChange={setNewName} busy={busy} onSave={() => void doRename()} onCancel={() => setView('list')} />;
  } else if (view === 'super-confirm') {
    title = W.makeTitle; size = 'prompt';
    body = <MakeSuperHostBody holder={holderRow?.name ?? null} busy={busy} onMake={() => void doMake()} onCancel={() => setView('list')} />;
  } else if (view === 'add') {
    title = W.addTitle; // WHY no back arrow: the chosen Add-a-device drawing has none; the ✕ closes the popup and the open code with it
    body = hosting
      ? (hosting.stage === 'closed' && failure
        ? <FailureNotice failure={failure} onReport={() => setReport(true)} onRetry={() => void renewCode()} />
        : <AddDeviceBody hosting={hosting} now={now} />)
      : failure ? <FailureNotice failure={failure} onReport={() => setReport(true)} onRetry={() => void openAdd()} /> : <OneJobText><p>{W.addOpening}…</p></OneJobText>;
  } else if (view === 'join-scan') {
    title = W.joinTitle; onBack = () => setView('list');
    body = <JoinScanBody onType={() => setView('join-type')} camera={<CameraScan onCode={(raw) => void join(codeFromScan(raw))} onUnavailable={() => { setCameraOk(false); setView('join-type'); }} />} />;
  } else if (view === 'join-type') {
    title = W.joinTypeTitle; onBack = () => setView(cameraOk ? 'join-scan' : 'list');
    body = <JoinTypeBody value={typed} onChange={setTyped} busy={busy} failure={failure} onReport={() => setReport(true)} onJoin={() => void join(codeFromScan(typed))} />;
  } else {
    // the list
    footer = s.inSet
      ? <div className="space-y-2">{/* Destin, devices built-screens deck, R-2, 2026-12-07: Join is a real outlined button under the filled Add (the same pair Backup & sync uses), not a link-looking ghost. */}<Button className="w-full" onClick={() => void openAdd()}>{W.addDevice}</Button><Button variant="secondary" className="w-full" onClick={openJoin}>{W.joinOther}</Button></div>
      : <Button className="w-full" onClick={openJoin}>{W.listJoin}</Button>;
    body = (
      <div className="space-y-3">
        {/* design-2 S-6: the box at the top, only while the engine reports a clock gap; it goes the moment the gap is gone */}
        {s.clockSkew && <Callout tone="warning" title={clockWords.title}>{clockWords.line(s.clockSkew)} {clockWords.fix}</Callout>}
        {note && <Callout compact tone="info">{note}</Callout>}
        {s.inSet && s.direct?.available && <DirectRow enabled={s.direct.enabled} busy={directBusy} onToggle={() => void toggleDirect()} />}
        {failure && <FailureNotice failure={failure} onReport={() => setReport(true)} />}
        <DeviceListBody devices={s.devices ?? []} inSet={!!s.inSet} now={now} onRemove={(d) => void startRemove(d.id)} {...(s.needsRepair ? { onRepair: openJoin } : {})} {...(cog ? { cog } : {})}
          {...(s.inSet && s.keepOldChats !== undefined && deviceNoun() !== 'phone' && b?.setKeepOldChats ? { hereExtra: <SwitchRow kind="old" enabled={s.keepOldChats} busy={busy} onToggle={() => void run(() => b.setKeepOldChats!(!s.keepOldChats))} /> } : {})} />
        {s.inSet && s.cloudCaching !== undefined && b?.setCloudCaching && (
          <section><SectionLabel className="mb-2">{switchWords.allDevices}</SectionLabel><SwitchRow kind="cache" enabled={s.cloudCaching} busy={busy} onToggle={() => void run(() => b.setCloudCaching!(!s.cloudCaching))} /></section>
        )}
      </div>
    );
  }

  // WHY a trailing notice for every engine-driven screen: a refused yes or no (a question that changed, a device that left the list) must be SAID where the person pressed it;
  // the list, typing and remove screens already draw their own copy of `failure`.
  // WHY: a refused rename or role move is said on its own window, where the person pressed it.
  if (s && failure && (view === 'rename' || view === 'super-confirm')) body = <div className="space-y-3">{body}<FailureNotice failure={failure} onReport={() => setReport(true)} /></div>;
  const engineDriven = !!joining || (!!hosting && ['asking', 'waiting-agree', 'added', 'declined'].includes(hosting.stage));
  if (s && failure && engineDriven && joining?.stage !== 'failed') body = <div className="space-y-3">{body}<FailureNotice failure={failure} onReport={() => setReport(true)} /></div>;
  return (
    <>
      <Dialog screen="settings/devices" open={open} onClose={close} title={title} size={size} destructive={destructive} onBack={onBack} footer={footer}>
        {body}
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
