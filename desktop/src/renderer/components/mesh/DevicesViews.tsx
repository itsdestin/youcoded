// The Devices screens' bodies, drawn from the app's shared pieces and given everything by props (no engine calls here).
//
// WHY presentational: each screen's states (empty, offline device, expired code, wrong code, numbers that do not match...) are
// tested and photographed by handing these the state; DevicesFlow.tsx is the only part that talks to window.claude.mesh.
// Layouts are the ones Destin picked on the Devices design deck (2026-12-06): plain rows (C-1), code and QR stacked (C-2), scan with a
// "type a code instead" button (C-3), the matching number (B-4), counts first (B-5), a remove popup (C-7) whose
// "devices it added" list starts unticked (C-8), and the 30-day popup (C-9).
// Reference surfaces: Remote access's paired-phones list (the rows), Backup & sync's Remove backup popup (the remove popup), and the
// one-job popup card (OneJobCard) every small popup in the app uses.
import { QRCodeSVG } from 'qrcode.react';
import { Toggle } from '../settings-toggle';
import { Button, Callout, Checkbox, ErrorState, LoadingState, Menu, MenuItem, OneJobCard, OneJobText, Pill, SectionLabel, SettingRow, TextInput } from '../ui';
import { useState } from 'react';
import { CARD_LEVEL_1, CARD_LEVEL_2 } from '../ui';
import type { MeshDeviceRow, MeshFailure, MeshHoldings, MeshHosting, MeshRemovePreview, MeshStaleOffer } from '../../../shared/mesh-devices-types';
import { switchWords, agoText, combineIntroFor, failureWords, directWords, holdingsText, kindLabel, repairWords, W } from './mesh-words';
import { formatBytes } from '../../../shared/format-bytes';

const Gear = () => (
  <svg aria-hidden="true" className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3h0a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5h0a1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8v0a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
  </svg>
);

/** What the This-device cog can do (the approved cog-menu picture). Absent = no cog (the Pair-again box has none). */
export interface DeviceCog { canMake: boolean; holdsRole: boolean; onRename: () => void; onMake: () => void; onStop: () => void }

/** The cog on the This device row. WHY the app's own Menu (the one the status menus use), a ghost icon Button for the trigger: both already carry the 44px phone tap area, Escape and outside-press handling. */
function CogMenu({ cog }: { cog: DeviceCog }) {
  const [open, setOpen] = useState(false);
  return (
    <Menu open={open} onOpenChange={setOpen} align="right" label={W.cogLabel} className="min-w-56"
      trigger={<Button variant="ghost" size="icon" aria-label={W.cogLabel} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}><Gear /></Button>}>
      <MenuItem onSelect={cog.onRename}>{W.cogRename}</MenuItem>
      {cog.canMake && !cog.holdsRole && <MenuItem onSelect={cog.onMake}>{W.cogMake}</MenuItem>}
      {cog.holdsRole && <MenuItem onSelect={cog.onStop}>{W.cogStop}</MenuItem>}
    </Menu>
  );
}

const dot = (online: boolean) => (online ? 'bg-green-400' : 'bg-fg-faint');

/** What a row says under the name. */
/** One hour: the super-host's warning box appears only at or after this (Destin, DECISIONS 15: "after an hour unreachable"); sooner than that the card just says since when. */
const SUPER_HOST_BOX_MS = 3_600_000;
const clockTime = (ms: number) => new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(' AM', ' am').replace(' PM', ' pm');

function rowStatus(d: MeshDeviceRow, now: number): string {
  // WHY first, even for this device: the holder fetching back what it let go says so on its own card
  if (d.superHost && d.catchingUp) return `${W.catchingUp} · ${kindLabel(d.platform)}`;
  if (d.isThis) return `${W.thisDevice} · ${kindLabel(d.platform)}`;
  // WHY the super-host's own wording first: the approved warn/quiet pictures replace "Last on ..." with "Not reachable since <time>"; a catching-up holder says so instead of its path.
  if (d.superHost && d.unreachableMs != null) return `${W.notReachableSince(clockTime(now - d.unreachableMs))} · ${kindLabel(d.platform)}`;
  const status = d.pending ? W.notFinished : d.online ? (d.path === 'direct' ? W.direct : d.path === 'relay' ? W.viaRelay : W.online) : d.lastSeenMs !== null ? W.lastOn(agoText(d.lastSeenMs, now)) : W.offline;
  return `${status} · ${kindLabel(d.platform)}`;
}

export function FailureNotice({ failure, onRetry, onReport, deviceName }: { failure: MeshFailure; onRetry?: () => void; onReport: () => void; deviceName?: string }) {
  const w = failureWords(failure, deviceName);
  // WHY its own shape: a failed start is this app's error, so the program's words and a bug report come with it
  if (failure.reason === 'cannot-start' && 'message' in w) return <ErrorState message={w.message} details={typeof failure.detail === 'string' ? failure.detail : undefined} onReportBug={onReport} {...(onRetry ? { onRetry } : {})} />;
  if ('message' in w) return onRetry ? <ErrorState message={w.message} onRetry={onRetry} /> : <ErrorState message={w.message} onReportBug={onReport} />;
  // WHY general: the engine reported no cause we can name, so none is claimed.
  return <ErrorState title="Something went wrong" explainer="This step did not finish and no reason came back. Reporting it sends the app's logs along." onReportBug={onReport} onDiagnose={onReport} {...(onRetry ? { onRetry } : {})} />;
}

// ── C-1: the list, plain rows ─────────────────────────────────────────────────────

export function DeviceListBody({ devices, now, onRemove, inSet, onRepair, cog, hereExtra }: { hereExtra?: React.ReactNode; devices: MeshDeviceRow[]; now: number; onRemove: (d: MeshDeviceRow) => void; inSet: boolean; onRepair?: () => void; cog?: DeviceCog }) {
  if (!inSet) return <OneJobText><p>{W.listUnpaired}</p></OneJobText>;
  const here = devices.find((d) => d.isThis);
  const others = devices.filter((d) => !d.isThis);
  const row = (d: MeshDeviceRow) => {
    // WHY the tag sits in the control slot, left of Remove (Destin, approved tag/warn pictures): it is on the RIGHT of the card, and Remove stays the last thing at the edge.
    const tag = d.superHost ? <Pill>{W.superHostTag}</Pill> : null;
    const control = d.isThis
      ? (cog || tag ? <span className="flex items-center gap-2">{tag}{cog && <CogMenu cog={cog} />}</span> : undefined)
      : <span className="flex items-center gap-2">{tag}<Button variant="ghost" size="sm" aria-label={`${W.remove} ${d.name}`} onClick={() => onRemove(d)}>{W.remove}</Button></span>;
    const item = <SettingRow key={d.id} variant="item" header={!!d.superHost} icon={<span className={`w-2 h-2 rounded-full shrink-0 ${dot(d.online)}`} />} title={d.name} description={rowStatus(d, now)} control={control} />;
    if (!d.superHost) return item;
    // WHY a card around the row only for the holder: the warning box goes INSIDE its own card (decision 15, "a warning box inside the row"), and SettingRow has no slot below its text.
    // The row is drawn as the card's header (`header`) so the card keeps the shape every other row has.
    const box = !d.isThis && d.unreachableMs != null && d.unreachableMs >= SUPER_HOST_BOX_MS;
    return (
      <div key={d.id} className={`${CARD_LEVEL_1} px-3 py-0.5`}>
        {item}
        {box && <Callout compact tone="warning" className="mb-2 text-left">{W.holdingBox}</Callout>}
      </div>
    );
  };
  return (
    <div className="space-y-4">
      {/* design-2 S-2: a phone that lost its key shows a red box IN PLACE of its own row, with Pair again at the bottom (no extra right margin: his mark) */}
      {here && <section><SectionLabel className="mb-2">{W.thisDevice}</SectionLabel>{onRepair
        ? <Callout tone="danger" title={<span className="flex items-center gap-2"><span data-testid="repair-dot" className="w-2 h-2 rounded-full shrink-0 bg-red-500" />{here.name} · {repairWords.box}</span>} actionsPlacement="below" actions={<Button size="sm" onClick={onRepair}>{repairWords.pairAgain}</Button>}>{repairWords.detail}</Callout>
        : <div className="space-y-2">{row(here)}{hereExtra}</div>}</section>}
      {others.length > 0 && <section><SectionLabel className="mb-2">{W.otherDevices}</SectionLabel><div className="space-y-2">{others.map(row)}</div></section>}
    </div>
  );
}

/** The same-wifi switch (design-2 S-4). Shown only when the engine says it is `available`, so shipped builds do not show it until release. */
export function DirectRow({ enabled, busy, onToggle }: { enabled: boolean; busy: boolean; onToggle: () => void }) {
  return <SettingRow variant="item" title={directWords.title} description={directWords.description} control={<Toggle enabled={enabled} disabled={busy} label={directWords.title} onToggle={onToggle} />} />;
}

/** "Save old chats in full" (computers) and "Enable cloud caching?" (one value for every device): drawn like the same-wifi switch. */
export function SwitchRow({ kind, enabled, busy, bytes, onToggle }: { kind: 'cache' | 'old'; enabled: boolean; busy: boolean; bytes?: number; onToggle: () => void }) {
  const title = kind === 'cache' ? switchWords.cacheTitle : switchWords.oldTitle;
  return <SettingRow variant="item" title={title} description={kind === 'cache' ? switchWords.cacheBody : switchWords.oldBody(bytes ? formatBytes(bytes, { trimZero: true, kbDecimals: 0 }) : undefined)} control={<Toggle enabled={enabled} disabled={busy} label={title} onToggle={onToggle} />} />;
}

/** The small window before the computer's own network question (design-2 S-5): only Windows and Mac ask one. */
export function DirectAskBody({ onContinue, onCancel }: { onContinue: () => void; onCancel: () => void }) {
  return (
    <OneJobCard actions={<><Button variant="primary" onClick={onContinue}>{directWords.continue}</Button><Button variant="secondary" onClick={onCancel}>{directWords.cancel}</Button></>}>
      <OneJobText><p>{directWords.askBody}</p></OneJobText>
    </OneJobCard>
  );
}

// ── Super-host: the rename window and the "Make super-host?" window (approved cog-window / confirm pictures) ──

export function RenameBody({ value, onChange, onSave, onCancel, busy }: { value: string; onChange: (v: string) => void; onSave: () => void; onCancel: () => void; busy: boolean }) {
  return (
    <OneJobCard actions={<><Button onClick={onSave} disabled={busy || !value.trim()}>{W.renameSave}</Button><Button variant="secondary" onClick={onCancel} disabled={busy}>{W.cancel}</Button></>}>
      <div className="space-y-1.5">
        <p className="text-xs text-fg-2">{W.renameLabel}</p>
        <TextInput aria-label={W.renameLabel} value={value} onChange={(e) => onChange(e.target.value)} className="w-full" onKeyDown={(e) => { if (e.key === 'Enter' && value.trim() && !busy) onSave(); }} />
      </div>
    </OneJobCard>
  );
}

/** `holder` = the device that is the super-host now (names it, as the picture does); null = nobody yet, so the three plain lines are shown instead. */
export function MakeSuperHostBody({ holder, onMake, onCancel, busy }: { holder: string | null; onMake: () => void; onCancel: () => void; busy: boolean }) {
  return (
    <OneJobCard actions={<><Button onClick={onMake} disabled={busy}>{W.cogMake}</Button><Button variant="secondary" onClick={onCancel} disabled={busy}>{W.cancel}</Button></>}>
      <OneJobText>{holder ? <p>{W.makeMove(holder)}</p> : W.makeFirst.map((l) => <p key={l}>{l}</p>)}</OneJobText>
    </OneJobCard>
  );
}

// ── C-2: Add a device, code and QR together ───────────────────────────────────────

// Destin, devices built-screens deck, R-3, 2026-12-07: no "This code stopped working" state and no Get-a-new-code button. DevicesFlow makes the next code on its
// own when the engine says the time ran out (stage 'closed'); until it arrives this draws the SAME card with a spinner where the QR and code go, so nothing jumps.
export function AddDeviceBody({ hosting, now }: { hosting: Pick<MeshHosting, 'code' | 'expiresAtMs' | 'stage'>; now: number }) {
  const renewing = hosting.stage === 'closed';
  const minutes = Math.max(1, Math.ceil((hosting.expiresAtMs - now) / 60_000));
  return (
    <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
      <OneJobText><p>{W.addHow}</p></OneJobText>
      {/* WHY fixed heights while renewing: the QR picture is 150px plus its 12px padding each side, and the code box is one line; the spinner fills the same space. */}
      {renewing
        ? <div className="flex items-center justify-center" style={{ height: 174 }}><LoadingState variant="inline" verb="Making" what={W.addRenewing} /></div>
        : <div className="flex justify-center bg-white rounded-lg p-3 w-fit mx-auto"><QRCodeSVG value={`youcoded-pair:${hosting.code}`} size={150} /></div>}
      <div className="space-y-1.5">
        <p className="text-xs text-fg-2">{W.addTypeLabel}</p>
        <div className="bg-inset border border-edge-dim rounded-lg px-3 py-2 text-center font-mono text-sm tracking-wider text-fg select-all">{renewing ? '\u00a0' : hosting.code}</div>
      </div>
      <p className="text-3xs text-fg-muted text-center">{renewing ? '\u00a0' : W.addExpires(minutes)}</p>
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
      <TextInput aria-label={W.joinCodeLabel} placeholder={W.joinCodePlaceholder} value={value} onChange={(e) => onChange(e.target.value)} className="w-full" style={{ fontFamily: 'var(--font-mono)' }} /* WHY inline: TextInput owns its typography, but a typed join code reads better monospaced */ autoCapitalize="characters" autoCorrect="off" spellCheck={false}
        onKeyDown={(e) => { if (e.key === 'Enter' && value.trim() && !busy) onJoin(); }} />
      {failure && <FailureNotice failure={failure} onReport={onReport} />}
      <Button className="w-full" onClick={onJoin} disabled={busy || !value.trim()}>{W.joinButton}</Button>
    </div>
  );
}

// ── B-4: the matching number ──────────────────────────────────────────────────────

const BigNumber = ({ n }: { n: string }) => <div className="bg-inset border border-edge-dim rounded-lg py-3 text-center text-2xl font-semibold tracking-widest text-fg" aria-label={`Matching number ${n}`}>{n}</div>;

/** Everyone who will be paired together, one per line in one box. */
function Network({ names }: { names: string[] }) {
  return (
    <div className="space-y-2">
      <OneJobText><p>{W.pairNetwork}</p></OneJobText>
      <ul className={`${CARD_LEVEL_2} rounded-lg px-3 py-1.5`}>{names.map((n, i) => <li key={`${i}:${n}`} className="py-1 text-xs text-fg">{n}</li>)}</ul>
    </div>
  );
}

/** The number and the question, the same on both devices: each names the other one.
 *  WHY the unnamed words stay for a missing name: the joining device is not yet told which device shows the code, and none may be guessed. */
export function NumberAskBody({ name, number, network, onAdd, onCancel, busy }: { name?: string; number: string; network?: string[]; onAdd: () => void; onCancel: () => void; busy: boolean }) {
  return (
    <OneJobCard actions={<><Button onClick={onAdd} disabled={busy}>{W.askAdd}</Button><Button variant="secondary" onClick={onCancel} disabled={busy}>{W.cancel}</Button></>}>
      <OneJobText><p>{name === undefined ? W.waitBody : <>Pair <span className="text-fg font-bold">{name}</span>? {W.pairAsk}</>}</p></OneJobText>
      <BigNumber n={number} />
      {/* only when it brings in more than the two devices at hand: that is what "additional paired devices" is about */}
      {network && network.length > 2 && <Network names={network} />}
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

export function CountsBody({ mine, theirs, number, onYes, onCancel, busy }: { mine: MeshHoldings | null; theirs: NonNullable<MeshHosting['combine']>['theirs']; number?: string; onYes: () => void; onCancel: () => void; busy: boolean }) {
  return (
    <OneJobCard actions={<><Button onClick={onYes} disabled={busy}>{W.combineYes}</Button><Button variant="secondary" onClick={onCancel} disabled={busy}>{W.cancel}</Button></>}>
      <OneJobText><p>{combineIntroFor(mine, theirs)}</p></OneJobText>
      {/* WHY on the new device only: its yes here is also its confirmation of the number */}
      {number !== undefined && <><OneJobText><p>{W.waitBody}</p></OneJobText><BigNumber n={number} /></>}
      <div className="space-y-2">
        <SettingRow variant="item" title={W.combineThis} value={holdingsText(mine)} />
        <SettingRow variant="item" title={W.combineOthers} value={holdingsText(theirs)} />
      </div>
      {/* WHY nothing below the groups (Destin, devices built-screens deck, R-6, 2026-12-07): the how-it-merges lines and "Together: ..." are removed; behaviour is unchanged. */}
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
