// What opens behind a project's sync pill: only what can be done in this state, and a line where the
// pill's own words do not say enough. The pill already names the state, so nothing here repeats it.
import { copyWords } from '../mesh/mesh-words';
import { Button, Callout, ErrorState, SettingRow } from '../ui';

export type SyncBoxState =
  | { kind: 'synced'; onSyncNow: (() => void) | null; onStop: (() => void) | null; missing?: string[] }
  | { kind: 'failed'; detail: string | null; again: boolean; onRetry: (() => void) | null; onStop: (() => void) | null; onReport: () => void; onDiagnose: () => void }
  | { kind: 'off'; onOpenSettings: () => void }
  | { kind: 'not-synced'; onTurnOn: () => void }
  | { kind: 'stopped'; onTurnOn: () => void }
  | { kind: 'waiting'; device?: string; detail: string; onStop: (() => void) | null }
  | { kind: 'note'; text: string }
  | { kind: 'problem'; message: string; setUp: { label: string; onClick: () => void } | null; onReport: (() => void) | null; onStop: (() => void) | null };

function Line({ text, action, onClick }: { text: string; action: string; onClick: () => void }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-xs text-fg-2">{text}</span>
      <Button variant="primary" size="sm" className="shrink-0" onClick={onClick}>{action}</Button>
    </div>
  );
}

// A device or a file, drawn as the Devices screen draws its rows.
function Row({ name, hint, off }: { name: string; hint: string; off?: boolean }) {
  return <SettingRow variant="item" title={<span className="break-all">{name}</span>} description={hint}
    icon={off ? <span aria-hidden="true" className="w-2 h-2 rounded-full shrink-0 bg-fg-faint" /> : undefined} />;
}

export function SyncBox({ state, notSynced }: { state: SyncBoxState; notSynced?: Array<{ name: string; hint: string }> }) {
  if (!notSynced?.length) return <SyncBoxBody state={state} />;
  return (
    <div className="flex flex-col gap-2">
      {notSynced.map((f) => <Row key={f.name} name={f.name} hint={f.hint} />)}
      <SyncBoxBody state={state} />
    </div>
  );
}

function SyncBoxBody({ state }: { state: SyncBoxState }) {
  if (state.kind === 'off') return <Line text="Sync is turned off." action="Open Settings" onClick={state.onOpenSettings} />;
  if (state.kind === 'not-synced') return <Button variant="primary" size="sm" onClick={state.onTurnOn}>Enable sync</Button>;
  if (state.kind === 'stopped') return <Line text="Sync paused. Each device keeps its copy." action="Enable sync" onClick={state.onTurnOn} />;
  if (state.kind === 'waiting') {
    return (
      <div className="flex flex-col gap-2">
        {state.device ? <Row off name={state.device} hint={copyWords.waitingHint} />
          : state.detail && <Callout compact tone="info">{state.detail}</Callout>}
        {state.onStop && <div className="flex justify-end"><Button variant="danger-outline" size="sm" onClick={state.onStop}>Stop syncing</Button></div>}
      </div>
    );
  }
  if (state.kind === 'note') return <Callout compact tone="info">{state.text}</Callout>;
  if (state.kind === 'problem') {
    const fix = state.setUp && <Button variant="primary" size="sm" onClick={state.setUp.onClick}>{state.setUp.label}</Button>;
    return (
      <div className="flex flex-col gap-2">
        {/* an unknown cause offers help; a named one says what to do, with its way out inside the box */}
        {state.onReport
          ? <ErrorState variant="inline" message={state.message} onReportBug={state.onReport} />
          : <Callout tone="danger" role="alert" compact actions={fix || undefined}>{state.message}</Callout>}
        {(state.onStop || (state.onReport && fix)) && (
          <div className="flex justify-end gap-2">
            {state.onStop && <Button variant="danger-outline" size="sm" onClick={state.onStop}>Stop syncing</Button>}
            {state.onReport && fix}
          </div>
        )}
      </div>
    );
  }
  if (state.kind === 'synced') {
    return (
      <div className="flex flex-col gap-2">
        {state.missing?.map((d) => <Row key={d} off name={d} hint={copyWords.missingHint} />)}
        <div className="flex justify-end gap-2">
          {state.onStop && <Button variant="danger-outline" size="sm" onClick={state.onStop}>Stop syncing</Button>}
          {state.onSyncNow && <Button variant="primary" size="sm" onClick={state.onSyncNow}>Sync now</Button>}
        </div>
      </div>
    );
  }
  // The engine's own reason is shown when there is one; otherwise none is guessed, and a second failure offers help.
  return (
    <>
      {state.detail || !state.again || !state.onRetry
        ? <ErrorState variant="inline" message={state.detail ? `Sync isn't working. ${state.detail}` : "Sync isn't working."}
            {...(state.onRetry ? { onRetry: state.onRetry } : { onReportBug: state.onReport })} />
        : <ErrorState title="Sync isn't working." explainer={null} onRetry={state.onRetry} onReportBug={state.onReport} onDiagnose={state.onDiagnose} />}
      {state.onStop && <div className="flex justify-end mt-2"><Button variant="danger-outline" size="sm" onClick={state.onStop}>Stop syncing</Button></div>}
    </>
  );
}
