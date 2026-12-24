// Local engine install/status card, shown in LocalModelsSection. Status is plain words, never glyphs.
// Advanced expands in place with the row chevron, never a leading "›" text toggle.
import { useEffect, useRef, useState } from 'react';
import { AnchorTip, Button, Callout, CARD_LEVEL_1, CARD_LEVEL_2, ErrorState, FieldError, FoldRow, Pill, SettingRow, TextInput, Toggle } from './ui';
import { BugReportPopup, type ReportContext } from './development/BugReportPopup';
import type { BackendOption, EnginePrereqs, EngineSpeedSettings } from '../../shared/engine-types';
// Shared so every place that shows a rejected bridge call strips it the same way.
import { plainMessage } from '../utils/ipc-error';
import { splitEngineOutput } from '../../shared/engine-output';
import { useScreenOpen, ScreenMark } from '../shoot-mode';
import { formatGb, formatMbWhole } from '../../shared/format-bytes';
import { startedHere } from '../state/screen-place'; // a chat started here counts as going to it
import { copyText } from './context-menu/clipboard';
import { announceFailed } from '../utils/announce';

interface EngineStatusView {
  installed: boolean;
  installedVersion: string | null;
  pinnedVersion: string;
  backend: string | null;
  state: 'not-installed' | 'stopped' | 'starting' | 'running' | 'error';
  errorMessage?: string;
  cacheDir: string;
  contextSize: number;
  // An older main omits these.
  deviceName?: string | null;
  loadedModelsBytes?: number;
  lastReply?: { promptPerSecond?: number; generatePerSecond?: number } | null;
  backendOptions?: BackendOption[];
  speed?: EngineSpeedSettings;
  /** An install is running, started here or elsewhere (before Settings was reopened, or by setup). */
  installing?: boolean;
  installProgress?: Progress | null;
  /** A saved setting has not reached the engine yet. */
  configApplyPending?: boolean;
  /** The pending setting is waiting for a reply to finish. */
  configApplyWaitingForReply?: boolean;
  /** Why applying it failed. */
  configApplyError?: string | null;
  /** False = the engine started WITHOUT its per-model settings file; undefined = not applicable (not running, older main). */
  modelSettingsInForce?: boolean;
  modelSettingsError?: string | null;
}

type Progress =
  | { kind: 'download'; receivedBytes: number; totalBytes: number | null }
  | { kind: 'verify' } | { kind: 'unpack' } | { kind: 'waiting' } | { kind: 'checking' }
  | { kind: 'done' } | { kind: 'error'; message: string };

const STEP_WORDS: Partial<Record<Progress['kind'], string>> = {
  verify: 'Verifying download…',
  unpack: 'Unpacking…',
  waiting: 'Applies after the current reply.',
  checking: 'Checking the new engine…',
};

// Same 1000-based units as Hugging Face and the file manager.
const mb = (n: number) => formatMbWhole(n);
// Plain names for the engine builds.
const BACKEND_WORDS: Record<string, string> = {
  vulkan: 'Vulkan',
  cpu: 'processor only',
  metal: 'Metal',
  cuda: 'CUDA (NVIDIA)',
  rocm: 'ROCm (AMD)',
};
const CHIP_WORDS: Record<string, string> = { cuda: 'NVIDIA', rocm: 'AMD', metal: 'Apple' };

// Offered but not recommended (under Advanced). ROCm reads faster only on a fresh engine and is slower in real
// use: docs/engine-dependencies.md, "ROCm vs Vulkan, measured".
const OPTIONAL_BACKENDS = new Set<string>(['rocm']);

export default function EngineCard({ showDetails = false }: { showDetails?: boolean }) {
  const [status, setStatus] = useState<EngineStatusView | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [busy, setBusy] = useState(false);
  // The failure with how to retry that same action.
  const [error, setError] = useState<{ message: string; retry: () => void } | null>(null);

  // Without this a rejected first status() call (e.g. a socket error over remote) leaves the card blank.
  const [loadError, setLoadError] = useState<string | null>(null);
  const loadAlive = useRef(true);
  const loadStatus = () => {
    setLoadError(null);
    window.claude.engine.status().then(
      (s: any) => { if (loadAlive.current) setStatus(s); },
      (e: unknown) => { if (loadAlive.current) setLoadError(plainMessage(e)); },
    );
  };

  useEffect(() => {
    // loadAlive guards the async status() resolve against unmount.
    loadAlive.current = true;
    loadStatus();
    const offP = window.claude.engine.onInstallProgress((p: any) => setProgress(p));
    const offS = window.claude.engine.onStatusChanged((s: any) => setStatus(s));
    return () => { loadAlive.current = false; offP(); offS(); };
  }, []);

  // Re-syncs whenever the configured contextSize changes.
  const [ctxDraft, setCtxDraft] = useState<number | null>(null);
  const [ctxTooSmall, setCtxTooSmall] = useState(false);
  useEffect(() => { if (status) setCtxDraft(status.contextSize); }, [status?.contextSize]);

  const [advancedOpen, setAdvancedOpen] = useState(false);
  useScreenOpen('settings/assistant/local/engine-advanced', () => setAdvancedOpen(true));

  const [setupOpen, setSetupOpen] = useState(false);
  const [prereqs, setPrereqs] = useState<EnginePrereqs | null>(null);
  const [copied, setCopied] = useState(false);
  // What the last look at this computer said, inside the set-up box where the button is.
  const [looking, setLooking] = useState(false);
  const [stillMissing, setStillMissing] = useState(false);
  const [checkError, setCheckError] = useState<{ message: string; retry: () => void } | null>(null);
  // Its own error: the card-wide one renders far above the Run-in-terminal button.
  const [terminalError, setTerminalError] = useState<string | null>(null);
  // The context object doubles as the report dialog's open flag.
  const [reportContext, setReportContext] = useState<ReportContext | null>(null);

  // An install this card did not start reads the same as its own.
  const working = busy || !!status?.installing;
  const step = progress ?? status?.installProgress ?? null;
  const install = () => run(() => window.claude.engine.install());
  // Its failure arrives only as a progress line: there is no call of ours to reject.
  const shownError = error ?? (!busy && progress?.kind === 'error' ? { message: progress.message, retry: () => void install() } : null);

  const run = async (fn: () => Promise<any>) => {
    setBusy(true); setError(null);
    try { setStatus(await fn()); }
    catch (e: any) { setError({ message: plainMessage(e), retry: () => void run(fn) }); }
    finally { setBusy(false); setProgress(null); }
  };

  // Opens a terminal with the install command typed but not entered. App.tsx focuses the new session.
  const openTerminalWithCommand = async (command: string) => {
    // busy stops a double-click opening two terminals.
    setBusy(true); setTerminalError(null);
    try { await startedHere(window.claude.engine.runInTerminal(command)); }
    catch (e: any) { setTerminalError(plainMessage(e)); }
    finally { setBusy(false); }
  };

  // Reverts an invalid value (< 1024 or NaN). setContext does not restart the engine.
  const commitContext = async () => {
    if (ctxDraft == null || !status) return;
    const n = Math.floor(ctxDraft);
    // The box goes back to the value in force, with why.
    if (!Number.isFinite(n) || n < 1024) { setCtxDraft(status.contextSize); setCtxTooSmall(true); return; }
    if (n === status.contextSize) return;
    await run(() => window.claude.engine.setContext(n));
  };

  // main offers an option only once the matching chip and any needed software are found.
  const chooseBackend = async (opt: BackendOption) => {
    if (opt.state === 'needs-prereqs') {
      const next = !setupOpen;
      setSetupOpen(next);
      if (next) {
        setPrereqs(null);
        await lookAgain(opt.backend, false);
      }
      return;
    }
    await run(() => window.claude.models.setBackend(opt.backend));
  };

  // `asked` = the person pressed Check again, so an unchanged answer is said rather than looking like a dead button.
  const lookAgain = async (backend: string, asked: boolean) => {
    setLooking(true); setStillMissing(false); setCheckError(null);
    try {
      const p = await window.claude.engine.prereqs(backend);
      setPrereqs(p);
      if (!asked) return;
      if (p.satisfied) { setSetupOpen(false); await run(() => window.claude.models.setBackend(backend)); }
      else setStillMissing(true);
    } catch (e: any) { setCheckError({ message: plainMessage(e), retry: () => void lookAgain(backend, asked) }); }
    finally { setLooking(false); }
  };
  const recheck = (backend: string) => lookAgain(backend, true);

  const copyCommand = async (cmd: string) => {
    if (!(await copyText(cmd))) { announceFailed('copy'); return; }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  if (!status) {
    if (loadError !== null) {
      return <ErrorState mode="recoverable" variant="inline" message="Couldn't load the engine status." details={loadError} onRetry={loadStatus} />;
    }
    return null;
  }

  // A pin bump upgrades nobody by itself: any complete install keeps serving and hides Install, so this row is the
  // only way to a newer engine.
  const updateAvailable = status.installed
    && status.installedVersion !== null
    && status.installedVersion !== status.pinnedVersion;

  const stateWord =
    status.state === 'not-installed' ? 'Not installed'
    : status.state === 'running' ? 'Running'
    : status.state === 'starting' ? 'Starting…'
    : 'Stopped';

  const facts: string[] = [];
  if (status.state === 'running') {
    // deviceName: a name is the chip, null = none found, undefined = not asked yet (so say nothing).
    if (status.deviceName !== undefined) facts.push(status.deviceName ?? 'Processor only');
    if (typeof status.loadedModelsBytes === 'number') {
      facts.push(status.loadedModelsBytes > 0 ? `${formatGb(status.loadedModelsBytes)} loaded` : 'nothing loaded');
    }
    // Show whichever rate was measured: a fully cached prompt has no reading speed.
    if (status.lastReply) {
      const rates: string[] = [];
      if (typeof status.lastReply.promptPerSecond === 'number') rates.push(`${Math.round(status.lastReply.promptPerSecond)} read`);
      if (typeof status.lastReply.generatePerSecond === 'number') rates.push(`${Math.round(status.lastReply.generatePerSecond)} write`);
      if (rates.length > 0) facts.push(`last reply ${rates.join(' / ')} per second`);
    }
  } else if (status.installed) {
    facts.push(`Engine ${status.installedVersion}`, BACKEND_WORDS[status.backend ?? ''] ?? status.backend ?? '');
    if (status.state === 'stopped') facts.push('starts on first message');
  }
  // A crashed engine is shown in the danger box below, with Restart engine, not on the fact line.
  const engineProblem = status.state === 'error'
    ? (status.errorMessage ?? 'Stopped after repeated crashes')
    : null;
  const factLine = engineProblem ? '' : facts.filter(Boolean).join(' · ');

  const options = (status.backendOptions ?? []).filter((o) => o.backend !== status.backend);
  const recommendedOptions = options.filter((o) => !OPTIONAL_BACKENDS.has(o.backend));
  const optionalOptions = options.filter((o) => OPTIONAL_BACKENDS.has(o.backend));
  // No default for `speed`: every producer sends it, and if one does not, hide the switches rather than guess.
  const speed = status.speed;

  /** One function for both places so the two rows cannot drift. */
  const backendOptionRow = (opt: BackendOption) => {
    const optional = OPTIONAL_BACKENDS.has(opt.backend);
    const build = BACKEND_WORDS[opt.backend] ?? opt.backend;
    const current = BACKEND_WORDS[status.backend ?? ''] ?? 'the current engine';
    return (
      <div key={opt.backend} className="space-y-1.5">
        <SettingRow
          variant="item"
          title={optional
            ? `Optional engine for your ${CHIP_WORDS[opt.backend] ?? opt.backend} chip`
            : `Faster engine for your ${CHIP_WORDS[opt.backend] ?? opt.backend} chip`}
          description={[
            // No numbers on screen: one machine's figures read as a promise.
            optional
              ? (opt.state === 'needs-prereqs'
                  ? `Not recommended. ${build} needs AMD's software installed first, and it is usually slower than ${current} in real use.`
                  : `Not recommended. ${build} can read a long message sooner right after it starts, but it slows down as your conversations build up, so it is usually slower than ${current}.`)
              : (opt.state === 'needs-prereqs'
                  ? `${build} needs AMD's software installed first.`
                  : `${build} is usually much faster than ${current} on this chip.`),
            optional ? 'Worth trying only if you want to compare the two.' : null,
            opt.note,
          ].filter(Boolean).join(' ')}
          control={(
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void chooseBackend(opt)}
              disabled={busy}
              aria-expanded={opt.state === 'needs-prereqs' ? setupOpen : undefined}
            >
              {opt.state === 'needs-prereqs' ? (setupOpen ? 'Hide' : 'Set up') : 'Switch'}
            </Button>
          )}
        />

        {/* The set-up box. The password is typed in the terminal; nothing installs behind the user's back. */}
        {setupOpen && opt.state === 'needs-prereqs' && (
          <Callout
            tone="info"
            className="text-2xs"
            title={(
              <span className="flex items-center gap-1">
                Install AMD&rsquo;s ROCm software first
                <AnchorTip label="What is ROCm?" title="What is ROCm?" widthClass="w-72">
                  ROCm is AMD&rsquo;s software for running heavy math on its graphics chips.
                  This engine build is made with it, so it has to be on this computer first.
                  It installs with your system&rsquo;s package manager and can be removed
                  the same way.
                </AnchorTip>
              </span>
            )}
          >
            {!prereqs && !checkError && <p className="text-fg-muted">Checking this computer…</p>}
            {prereqs && !prereqs.satisfied && prereqs.command && (
              <div className="space-y-2">
                <p className="text-fg-muted">
                  Run this in a terminal{prereqs.distro ? ` (${prereqs.distro})` : ''}. It will ask for your password.
                </p>
                <div className={`${CARD_LEVEL_2} flex items-start gap-1.5 px-2.5 py-2`}>
                  <pre className="flex-1 min-w-0 text-3xs font-mono whitespace-pre-wrap break-words select-all">{prereqs.command}</pre>
                  <Button size="sm" variant="ghost" onClick={() => void copyCommand(prereqs.command!)} className="shrink-0 -my-1">
                    {copied ? 'Copied' : 'Copy'}
                  </Button>
                </div>
                <div className="flex gap-1.5">
                  <Button size="sm" disabled={busy} onClick={() => void openTerminalWithCommand(prereqs.command!)}>
                    Run in terminal
                  </Button>
                  <Button size="sm" variant="secondary" onClick={() => void recheck(opt.backend)} disabled={busy || looking}>
                    {looking ? 'Checking…' : 'Check again'}
                  </Button>
                </div>
                {terminalError && <FieldError as="p">{terminalError}</FieldError>}
              </div>
            )}
            {prereqs && !prereqs.satisfied && !prereqs.command && (
              <div className="space-y-2">
                {/* Two different reasons for nothing to paste: on Ubuntu/Debian the system is known but AMD's repo must be added first. */}
                <p className="text-fg-muted">
                  {prereqs.reason === 'needs-amd-repo'
                    ? <>On {prereqs.distro ?? 'this system'}, AMD&rsquo;s software comes from AMD&rsquo;s own
                      download site rather than your system&rsquo;s. Their guide has the steps;
                      press Check again when it is installed.</>
                    : <>We could not tell which Linux this is. AMD&rsquo;s guide covers every supported system;
                      press Check again when it is installed.</>}
                </p>
                <div className="flex gap-1.5">
                  <Button size="sm" variant="secondary" onClick={() => void window.claude.shell.openExternal(prereqs.docsUrl)}>
                    Open AMD&rsquo;s guide
                  </Button>
                  <Button size="sm" variant="secondary" onClick={() => void recheck(opt.backend)} disabled={busy || looking}>
                    {looking ? 'Checking…' : 'Check again'}
                  </Button>
                </div>
              </div>
            )}
            {stillMissing && <p className="mt-1.5 text-fg-muted">Still not found.</p>}
            {checkError && <ErrorState mode="recoverable" variant="inline" className="mt-1.5" message={checkError.message} onRetry={checkError.retry} />}
            {prereqs?.satisfied && <p>Everything is in place — switching…</p>}
          </Callout>
        )}
      </div>
    );
  };

  return (
    <div className={`${CARD_LEVEL_1} mt-2 px-3 py-2.5`}>
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          {/* A flex row, not an inline pill: inline rides the text baseline and sits low. */}
          <div className="flex items-center gap-2" data-centres-agree="engine name and status">
            <span className="text-xs text-fg font-medium">Local engine</span>
            <Pill tone={status.state === 'running' ? 'ok' : 'neutral'}>{stateWord}</Pill>
          </div>
          {factLine && <p className="text-3xs text-fg-muted" data-testid="engine-fact-line">{factLine}</p>}
        </div>
        {status.state === 'not-installed' && (
          <Button
            size="sm"
            className="shrink-0"
            disabled={working}
            onClick={() => void install()}
          >
            {working ? 'Installing…' : 'Install'}
          </Button>
        )}
        {/* install() always fetches the pinned build, so it also upgrades. */}
        {updateAvailable && status.state !== 'error' && (
          <Button
            size="sm"
            className="shrink-0"
            disabled={working}
            onClick={() => void install()}
          >
            {working ? 'Updating…' : 'Update'}
          </Button>
        )}
      </div>
      {engineProblem && (
        <Callout
          tone="danger"
          className="mt-2"
          actions={(
            <Button size="sm" disabled={busy} onClick={() => run(() => window.claude.engine.restart())}>
              Restart engine
            </Button>
          )}
        >
          {engineProblem}
        </Callout>
      )}
      {working && step?.kind === 'download' && (
        <p className="mt-2 text-3xs text-fg-dim">
          Downloading… {mb(step.receivedBytes)}{step.totalBytes ? ` of ${mb(step.totalBytes)}` : ''}
        </p>
      )}
      {working && step && step.kind in STEP_WORDS && (
        <p className="mt-2 text-3xs text-fg-dim">{STEP_WORDS[step.kind]}</p>
      )}
      {shownError && <ErrorState mode="recoverable" variant="inline" className="mt-2" message={splitEngineOutput(shownError.message).line} details={splitEngineOutput(shownError.message).output ?? undefined} onRetry={shownError.retry} />}
      {updateAvailable && !working && (
        <p className="mt-2 text-3xs text-fg-dim">
          A newer engine ({status.pinnedVersion}) is available. Newer engines can run
          newer models — update if a model you downloaded won't load.
        </p>
      )}

      {/* The engine can run without its settings file. Strictly `=== false`: undefined means no answer (not running or
          older main). A legible reason is quoted with no action (the file is rewritten at next start); otherwise no
          cause is invented. */}
      {status.modelSettingsInForce === false && (
        status.modelSettingsError
          ? (
            <Callout tone="warning" className="mt-2" title="Each model&rsquo;s own settings are off right now">
              <p>
                Every model is running on the engine&rsquo;s own settings. It tries again the
                next time the engine starts.
              </p>
              {/* break-words: engine errors carry long unbroken paths. */}
              <p className="mt-1.5 font-mono text-3xs text-fg-dim break-words">{status.modelSettingsError}</p>
            </Callout>
          )
          : (
            <ErrorState
              mode="general"
              className="mt-2"
              title="Each model&rsquo;s own settings are off right now"
              explainer="Every model is running on the engine&rsquo;s own settings, and the engine gave no reason we can show you. It tries again the next time the engine starts. Diagnosing will collect the app&rsquo;s logs so the assistant can look at what happened."
              onReportBug={() => setReportContext({ surface: 'Local model settings' })}
              onDiagnose={() => setReportContext({ surface: 'Local model settings', diagnose: true })}
            />
          )
      )}
      <BugReportPopup open={!!reportContext} onClose={() => setReportContext(null)} context={reportContext ?? undefined} />

      {/* Only once installed. */}
      {showDetails && status.installed && (
        <div className="mt-2.5 space-y-1.5">
          {/* Recommended builds only; optional ones are inside Advanced. */}
          {recommendedOptions.map(backendOptionRow)}

          <FoldRow
            title="Advanced"
            description={advancedOpen ? undefined : 'Speed settings, context length, where models are stored'}
            open={advancedOpen}
            onToggle={setAdvancedOpen}
          >
            <div className="space-y-1.5" data-testid="engine-advanced">
              <ScreenMark name="settings/assistant/local/engine-advanced" />
              {/* Both default ON; the switch is for ruling a feature out. */}
              {speed && (<>
              <SettingRow
                variant="item"
                title={(
                  <span className="flex items-center gap-1">
                    Speculative decoding
                    <AnchorTip label="About speculative decoding" title="Speculative decoding" widthClass="w-72">
                      The engine guesses several words ahead, then checks the guesses in
                      one go. Replies that repeat earlier text — a file being edited, a
                      quote — come back up to six times faster, and models that include
                      their own guesser write ordinary replies faster too. The words are
                      exactly what the model would have written anyway.
                    </AnchorTip>
                  </span>
                )}
                description="Faster replies, most of all when text repeats."
                control={(
                  <Toggle
                    checked={speed.speculative}
                    disabled={busy}
                    aria-label="Speculative decoding"
                    onChange={(next) => void run(() => window.claude.engine.setConfig({ speed: { speculative: next } }))}
                  />
                )}
              />
              <SettingRow
                variant="item"
                title={(
                  <span className="flex items-center gap-1">
                    Compress context memory
                    <AnchorTip label="About context memory compression" title="Compress context memory" widthClass="w-72">
                      Long conversations are kept in memory while a model works. Storing that
                      memory in a more compact form halves what it takes, so a bigger model or
                      a longer chat can fit. Long chats run somewhat slower with it on.
                    </AnchorTip>
                  </span>
                )}
                description="Halves the memory long chats use."
                control={(
                  <Toggle
                    checked={speed.compressCache}
                    disabled={busy}
                    aria-label="Compress context memory"
                    onChange={(next) => void run(() => window.claude.engine.setConfig({ speed: { compressCache: next } }))}
                  />
                )}
              />
              </>)}

              <SettingRow
                variant="item"
                title={(
                  <span className="flex items-center gap-1">
                    Context length
                    <AnchorTip label="About context length" title="Context length" widthClass="w-72">
                      How much of a conversation a model holds in mind at once. Longer costs
                      memory: a 9&nbsp;GB model at 128k needs about 16&nbsp;GB more. This is the
                      default for every model; a model&rsquo;s own Settings can override it.
                    </AnchorTip>
                  </span>
                )}
                description="Default for every model."
                control={(
                  <TextInput
                    id="engine-context-size"
                    aria-label="Context length"
                    type="number"
                    size="sm"
                    min={1024}
                    step={1024}
                    value={ctxDraft ?? ''}
                    disabled={busy}
                    onChange={(e) => { setCtxDraft(e.target.value === '' ? null : Number(e.target.value)); setCtxTooSmall(false); }}
                    onBlur={() => void commitContext()}
                    onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void commitContext(); }}
                    className="w-24"
                  />
                )}
              />

              {ctxTooSmall && <FieldError as="p">Context length must be at least 1024 tokens.</FieldError>}

              {/* A change is held while a reply streams (up to ten minutes). Two sentences: with no reply in progress it lands a
                  poll later. */}
              {status.configApplyPending && (
                <p className="text-3xs text-fg-muted" data-testid="engine-apply-pending">
                  {status.configApplyWaitingForReply ? 'Applies after the current reply.' : 'Applying now…'}
                </p>
              )}
              {/* The real failure from main: the setting call already succeeded. Nothing here can re-apply it, so the action is
                  Report bug. */}
              {status.configApplyError && (
                <ErrorState mode="recoverable" variant="inline" message={status.configApplyError}
                  onReportBug={() => setReportContext({ surface: 'Local engine settings' })} />
              )}

              {optionalOptions.map(backendOptionRow)}

              <SettingRow
                variant="item"
                title="Engine build"
                // A long folder path has no spaces to wrap at.
                description={<span className="break-all">{status.cacheDir}</span>}
                value={`${status.installedVersion ?? '—'} · ${BACKEND_WORDS[status.backend ?? ''] ?? status.backend ?? ''}`}
              />
            </div>
          </FoldRow>
        </div>
      )}
    </div>
  );
}
