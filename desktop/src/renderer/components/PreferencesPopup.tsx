import { useEffect, useState, useCallback, useRef } from 'react';
import { memoWhileClosed } from './memo-while-closed';
import { createPortal } from 'react-dom';
import { useTheme } from '../state/theme-context';
import { useEscClose } from '../hooks/use-esc-close';
import { useSaveNotice } from '../hooks/useSaveNotice';
import { announce } from '../utils/announce';
import { Button, CARD_LEVEL_1, Dialog, Toggle, TextInput, Textarea, LoadingState, ErrorState, RadioGroup, SegmentedTabs, SectionLabel, SettingRow } from './ui';

// Native replacement for Claude Code's /config, over ~/.claude/settings.json. Opened by /config in chat view or
// from Assistant settings. "Advanced" opens Claude Code's own /config in the terminal.

interface Props {
  open: boolean;
  onClose: () => void;
  onOpenAdvanced: () => void;
  showAdvanced?: boolean;     // native sessions have no /config
}

type PermissionDefault = 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions';
type EditorMode = 'normal' | 'vim';

// Field names match Claude Code's settings.json.
interface PrefsState {
  defaultMode: PermissionDefault;
  editorMode: EditorMode;
  showTurnDuration: boolean;
  preferReducedMotion: boolean;
  outputStyle: string;
  systemPrompt: string;       // appended to all sessions
}

const LABELS: Record<keyof PrefsState, string> = {
  defaultMode: 'the default permission mode',
  editorMode: 'the editor mode',
  showTurnDuration: 'the turn duration setting',
  preferReducedMotion: 'the reduced motion setting',
  outputStyle: 'the output style',
  systemPrompt: 'the system prompt',
};

/** How long a reopening popup waits for the previous close-time write. */
const CLOSE_WRITE_WAIT_MS = 2500;

const DEFAULTS: PrefsState = {
  defaultMode: 'default',
  editorMode: 'normal',
  showTurnDuration: true,
  preferReducedMotion: false,
  outputStyle: '',
  systemPrompt: '',
};

const PERMISSION_LABELS: Record<PermissionDefault, { label: string; desc: string }> = {
  default: { label: 'Default', desc: 'Ask before each action' },
  acceptEdits: { label: 'Accept edits', desc: 'Change files without asking' },
  plan: { label: 'Plan', desc: 'Only plans; changes and runs nothing' },
  bypassPermissions: { label: 'Skip permissions', desc: 'Never ask before acting (risky)' },
};

function PreferencesPopup({ open, onClose, onOpenAdvanced, showAdvanced }: Props) {
  useEscClose(open, onClose);
  const [prefs, setPrefs] = useState<PrefsState>(DEFAULTS);
  const [loaded, setLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0); // Try again re-runs the load
  // `saved` is each field's last value known on disk: what a failure snaps back to.
  const { run, notice } = useSaveNotice(open);
  const saved = useRef<PrefsState>(DEFAULTS);
  const { showTurnMetadata, setShowTurnMetadata } = useTheme();

  useEffect(() => {
    if (!open) return undefined;
    // A later load wins, and waits for a close-time write.
    let cancelled = false;
    setLoaded(false);
    setLoadFailed(false);
    const api = window.claude.settings;
    if (!api) {
      setPrefs(DEFAULTS);
      setLoaded(true);
      return;
    }
    // A write that never settles must not leave "Loading preferences" up.
    let giveUp: ReturnType<typeof setTimeout> | undefined;
    Promise.race([closing.current, new Promise<void>((r) => { giveUp = setTimeout(r, CLOSE_WRITE_WAIT_MS); })]).then(() => (cancelled ? undefined : Promise.all([
      api.get('permissions.defaultMode'),
      api.get('editorMode'),
      api.get('showTurnDuration'),
      api.get('preferReducedMotion'),
      api.get('outputStyle'),
      api.get('systemPrompt'),
    ]))).then((vals) => {
      if (!vals || cancelled) return;
      const [defaultMode, editorMode, showTurnDuration, preferReducedMotion, outputStyle, systemPrompt] = vals as unknown[];
      const loadedPrefs: PrefsState = {
        defaultMode: (defaultMode as PermissionDefault) ?? DEFAULTS.defaultMode,
        editorMode: (editorMode as EditorMode) ?? DEFAULTS.editorMode,
        showTurnDuration: typeof showTurnDuration === 'boolean' ? showTurnDuration : DEFAULTS.showTurnDuration,
        preferReducedMotion: typeof preferReducedMotion === 'boolean' ? preferReducedMotion : DEFAULTS.preferReducedMotion,
        outputStyle: (outputStyle as string) ?? DEFAULTS.outputStyle,
        systemPrompt: (systemPrompt as string) ?? DEFAULTS.systemPrompt,
      };
      saved.current = loadedPrefs;
      latest.current = loadedPrefs;
      setPrefs(loadedPrefs);
      setLoaded(true);
    }).catch(() => {
      // No controls until a read succeeds: defaults shown as saved values get typed over the real ones.
      if (!cancelled) setLoadFailed(true);
    });
    return () => { cancelled = true; clearTimeout(giveUp); };
  }, [open, attempt]);

  // Write-through, no save button. `latest` is what the person chose (Try again sends it); `saved` is on disk.
  const latest = useRef<PrefsState>(DEFAULTS);
  const timers = useRef<Partial<Record<keyof PrefsState, ReturnType<typeof setTimeout>>>>({});
  const TEXT_KEYS: ReadonlyArray<keyof PrefsState> = ['outputStyle', 'systemPrompt'];
  const TEXT_FIELD: Record<string, string> = { outputStyle: 'outputStyle', systemPrompt: 'systemPrompt' };
  const TEXT_WORDS: Record<string, string> = { outputStyle: 'your output style', systemPrompt: 'your system prompt' };

  const saveRef = useRef<(key: keyof PrefsState, value: never) => void>(() => {});
  /** Bumped on close: a save finishing under a newer number finished after the popup was gone. */
  const openGen = useRef(0);
  const inflight = useRef<Set<Promise<unknown>>>(new Set());
  const wSeq = useRef<Record<string, number>>({});
  const wRunning = useRef<Record<string, number>>({});
  const wNewestFailed = useRef<Record<string, boolean>>({});
  const wClosed = useRef<Record<string, boolean>>({});
  /**
   * One tracked text write. After close, a failure is toasted once, and only if the NEWEST write of the field failed
   * after all its writes settled. `quiet`: pagehide, nothing can be shown.
   */
  const trackText = useCallback(async (key: keyof PrefsState, doWrite: () => Promise<unknown>, opts: { quiet?: boolean; afterClose?: boolean }) => {
    const gen = openGen.current;
    const mine = (wSeq.current[key] = (wSeq.current[key] ?? 0) + 1);
    wRunning.current[key] = (wRunning.current[key] ?? 0) + 1;
    if (opts.afterClose) wClosed.current[key] = true;
    let failed = false; let result: unknown; let error: unknown; let threw = false;
    const settled = (async () => {
      try {
        result = await doWrite();
        failed = result === false || (!!result && typeof result === 'object' && (result as { ok?: unknown }).ok === false);
      } catch (e) { failed = true; threw = true; error = e; }
    })();
    inflight.current.add(settled);
    await settled;
    inflight.current.delete(settled);
    wRunning.current[key] -= 1;
    if (openGen.current !== gen) wClosed.current[key] = true;
    if (mine === wSeq.current[key]) wNewestFailed.current[key] = failed;
    if (wRunning.current[key] === 0) {
      if (wClosed.current[key] && wNewestFailed.current[key] && !opts.quiet) announce(`Couldn't save ${TEXT_WORDS[key] ?? 'that setting'}.`);
      wClosed.current[key] = false; wNewestFailed.current[key] = false;
    }
    if (threw) throw error;
    return result;
  }, []);
  const persist = useCallback((key: keyof PrefsState) => {
    const api = window.claude.settings;
    if (!api) return;
    const fieldMap: Record<keyof PrefsState, string> = {
      defaultMode: 'permissions.defaultMode',
      editorMode: 'editorMode',
      showTurnDuration: 'showTurnDuration',
      preferReducedMotion: 'preferReducedMotion',
      outputStyle: 'outputStyle',
      systemPrompt: 'systemPrompt',
    };
    const value = latest.current[key];
    // `settings:set` false or rejected = not written. A choice control snaps back; a TEXT field keeps the typed text.
    void run(
      key, LABELS[key],
      async () => {
        const write = async () => { const r = await api.set(fieldMap[key], value); if (r !== false) saved.current = { ...saved.current, [key]: value }; return r; };
        return TEXT_KEYS.includes(key) ? trackText(key, write, {}) : write();
      },
      () => { if (TEXT_KEYS.includes(key)) return; latest.current = { ...latest.current, [key]: saved.current[key] }; setPrefs((p) => ({ ...p, [key]: saved.current[key] })); },
      () => {
        // Try again sends the current choice if it changed since the snap-back.
        const changedSince = latest.current[key] !== saved.current[key];
        if (TEXT_KEYS.includes(key) || changedSince) persist(key);
        else saveRef.current(key, value as never);
      },
    );
  }, [run]);

  const save = useCallback(<K extends keyof PrefsState>(key: K, value: PrefsState[K]) => {
    latest.current = { ...latest.current, [key]: value };
    setPrefs((p) => ({ ...p, [key]: value }));
    if (TEXT_KEYS.includes(key)) {
      // Text saves on pause or blur, not per keystroke.
      clearTimeout(timers.current[key]);
      timers.current[key] = setTimeout(() => { delete timers.current[key]; persist(key); }, 800);
      return;
    }
    persist(key);
  }, [persist]);
  saveRef.current = save as never;
  const flush = useCallback((key: keyof PrefsState) => {
    if (timers.current[key] === undefined) return;
    clearTimeout(timers.current[key]); delete timers.current[key]; persist(key);
  }, [persist]);
  // Sends pending text straight to settings. `report` toasts a failure (the popup's notice is gone).
  const writePending = useCallback((report: boolean): Promise<void> => {
    const keys = Object.keys(timers.current) as (keyof PrefsState)[];
    const api = window.claude.settings;
    return Promise.all(keys.map(async (k) => {
      clearTimeout(timers.current[k]); delete timers.current[k];
      try { await trackText(k, () => api?.set?.(TEXT_FIELD[k] ?? k, latest.current[k]), { quiet: !report, afterClose: report }); } catch { /* reported by trackText */ }
    })).then(() => undefined);
  }, [trackText]);
  const closing = useRef<Promise<void>>(Promise.resolve());
  useEffect(() => () => {
    openGen.current += 1; // writes still running now finish "after close"
    if (Object.keys(timers.current).length) void writePending(true);
    // Wait for ALL running writes. Assigned only when there are some: this cleanup also runs on open.
    const waits = [...inflight.current];
    if (waits.length) closing.current = Promise.all(waits).then(() => undefined);
  }, [open, writePending]);
  // The window going away: fire the pending write (no toast possible).
  useEffect(() => {
    if (!open) return undefined;
    const onHide = () => { if (Object.keys(timers.current).length) void writePending(false); };
    window.addEventListener('pagehide', onHide);
    return () => window.removeEventListener('pagehide', onHide);
  }, [open, writePending]);

  if (!open) return null;

  return createPortal(
    <>
      <Dialog screen="chat/preferences" open={open} onClose={onClose} title="Claude Code preferences" size="panel">
        {loadFailed ? (
          <ErrorState mode="recoverable" message="Couldn't load your preferences." onRetry={() => setAttempt((n) => n + 1)} />
        ) : !loaded ? (
          <LoadingState what="preferences" />
        ) : (
          <>
            <section>
              <SectionLabel className="mb-2">Default permission mode</SectionLabel>
              <RadioGroup
                options={Object.keys(PERMISSION_LABELS) as PermissionDefault[]}
                value={prefs.defaultMode}
                onChange={(m) => save('defaultMode', m as PermissionDefault)}
                aria-label="Default permission mode"
                className="space-y-1.5"
              >
                {(Object.keys(PERMISSION_LABELS) as PermissionDefault[]).map((mode) => (
                  <SettingRow
                    key={mode}
                    variant="item"
                    title={PERMISSION_LABELS[mode].label}
                    description={PERMISSION_LABELS[mode].desc}
                    selected={prefs.defaultMode === mode}
                    onSelect={() => save('defaultMode', mode)}
                    radioTabIndex={prefs.defaultMode === mode ? 0 : -1}
                  />
                ))}
              </RadioGroup>
              {notice('defaultMode', 'mt-2')}
            </section>

            <section>
              <SectionLabel className="mb-2">Editor mode</SectionLabel>
              <SegmentedTabs
                variant="contained"
                aria-label="Editor mode"
                value={prefs.editorMode}
                onChange={(id) => save('editorMode', id as EditorMode)}
                tabs={[
                  { id: 'normal', label: 'Normal' },
                  { id: 'vim', label: 'Vim' },
                ]}
              />
              {notice('editorMode', 'mt-2')}
            </section>

            <section>
              <SectionLabel className="mb-2">Output style</SectionLabel>
              <div className={`${CARD_LEVEL_1} p-3 space-y-1.5`}>
              <TextInput
                value={prefs.outputStyle}
                onChange={(e) => save('outputStyle', e.target.value)}
                onBlur={() => flush('outputStyle')}
                placeholder="e.g. concise, explanatory"
                aria-label="Output style"
                className="w-full"
              />
              {notice('outputStyle')}
              <p className="text-2xs text-fg-muted">Preset name that tunes your assistant's response style. Leave blank for default.</p>
              </div>
            </section>

            <section className="space-y-2">
              <ToggleRow
                label="Show turn duration"
                desc={'Displays "Cooked for Xs" after each response'}
                checked={prefs.showTurnDuration}
                onChange={(v) => save('showTurnDuration', v)}
              />
              {notice('showTurnDuration')}
              <ToggleRow
                label="Show details under each reply"
                desc="Shows the model used and how much text it read and wrote (tokens), including what was reused, under each reply. Helpful for long sessions or comparing models. Off by default."
                checked={showTurnMetadata}
                onChange={(v) => setShowTurnMetadata(v)}
              />
              <ToggleRow
                label="Reduced motion"
                desc="Minimizes animations for accessibility"
                checked={prefs.preferReducedMotion}
                onChange={(v) => save('preferReducedMotion', v)}
              />
              {notice('preferReducedMotion')}
            </section>

            <section>
              <SectionLabel className="mb-2">System prompt</SectionLabel>
              <div className={`${CARD_LEVEL_1} p-3 space-y-1.5`}>
              <Textarea
                value={prefs.systemPrompt}
                onChange={(e) => save('systemPrompt', e.target.value)}
                onBlur={() => flush('systemPrompt')}
                placeholder="Instructions added to every new Claude Code chat..."
                rows={4}
                // Windows refuses a command line much past this (claude-start-mode.ts).
                maxLength={20_000}
                aria-label="System prompt"
                className="w-full"
              />
              {notice('systemPrompt')}
              <p className="text-2xs text-fg-muted">For Claude Code chats started from now on. Leave blank to use Claude Code defaults.</p>
              </div>
            </section>

            {/* Native sessions have no /config surface. */}
            {showAdvanced !== false && (
            <section className={`${CARD_LEVEL_1} p-3 space-y-1.5`}>
              <Button
                variant="secondary"
                size="lg"
                onClick={() => {
                  onClose();
                  onOpenAdvanced();
                }}
                className="w-full"
              >
                Advanced (terminal) →
              </Button>
              <p className="text-2xs text-fg-muted text-center">
                Switches to terminal view and runs Claude Code's full <code>/config</code>
              </p>
            </section>
            )}
          </>
        )}
      </Dialog>
    </>,
    document.body,
  );
}

function ToggleRow({ label, desc, checked, onChange }: { label: string; desc: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <SettingRow
      variant="item"
      title={label}
      description={desc}
      control={<Toggle checked={checked} onChange={onChange} aria-label={label} />}
    />
  );
}

// The shell keeps this mounted; memoWhileClosed ignores prop changes until `open` flips.
export default memoWhileClosed(PreferencesPopup);
