import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useGuideReset } from '../guide/guide-events';
import { useScrollFade } from '../../hooks/useScrollFade';
import SettingsExplainer, { InfoIconButton } from '../SettingsExplainer';
import { AnchorTip, Button, Dialog, SettingRow } from '../ui';
import { UnsavedTextContext } from './unsaved-text';
import { forgetSpecialistForm } from '../SpecialistsSection';
import { PAGES, type AssistantDefaults, type DefaultsUpdate, type PageDef, type PageId } from './pages';
import { useScreenOpen, ScreenMark } from '../../shoot-mode';
import { useEscClose } from '../../hooks/use-esc-close';
import { browserSupported } from '../../state/browser-store';
import { deviceNoun, isRemoteMode } from '../../platform';
import { Tooltip } from '../ui';

// Every page id, for `shoot`.
const PAGE_IDS: readonly PageId[] = PAGES.map((p) => p.id);

// Settings → Assistant settings: a wide window, page list left, page right. On a phone the
// list is the first screen and a page opens with a back arrow. Which pages show follows the
// backend's capabilities, not the platform.

export interface AssistantSettingsRowProps {
  defaults: AssistantDefaults;
  onDefaultsChange: (updates: DefaultsUpdate) => void;
  cwd?: string;
  onOpenClaudePreferences?: () => void;
  /** Deep link: open on `autoOpenPage` at mount, then clear the flag. */
  autoOpen?: boolean;
  autoOpenPage?: PageId;
  onAutoOpenHandled?: () => void;
}

// Folds to one column lower than the app's 640px narrow line, so a half-screen window keeps
// both. Deliberately not useNarrowViewport.
const PANEL_FOLD_QUERY = '(max-width: 519.98px)';

function usePanelFold(): boolean {
  const [folded, setFolded] = useState(
    () => typeof window !== 'undefined' && !!window.matchMedia?.(PANEL_FOLD_QUERY).matches,
  );
  useEffect(() => {
    const mql = window.matchMedia?.(PANEL_FOLD_QUERY);
    if (!mql) return;
    setFolded(mql.matches);
    const onChange = (e: MediaQueryListEvent) => setFolded(e.matches);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);
  return folded;
}

/** Pages needing attention (a warning dot), ONLY for broken states: a blocked ChatGPT plan, a refused
 *  OpenRouter key, a local engine that failed to start. Re-checked while open so the dot clears once fixed. */
function useAttention(open: boolean): Set<PageId> {
  const [pages, setPages] = useState<Set<PageId>>(() => new Set());
  const [tick, setTick] = useState(0);
  useEffect(() => {
    setTick((n) => n + 1);
    if (!open) return;
    const id = setInterval(() => setTick((n) => n + 1), 4000);
    return () => clearInterval(id);
  }, [open]);
  useEffect(() => {
    let alive = true;
    const next = new Set<PageId>();
    // Only with a native backend: old Android answers `not-implemented-on-mobile`, which is not trouble.
    if (window.claude?.native?.supported !== true) { setPages(next); return; }
    const chatgpt = window.claude?.chatgpt;
    const engine = window.claude?.engine;
    const providers = window.claude?.providers;
    Promise.all([
      chatgpt?.status?.().then((s: { state?: string }) => { if (s?.state === 'blocked') next.add('cloud'); }).catch(() => {}),
      // `state === 'error'` only: `{ ok: false }` means the question could not be asked.
      engine?.status?.().then((s: { state?: string }) => { if (s?.state === 'error') next.add('local'); }).catch(() => {}),
      // `rejected` only: `unchecked` (offline) is not a broken key.
      providers?.list?.().then((rows: Array<{ type?: string; hasKey?: boolean; health?: { verdict?: string } }>) => {
        if (rows?.some((p) => p.type === 'openrouter' && p.hasKey && p.health?.verdict === 'rejected')) next.add('cloud');
      }).catch(() => {}),
    ]).then(() => { if (alive) setPages(next); });
    return () => { alive = false; };
  }, [tick]);
  return pages;
}

const AttentionDot = ({ label }: { label: string }) => (
  <Tooltip text={label}>
    <span
      className="inline-block w-2 h-2 rounded-full bg-destructive-fg shrink-0"
      role="img"
      aria-label={label}
    />
  </Tooltip>
);

export default function AssistantSettingsRow({
  defaults,
  onDefaultsChange,
  cwd,
  onOpenClaudePreferences,
  autoOpen,
  autoOpenPage,
  onAutoOpenHandled,
}: AssistantSettingsRowProps) {
  const [open, setOpen] = useState(false);
  // The first-run tour moving on closes this panel.
  useGuideReset(useCallback(() => setOpen(false), []));
  const [page, setPage] = useState<PageId>('general');
  // null = showing the list (phone).
  const [narrowPage, setNarrowPage] = useState<PageId | null>(null);
  const [showInfo, setShowInfo] = useState(false);
  const narrow = usePanelFold();
  // Forms holding unsaved typing, and where someone asked to go while one did ('list' is the phone's page list).
  const unsaved = useRef(new Set<string>());
  const reportUnsaved = useCallback((id: string, on: boolean) => {
    if (on) unsaved.current.add(id); else unsaved.current.delete(id);
  }, []);
  const [held, setHeld] = useState<PageId | 'list' | null>(null);
  // Photo-only: `shoot` opens the panel or a page by id; a hidden page never shows its mark, so
  // the shot fails rather than photographing General.
  useScreenOpen('settings/assistant', (sub) => {
    if (sub) { setPage(sub as PageId); setNarrowPage(sub as PageId); }
    setOpen(true);
  }, PAGE_IDS);

  // WHY capability-only: Android runs this backend locally and remote clients manage providers.
  const nativeSupported = window.claude?.native?.supported === true;
  const hasBrowser = browserSupported() && !isRemoteMode(); // its settings are changed on the computer
  const pages = useMemo(
    () => PAGES.filter((p) => (!p.needsNative || nativeSupported) && (!p.needsBrowser || hasBrowser) && !(p.hiddenOnPhone && deviceNoun() === 'phone')),
    [nativeSupported, hasBrowser],
  );

  useEffect(() => { if (!open) { setShowInfo(false); setNarrowPage(null); setHeld(null); } }, [open]);

  const attention = useAttention(open);
  const current: PageDef = pages.find((p) => p.id === (narrow ? narrowPage : page)) ?? pages[0];
  const showingList = narrow && narrowPage === null;

  const move = (to: PageId | 'list') => {
    if (to === 'list') { setNarrowPage(null); return; }
    setPage(to); setNarrowPage(to); setShowInfo(false);
  };
  // Leaving a page unmounts its half-typed form, so ask first.
  const goTo = (to: PageId | 'list') => {
    if (unsaved.current.size > 0 && to !== current.id) setHeld(to);
    else move(to);
  };

  // Also while open: this window's own model lists ask by the same flag ("Add an API key"), and a flag left
  // pending would reopen the window after it is closed.
  useEffect(() => {
    if (!autoOpen) return;
    const target = autoOpenPage && pages.some((p) => p.id === autoOpenPage) ? autoOpenPage : 'general';
    onAutoOpenHandled?.();
    const asks = unsaved.current.size > 0 && target !== current.id;
    goTo(target);
    if (!asks) setOpen(true);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- goTo only calls state setters
  }, [autoOpen, autoOpenPage, pages, onAutoOpenHandled, current.id]);
  const ctx = {
    defaults,
    onDefaultsChange,
    cwd,
    onOpenClaudePreferences,
    onClosePanel: () => setOpen(false),
    goTo,
  };

  // The back arrow appears only after navigating within the dialog.
  const title = showInfo ? `About ${current.label}` : narrow && !showingList ? current.label : 'Assistant settings';
  const onBack = showInfo ? () => setShowInfo(false) : narrow && !showingList ? () => goTo('list') : undefined;
  // Escape and Android Back step back one level too; only at the top level do they close the window.
  useEscClose(open && !!onBack, () => onBack?.());

  return (
    <>
      <SettingRow
        icon={
          <svg className="w-4 h-4 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M12 3l9 5-9 5-9-5 9-5z" />
            <path d="M3 13l9 5 9-5" />
          </svg>
        }
        title="Assistant settings"
        // A fixed line: the row describes the panel, not the current model.
        description="Models, permissions, connections"
        accessory={attention.size > 0 ? <AttentionDot label="A provider needs attention" /> : undefined}
        onClick={() => setOpen(true)}
      />

      <Dialog
        screen="settings/assistant"
        open={open}
        onClose={() => setOpen(false)}
        title={title}
        onBack={onBack}
        // Each page's (i) sits beside its title; on a phone that is the dialog header.
        headerActions={narrow && !showInfo && current.explainer && !showingList ? <InfoIconButton onClick={() => setShowInfo(true)} /> : undefined}
        size={narrow ? 'panel' : 'wide'}
        fill
        // The panel owns two regions, so the shared scroll body is off and the page region takes the
        // same fade.
        scrollBody={false}
      >
        <UnsavedTextContext.Provider value={reportUnsaved}>
        {showInfo ? (
          <ExplainerBody intro={current.explainer!.intro} sections={current.explainer!.sections} />
        ) : narrow ? (
          showingList ? (
            <PageList pages={pages} attention={attention} onPick={(id) => setNarrowPage(id)} />
          ) : (
            <>
              <ScreenMark name={`settings/assistant/${current.id}`} />
              <PageBody page={current} ctx={ctx} attention={attention} narrow />
            </>
          )
        ) : (
          <div className="flex flex-1 min-h-0">
            <ScreenMark name={`settings/assistant/${current.id}`} />
            <PageRail pages={pages} current={page} attention={attention} onPick={goTo} />
            <PageBody page={current} ctx={ctx} attention={attention} onInfo={current.explainer ? () => setShowInfo(true) : undefined} />
          </div>
        )}
        </UnsavedTextContext.Provider>
      </Dialog>

      {held && (
        <Dialog noScreen="opens over a half-typed form when a link would leave its page" open layer={3} size="prompt"
          title="Discard your changes?" onClose={() => setHeld(null)}
          footer={(
            <div className="flex justify-end gap-2">
              <Button variant="secondary" size="md" onClick={() => setHeld(null)}>Keep editing</Button>
              <Button variant="danger" size="md" onClick={() => { if (current.id === 'specialists') forgetSpecialistForm(); move(held); setHeld(null); }}>Discard</Button>
            </div>
          )}>
          <p className="text-xs text-fg-2">What you typed here has not been saved.</p>
        </Dialog>
      )}
    </>
  );
}

function PageRail({ pages, current, attention, onPick }: {
  pages: PageDef[];
  current: PageId;
  attention: Set<PageId>;
  onPick: (id: PageId) => void;
}) {
  // Menu rows, not SettingRows: a chevron would say "opens something". One flat list.
  return (
    // The divider is on an outer box: the nav's fade mask would fade the line's ends.
    <div className="w-44 shrink-0 border-r border-edge flex flex-col min-h-0">
    <nav aria-label="Assistant settings pages" className="scroll-mask flex-1 min-h-0 px-2 py-3 space-y-0.5 overflow-y-auto">
      {pages.map((p) => {
        const selected = p.id === current;
        return (
          <React.Fragment key={p.id}>
            <button
              type="button"
              onClick={() => onPick(p.id)}
              aria-current={selected ? 'page' : undefined}
              className={`w-full flex items-center gap-2 px-2 h-8 rounded-md text-xs text-left transition-colors ${
                selected ? 'bg-inset text-fg font-medium' : 'text-fg-muted hover:bg-inset/60 hover:text-fg'
              }`}
            >
              <span className="shrink-0 flex items-center">{p.icon}</span>
              <span className="flex-1 min-w-0 truncate">{p.label}</span>
              {attention.has(p.id) && <AttentionDot label={`${p.label} needs attention`} />}
            </button>
          </React.Fragment>
        );
      })}
    </nav>
    </div>
  );
}

function PageList({ pages, attention, onPick }: {
  pages: PageDef[];
  attention: Set<PageId>;
  onPick: (id: PageId) => void;
}) {
  const ref = useScrollFade<HTMLDivElement>();
  return (
    <div ref={ref} className="scroll-mask relative overflow-y-auto overflow-x-hidden min-h-0 scrollbar-none flex-1">
      <div className="px-4 py-4 space-y-2">
        {pages.map((p) => (
          <SettingRow
            key={p.id}
            icon={<span className="text-fg-muted">{p.icon}</span>}
            title={p.label}
            accessory={attention.has(p.id) ? <AttentionDot label={`${p.label} needs attention`} /> : undefined}
            onClick={() => onPick(p.id)}
          />
        ))}
      </div>
    </div>
  );
}

function PageBody({ page, ctx, attention, narrow, onInfo }: {
  page: PageDef;
  ctx: Parameters<PageDef['render']>[0];
  attention: Set<PageId>;
  narrow?: boolean;
  onInfo?: () => void;
}) {
  const ref = useScrollFade<HTMLDivElement>();
  return (
    <div ref={ref} className="scroll-mask relative overflow-y-auto overflow-x-hidden min-h-0 scrollbar-none flex-1 min-w-0">
      <div className="px-4 py-4 space-y-4">
        {!narrow && (
          <div className="flex items-center gap-1.5">
            <h3 className="text-sm font-medium text-fg">{page.label}</h3>
            {page.info && <AnchorTip label={page.info.label} title={page.label}>{page.info.body}</AnchorTip>}
            {onInfo && <InfoIconButton onClick={onInfo} />}
            {attention.has(page.id) && <AttentionDot label={`${page.label} needs attention`} />}
          </div>
        )}
        {page.render(ctx)}
      </div>
    </div>
  );
}

function ExplainerBody({ intro, sections }: { intro: string; sections: NonNullable<PageDef['explainer']>['sections'] }) {
  const ref = useScrollFade<HTMLDivElement>();
  return (
    <div ref={ref} className="scroll-mask relative overflow-y-auto overflow-x-hidden min-h-0 scrollbar-none flex-1">
      {/* space-y-4 stands in for the dialog body's spacing, which the explainer relies on. */}
      <div className="px-4 py-4 space-y-4">
        <SettingsExplainer intro={intro} sections={sections} />
      </div>
    </div>
  );
}
