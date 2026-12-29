// What opens behind a project's sync pill: only what can be done in this state, and a line where the
// pill's own words do not say enough. The pill already names the state, so nothing here repeats it.
import { Button, Callout, ErrorState } from '../ui';

export type SyncBoxState =
  | { kind: 'synced'; onSyncNow: (() => void) | null; onStop: (() => void) | null; detail?: string | null }
  | { kind: 'failed'; detail: string | null; again: boolean; onRetry: (() => void) | null; onStop: (() => void) | null; onReport: () => void; onDiagnose: () => void }
  | { kind: 'off'; onOpenSettings: () => void }
  | { kind: 'not-synced'; onTurnOn: () => void }
  | { kind: 'stopped'; onTurnOn: () => void }
  | { kind: 'waiting'; detail: string; onStop: (() => void) | null }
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

export function SyncBox({ state, notSynced }: { state: SyncBoxState; notSynced?: string[] }) {
  if (!notSynced?.length) return <SyncBoxBody state={state} />;
  return (
    <div className="flex flex-col gap-2">
      <ul className="flex flex-col gap-1">{notSynced.map((line) => <li key={line} className="text-xs text-fg-2 break-words">{line}</li>)}</ul>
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
        {state.detail && <span className="text-xs text-fg-2">{state.detail}</span>}
        {state.onStop && <div className="flex justify-end"><Button variant="danger-outline" size="sm" onClick={state.onStop}>Stop syncing</Button></div>}
      </div>
    );
  }
  if (state.kind === 'note') return <p className="text-xs text-fg-2 leading-relaxed">{state.text}</p>;
  if (state.kind === 'problem') {
    return (
      <div className="flex flex-col gap-2">
        {/* an unknown cause offers help; a named one says what to do, with nothing to press inside */}
        {state.onReport
          ? <ErrorState variant="inline" message={state.message} onReportBug={state.onReport} />
          : <Callout tone="danger" role="alert" compact>{state.message}</Callout>}
        <div className="flex justify-end gap-2">
          {state.onStop && <Button variant="danger-outline" size="sm" onClick={state.onStop}>Stop syncing</Button>}
          {state.setUp && <Button variant="primary" size="sm" onClick={state.setUp.onClick}>{state.setUp.label}</Button>}
        </div>
      </div>
    );
  }
  if (state.kind === 'synced') {
    return (
      <div className="flex flex-col gap-2">
        {state.detail && <span className="text-xs text-fg-2">{state.detail}</span>}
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
