// The Devices screens as the app shows them: the Settings row and the popup that walks the list, adding, joining, removing and the unlock.
//
// WHY this is the only file here that calls window.claude.mesh: every screen below is DevicesViews.tsx handed a snapshot (`MeshState`);
// the engine's pairing is a conversation that moves on its own, so this polls one snapshot and draws whatever stage it reports, instead
// of keeping a second copy of the stages. With the Mesh switch off the first answer is `{ on: false }` and the row never appears.
// Only things that are the PERSON's place in a screen (which screen they opened, what they typed, which boxes they ticked) live here.
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { memoWhileClosed } from '../memo-while-closed';
import { Dialog, SettingRow } from '../ui';
import { BugReportPopup } from '../development/BugReportPopup';
import { useScreenOpen } from '../../shoot-mode';
import type { MeshAck, MeshFailure, MeshRemovePreview, MeshState, MeshUnlockIntent } from '../../../shared/mesh-devices-types';
import { CameraScan, canScan, codeFromScan } from './CameraScan';
import { AddDeviceBody, CountsBody, DeviceListBody, FailureNotice, JoinScanBody, JoinTypeBody, NumberAskBody, NumberWaitBody, RemoveBody, StaleBody, UnlockBody } from './DevicesViews';
import { W } from './mesh-words';
import { OneJobCard, OneJobText, Button, Callout } from '../ui';

const POLL_MS = 1500;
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
    const t = setInterval(() => { if (ticking.current) return; ticking.current = true; void refresh().finally(() => { ticking.current = false; }); }, POLL_MS);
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
  const { state, refresh } = useMeshState(false);
  useEffect(() => { void refresh(); }, [refresh]);
  useScreenOpen('settings/devices', () => setOpen(true)); // photo-only build: `shoot` opens it by name
  // WHY a stable callback + memoWhileClosed on the dialog (performance rule 2): a closed Devices popup does no work when Settings redraws.
  const closeDevices = useCallback(() => { setOpen(false); void refresh(); }, [refresh]);
  if (!state?.on) return null;
  const others = (state.devices?.length ?? 1) - 1;
  const description = !state.inSet ? W.rowNone : others <= 0 ? W.rowOnly : W.rowSome(others);
  return (
    <>
      <SettingRow icon={icon} title={W.rowTitle} description={description} onClick={() => setOpen(true)} />
      <DevicesDialogMemo open={open} onClose={closeDevices} />
    </>
  );
}

type View = 'list' | 'add' | 'join-scan' | 'join-type' | 'remove' | 'unlock';
type Pending = { kind: 'add' } | { kind: 'remove' } | { kind: 'combine' } | { kind: 'join'; code: string };

const DevicesDialogMemo = memoWhileClosed(DevicesDialog);
function DevicesDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { state: s, refresh } = useMeshState(open);
  const [view, setView] = useState<View>('list');
  const [hostStep, setHostStep] = useState<'number' | 'counts'>('number');
  const [pending, setPending] = useState<Pending | null>(null);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<MeshFailure | null>(null);
  const [cameraOk, setCameraOk] = useState(true);
  const [preview, setPreview] = useState<MeshRemovePreview | null>(null);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [note, setNote] = useState<string | null>(null);
  const [report, setReport] = useState(false);
  const b = bridge();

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
    setView('list'); setHostStep('number'); setPending(null); setFailure(null); setPreview(null); setTicked(new Set()); setTyped(''); setNote(null);
    onClose();
  };
  const toList = async () => {
    if (s?.hosting) await b?.addClose();
    if (s?.joining) await b?.joinCancel();
    setView('list'); setHostStep('number'); setPending(null); setFailure(null); setPreview(null); setTicked(new Set());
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
  const openJoin = () => { setNote(null); setFailure(null); setCameraOk(canScan()); setView(canScan() ? 'join-scan' : 'join-type'); };
  const doJoin = async (code: string) => { const r = await run(() => b!.join(code)); setView('join-type'); if (r?.ok) setPending(null); }; // WHY the typing screen either way: the engine's own joining state takes over the screen once it starts
  const doAdd = async () => { const r = await run(() => b!.addDecide(true)); if (r?.ok) { setPending(null); setView('list'); } };
  const doRemove = async () => {
    if (!preview) return;
    const named = new Map([preview.device, ...preview.added].map((d) => [d.id, d.name]));
    const names = (ids: string[]) => ids.map((i) => named.get(i) ?? 'A device');
    const r = await run(() => b!.remove([preview.device.id, ...ticked]));
    if (r?.ok) {
      setNote((r as { pending: string[] }).pending.length ? W.removePending : null);
      setPending(null); setPreview(null); setTicked(new Set()); setView('list');
      return;
    }
    const f = r as { removed?: string[]; pending?: string[]; notRemoved?: string[] } | null;
    const gone = [...(f?.removed ?? []), ...(f?.pending ?? [])];
    if (gone.length) {
      // WHY back to the list with a plain sentence (review F10): some devices ARE gone, so the popup (which still lists them) would be wrong; the failure stays shown above the list.
      setNote(`${W.partialRemoved(names(gone), names(f?.notRemoved ?? []))}${f?.pending?.length ? ` ${W.removePending}` : ''}`);
      setPending(null); setPreview(null); setTicked(new Set()); setView('list');
    } else { setPending(null); setView('remove'); }
  };
  const doCombine = async () => { const r = await run(() => Promise.resolve(b!.joinDecide(true))); if (r?.ok) setPending(null); };
  const doIt = (p: Pending) => (p.kind === 'add' ? doAdd() : p.kind === 'combine' ? doCombine() : p.kind === 'join' ? doJoin(p.code) : doRemove());
  /** WHY the screen names only WHAT is to be confirmed: the app (main process) asks the device's own lock and decides; this screen never says "confirmed". */
  // WHY the number and the code are sent: the app checks them against the engine's current question, so a yes is never spent on a question the person did not see.
  const intentOf = (p: Pending): MeshUnlockIntent => p.kind === 'remove' ? { kind: 'remove', devices: [preview?.device.id ?? '', ...ticked] } : p.kind === 'join' ? { kind: 'join', code: p.code } : p.kind === 'add' ? { kind: 'add', number: hosting?.number ?? '' } : { kind: 'combine', number: joining?.number ?? '' };
  // WHY the confirmation only when this device is alone: a device with companions is asked "combine?" once the other side agrees, and that is its one confirmation (mirrors MeshDevicesUi.join).
  const join = (code: string) => ((s?.devices?.length ?? 0) <= 1 ? withUnlock({ kind: 'join', code }) : doJoin(code));
  /** Ask the device's own unlock (the system's prompt, opened by the app). Only a device with NO lock gets the app's own "Confirm it is you" screen. */
  const withUnlock = async (p: Pending) => {
    // WHY no "already confirmed, skip" shortcut (a confirmation belongs to one action and is spent by it): every action starts by asking, so a click can never land on a spent or expired one.
    const r = await run(() => b!.unlock(intentOf(p)));
    if (r?.ok) return doIt(p);
    if (r && !r.ok && r.failure.reason === 'confirm-in-app') { setFailure(null); setPending(p); setView('unlock'); }
    else if (r && !r.ok && p.kind === 'join') setView('join-type'); // a refused join stays where the code was typed, with the reason showing
  };
  /** The app's own Confirm was pressed. The app only believes it on a device with no lock; with a lock it asks the lock instead. */
  const confirmUnlock = async () => {
    if (!pending) return;
    const r = await run(() => b!.unlock(intentOf(pending), true));
    if (r?.ok) await doIt(pending);
  };
  const startRemove = async (id: string) => {
    setNote(null);
    const r = await run(() => b!.removePreview(id));
    if (r && r.ok) { setPreview((r as { preview: MeshRemovePreview }).preview); setTicked(new Set()); setView('remove'); }
  };

  const hosting = s?.hosting ?? null;
  const joining = s?.joining ?? null;
  const now = Date.now();
  const reportBox = <BugReportPopup open={report} onClose={() => setReport(false)} context={{ surface: 'Devices' }} />;
  const nameOfWho = hosting?.who?.name ?? 'The new device';
  const together = (c: { together: Array<{ name: string }> } | undefined) => (c?.together ?? []).map((d) => d.name);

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
    title = joining.stage === 'combine' ? W.combineTitle : W.waitTitle;
    size = joining.stage === 'combine' ? 'panel' : 'prompt';
    if (joining.stage === 'failed') {
      body = <FailureNotice failure={joining.failure ?? { reason: 'error' }} onReport={() => setReport(true)} onRetry={() => { void b?.joinCancel().then(() => { setFailure(null); setView(canScan() && cameraOk ? 'join-scan' : 'join-type'); return refresh(); }); }} />;
    } else if (joining.stage === 'done') {
      body = <OneJobCard actions={<Button onClick={() => { void b?.joinCancel().then(() => { setNote(W.joinedNote); setView('list'); return refresh(); }); }}>{W.done}</Button>}><OneJobText><p>{W.joinedNote}</p></OneJobText></OneJobCard>;
    } else if (joining.stage === 'combine' && view === 'unlock' && pending?.kind === 'combine') {
      title = W.unlockTitle; size = 'prompt';
      body = <UnlockBody line={W.unlockCombine} busy={busy} onConfirm={() => void confirmUnlock()} onCancel={() => { setPending(null); setView('list'); }} />;
    } else if (joining.stage === 'combine' && joining.combine) {
      body = <CountsBody mine={joining.combine.mine} theirs={joining.combine.theirs} together={together(joining.combine)} busy={busy}
        onYes={() => void withUnlock({ kind: 'combine' })} onCancel={() => void run(() => Promise.resolve(b!.joinDecide(false)))} />;
    } else {
      body = <NumberWaitBody number={joining.number ?? null} onCancel={joining.stage === 'adding' ? undefined : () => void toList()} waiting={joining.stage === 'connecting' ? W.connecting : joining.stage === 'adding' ? W.finishing : W.waitUnder} />;
    }
  } else if (hosting && (hosting.stage === 'asking' || hosting.stage === 'waiting-agree' || hosting.stage === 'added' || hosting.stage === 'declined')) {
    // A device typed this device's code.
    if (hosting.stage === 'asking' && view === 'unlock' && pending?.kind === 'add') {
      title = W.unlockTitle; size = 'prompt';
      body = <UnlockBody line={W.unlockAdd(nameOfWho)} busy={busy} onConfirm={() => void confirmUnlock()} onCancel={() => { setPending(null); setView('add'); setHostStep('number'); }} />;
    } else if (hosting.stage === 'asking' && hostStep === 'counts' && hosting.combine) {
      title = W.combineTitle;
      body = <CountsBody mine={hosting.combine.mine} theirs={hosting.combine.theirs} together={together(hosting.combine)} busy={busy}
        onYes={() => void withUnlock({ kind: 'add' })} onCancel={() => void run(() => b!.addDecide(false))} />;
    } else if (hosting.stage === 'asking') {
      title = W.askTitle; size = 'prompt';
      body = <NumberAskBody name={nameOfWho} number={hosting.number ?? ''} busy={busy}
        onAdd={() => (hosting.combine ? setHostStep('counts') : void withUnlock({ kind: 'add' }))} onCancel={() => void run(() => b!.addDecide(false))} />;
    } else if (hosting.stage === 'waiting-agree') {
      title = W.waitTitle; size = 'prompt';
      body = <NumberWaitBody number={null} waiting={W.waitAgree(nameOfWho)} />;
    } else if (hosting.stage === 'added') {
      title = W.addTitle; size = 'prompt';
      body = <OneJobCard actions={<Button onClick={() => void toList()}>{W.done}</Button>}><OneJobText><p>{W.addedNote(nameOfWho)}</p></OneJobText></OneJobCard>;
    } else {
      title = W.addTitle; size = 'prompt';
      body = <FailureNotice failure={{ reason: 'declined-here' }} onReport={() => setReport(true)} onRetry={() => void toList()} />;
    }
  } else if (view === 'unlock' && pending?.kind === 'join') {
    title = W.unlockTitle; size = 'prompt';
    body = <UnlockBody line={W.unlockJoin} busy={busy} onConfirm={() => void confirmUnlock()} onCancel={() => { setPending(null); setView('join-type'); }} />;
  } else if (view === 'unlock' && pending?.kind === 'remove' && preview) {
    title = W.unlockTitle; size = 'prompt';
    body = <UnlockBody line={ticked.size ? W.unlockRemoveMany(1 + ticked.size) : W.unlockRemove(preview.device.name)} busy={busy} onConfirm={() => void confirmUnlock()} onCancel={() => { setPending(null); setView('remove'); }} />;
  } else if (view === 'remove' && preview) {
    title = W.removeTitle(preview.device.name); destructive = true;
    body = <RemoveBody preview={preview} ticked={ticked} busy={busy} failure={failure} onReport={() => setReport(true)}
      onTick={(id, on) => setTicked((t) => { const n = new Set(t); if (on) n.add(id); else n.delete(id); return n; })}
      onRemove={() => void withUnlock({ kind: 'remove' })} onCancel={() => { setPreview(null); setTicked(new Set()); setFailure(null); setView('list'); }} />;
  } else if (view === 'add') {
    title = W.addTitle; // WHY no back arrow: the chosen Add-a-device drawing has none; the ✕ closes the popup and the open code with it
    body = hosting
      ? <AddDeviceBody hosting={hosting} now={now} onNewCode={() => void run(async () => { await b!.addClose(); return b!.addOpen(); })} />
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
      ? <div className="space-y-2"><Button className="w-full" onClick={() => void openAdd()}>{W.addDevice}</Button><Button variant="ghost" className="w-full" onClick={openJoin}>{W.joinOther}</Button></div>
      : <Button className="w-full" onClick={openJoin}>{W.listJoin}</Button>;
    body = (
      <div className="space-y-3">
        {note && <Callout compact tone="info">{note}</Callout>}
        {failure && <FailureNotice failure={failure} onReport={() => setReport(true)} />}
        <DeviceListBody devices={s.devices ?? []} inSet={!!s.inSet} now={now} onRemove={(d) => void startRemove(d.id)} />
      </div>
    );
  }

  // WHY a trailing notice for every engine-driven screen: a refused yes or no (no unlock, a device that left the list) must be SAID where the person pressed it;
  // the list, typing and remove screens already draw their own copy of `failure`.
  const engineDriven = !!joining || (!!hosting && ['asking', 'waiting-agree', 'added', 'declined'].includes(hosting.stage));
  if (s && failure && engineDriven && joining?.stage !== 'failed') body = <div className="space-y-3">{body}<FailureNotice failure={failure} onReport={() => setReport(true)} /></div>;
  return (
    <>
      <Dialog screen="settings/devices" open={open} onClose={close} title={title} size={size} destructive={destructive} onBack={onBack} footer={footer}>
        {body}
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
  const [unlocking, setUnlocking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<MeshFailure | null>(null);
  const [report, setReport] = useState(false);
  // Each time Settings opens the offer is asked about afresh (the state is read again, so a device that came back on is not offered).
  useEffect(() => { if (active) { setLater(false); setUnlocking(false); setFailure(null); void refresh(); } }, [active, refresh]);
  const offer = active && s?.on ? s.stale : null;
  const b = bridge();
  if (!offer || later || !b) return null;
  const keep = () => { void b.staleAnswer(offer.id, false); setLater(true); };
  const remove = async () => {
    setBusy(true); setFailure(null);
    try {
      const r = await b.staleAnswer(offer.id, true);
      if (r.ok) setLater(true); else setFailure((r as { failure?: MeshFailure }).failure ?? { reason: 'error' });
    } catch { setFailure({ reason: 'error' }); } finally { setBusy(false); setUnlocking(false); }
  };
  // WHY the same two steps as the Devices popup: the app asks the device's own lock first; only a device with none gets the app's own Confirm screen.
  const intent: MeshUnlockIntent = { kind: 'remove', devices: [offer.id] };
  const ask = async (inApp: boolean) => {
    setBusy(true); setFailure(null);
    const r = await b.unlock(intent, inApp);
    setBusy(false);
    if (r.ok) return remove();
    if (r.failure.reason === 'confirm-in-app') setUnlocking(true); else setFailure(r.failure);
  };
  const confirm = () => ask(true);
  return (
    <>
      <Dialog screen="settings/devices-stale" open onClose={() => setLater(true)} title={unlocking ? W.unlockTitle : W.staleTitle(offer.name, offer.days)} size="panel" destructive={!unlocking}>
        {unlocking
          ? <div className="space-y-3"><UnlockBody line={W.unlockRemove(offer.name)} busy={busy} onConfirm={() => void confirm()} onCancel={() => setUnlocking(false)} />{failure && <FailureNotice failure={failure} onReport={() => setReport(true)} />}</div>
          : <div className="space-y-3">
            <StaleBody offer={offer} busy={busy} onKeep={keep} onRemove={() => void ask(false)} />
            {failure && <FailureNotice failure={failure} onReport={() => setReport(true)} />}
          </div>}
      </Dialog>
      <BugReportPopup open={report} onClose={() => setReport(false)} context={{ surface: 'Devices' }} />
    </>
  );
});
