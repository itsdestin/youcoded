// What the Devices popup shows while a pairing is under way, and its list: each takes the engine's snapshot and the person's choices and
// returns the popup's title, size and body. No engine calls of their own are started here; DevicesFlow.tsx hands them in.
import type { ReactNode } from 'react';
import { deviceNoun } from '../../platform';
import { Button, Callout, OneJobCard, OneJobText } from '../ui';
import type { MeshAck, MeshBridge, MeshFailure, MeshHosting, MeshJoining, MeshState } from '../../../shared/mesh-devices-types';
import { PhoneBackgroundRow } from './BatteryAsk';
import { CountsBody, DeviceListBody, type DeviceCog, DirectRow, FailureNotice, NumberAskBody, SwitchRow } from './DevicesViews';
import { clockWords, nothingToCombine, W } from './mesh-words';

export interface Screen { title: string; size: 'panel' | 'prompt'; body: ReactNode; destructive?: boolean; onBack?: () => void; footer?: ReactNode }

/** The hosting stages the engine drives: they win over wherever the person was. */
export const ENGINE_STAGES: ReadonlyArray<MeshHosting['stage']> = ['asking', 'waiting-agree', 'added', 'declined', 'ended'];

/** This device is joining another set. */
export function joiningScreen(p: {
  joining: MeshJoining; step: 'number' | 'counts'; busy: boolean;
  onReport: () => void; onCounts: () => void; onYes: () => void; onNo: () => void; onRetry: () => void; onDone: () => void; onCancel: () => void;
}): Screen {
  const { joining, busy } = p;
  const counting = joining.stage === 'combine' && p.step === 'counts' && !!joining.combine;
  const asking = joining.stage === 'combine' || joining.stage === 'confirm';
  const waiting = (joining.stage === 'number' || joining.stage === 'adding') && !!joining.number;
  const title = counting ? W.combineTitle : asking || waiting ? W.askTitle : W.joinTitle;
  const at = (body: ReactNode): Screen => ({ title, size: counting ? 'panel' : 'prompt', body });
  if (joining.stage === 'failed') return at(<FailureNotice failure={joining.failure ?? { reason: 'error' }} onReport={p.onReport} onRetry={p.onRetry} />);
  if (joining.stage === 'done') return at(<OneJobCard actions={<Button onClick={p.onDone}>{W.done}</Button>}><OneJobText><p>{W.joinedNote}</p></OneJobText></OneJobCard>);
  if (counting) return at(<CountsBody mine={joining.combine!.mine} theirs={joining.combine!.theirs} busy={busy} onYes={p.onYes} onCancel={p.onNo} />);
  if (joining.stage === 'combine' || joining.stage === 'confirm') {
    const c = joining.stage === 'combine' ? joining.combine : undefined;
    return at(<NumberAskBody name={joining.hostName} number={joining.number ?? ''} network={joining.network} busy={busy}
      onAdd={() => (c && !nothingToCombine(c.mine, c.theirs) ? p.onCounts() : p.onYes())} onCancel={p.onNo} />);
  }
  const cancel = joining.stage === 'adding' ? undefined : p.onCancel;
  if (waiting) return at(<NumberAskBody name={joining.hostName} number={joining.number!} network={joining.network} onCancel={cancel} waiting />);
  return at(<OneJobCard actions={cancel ? <Button variant="secondary" onClick={cancel}>{W.cancel}</Button> : null}><OneJobText><p>{joining.stage === 'adding' ? W.finishing : W.connecting}</p></OneJobText></OneJobCard>);
}

/** A device typed this device's code. */
export function hostingScreen(p: {
  hosting: MeshHosting; step: 'number' | 'counts'; busy: boolean;
  onReport: () => void; onCounts: () => void; onYes: () => void; onNo: () => void; onDone: () => void; onRetry: () => void;
}): Screen {
  const { hosting, busy } = p;
  const who = hosting.who?.name ?? 'The new device';
  if (hosting.stage === 'asking' && p.step === 'counts' && hosting.combine) {
    return { title: W.combineTitle, size: 'panel', body: <CountsBody mine={hosting.combine.mine} theirs={hosting.combine.theirs} busy={busy} onYes={p.onYes} onCancel={p.onNo} /> };
  }
  if (hosting.stage === 'asking') {
    const c = hosting.combine;
    return { title: W.askTitle, size: 'prompt', body: <NumberAskBody name={who} number={hosting.number ?? ''} network={hosting.network} busy={busy}
      onAdd={() => (c && !nothingToCombine(c.mine, c.theirs) ? p.onCounts() : p.onYes())} onCancel={p.onNo} /> };
  }
  // WHY the same window while waiting: the person at the new device is comparing against it right now
  if (hosting.stage === 'waiting-agree') return { title: W.askTitle, size: 'prompt', body: <NumberAskBody name={who} number={hosting.number ?? ''} network={hosting.network} waiting /> };
  if (hosting.stage === 'added') return { title: W.addTitle, size: 'prompt', body: <OneJobCard actions={<Button onClick={p.onDone}>{W.done}</Button>}><OneJobText><p>{W.addedNote(who)}</p></OneJobText></OneJobCard> };
  if (hosting.stage === 'ended') return { title: W.addTitle, size: 'prompt', body: <FailureNotice failure={{ reason: 'meeting-ended' }} onReport={p.onReport} onRetry={p.onRetry} /> };
  return { title: W.addTitle, size: 'prompt', body: <FailureNotice failure={{ reason: 'declined-here' }} onReport={p.onReport} onRetry={p.onDone} /> };
}

/** The list of devices with its switches. */
export function listScreen(p: {
  s: MeshState; now: number; busy: boolean; note: string | null; still?: string | null; failure: MeshFailure | null; cog: DeviceCog | undefined; directBusy: boolean;
  bridge: MeshBridge | undefined; run: (fn: () => Promise<MeshAck>) => Promise<unknown>;
  onReport: () => void; onToggleDirect: () => void; onRemove: (id: string) => void; onAdd: () => void; onJoin: () => void;
}): Screen {
  const { s, busy, bridge: b, run, cog } = p;
  // WHY Join is a real outlined button under the filled Add (the pair Backup & sync uses), not a link-looking ghost.
  const footer = s.inSet
    ? <div className="space-y-2"><Button className="w-full" onClick={p.onAdd}>{W.addDevice}</Button><Button variant="secondary" className="w-full" onClick={p.onJoin}>{W.joinOther}</Button></div>
    : s.needsRepair ? undefined : <Button className="w-full" onClick={p.onJoin}>{W.listJoin}</Button>;
  const old = s.inSet && s.keepOldChats !== undefined && deviceNoun() !== 'phone' && b?.setKeepOldChats
    ? <SwitchRow kind="old" enabled={s.keepOldChats} bytes={s.keepOldChatsBytes} busy={busy} onToggle={() => void run(() => b.setKeepOldChats!(!s.keepOldChats))} /> : null;
  const cache = s.inSet && s.cloudCaching !== undefined && b?.setCloudCaching
    ? <SwitchRow kind="cache" enabled={s.cloudCaching} busy={busy} onToggle={() => void run(() => b.setCloudCaching!(!s.cloudCaching))} /> : null;
  const direct = s.inSet && s.direct?.available ? <DirectRow enabled={s.direct.enabled} busy={p.directBusy} onToggle={p.onToggleDirect} /> : null;
  const phone = s.inSet ? <PhoneBackgroundRow /> : null;
  const body = (
    <div className="space-y-3">
      {/* the box at the top, only while the engine reports a clock gap; it goes the moment the gap is gone */}
      {s.clockSkew && <Callout tone="warning" title={clockWords.title}>{clockWords.line(s.clockSkew)} {clockWords.fix}</Callout>}
      {p.note && <Callout compact tone="info">{p.note}</Callout>}
      {p.still && <Callout compact tone="info">{p.still}</Callout>}
      {p.failure && <FailureNotice failure={p.failure} onReport={p.onReport} />}
      {s.listBroken && <FailureNotice failure={{ reason: 'error' }} onReport={p.onReport} />}
      <DeviceListBody devices={s.devices ?? []} inSet={!!s.inSet} caching={!!s.cloudCaching} catchingUp={!!s.superHostCatchingUp} now={p.now} onRemove={(d) => p.onRemove(d.id)} {...(s.needsRepair ? { onRepair: p.onJoin } : {})} {...(cog ? { cog } : {})} />
      {/* every switch sits under the device lists, in one group; only warning boxes go above them */}
      {(direct || old || cache || phone) && <div className="space-y-2" data-devices-switches="">{direct}{old}{cache}{phone}</div>}
      <p className="text-xs text-fg-muted">{W.trustLine}</p>
    </div>
  );
  return { title: W.listTitle, size: 'panel', body, footer };
}
