// The Devices screens' bodies, drawn from the app's shared pieces and given everything by props (no engine calls here).
//
// WHY presentational: each screen's states (empty, offline device, expired code, wrong code, numbers that do not match...) are
// tested and photographed by handing these the state; DevicesFlow.tsx is the only part that talks to window.claude.mesh.
// Layouts are the ones Destin picked on the Devices design deck (2026-12-06): plain rows (C-1), code and QR stacked (C-2), scan with a
// "type a code instead" button (C-3), the matching number (B-4), counts first (B-5), unlock (B-6), a remove popup (C-7) whose
// "devices it added" list starts unticked (C-8), and the 30-day popup (C-9).
// Reference surfaces: Remote access's paired-phones list (the rows), Backup & sync's Remove backup popup (the remove popup), and the
// one-job popup card (OneJobCard) every small popup in the app uses.
import { QRCodeSVG } from 'qrcode.react';
import { Button, Checkbox, ErrorState, OneJobCard, OneJobText, SectionLabel, SettingRow, TextInput } from '../ui';
import { CARD_LEVEL_1 } from '../ui';
import type { MeshDeviceRow, MeshFailure, MeshHoldings, MeshHosting, MeshRemovePreview, MeshStaleOffer } from '../../../shared/mesh-devices-types';
import { agoText, failureWords, holdingsText, kindLabel, W } from './mesh-words';

const dot = (online: boolean) => (online ? 'bg-green-400' : 'bg-fg-faint');

/** What a row says under the name. */
function rowStatus(d: MeshDeviceRow, now: number): string {
  if (d.isThis) return `${W.thisDevice} · ${kindLabel(d.platform)}`;
  const status = d.pending ? W.notFinished : d.online ? W.online : d.lastSeenMs !== null ? W.lastOn(agoText(d.lastSeenMs, now)) : W.offline;
  return `${status} · ${d.alwaysOn ? `${W.alwaysOn} · ` : ''}${kindLabel(d.platform)}`;
}

export function FailureNotice({ failure, onRetry, onReport }: { failure: MeshFailure; onRetry?: () => void; onReport: () => void }) {
  const w = failureWords(failure);
  if ('message' in w) return onRetry ? <ErrorState message={w.message} onRetry={onRetry} /> : <ErrorState message={w.message} onReportBug={onReport} />;
  // WHY general: the engine reported no cause we can name, so none is claimed.
  return <ErrorState title="Something went wrong" explainer="This step did not finish and no reason came back. Reporting it sends the app's logs along." onReportBug={onReport} onDiagnose={onReport} {...(onRetry ? { onRetry } : {})} />;
}

// ── C-1: the list, plain rows ─────────────────────────────────────────────────────

export function DeviceListBody({ devices, now, onRemove, inSet }: { devices: MeshDeviceRow[]; now: number; onRemove: (d: MeshDeviceRow) => void; inSet: boolean }) {
  if (!inSet) return <OneJobText><p>{W.listUnpaired}</p></OneJobText>;
  const here = devices.find((d) => d.isThis);
  const others = devices.filter((d) => !d.isThis);
  const row = (d: MeshDeviceRow) => (
    <SettingRow key={d.id} variant="item" icon={<span className={`w-2 h-2 rounded-full shrink-0 ${dot(d.online)}`} />} title={d.name} description={rowStatus(d, now)}
      control={d.isThis ? undefined : <Button variant="ghost" size="sm" aria-label={`${W.remove} ${d.name}`} onClick={() => onRemove(d)}>{W.remove}</Button>} />
  );
  return (
    <div className="space-y-4">
      {here && <section><SectionLabel className="mb-2">{W.thisDevice}</SectionLabel>{row(here)}</section>}
      {others.length > 0 && <section><SectionLabel className="mb-2">{W.otherDevices}</SectionLabel><div className="space-y-2">{others.map(row)}</div></section>}
    </div>
  );
}

// ── C-2: Add a device, code and QR together ───────────────────────────────────────

export function AddDeviceBody({ hosting, now, onNewCode }: { hosting: Pick<MeshHosting, 'code' | 'expiresAtMs' | 'stage'>; now: number; onNewCode: () => void }) {
  const expired = hosting.stage === 'closed';
  const minutes = Math.max(1, Math.ceil((hosting.expiresAtMs - now) / 60_000));
  return (
    <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
      <OneJobText><p>{W.addHow}</p></OneJobText>
      {/* WHY dimmed once expired: the picture stays so the screen does not jump, but it no longer looks usable. */}
      <div className={expired ? 'opacity-30' : ''} aria-hidden={expired}>
        <div className="flex justify-center bg-white rounded-lg p-3 w-fit mx-auto"><QRCodeSVG value={expired ? 'expired' : `youcoded-pair:${hosting.code}`} size={150} /></div>
      </div>
      <div className="space-y-1.5">
        <p className="text-xs text-fg-2">{W.addTypeLabel}</p>
        <div className={`bg-inset border border-edge-dim rounded-lg px-3 py-2 text-center font-mono text-sm tracking-wider text-fg select-all ${expired ? 'opacity-40' : ''}`}>{expired ? '----' : hosting.code}</div>
      </div>
      {expired
        ? <><p className="text-3xs text-fg-muted text-center">{W.addExpired}</p><Button className="w-full" onClick={onNewCode}>{W.addNewCode}</Button></>
        : <p className="text-3xs text-fg-muted text-center">{W.addExpires(minutes)}</p>}
    </div>
  );
}

// ── C-3: Join, scan with a link to type ───────────────────────────────────────────

export function JoinScanBody({ camera, onType }: { camera: React.ReactNode; onType: () => void }) {
  return (
    <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
      <OneJobText><p>{W.joinHow}</p></OneJobText>
      {camera}
      <Button variant="secondary" className="w-full" onClick={onType}>{W.joinTypeInstead}</Button>
    </div>
  );
}

export function JoinTypeBody({ value, onChange, onJoin, busy, failure, onReport }: { value: string; onChange: (v: string) => void; onJoin: () => void; busy: boolean; failure: MeshFailure | null; onReport: () => void }) {
  return (
    <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
      <OneJobText><p>{W.joinTypeHow}</p></OneJobText>
      <TextInput aria-label={W.joinCodeLabel} placeholder={W.joinCodePlaceholder} value={value} onChange={(e) => onChange(e.target.value)} className="font-mono w-full" autoCapitalize="characters" autoCorrect="off" spellCheck={false}
        onKeyDown={(e) => { if (e.key === 'Enter' && value.trim() && !busy) onJoin(); }} />
      {failure && <FailureNotice failure={failure} onReport={onReport} />}
      <Button className="w-full" onClick={onJoin} disabled={busy || !value.trim()}>{W.joinButton}</Button>
    </div>
  );
}

// ── B-4: the matching number ──────────────────────────────────────────────────────

const BigNumber = ({ n }: { n: string }) => <div className="bg-inset border border-edge-dim rounded-lg py-3 text-center text-2xl font-semibold tracking-widest text-fg" aria-label={`Matching number ${n}`}>{n}</div>;

/** On the device already in the set: the new device's name and number, and the question. */
export function NumberAskBody({ name, number, onAdd, onCancel, busy }: { name: string; number: string; onAdd: () => void; onCancel: () => void; busy: boolean }) {
  return (
    <OneJobCard actions={<><Button onClick={onAdd} disabled={busy}>{W.askAdd}</Button><Button variant="secondary" onClick={onCancel} disabled={busy}>{W.cancel}</Button></>}>
      <OneJobText><p><span className="text-fg font-medium">{name}</span>{W.askAfterName}</p></OneJobText>
      <BigNumber n={number} />
      <OneJobText under><p>{W.askAfter}</p></OneJobText>
    </OneJobCard>
  );
}

/** On the joining device: the same number, and waiting. */
/** `onCancel` is absent once this person's yes has been sent: from then on the other device can finish the join, so Cancel would not be true (review F10). */
export function NumberWaitBody({ number, onCancel, waiting }: { number: string | null; onCancel?: () => void; waiting: string }) {
  return (
    <OneJobCard actions={onCancel ? <Button variant="secondary" onClick={onCancel}>{W.cancel}</Button> : null}>
      {number ? <><OneJobText><p>{W.waitBody}</p></OneJobText><BigNumber n={number} /><OneJobText under><p>{waiting}</p></OneJobText></> : <OneJobText><p>{waiting}</p></OneJobText>}
    </OneJobCard>
  );
}

// ── B-5: what each side holds ─────────────────────────────────────────────────────

export function CountsBody({ mine, theirs, together, onYes, onCancel, busy }: { mine: MeshHoldings | null; theirs: NonNullable<MeshHosting['combine']>['theirs']; together: string[]; onYes: () => void; onCancel: () => void; busy: boolean }) {
  return (
    <OneJobCard actions={<><Button onClick={onYes} disabled={busy}>{W.combineYes}</Button><Button variant="secondary" onClick={onCancel} disabled={busy}>{W.cancel}</Button></>}>
      <OneJobText><p>{W.combineIntro}</p></OneJobText>
      <div className="space-y-2">
        <SettingRow variant="item" title={W.combineThis} value={holdingsText(mine)} />
        <SettingRow variant="item" title={W.combineOthers} value={holdingsText(theirs)} />
      </div>
      <OneJobText>
        <p>{W.combineSame}</p>
        <p>{W.combineDiffer}</p>
        <p>{W.combineProjects}</p>
      </OneJobText>
      <OneJobText under><p>{W.combineTogether(together)}</p></OneJobText>
    </OneJobCard>
  );
}

// ── B-6: the unlock, for a device with no lock of its own ─────────────────────────

export function UnlockBody({ line, onConfirm, onCancel, busy }: { line: string; onConfirm: () => void; onCancel: () => void; busy: boolean }) {
  return (
    <OneJobCard actions={<><Button onClick={onConfirm} disabled={busy}>{W.unlockConfirm}</Button><Button variant="secondary" onClick={onCancel} disabled={busy}>{W.cancel}</Button></>}>
      <OneJobText><p>{line}</p><p>{W.unlockWhy}</p></OneJobText>
    </OneJobCard>
  );
}

// ── C-7 and C-8: remove, and the devices it added (unticked) ──────────────────────

export function RemoveBody({ preview, ticked, onTick, onRemove, onCancel, busy, failure, onReport }: { preview: MeshRemovePreview; ticked: ReadonlySet<string>; onTick: (id: string, on: boolean) => void; onRemove: () => void; onCancel: () => void; busy: boolean; failure: MeshFailure | null; onReport: () => void }) {
  const name = preview.device.name;
  const n = 1 + ticked.size;
  return (
    <OneJobCard actions={<><Button variant="danger" onClick={onRemove} disabled={busy}>{n === 1 ? W.removeOne(name) : W.removeMany(n)}</Button><Button variant="secondary" onClick={onCancel} disabled={busy}>{W.cancel}</Button></>}>
      <OneJobText><p>{W.removeBody(name)}</p><p>{W.removeKeeps()}</p></OneJobText>
      {preview.added.length > 0 && (
        <div className="space-y-2">
          <p className="text-xs font-medium text-fg">{W.addedTitle(name)}</p>
          <p className="text-3xs text-fg-muted">{W.addedReason(name)}</p>
          {preview.added.map((d) => (
            <label key={d.id} className="flex items-center gap-3 px-3 py-2 bg-inset/50 border border-edge-card rounded-lg text-xs text-fg cursor-pointer">
              <Checkbox checked={ticked.has(d.id)} onChange={(v) => onTick(d.id, v)} aria-label={`Also remove ${d.name}`} />
              <span className="flex-1 min-w-0 truncate">{d.name}</span>
              <span className="text-3xs text-fg-muted">{W.addedBy(name)}</span>
            </label>
          ))}
        </div>
      )}
      {failure && <FailureNotice failure={failure} onReport={onReport} />}
    </OneJobCard>
  );
}

// ── C-9: not on for 30 days ───────────────────────────────────────────────────────

export function StaleBody({ offer, onRemove, onKeep, busy }: { offer: MeshStaleOffer; onRemove: () => void; onKeep: () => void; busy: boolean }) {
  return (
    <OneJobCard actions={<><Button variant="danger" onClick={onRemove} disabled={busy}>{W.staleRemove(offer.name)}</Button><Button variant="secondary" onClick={onKeep} disabled={busy}>{W.staleKeep}</Button></>}>
      <OneJobText><p>{W.staleBody(offer.name, offer.days)}</p></OneJobText>
      <OneJobText under><p>{W.staleUnder}</p></OneJobText>
    </OneJobCard>
  );
}
