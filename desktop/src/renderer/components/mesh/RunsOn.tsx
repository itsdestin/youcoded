// "Runs on" in the new-chat form: start the chat on another of the person's devices that is on. With another device
// picked, the folder, model and Skip permissions rows are that device's own; this device's picks are left untouched.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { MeshDeviceRow, MeshFailure, MeshNewChatFailure, MeshNewChatOffer, MeshNewChatWish } from '../../../shared/mesh-devices-types';
import FolderSwitcher from '../FolderSwitcher';
import ModelPicker, { type ModelChoice } from '../model/ModelPicker';
import { SkipPermissionsCaption } from '../SkipPermissionsCaption';
import { SkipPermissionsInfoTooltip } from '../SkipPermissionsInfoTooltip';
import { ErrorState, LoadingState, Select, Toggle } from '../ui';
import type { NewSessionFormState } from '../NewSessionForm';
import { NO_FOLDER_CWD } from '../../../shared/no-folder';
import { deviceNoun } from '../../platform';
import { MonitorIcon, PhoneIcon } from './MonitorIcon';
import { deviceLabel, failureWords, watchWords } from './mesh-words';
import { useReach } from './reach';

const HERE = '';
/** How long one press keeps trying while the other device is briefly busy or connecting. */
const WAIT_MS = 30_000;
const STEP_MS = 2_000;
const BRIEF: readonly MeshNewChatFailure[] = ['busy', 'no-answer', 'device-offline'];
/** The other device's choices have changed under the form: read them again and try once more. */
const STALE: readonly MeshNewChatFailure[] = ['project-missing', 'model-missing', 'bad-request', 'not-available'];
/**
 * WHY some keep their request id: after these the other device may have started the chat, and it answers a repeat of
 * the same id from its record instead of starting a second one. After any other answer nothing was started.
 */
const MAYBE_STARTED: readonly MeshNewChatFailure[] = ['no-answer', 'unknown-result', 'device-offline'];
const requests = new Map<string, string>();
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const newId = () => crypto.randomUUID().replace(/-/g, '');

interface Theirs { project: string; choice: ModelChoice | null }

/** The folder and model to open on for a device: what was picked here when that device has it too. */
export function fitTo(offer: MeshNewChatOffer, projectName: string | null, choice: ModelChoice | null): Theirs {
  const ok = (kind: MeshNewChatWish['kind']) => offer.kinds.some((k) => k.kind === kind && !k.refusal);
  const project = projectName === null ? NO_FOLDER_CWD
    : (offer.projects.find((p) => p.name === projectName) ?? offer.projects[0])?.path ?? NO_FOLDER_CWD;
  switch (choice?.runtime) {
    case 'claude':
      if (ok('claude-code') && offer.claudeModels.includes(choice.alias)) return { project, choice };
      break;
    case 'native': {
      const same = ok('native') ? offer.nativeModels.catalog.find((m) => m.id === choice.modelId) : undefined;
      if (same) return { project, choice: { runtime: 'native', providerId: same.providerId, modelId: same.id } };
      break;
    }
    case 'antigravity':
      if (ok('antigravity') && (!choice.modelId || offer.agyModels.some((m) => m.id === choice.modelId))) return { project, choice };
      break;
  }
  const own = offer.nativeModels.catalog[0];
  const fallback: ModelChoice | null = ok('claude-code') && offer.claudeModels.length
    ? { runtime: 'claude', alias: offer.claudeModels.includes('sonnet') ? 'sonnet' : offer.claudeModels[0] }
    : ok('native') && own ? { runtime: 'native', providerId: own.providerId, modelId: own.id }
      : ok('antigravity') ? { runtime: 'antigravity' } : null;
  return { project, choice: fallback };
}

function wishFor(t: Theirs, dangerous: boolean): MeshNewChatWish | null {
  const c = t.choice;
  if (!c) return null;
  const base = { project: t.project === NO_FOLDER_CWD ? null : t.project, provider: null, preset: null, effort: null, fast: null, mode: null };
  switch (c.runtime) {
    case 'claude': return { ...base, kind: 'claude-code', model: c.alias, mode: dangerous ? 'bypass' : null };
    case 'native': return { ...base, kind: 'native', model: c.modelId, provider: c.providerId };
    case 'antigravity': return { ...base, kind: 'antigravity', model: c.modelId ?? null };
  }
}

type OfferState = { kind: 'loading' } | { kind: 'ok'; offer: MeshNewChatOffer } | { kind: 'no'; reason: MeshNewChatFailure };

async function readOffer(device: string): Promise<OfferState> {
  const until = Date.now() + WAIT_MS;
  for (;;) {
    let r;
    try { r = await window.claude.mesh!.newChatOffer!(device); } catch { return { kind: 'no', reason: 'no-answer' }; }
    if (r.ok) return { kind: 'ok', offer: r.offer };
    if (!BRIEF.includes(r.reason) || Date.now() > until) return { kind: 'no', reason: r.reason };
    await pause(STEP_MS);
  }
}

function useOtherDevices(): MeshDeviceRow[] {
  const [rows, setRows] = useState<MeshDeviceRow[]>([]);
  useEffect(() => {
    let live = true;
    const ask = () => {
      void window.claude?.mesh?.state().then((s) => { if (live) setRows(s?.on && s.inSet ? (s.devices ?? []).filter((d) => !d.isThis && !d.pending) : []); })
        .catch(() => { /* benign: the box stays hidden or keeps the last list */ });
    };
    ask();
    const again = setInterval(() => { if (!document.hidden) ask(); }, 5_000);
    return () => { live = false; clearInterval(again); };
  }, []);
  return rows;
}

export default function RunsOn({ form, children }: { form: NewSessionFormState; children: ReactNode }) {
  const others = useOtherDevices();
  const [device, setDevice] = useState(HERE);
  const [state, setState] = useState<OfferState>({ kind: 'loading' });
  const [theirs, setTheirs] = useState<Theirs>({ project: NO_FOLDER_CWD, choice: null });
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<MeshNewChatFailure | null>(null);
  const picked = others.find((d) => d.id === device);
  const away = device !== HERE;
  const name = picked?.name ?? 'That device';

  // The picks on this device, read at the moment another is chosen.
  const local = useRef({ cwd: form.cwd, choice: form.modelChoice });
  local.current = { cwd: form.cwd, choice: form.modelChoice };

  const asking = useRef('');   // a slower answer from a device picked earlier must not replace this one
  const load = useCallback(async (id: string) => {
    asking.current = id;
    setState({ kind: 'loading' });
    const next = await readOffer(id);
    if (asking.current !== id) return;
    setState(next);
    if (next.kind !== 'ok') return;
    const cwd = local.current.cwd;
    const projectName = cwd === NO_FOLDER_CWD ? null : cwd.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? '';
    setTheirs(fitTo(next.offer, projectName, local.current.choice));
  }, []);
  const pick = (id: string) => { chosen.current = true; setDevice(id); setFailed(null); asking.current = id; if (id !== HERE) void load(id); };
  // On a phone the super-host is offered first and picked while it is on, unless the person has picked.
  const chosen = useRef(false);
  const phone = deviceNoun() === 'phone';
  const home = phone ? others.find((d) => d.superHost) : undefined;
  const homeOn = home?.online ? home.id : undefined;
  useEffect(() => { if (homeOn && !chosen.current) pick(homeOn); }, [homeOn]); // eslint-disable-line react-hooks/exhaustive-deps
  // the picked device was removed, or the Mesh switched off: the form goes back to this device
  useEffect(() => { if (away && !picked && !busy) { setDevice(HERE); setFailed(null); } }, [away, picked, busy]);

  const wish = away && state.kind === 'ok' ? wishFor(theirs, form.dangerous) : null;
  const wishRef = useRef(wish);
  wishRef.current = wish;
  const after = useRef<(() => void) | undefined>(undefined);
  const running = useRef(false);

  const start = useCallback(async (onStarted?: (sessionId?: string) => void) => {
    const asked = wishRef.current;
    if (!asked || running.current) return;
    running.current = true;
    after.current = onStarted;
    setBusy(true); setFailed(null);
    const key = JSON.stringify([device, asked]);
    const until = Date.now() + WAIT_MS;
    let reread = false;
    let sessionId: string | undefined;
    let reason: MeshNewChatFailure | null = null;
    for (;;) {
      const request = requests.get(key) ?? newId();
      requests.set(key, request);
      try {
        const r = await window.claude.mesh!.startChatOn!({ device, request, wish: asked });
        if (r.ok) { sessionId = r.sessionId; reason = null; requests.delete(key); break; }
        reason = r.reason;
      } catch { reason = 'no-answer'; }
      if (!MAYBE_STARTED.includes(reason)) requests.delete(key);
      if (STALE.includes(reason) && !reread) {
        reread = true;
        const fresh = await readOffer(device);
        if (fresh.kind === 'ok') setState(fresh);
        continue;
      }
      if (!BRIEF.includes(reason) || Date.now() > until) break;
      await pause(STEP_MS);
    }
    running.current = false;
    setBusy(false);
    if (reason) setFailed(reason);
    else onStarted?.(sessionId);
  }, [device]);

  const { setAway } = form;
  const reach = useReach();
  const ready = !!wish;
  const skips = !!wish && wish.mode === 'bypass';
  useEffect(() => {
    setAway(away ? { ready, busy, skips, start } : null);
  }, [setAway, away, ready, busy, skips, start]);
  useEffect(() => () => setAway(null), [setAway]);

  const icon = (phone: boolean) => <span className="flex w-3 h-3 shrink-0">{phone ? <PhoneIcon /> : <MonitorIcon />}</span>;
  const deviceOption = (d: MeshDeviceRow) => ({ value: d.id, label: deviceLabel({ name: d.name, isThis: false, offline: !d.online && reach === 'known' }), disabled: !d.online && d.id !== device, icon: icon(d.platform === 'android') });
  const options = [
    ...(home ? [deviceOption(home)] : []),
    { value: HERE, label: `This ${deviceNoun()}`, icon: icon(phone) },
    ...others.filter((d) => d !== home).map(deviceOption),
  ];
  const offer = state.kind === 'ok' ? state.offer : null;
  const usable = (kind: MeshNewChatWish['kind']) => !!offer?.kinds.some((k) => k.kind === kind && !k.refusal);
  return (
    <>
      {/* a slot that stays when empty, so the rows below are not rebuilt as the box appears */}
      {others.length ? (
        <div>
          <label className="text-xs font-medium text-fg-muted mb-1 block">Runs on</label>
          {/* above the list: the open list would cover a line under it */}
          {reach === 'offline' && others.some((d) => !d.online) && <p className="text-2xs text-fg-muted mb-1">{watchWords.offlineHere}</p>}
          <Select size="sm" className="w-full" aria-label="Runs on" options={options} value={device} onChange={pick} disabled={busy} escapeHost />
        </div>
      ) : null}
      {!away ? children : state.kind === 'loading' ? <LoadingState what={name} variant="inline" />
        : state.kind === 'no' ? <Failure reason={state.reason} name={name} onRetry={() => void load(device)} />
          : (
            <>
              <div>
                <label className="text-xs font-medium text-fg-muted mb-1 block">Project folder</label>
                <FolderSwitcher value={theirs.project} autoSelect={false} onChange={(project) => setTheirs((t) => ({ ...t, project }))}
                  hostFolders={offer!.projects.map((p) => ({ path: p.path, nickname: p.name, exists: true, addedAt: 0 }))} />
              </div>
              <div>
                <label className="text-xs font-medium text-fg-muted mb-1 block">Model</label>
                <ModelPicker value={theirs.choice} onSelect={(choice) => setTheirs((t) => ({ ...t, choice }))} runsOn="host"
                  includeClaude={usable('claude-code')} includeNative={usable('native')} includeAntigravity={usable('antigravity')}
                  hostLists={{
                    providers: offer!.nativeModels.providers,
                    catalog: [...offer!.nativeModels.catalog, ...offer!.agyModels.map((m) => ({ id: m.id, providerId: 'antigravity', label: m.label }))],
                  }} />
              </div>
              {theirs.choice?.runtime === 'claude' && form.skipUnlocked && (
                <>
                  <div className="flex items-center justify-between">
                    <label className="text-xs font-medium text-fg-muted inline-flex items-center">Skip permissions<SkipPermissionsInfoTooltip /></label>
                    <Toggle checked={form.dangerous} tone="danger" aria-label="Skip permissions"
                      onChange={(next) => (next ? form.gateSkip(() => form.setDangerous(true)) : form.setDangerous(false))} />
                  </div>
                  {form.dangerous && <SkipPermissionsCaption />}
                </>
              )}
            </>
          )}
      {away && failed && <Failure reason={failed} name={name} onRetry={() => void start(after.current)} />}
    </>
  );
}

/** Approved sentences only; where the person has none, the app's general line. */
function Failure({ reason, name, onRetry }: { reason: MeshNewChatFailure; name: string; onRetry: () => void }) {
  if (reason === 'unknown-result') {
    // DRAFT wording: it may have started, so nothing here may say it did not.
    return <ErrorState variant="inline" message={`This chat may already have started on ${name}. Check there before starting another.`} onRetry={onRetry} />;
  }
  // 'busy' from a start means busy with a chat; the word list uses that key for a busy pairing
  const words = STALE.includes(reason) ? { general: true as const } : failureWords({ reason: (reason === 'busy' ? 'target-busy' : reason) as MeshFailure['reason'] }, name);
  return <ErrorState variant="inline" message={'message' in words ? words.message : "Couldn't start a session."} onRetry={onRetry} />;
}
