// Settings → Local Models (Phase 1 Plan C, Task 9). The in-app local-model
// manager: engine controls, ONE search-driven model browser (recommended +
// installed by default, filtering + Hugging Face search as you type), and
// detectors for other local apps (Ollama / LM Studio). Desktop-only surface —
// the whole section is gated on window.claude.native.supported so production
// builds (native.supported false until Phase 2) render nothing.
//
// Styling mirrors ProvidersSection: plain-word status (never ●◐○ glyphs),
// consequence-gated destructive actions. Card-levels sweep (2026-09-27):
// top-level cards ("Models", "Other local apps") are `CARD_LEVEL_1`
// (`bg-inset/50`); everything nested one level in (RepoCard, LocalModelRow,
// a detected app, a quant option) is `CARD_LEVEL_2` — they used to share the
// SAME `bg-inset/50` as their own parent card, a box wearing its box's look.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import EngineCard from './EngineCard';
import { ModelFoldersCard, DownloadFolderNotice, onModelFoldersChanged } from './ModelFoldersCard';
import { Button, CARD_LEVEL_1, CARD_LEVEL_2, FieldError, InputGroup, ProgressBar, Callout, ErrorState, AnchorTip, Toggle, TextInput, Select, SettingRow, Dialog, SectionLabel, FoldRow, Pill } from './ui';
import type { PillTone } from './ui/Pill';
import type {
  CuratedModel, QuantOption, FitEstimate, DownloadProgress,
  InstalledLocalModel, DetectedEndpoint, HFSearchHit, ModelSettingsWrite, StoredModelSettings,
} from '../../shared/model-manager-types';
import { plainMessage } from '../utils/ipc-error';
import { stripSplitSuffix } from '../../shared/gguf-split';
import { matchesQuery } from '../../shared/text-match';
import { resolveModelBrand } from './provider-brand';
import { ProviderIcon } from './ProviderIcon';
import { useScreenOpen } from '../shoot-mode';
import { useGemmaTermsGate } from './GemmaTermsConfirm';
import { BugReportPopup } from './development/BugReportPopup';
import type { ReportContext } from './development/ReportDesign';
import { Tooltip } from './ui';
import { formatGb, formatGbNumber } from '../../shared/format-bytes';
import { quantOptionKey } from '../../shared/model-manager-types';

// quants() decorates every option with a GPU-aware fit label.
type QuantWithFit = QuantOption & { fit: FitEstimate };

// Bytes → GB with one decimal. WHY 1000-based (card #143, Destin 2026-11-12): the same number Hugging Face shows
// (it was binary GiB, so a model read 74.2 GB here and 79.7 GB on its page). Shared with EngineCard.
function gb(bytes: number): string {
  return formatGb(bytes);
}

// The number alone, for "74.2 of 113.0 GB" — one unit at the end of the phrase.
function gbNum(bytes: number): string {
  return formatGbNumber(bytes);
}

// Fit → a status color. These are theme-independent status colors (the app's
// standing rule keeps green/amber/red hardcoded); the label text is plain words
// straight from the estimator.
// WHY a pill, not coloured words (small-fixes-2, Destin "yes, proceed"): "Runs fast — fits on
// your GPU" was green TEXT (amber / red for the others), and the guide keeps status colours out of
// text — "a status label is a small tinted pill in its status colour" (guide "Status and
// notices"; the Local engine's Running / Stopped pill on this same screen). Same words, same
// colours, now in the pill's tint with the words in the normal text colour.
function fitTone(fit: FitEstimate['fit']): PillTone {
  return fit === 'fits' ? 'ok' : fit === 'tight' ? 'warning' : 'danger';
}

/** A model's size and how well it fits, on one centred line: the size, then the fit pill. */
function SizeAndFit({ q, testId }: { q: QuantWithFit; testId?: string }) {
  return (
    <p className="text-3xs mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-1" data-testid={testId} data-centres-agree="size and fit">
      <span><SizeLine q={q} /></span>
      <FitPill fit={q.fit} />
    </p>
  );
}

/** The fit verdict pill. Hover (or tap) opens the numbers it was decided from:
 *  what the model needs against what this computer has, then main's one-line reason.
 *  WHY (Destin 2026-12-10): "Runs, but splits across your GPU and memory" on a
 *  machine he knew had ~110 GB of graphics memory was a verdict with no way to check
 *  it. An older main sends no `memory`: the pill stands alone, as before.
 *  Exported so a test can pin every row without booting the section. */
export function FitPill({ fit }: { fit: FitEstimate }) {
  const pill = <Pill tone={fitTone(fit.fit)} className="cursor-help">{fit.label}</Pill>;
  const m = fit.breakdown?.memory;
  if (!m) return pill;
  const b = fit.breakdown!;
  const upTo = b.contextBytesIsUpperBound ? 'up to ' : '';
  // WHY flex rows, not the size bubble's `grid-cols-[1fr_auto]`: same look, but
  // on the design scale (the design lint ratchets arbitrary values down).
  const row = (label: string, value: string, extra = '') => (
    <div className={`flex justify-between gap-3 ${extra}`}><dt className="text-fg-muted">{label}</dt><dd className="text-fg text-right">{value}</dd></div>
  );
  const note = (text: string, cls = 'text-fg-faint', extra = '') => <div className={extra}><dt className={cls}>{text}</dt></div>;
  return (
    <AnchorTip label={`Why: ${fit.label}`} title="How this was estimated" trigger="hover" placement="bottom" align="start" widthClass="w-72" anchor={pill}>
      <dl className="flex flex-col gap-y-0.5 text-2xs" data-testid="fit-memory">
        {row('This model needs', `${upTo}${gb(m.needBytes)}`)}
        {note('model, its conversation memory and a little working room')}
        {m.gpuBytes !== undefined && row(m.gpuIsShared ? 'Graphics chip can borrow' : 'Graphics chip memory', gb(m.gpuBytes), 'pt-1')}
        {/* WHY (review F8): "shared" was jargon; say where the memory comes from. */}
        {m.gpuIsShared && note('from the same memory the rest of the computer uses')}
        {row('Free right now', gb(m.freeNowBytes), m.gpuBytes === undefined ? 'pt-1' : '')}
        {m.loadedBytes > 0 && row('Held by models already loaded', gb(m.loadedBytes))}
        {/* WHY (review F4): on shared memory the room is the smaller of the chip's
            allowance and what is free, so neither row above is the figure the
            sentence below quotes. Shown only when it differs from the chip's figure. */}
        {m.gpuBytes !== undefined && m.roomBytes < m.gpuBytes && row('Room for this model now', gb(m.roomBytes))}
        {m.totalBytes !== undefined && row('This computer has in all', gb(m.totalBytes))}
        {note(m.why, 'text-fg-2', 'pt-1')}
        {/* R8: the advice is main's sentence, same as the size bubble's. */}
        {b.advice && note(b.advice, 'text-fg-2', 'pt-1')}
        {note('An estimate. Free memory changes as other apps open and close.', 'text-fg-faint', 'pt-1')}
      </dl>
    </AnchorTip>
  );
}

/** The size under a downloadable model (deck S-2, Q-3 pick c; round 2 P-5): ONE
 *  number — what the download takes on disk, model plus vision file — drawn with a
 *  dotted underline. Hover (or tap) breaks it down: model, vision file, and the memory
 *  the context adds while it runs, so "tight" is never a mystery but the row stays a
 *  single line. An older main sends no breakdown: the number stands alone.
 *
 *  Exported (named) for the same reason LocalModelRow is: a test can pin every
 *  state of the bubble without booting the whole section and its models API. */
export function SizeLine({ q }: { q: { totalSizeBytes: number; quant: string; fit: FitEstimate; visionBytes?: number | null } }) {
  const b = q.fit.breakdown;
  const vision = b?.visionBytes ?? q.visionBytes ?? 0;
  const download = q.totalSizeBytes + vision;
  const number = <span className="underline decoration-dotted decoration-fg-faint underline-offset-2 cursor-help">{gb(download)}</span>;
  if (!b) return <span className="text-fg-dim">{number} · {q.quant}</span>;
  const ctxK = Math.round(b.contextLength / 1024);
  // R1-25: when the estimator could not fully read this model's header it
  // returns a CEILING for the context memory, not a reading. Printing a ceiling
  // as an exact figure is fake precision, so the line reads "up to 1.6 GB".
  //
  // It hedges the TOTAL too, and that is the more important half: "Memory while
  // running" is model + context, so a ceiling in one term makes the whole sum a
  // ceiling — and that is the bigger, bolder number, and the one a user decides
  // on. Hedging only the small print underneath would state the estimate as a
  // reading in exactly the place it gets read.
  const upTo = b.contextBytesIsUpperBound ? 'up to ' : '';
  return (
    <span className="text-fg-dim">
      <AnchorTip label={`What ${gb(download)} is made of`} title="What this needs" trigger="hover" placement="bottom" align="start" widthClass="w-64" anchor={number}>
        <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-0.5 text-2xs">
          <dt className="text-fg-muted">Model file</dt><dd className="text-fg text-right">{gb(b.modelBytes)}</dd>
          {vision > 0 && <><dt className="text-fg-muted">Vision file (sees images)</dt><dd className="text-fg text-right">{gb(vision)}</dd></>}
          <dt className="text-fg-muted">Download</dt><dd className="text-fg text-right font-medium">{gb(download)}</dd>
          <dt className="text-fg-muted pt-1">Memory while running</dt><dd className="text-fg text-right pt-1">{upTo}{gb(download + b.contextBytes)}</dd>
          <dt className="text-fg-faint col-span-2">includes {upTo}{gb(b.contextBytes)} for a {ctxK}k context</dt>
          {/* R8: the ONE thing the user can do about a tight or too-large
              verdict, in the estimator's words — the renderer never composes
              this sentence, so the advice a user reads and the verdict main
              reached can never drift apart. Absent on a model that fits. */}
          {b.advice && <dt className="text-fg-2 col-span-2 pt-1">{b.advice}</dt>}
        </dl>
      </AnchorTip>
      {' · '}{q.quant}
    </span>
  );
}

// The few quants a non-technical user should see first (spec §4 — a raw 15–24
// row list is hostile). Everything else hides behind "Show all N".
const RECOMMENDED_QUANTS = new Set(['UD-Q4_K_XL', 'Q4_K_M', 'Q8_0']);
// WHY case-folded: some publishers (Mungert, Google's QAT repos) write quants in
// lowercase (`q4_k_m`), which the parser now keeps verbatim. Without folding,
// those repos would never show a recommended quant and the one-click download
// would pick the smallest file instead.
const isRecommendedQuant = (quant: string) => RECOMMENDED_QUANTS.has(quant.toUpperCase());

const key = (repo: string, quant: string) => `${repo}::${quant}`;

export default function LocalModelsSection({ embedded = false }: { embedded?: boolean } = {}) {
  // Gate the ENTIRE section on native support (same pattern as ProvidersSection).
  const supported = window.claude?.native?.supported === true;
  if (!supported) return null;

  return (
    <section>
      {!embedded && (
        // WHY SectionLabel (fix batch 2): the guide's small label, normal case.
        <SectionLabel className="mb-2">Local models</SectionLabel>
      )}

      <div className="space-y-4">
        {/* Engine controls (install / backend / context length). */}
        <EngineCard showDetails />

        {/* Card #333: the folders models are read from (the app's own, plus any the user added - an
            external drive). Above the Models card, which lists what is in them. */}
        <ModelFoldersCard />

        {/* One search-driven browser: installed + recommended by default, then
            filters those AND searches Hugging Face as the user types. Replaces
            the old separate Recommended / Installed / Add-from-HF sections. */}
        <LocalModelBrowser />

        {/* Other local apps (Ollama / LM Studio). */}
        <OtherLocalApps />
      </div>
    </section>
  );
}

/**
 * The Models card — search, installed and recommended, with its own data.
 *
 * WHY it is its own export (first-run local models, round 3 review B-3, Destin
 * 2026-09-14: "this list should match the search/list provided in the assistant
 * settings -> local models download screen"): first-run's "Choose a different
 * model" renders THIS component, so the two lists cannot drift apart.
 */
export function LocalModelBrowser() {
  const supported = window.claude?.native?.supported === true;

  // One download subscription for the whole section; routed to rows by downloadId.
  const [downloads, setDownloads] = useState<Record<string, DownloadProgress>>({});
  // Full QuantOption objects, keyed repo::quant. download() takes the OBJECT
  // (not a string), and part-1-basename (for Discard's delete) comes from its
  // files[]. Populated whenever a card resolves its quants; shared with the browser.
  const quantOptsByKeyRef = useRef<Record<string, QuantWithFit>>({});

  const [curated, setCurated] = useState<CuratedModel[] | null>(null);
  const [installed, setInstalled] = useState<InstalledLocalModel[] | null>(null);

  // WHY the two reads' failures are kept (error inventory 2026-09-10, Settings rows 59 and 96): a failed
  // read became an empty list, so "Installed" and "Recommended" silently vanished and downloaded models
  // looked gone. Lists already on screen stay (they are real); the failure is shown above them.
  const [installedError, setInstalledError] = useState<string | null>(null);
  const [curatedError, setCuratedError] = useState<string | null>(null);

  const refreshInstalled = useCallback(async () => {
    try { setInstalled(await window.claude.models.installed() as InstalledLocalModel[]); setInstalledError(null); }
    catch (e) { setInstalled((prev) => prev ?? []); setInstalledError(plainMessage(e, 'The list did not come back.')); }
  }, []);

  const loadCurated = useCallback(() => {
    window.claude.models.curated()
      .then((c: any) => { setCurated(c); setCuratedError(null); })
      .catch((e: unknown) => { setCurated((prev) => prev ?? []); setCuratedError(plainMessage(e, 'The list did not come back.')); });
  }, []);

  useEffect(() => {
    if (!supported) return;
    // Curated + installed load once; downloads stay live via the subscription.
    loadCurated();
    void refreshInstalled();
    const seen = new Set<string>();
    const off = window.claude.models.onDownloadProgress((p: DownloadProgress) => {
      setDownloads((prev) => ({ ...prev, [p.downloadId]: p }));
      // Refresh on the FIRST event for a download (a brand-new one has no row in
      // the list yet) and on every terminal state (spec §3.5a). No race: the
      // manifest is written synchronously inside start(), before any event.
      const first = !seen.has(p.downloadId);
      seen.add(p.downloadId);
      if (first || p.state === 'done' || p.state === 'error' || p.state === 'cancelled') {
        void refreshInstalled();
      }
    });
    // Adding or removing a model folder changes what is installed (card #333).
    const offFolders = onModelFoldersChanged(() => { void refreshInstalled(); });
    return () => { off(); offFolders(); };
  }, [supported, refreshInstalled, loadCurated]);

  if (!supported) return null;

  const loadError = installedError ?? curatedError;

  return (
    <ModelBrowser
      curated={curated}
      installed={installed}
      downloads={downloads}
      quantOptsByKeyRef={quantOptsByKeyRef}
      onRefreshInstalled={refreshInstalled}
      loadError={loadError}
      onRetryLoad={() => { if (installedError) void refreshInstalled(); if (curatedError) loadCurated(); }}
    />
  );
}

// ── Shared download helpers ──────────────────────────────────────────────────

// The active (in-flight) download for a repo+quant, if any.
// WHY by quantOptionKey, not the quant name: two options can share a quant
// name (QuantOption.variant), and matching by name alone drew one download's
// progress on both rows.
function activeDownload(downloads: Record<string, DownloadProgress>, repo: string, option: { quant: string; variant?: string }): DownloadProgress | undefined {
  const want = quantOptionKey(option);
  return Object.values(downloads).find(
    (d) => d.repo === repo && quantOptionKey(d) === want && (d.state === 'downloading' || d.state === 'verifying'),
  );
}

// A small progress line + Cancel, shared by cards and rows.
function DownloadProgressRow({ dl }: { dl: DownloadProgress }) {
  const pct = dl.totalBytes > 0 ? Math.min(100, Math.round((dl.receivedBytes / dl.totalBytes) * 100)) : 0;
  return (
    <div className="mt-2 space-y-1">
      {/* Change 46: the fill here was the odd one out — every other bar in the
          app rounds it, this one left it square, so a part-downloaded model had
          a visibly different bar shape from a part-loaded one. */}
      <ProgressBar percent={pct} aria-label="Download progress" />
      <div className="flex items-center justify-between">
        <p className="text-3xs text-fg-muted">
          {dl.state === 'verifying' ? 'Verifying…' : `${gb(dl.receivedBytes)} of ${gb(dl.totalBytes)}`}
          {dl.parts > 1 ? ` · part ${dl.currentPart} of ${dl.parts}` : ''}
        </p>
        {/* "Pause", not "Cancel": stopping keeps every downloaded byte, and the
            row below uses the same word for the same action (Destin, 2026-08-27).
            No longer red — pausing destroys nothing.
            WHY a real Button, not the old underlined text link (fix batch 1
            addendum, 2026-09-24): a paused/resumed download's own action is
            never bare text — matches LocalModelRow's installed-row Pause,
            which already used a proper Button. */}
        <Button variant="ghost" size="sm" onClick={() => void window.claude.models.downloadCancel(dl.downloadId)}>
          Pause
        </Button>
      </div>
    </div>
  );
}

// ── Model browser (recommended + installed + search, one filterable list) ────

function ModelBrowser({
  curated, installed, downloads, quantOptsByKeyRef, onRefreshInstalled, loadError, onRetryLoad,
}: {
  curated: CuratedModel[] | null;
  installed: InstalledLocalModel[] | null;
  downloads: Record<string, DownloadProgress>;
  quantOptsByKeyRef: React.MutableRefObject<Record<string, QuantWithFit>>;
  onRefreshInstalled: () => Promise<void>;
  /** Why the installed or recommended list could not be read, or null. */
  loadError?: string | null;
  onRetryLoad?: () => void;
}) {
  const [query, setQuery] = useState('');
  // Hugging Face results for the current query (null = not searched this query).
  const [hfHits, setHfHits] = useState<HFSearchHit[] | null>(null);
  const [hfState, setHfState] = useState<'idle' | 'loading' | 'error'>('idle');
  // Which repo is expanded to reveal its full quant list (one at a time).
  const [expandedRepo, setExpandedRepo] = useState<string | null>(null);

  // Debounced Hugging Face search. Empty/short query clears HF results so the
  // list falls back to installed + recommended only.
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) { setHfHits(null); setHfState('idle'); return; }
    let alive = true;
    setHfState('loading');
    const t = setTimeout(async () => {
      try {
        const hits = await window.claude.models.search(q) as HFSearchHit[];
        if (alive) { setHfHits(hits); setHfState('idle'); }
      } catch {
        if (alive) { setHfHits([]); setHfState('error'); }
      }
    }, 400);
    return () => { alive = false; clearTimeout(t); };
  }, [query]);

  const q = query.trim().toLowerCase();
  // Word-by-word and punctuation-insensitive, so "qwen 30b" finds "qwen3-30b".
  const matches = (...fields: (string | null | undefined)[]) => matchesQuery(q, ...fields);

  // Installed (filtered) + in-progress / partial downloads.
  const installedFiltered = (installed ?? []).filter((m) => matches(m.id, m.quant, m.quantDescription));
  // A download and its disk row are ONE row — matched on repo + quant, both of
  // which a row carries from its manifest (spec §3.5a). The NEWEST event wins,
  // in any state: ulids sort by creation time, so after Resume the fresh
  // attempt's events replace the failed attempt's error line.
  //
  // COMPLETE rows are matched too, since T15: a vision model's weights finish
  // before its projector does, so the row that has to show that second leg's
  // progress is a complete one. The pair can only ever name one row — repo +
  // quant fixes the filenames, and so the model id.
  const progressFor = (m: InstalledLocalModel): DownloadProgress | undefined =>
    m.repo
      ? Object.values(downloads)
        .filter((d) => d.repo === m.repo && d.quant === m.quant)
        .sort((a, b) => (a.downloadId < b.downloadId ? 1 : -1))[0]
      : undefined;

  // Recommended (filtered).
  const curatedFiltered = (curated ?? []).filter((m) => matches(m.label, m.hfRepo, m.notes));

  // Hugging Face matches that aren't already a recommended card (deduped).
  const curatedRepos = new Set((curated ?? []).map((c) => c.hfRepo.toLowerCase()));
  const hfFiltered = (hfHits ?? []).filter((h) => !curatedRepos.has(h.repo.toLowerCase()));

  const searching = q.length >= 2;
  const nothing =
    installedFiltered.length === 0 && curatedFiltered.length === 0 &&
    (!searching || (hfState === 'idle' && hfFiltered.length === 0));

  const toggle = (repo: string) => setExpandedRepo((cur) => (cur === repo ? null : repo));

  return (
    // Change 25: in-panel row surface, matching EngineCard and "Other local
    // apps" — the three are siblings in this panel and shared one class string.
    // Card-levels sweep (2026-09-27): this is the LEVEL-1 card.
    <div className={`${CARD_LEVEL_1} px-3 py-2.5`}>
      <p className="text-xs text-fg font-medium mb-2.5">Models</p>

      {/* Card #333: when downloads are set to go to a drive that is unplugged, say so here, by name. */}
      <DownloadFolderNotice />

      {/* Search — filters recommended/installed locally, searches Hugging Face. */}
      {/* Change 77: the clear-X was already an inside-the-field action, faked with
          `absolute` positioning plus a hand-tuned pr-8 to keep the text off it.
          InputGroup makes it a real inline child, so the reserved space can no
          longer drift out of sync with the icon. */}
      <InputGroup className="w-full mb-3">
        <InputGroup.Field
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search models (e.g. qwen, llama)…"
          aria-label="Search models"
        />
        {query && (
          <button
            onClick={() => setQuery('')}
            aria-label="Clear search"
            className="shrink-0 px-1 text-fg-muted hover:text-fg"
          >
            <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        )}
      </InputGroup>

      {curated === null || installed === null ? (
        <p className="text-2xs text-fg-muted px-1">Loading…</p>
      ) : (
        <div className="space-y-3">
          {loadError && onRetryLoad && (
            <ErrorState variant="inline" message={`Couldn't load the model list: ${loadError}`} onRetry={onRetryLoad} />
          )}
          {/* Installed (+ in-progress) */}
          {installedFiltered.length > 0 && (
            <div className="space-y-2">
              {/* WHY SectionLabel (fix batch 1, 2026-09-24): design guide small
                  label — normal case, no letter-spacing. */}
              <SectionLabel>Installed</SectionLabel>
              {installedFiltered.map((m) => (
                <LocalModelRow key={m.id} model={m} progress={progressFor(m)} onRefresh={onRefreshInstalled} />
              ))}
            </div>
          )}

          {/* Recommended (label changes to "matches" while filtering) */}
          {curatedFiltered.length > 0 && (
            <div className="space-y-2">
              <SectionLabel>{q ? 'Recommended matches' : 'Recommended'}</SectionLabel>
              {curatedFiltered.map((m) => (
                <RepoCard
                  key={m.id}
                  repo={m.hfRepo}
                  label={m.label}
                  sub={m.notes}
                  preferredQuant={m.quantDefault}
                  autoResolve            /* curated: resolve size/fit up front */
                  downloads={downloads}
                  quantOptsByKeyRef={quantOptsByKeyRef}
                  expanded={expandedRepo === m.hfRepo}
                  onToggle={() => toggle(m.hfRepo)}
                />
              ))}
            </div>
          )}

          {/* Hugging Face — only while actively searching */}
          {searching && (
            <div className="space-y-2">
              <SectionLabel>More on Hugging Face</SectionLabel>
              {hfState === 'loading' && <p className="text-2xs text-fg-muted px-1">Searching Hugging Face…</p>}
              {hfState === 'error' && <FieldError as="p" size="2xs" className="px-1">Couldn't reach Hugging Face.</FieldError>}
              {hfState === 'idle' && hfFiltered.length === 0 && (
                <p className="text-2xs text-fg-muted px-1">No other models found.</p>
              )}
              {hfFiltered.map((h) => (
                <RepoCard
                  key={h.repo}
                  repo={h.repo}
                  label={h.repo}
                  sub={`${h.downloads.toLocaleString()} downloads`}
                  autoResolve={false}    /* HF: resolve only when expanded (caps fan-out) */
                  downloads={downloads}
                  quantOptsByKeyRef={quantOptsByKeyRef}
                  expanded={expandedRepo === h.repo}
                  onToggle={() => toggle(h.repo)}
                />
              ))}
            </div>
          )}

          {nothing && !loadError && <p className="text-2xs text-fg-muted px-1">No models match “{query}”.</p>}
        </div>
      )}
    </div>
  );
}

// One model repo — used for both recommended (autoResolve) and Hugging Face
// (resolve-on-expand) rows. Collapsed: name + a quick Download of the default
// quant. Expanded: the full quant list (recommended-first, "Show all N").
//
// Exported (named) for the same reason SizeLine and LocalModelRow are: a test
// can pin this card's page structure without booting the whole section and its
// models API.
export function RepoCard({
  repo, label, sub, preferredQuant, autoResolve, downloads, quantOptsByKeyRef, expanded, onToggle,
}: {
  repo: string;
  label: string;
  sub?: string;
  preferredQuant?: string;
  autoResolve: boolean;
  downloads: Record<string, DownloadProgress>;
  quantOptsByKeyRef: React.MutableRefObject<Record<string, QuantWithFit>>;
  expanded: boolean;
  onToggle: () => void;
}) {
  const [quants, setQuants] = useState<QuantWithFit[] | null>(null);
  const [loadState, setLoadState] = useState<'idle' | 'loading' | 'error'>('idle');
  const [showAll, setShowAll] = useState(false);
  // WHY: download() throws the disk-guard refusal + "already downloading" —
  // surface them or the click is a silent no-op + a renderer unhandledrejection.
  const [dlError, setDlError] = useState<string | null>(null);

  const loadQuants = useCallback(async () => {
    setLoadState('loading');
    try {
      const opts = await window.claude.models.quants(repo) as QuantWithFit[];
      // Stash every option so download()/resume()/part1Id can resolve later.
      for (const o of opts) quantOptsByKeyRef.current[key(repo, quantOptionKey(o))] = o;
      setQuants(opts);
      setLoadState('idle');
    } catch {
      setLoadState('error');
    }
  }, [repo, quantOptsByKeyRef]);

  // Curated cards resolve size/fit up front; HF cards resolve on first expand.
  // One dead repo can never blank the list — a rejected quants() shows a retry.
  useEffect(() => {
    if ((autoResolve || expanded) && quants === null && loadState === 'idle') void loadQuants();
  }, [autoResolve, expanded, quants, loadState, loadQuants]);

  // The default quant to quick-download: the preferred one, else a recommended
  // one, else the first.
  const chosen = quants
    ? ((preferredQuant && quants.find((o) => o.quant === preferredQuant))
        || quants.find((o) => isRecommendedQuant(o.quant))
        || quants[0])
    : undefined;
  const dl = chosen ? activeDownload(downloads, repo, chosen) : undefined;

  // Card #45: a Gemma model asks first (Cancel / Download); everything else starts at once.
  const gemmaGate = useGemmaTermsGate(repo, true);
  const startDefault = () => gemmaGate.ask(() => void startDefaultNow());
  const startDefaultNow = async () => {
    if (!chosen) return;
    setDlError(null);
    try { await window.claude.models.download(repo, chosen); }
    catch (e) { setDlError(plainMessage(e, 'Could not start the download.')); }
  };

  // Recommended quants first; the rest hide behind "Show all N".
  const recommended = (quants ?? []).filter((x) => isRecommendedQuant(x.quant));
  const rest = (quants ?? []).filter((x) => !isRecommendedQuant(x.quant));
  const visible = showAll ? [...recommended, ...rest] : (recommended.length > 0 ? recommended : (quants ?? []).slice(0, 3));
  const hiddenCount = (quants ?? []).length - visible.length;

  return (
    // Card-levels sweep (2026-09-27): nested inside the "Models" level-1 card
    // above (ModelBrowser), so this is LEVEL-2 — was quietly wearing the same
    // `bg-inset/50` as its own parent (a box-inside-box the same look hid).
    <div className={`${CARD_LEVEL_2} px-3 py-2.5`}>
      <div className="flex items-start gap-2">
        {/* Round 2 (P-1 note): the expand affordance is the same right-hand chevron every
            navigating row has, turned down while open — never a leading "›" text toggle. */}
        {/* WHY this expand trigger is a <div role="button"> and not a <button>:
            the size figure inside it is itself a button (it opens the "What this
            needs" bubble), and a button inside a button is invalid HTML. The
            browser silently rearranges the page when it sees one — React printed
            two errors every time Model Providers opened — and the inner button
            can stop receiving its own presses, which would take the size
            breakdown with it. Same shape SkillCard.tsx already uses for its
            favourite star. The keyboard handler checks the event came from this
            row itself, so pressing Enter on the size figure opens the bubble
            instead of collapsing the card underneath it. */}
        <div
          role="button"
          tabIndex={0}
          onClick={onToggle}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget) return;
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onToggle(); }
          }}
          aria-expanded={expanded}
          className="flex items-start gap-2 min-w-0 flex-1 text-left"
        >
          <LocalBrandMark id={repo} />
          <div className="min-w-0 flex-1">
            <p className="text-xs text-fg font-medium truncate">{label}</p>
            {sub && <p className="text-3xs text-fg-muted truncate">{sub}</p>}
            {loadState === 'loading' && quants === null && (
              <p className="text-3xs text-fg-muted mt-0.5">Checking size…</p>
            )}
            {chosen && (
              <SizeAndFit q={chosen} testId="repo-size-line" />
            )}
            {/* Grey, not amber (fix batch 2): the guide keeps status colours out
                of text; the Retry box opens when the row is expanded. */}
            {loadState === 'error' && quants === null && (
              <p className="text-3xs text-fg-muted mt-0.5">Couldn't reach Hugging Face — expand to retry</p>
            )}
          </div>
          <svg className={`w-4 h-4 mt-0.5 text-fg-muted transition-transform shrink-0 ${expanded ? 'rotate-90' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
          </svg>
        </div>
        {/* Inline row action -> sm, matching EngineCard's Install/Restart. */}
        {/* Hidden while its failure shows: that notice carries Try again (small-fixes-1). */}
        {chosen && !dl && !dlError && (
          <Button size="sm" onClick={() => void startDefault()} className="shrink-0">
            Download
          </Button>
        )}
      </div>
      {gemmaGate.dialog}
      {dl && <DownloadProgressRow dl={dl} />}
      {/* WHY ErrorState (small-fixes-1): this was a red box with nothing to press. The guide's
          rule is that a failed action's notice takes the place of the button it came from and
          carries Try again itself (guide "Status and notices"; the plugin page's failed
          install is the same shape), so Download hides while it shows. */}
      {dlError && <ErrorState mode="recoverable" variant="inline" className="mt-1.5" message={dlError} onRetry={() => void startDefault()} />}

      {/* Expanded: the full quant list. */}
      {expanded && (
        <div className="mt-2 pl-5">
          {loadState === 'loading' && <p className="text-3xs text-fg-muted px-1">Loading versions…</p>}
          {/* WHY ErrorState, not an underlined text link (fix batch 1
              addendum, 2026-09-24): Retry is a real button, never bare text. */}
          {loadState === 'error' && (
            <ErrorState
              variant="inline"
              message="Couldn't reach Hugging Face."
              onRetry={() => void loadQuants()}
            />
          )}
          {quants !== null && loadState !== 'loading' && (
            <div className="space-y-1.5">
              {visible.map((qq) => (
                <QuantDownloadRow key={quantOptionKey(qq)} repo={repo} q={qq} downloads={downloads} />
              ))}
              {/* WHY outlined (guide: secondary actions are outlined, never
                  bare text — "Show more" is named explicitly): was a
                  hand-rolled underline-on-hover text button. */}
              {!showAll && hiddenCount > 0 && (
                <Button variant="secondary" size="sm" onClick={() => setShowAll(true)}>
                  Show all {(quants ?? []).length}
                </Button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ── Local model rows ─────────────────────────────────────────────────────────

/** Percent of a download that is on disk. Returns null when the total is
 *  unknown (a damaged row) — the caller then shows NO percentage rather than
 *  inventing a denominator. */
function percentOf(onDisk: number, total: number | null): number | null {
  if (total == null || total <= 0) return null;
  return Math.min(100, Math.round((onDisk / total) * 100));
}

/** The company mark for a local model row, matched off the repo/file name
 *  ("Qwen/Qwen3-30B…", "google/gemma-3…"). Local weights are published under the
 *  lab that trained them, so the name is a reliable signal; anything
 *  unrecognised renders no mark rather than a wrong one. */
function LocalBrandMark({ id }: { id: string }) {
  const b = resolveModelBrand(id, 'local-engine');
  if (!b?.icon) return null;
  return (
    // `self-start` + a 2px nudge, NOT the row's own alignment: the installed row
    // is a `items-center` flex, so without this the mark floated to the vertical
    // middle of a three-line block instead of sitting beside the name. Destin,
    // review deck 2026-08-31 (MB-6): "top left in-line with the name please, not
    // just on the left side generally". The 2px drops the 14px glyph onto the
    // optical centre of the 16px line box the name renders in.
    <span className="shrink-0 self-start mt-[2px] inline-flex items-center justify-center w-4" style={{ color: b.color }}>
      <ProviderIcon icon={b.icon} size={14} />
    </span>
  );
}

/** The name a person recognises, with the two machine suffixes stripped:
 *  the quality tag (now shown on its own line below) and the -00001-of-00004
 *  split marker (a split model is ONE model; its part count already appears in
 *  the progress line while it downloads). "Qwen3.5-9B-Q8_0" → "Qwen3.5-9B".
 *  Destin, 2026-08-27: quality belongs on the detail line, not in the title. */
function displayName(model: InstalledLocalModel): string {
  let name = stripSplitSuffix(model.id);
  if (model.quant) {
    const at = name.toLowerCase().lastIndexOf(`-${model.quant.toLowerCase()}`);
    if (at > 0) name = name.slice(0, at);
  }
  // Never return an empty title: a model whose whole id IS its quant keeps the id.
  return name || model.id;
}

/* The coloured banner strip that used to run across the top of a row that was
 * not simply "finished" (green Downloading/Verifying, amber "Download
 * interrupted", red "Damaged") — and the mask geometry that curved it into the
 * card's corners — is GONE (fix batch 2, 2026-09-26). Destin: "these top
 * banners are still unlike anything else in the app. it should match other
 * existing warning/error styles" (fix batch 1, B1-3); decisions.md "Problem on
 * a list item" (settings-pieces#P-4): the shared warning/error box INSIDE the
 * item's card, the item's options inside that box, no coloured strips. A live
 * download now says "Downloading"/"Verifying" in its progress line instead. */

// Exported (named) so tests can pin each row state without booting the whole
// LocalModelsSection (which needs the full models API mocked).
export function LocalModelRow({
  model, progress, onRefresh,
}: {
  model: InstalledLocalModel;
  /** The NEWEST download-progress event for this model this session, in ANY
   *  state — matched on repo + quant by the parent (spec §3.5a). Undefined
   *  when nothing has been downloaded this session. */
  progress?: DownloadProgress;
  onRefresh: () => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  // Card #333: a model in a folder the user ADDED asks in a popup that names the drive and lists the files
  // (approved). The app's own folder keeps the in-row ask.
  const [popupOpen, setPopupOpen] = useState(false);
  const inAddedFolder = !!model.folder;
  const away = !!model.folder && !model.folder.connected;
  const askDelete = () => (inAddedFolder ? setPopupOpen(true) : setConfirming(true));
  const [busy, setBusy] = useState(false);
  // Failures of the buttons on this row (resume refused, delete failed).
  const [actionError, setActionError] = useState<string | null>(null);
  // Which button failed, so its notice can carry Try again for that same thing (small-fixes-1:
  // the box used to have nothing to press). Resume's failure already sits in the interrupted
  // notice, beside its own Resume button.
  const [failedAction, setFailedAction] = useState<'vision' | 'delete' | 'resume' | null>(null);
  // A download failure with no button to retry it opens the bug report (never a guessed fix).
  const [reportContext, setReportContext] = useState<ReportContext | null>(null);
  // Per-model Settings disclosure (deck Q-2 pick a) — collapsed by default so a
  // non-developer sees the row exactly as before; the controls inside each carry
  // an (i). Only a complete model has settings to offer.
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Photo-only build: one row (the fixture with a load-failure state, the
  // richest Settings dialog) opens by name — every row registers the same
  // name, so only that one is `enabled`.
  useScreenOpen('settings/assistant/local/model-settings', () => setSettingsOpen(true), undefined, model.id === 'Qwen3.5-9B-Q8_0');

  // S-3: fetch the vision file for a model whose family has one. Progress then
  // arrives on the same download stream as any other download for this row.
  const addVision = async () => {
    setBusy(true);
    setActionError(null);
    // plainMessage, not e.message: Electron wraps the reason in "Error invoking
    // remote method 'models:add-vision': …", and the reason here is often the
    // operating system's own words about a file it could not move — which the
    // user needs, and cannot find behind the prefix.
    try { await window.claude.models.addVision(model.id); await onRefresh(); }
    catch (e) { setActionError(plainMessage(e, 'Could not add vision to this model.')); setFailedAction('vision'); }
    finally { setBusy(false); }
  };

  const live = progress && (progress.state === 'downloading' || progress.state === 'verifying')
    ? progress : undefined;
  const onDisk = live ? live.receivedBytes : model.sizeBytes;
  const total = live ? live.totalBytes : model.totalSizeBytes;
  const pct = percentOf(onDisk, total);

  // A stopped download is a PROBLEM on this item, shown as the shared notice box
  // inside the card with the item's options in it (fix batch 2 — decisions.md
  // P-4). Not while a download is live (it is moving again) or while the
  // delete confirmation is up (that has its own box).
  const problem: 'interrupted' | 'damaged' | null = live ? null
    : model.status === 'unfinished' ? 'interrupted'
    : model.status === 'untraceable' ? 'damaged'
    : null;

  // WHY a download's own failure is read from the progress stream: resume()
  // returns the moment the download STARTS, so a click handler never sees an
  // HTTP error or an integrity failure — those arrive later as an 'error'
  // event, and this line is the only place that message reaches the user.
  const downloadError = progress?.state === 'error' ? (progress.message ?? 'Download failed') : null;
  const error = actionError ?? downloadError;

  // Every catch in this file goes through plainMessage, not e.message: Electron
  // wraps the real reason in "Error invoking remote method '<channel>': Error: …",
  // and these lines are the ONLY place the real reason (the disk guard's number,
  // Hugging Face's status, the OS's word about a file) reaches the user.
  const resume = async () => {
    setBusy(true);
    setActionError(null);
    try {
      await window.claude.models.resume(model.id);
      await onRefresh();
    } catch (e) {
      // Surface the real refusal (disk guard, already downloading, no manifest).
      // A resume that silently did nothing was the original PartialRow bug.
      setActionError(plainMessage(e, 'Could not resume the download.'));
      setFailedAction('resume');
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setBusy(true);
    setActionError(null);
    try {
      // If the event stream still shows this download running, stop it and AWAIT
      // the 'cancelled' event FIRST — removing the .partial out from under an
      // open write stream races. The row hides Delete while a download is live
      // (Destin, 2026-08-27), so this is the guard for a STALE stream: progress
      // events lag the real download, and a click can land inside that window.
      if (live) {
        await new Promise<void>((resolve) => {
          const off = window.claude.models.onDownloadProgress((p: DownloadProgress) => {
            if (p.downloadId === live.downloadId && p.state === 'cancelled') { off(); resolve(); }
          });
          window.claude.models.downloadCancel(live.downloadId).catch(() => { off(); resolve(); });
          // Safety net so a lost cancelled event can't hang the button forever.
          setTimeout(() => { off(); resolve(); }, 5000);
        });
      }
      // A model in an added folder sends the names the popup SHOWED; main refuses if the fresh list differs,
      // so nothing is removed that the user was not shown (code review F8).
      await window.claude.models.delete(model.id, model.folder && model.files ? model.files.map((f) => f.name) : undefined);
      setConfirming(false);
      setPopupOpen(false);
      await onRefresh();
    } catch (e) {
      setActionError(plainMessage(e, 'Could not delete the model.'));
      setFailedAction('delete');
      // The list may have changed under the popup: re-read it, so the popup shows what a retry would remove.
      if (model.folder) void onRefresh();
    } finally {
      setBusy(false);
    }
  };

  // Quality tag + its plain-language gloss, now a line of its own for EVERY
  // state — an interrupted download used to be the only row that never said
  // which version of the model it was (Destin, 2026-08-27).
  const quality = [model.quant, model.quantDescription].filter(Boolean).join(' · ');

  // A bar is drawn whenever a download is short of its total — at rest as well
  // as in flight. A paused download used to render its progress as grey text
  // while the same row mid-download got a bar, which made the state hardest to
  // see exactly when it mattered most.
  const showBar = Boolean(live) || (model.status === 'unfinished' && pct != null);

  // The progress numbers ride ABOVE the bar, centred on it, rather than sitting
  // under the model name (Destin, 2026-08-27): they describe the bar, so they
  // belong with it. A row with no bar has nothing to caption, and shows its size
  // under the name as before.
  // WHY the state word leads the line (fix batch 2): the banner that used to
  // name a live download ("Downloading" / "Verifying") is gone, so the line
  // over the bar says it instead — same word, normal grey text.
  const liveWord = live ? (live.state === 'verifying' ? 'Verifying' : 'Downloading') : null;
  const progressText = showBar
    ? (liveWord ? `${liveWord} · ` : '')
      + `${pct ?? 0}% — ${gbNum(onDisk)} of ${gb(total ?? 0)}`
      + (live && live.parts > 1 ? ` · part ${live.currentPart} of ${live.parts}` : '')
    : null;

  const subtitle = showBar ? null
    : model.status === 'complete' ? gb(model.sizeBytes)
    : `${gb(model.sizeBytes)} downloaded`;

  return (
    // No coloured border or strip any more (fix batch 2): every row is the same
    // plain card; a problem shows as the notice box inside it, below.
    // Card-levels sweep: nested inside the "Models" level-1 card, so LEVEL-2.
    // A model on a drive that is not plugged in stays in its place, dimmed, saying so, with no buttons
    // (approved); it returns to normal by itself when the drive is back.
    <div className={`${CARD_LEVEL_2}${away ? ' opacity-60' : ''}`} data-away={away ? 'true' : undefined}>
      <div className="px-3 pt-2 pb-2">
        <div className="flex items-center justify-between gap-3">
          <LocalBrandMark id={model.id} />
          <div className="min-w-0 flex-1">
            {/* title= carries the full id on hover: the name is truncated by the
                buttons beside it, and the tail is what tells two builds apart.
                Native title is the app's documented tool for a plain hover hint
                (ui/AnchorTip.tsx header). */}
            <Tooltip text={model.id}>
              <p className="text-xs text-fg font-medium truncate flex items-center gap-1.5">
                <span className="truncate">{displayName(model)}</span>
                {/* S-3 / round-2 P-6: an eye for a model that sees images, a page for
                    text-only; the words live in the hover bubble. */}
                {model.status === 'complete' && <ModalityMark vision={model.vision ?? 'none'} />}
              </p>
            </Tooltip>
            {subtitle && <p className="text-3xs text-fg-muted">{subtitle}</p>}
            {/* Its own line, in full — Destin, 2026-08-27 (A3). It is free to wrap;
                the room came from the detail line above, which handed its state
                word ("Downloading…") to the progress line over the bar. */}
            {quality && <p className="text-3xs text-fg-muted">{quality}</p>}
            {/* S-3: "Add vision (0.9 GB)" — the projector this download never fetched.
                One step: download it and move the model into its own folder so the
                engine pairs the two. A text line under the name rather than a third
                button: three buttons beside the name squeezed it to one letter at
                the dialog's width (seen in the first workbench capture). */}
            {/* WHY a small outlined Button (fix batch 2 — decisions.md "Follow-up
                actions"): underlined text is only for a link inside a sentence,
                never for an action. Still under the name, for the same reason. */}
            {model.status === 'complete' && model.vision === 'available' && !live && !confirming && !(failedAction === 'vision' && actionError) && (
              <Button variant="secondary" size="sm" onClick={() => void addVision()} disabled={busy} className="mt-1">
                {busy ? 'Adding vision…' : `Add vision${model.visionBytes ? ` (${gb(model.visionBytes)})` : ''}`}
              </Button>
            )}
          </div>
          {/* The row's own buttons at the right. A stopped download has none
              here: its Resume/Delete moved INTO its notice box below. */}
          {/* WHY at the right (Destin, after-build walkthrough): the "<drive> not connected" pill sits where
              Settings/Delete sit on a normal row, vertically centred like them, so the name line stays clean.
              It may shrink (and truncate) before it squeezes the name on a narrow screen. */}
          {away && (
            <div className="flex items-center shrink min-w-0 max-w-[45%]" data-testid="away-pill">
              <Pill tone="warning" dot className="min-w-0 !shrink"><span className="truncate">{model.folder!.name} not connected</span></Pill>
            </div>
          )}
          {!confirming && !problem && !away && (
            <div className="flex items-center gap-1.5 shrink-0">
              {/* Outlined, not bare text (fix batch 2 — decisions.md "Secondary
                  buttons", final#F-2: never bare text beside another button). */}
              {model.status === 'complete' && !live && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setSettingsOpen((o) => !o)}
                  aria-expanded={settingsOpen}
                  aria-label={`Settings for ${displayName(model)}`}
                >
                  Settings
                </Button>
              )}
              {live ? (
                // The ONLY control while bytes are moving. "Pause" rather than
                // "Cancel" because every downloaded byte is kept — that is the
                // whole point of this feature (Destin, 2026-08-27). Delete is
                // deliberately absent here: two stop-shaped buttons differing
                // only in whether you lose 74 GB is a mistake waiting to happen.
                <Button variant="secondary" size="sm" onClick={() => void window.claude.models.downloadCancel(live.downloadId)}>
                  Pause
                </Button>
              ) : (
                <Button variant="danger-outline" size="sm" onClick={askDelete} disabled={busy} className="shrink-0">
                  Delete
                </Button>
              )}
            </div>
          )}
        </div>

        {showBar && (
          <div className="mt-1.5">
            {/* Centred directly over the bar it describes. */}
            <p className="text-3xs text-fg-muted text-center mb-0.5">{progressText}</p>
            <ProgressBar percent={pct ?? 0} aria-label="Download progress" />
          </div>
        )}

        {/* WHY a notice box with the options inside it (fix batch 2, 2026-09-26
            — decisions.md "Problem on a list item", settings-pieces#P-4): the
            shared warning/error box sits INSIDE the item's card, its text grey,
            and the item's own options (Resume, Delete) sit inside it at the
            right — outlined Delete first, the filled Resume last. It replaces the
            amber "Download interrupted" / red "Damaged" strips across the top of
            the card. Delete stays danger-outline: it throws away downloaded
            bytes. A failed Resume/Delete shows its reason in the same box.
            The damaged explanation used to hide behind an (i) and a "Why can't
            this be resumed?" line; it is the box's text now, so there is no
            separate explanation link. */}
        {problem && !confirming && (
          <Callout
            tone={problem === 'damaged' ? 'danger' : 'warning'}
            className="mt-2"
            title={problem === 'damaged' ? 'Damaged download' : 'Download interrupted'}
            actions={(
              <>
                <Button variant="danger-outline" size="sm" onClick={askDelete} disabled={busy}>
                  Delete
                </Button>
                {problem === 'interrupted' && (
                  <Button size="sm" onClick={() => void resume()} disabled={busy}>
                    Resume
                  </Button>
                )}
              </>
            )}
          >
            {problem === 'damaged' && (
              <>
                This download started before the app kept track of where downloads come from,
                so it can&rsquo;t be resumed automatically. Find the model in search and download
                it again — it will continue from where it stopped.
              </>
            )}
            {error && <div className={problem === 'damaged' ? 'mt-1.5' : ''}>{error}</div>}
          </Callout>
        )}

        {/* Consequence-gated removal — plain-language warning naming the real size. */}
        {confirming && (
          <div className="mt-2 space-y-2">
            <Callout tone="danger">
              {model.status === 'complete'
                ? `This removes the model file (${gb(model.sizeBytes)}) from this computer. Re-downloading it later will take a while.`
                : `Delete ${gb(model.sizeBytes)}? This removes every downloaded piece of this model.`}
            </Callout>
            {/* A failed delete's notice takes these buttons' place, Keep and Try again inside it
                (guide "A failed action replaces the buttons it came from"; small-fixes-1). */}
            {!(failedAction === 'delete' && actionError) && <div className="flex gap-2">
              <Button variant="secondary" onClick={() => setConfirming(false)} className="flex-1">
                Keep
              </Button>
              <Button variant="danger" onClick={() => void remove()} disabled={busy} className="flex-1">
                {busy ? 'Removing…' : model.status === 'complete' ? 'Delete model' : 'Delete download'}
              </Button>
            </div>}
          </div>
        )}
        {/* WHY ErrorState (small-fixes-1): this was a red box with nothing to press — a dead end
            (error-message-standards "Every error state offers an action"). Each failure carries
            Try again for the button it came from, which hides meanwhile (the plugin page's failed
            install is the same shape). A download that failed later, with no button to repeat
            it, offers Report bug. A stopped download's error is shown inside its own notice box
            above instead (fix batch 2), not twice. */}
        {error && !popupOpen && !(problem && !confirming) && (() => {
          const retry = actionError && failedAction === 'vision' ? () => void addVision()
            : actionError && failedAction === 'delete' ? () => void remove()
            : actionError && failedAction === 'resume' ? () => void resume()
            // A download that failed after it started: which download it was is not known here,
            // so no Try again is guessed — the row's own buttons stay, plus Report bug.
            : null;
          const keep = actionError && failedAction === 'delete' && confirming
            ? [{ label: 'Keep', onClick: () => { setConfirming(false); setActionError(null); setFailedAction(null); } }]
            : undefined;
          return retry
            ? <ErrorState mode="recoverable" variant="inline" className="mt-1.5" message={error} onRetry={retry} moreActions={keep} />
            : <ErrorState mode="recoverable" variant="inline" className="mt-1.5" message={error}
                onReportBug={() => setReportContext({ surface: 'Local models' })} />;
        })()}
        {popupOpen && model.folder && (
          <DeleteFromFolderDialog model={model} busy={busy} error={failedAction === 'delete' ? actionError : null}
            onKeep={() => { setPopupOpen(false); setActionError(null); setFailedAction(null); }} onDelete={() => void remove()} />
        )}
        <BugReportPopup open={!!reportContext} onClose={() => setReportContext(null)} context={reportContext ?? undefined} />

        {/* Round 2 P-14 (Destin): the settings open in a small dialog on its own layer,
            not inline under the row. */}
        {settingsOpen && (
          <ModelSettingsDialog open modelId={model.id} name={displayName(model)} onClose={() => setSettingsOpen(false)} />
        )}
      </div>
    </div>
  );
}

/** The delete ask for a model in a folder the user added (card #333, popup chosen in the design deck): names
 *  the drive, the folder, and EVERY file that will be removed with its size, then Keep or a red button that
 *  carries the total. The list is the one main computed with the model and removes exactly - nothing else on
 *  the drive is touched. */
function DeleteFromFolderDialog({ model, busy, error, onKeep, onDelete }: {
  model: InstalledLocalModel; busy: boolean; error: string | null; onKeep: () => void; onDelete: () => void;
}) {
  const files = model.files ?? [];
  const total = files.length > 0 ? files.reduce((n, f) => n + f.sizeBytes, 0) : model.sizeBytes;
  return (
    <Dialog open onClose={onKeep} title={`Delete this model from ${model.folder!.name}?`} destructive
      noScreen="opens over the Local models list from a model's Delete in an added folder"
      footer={(
        <div className="flex justify-end gap-2">
          <Button variant="secondary" size="md" onClick={onKeep} disabled={busy}>Keep</Button>
          <Button variant="danger" size="md" onClick={onDelete} disabled={busy}>{busy ? 'Removing…' : `Delete ${gb(total)}`}</Button>
        </div>
      )}>
      <p className="text-xs text-fg-2">These files will be removed from the drive, in {model.folder!.path}:</p>
      <ul className="mt-2 text-xs text-fg-2 list-disc pl-4">
        {files.map((f) => <li key={f.name}>{f.name} · {gb(f.sizeBytes)}</li>)}
      </ul>
      {error && <ErrorState mode="recoverable" variant="inline" className="mt-2" message={error} onRetry={onDelete} />}
    </Dialog>
  );
}

// ── Per-model settings (deck Q-2, pick a; round 2 P-7) ───────────────────────

/** How often a model's open Settings dialog re-asks main, in milliseconds.
 *
 *  ONE value, which the dialog itself reads — never a number the tests keep a
 *  second copy of. This feature has already deleted one default that lived in
 *  three places, and a test asserting against its own copy of an interval would
 *  be the same mistake with a stopwatch.
 *
 *  It is overridable because eight guards have to watch a poll actually happen:
 *  at the shipped two seconds they spent about 28 seconds of every suite run
 *  waiting, and roughly double that on a FAILING run, since each broken guard
 *  burns its whole timeout before giving up — heaviest exactly when somebody is
 *  debugging. Same idiom as the engine manager's own `configApplyPollMs` seam.
 *  Nothing in the app calls the setter. */
const POLL = { ms: 2000 };
export function setModelSettingsPollMs(ms: number): number {
  const previous = POLL.ms;
  POLL.ms = ms;
  return previous;
}

const GPU_LAYER_CHOICES = ['auto', '0', '8', '16', '24', '32', '48', '64', 'all'] as const;

/** One shape for every setting — the SettingRow every Settings screen uses — so
 *  the panel reads as a list of labelled rows, not a form. Two rows in the open
 *  (context length, keep loaded), two more behind an Advanced row that expands
 *  in place. Explanations live in each row's description; an (i) only where a
 *  concept needs more than a line. Saves on blur/toggle; the model reloads with
 *  the new values on its next message. */
function ModelSettingsDialog({ open, modelId, name, onClose }: { open: boolean; modelId: string; name: string; onClose: () => void }) {
  // The STORED record, not just the four settings this dialog writes: main also
  // keeps two things about a model that the user never sets and has to be told
  // — why it last failed to load, and whether a save it has already made is
  // still waiting for the reply on screen to finish.
  const [settings, setSettings] = useState<StoredModelSettings | null>(null);
  // TWO error slots, not one. A save failure is the user's — they pressed
  // something and it did not work — and it stays until they try again. A READ
  // failure is the poll's, and it must not outlive itself: the next read two
  // seconds later succeeds and draws a working dialog, and a shared slot would
  // leave a red "could not read this model's settings" line sitting under it
  // for as long as the dialog is open. Sharing one slot also let a successful
  // poll wipe a save failure the user still needed to see.
  // A LIST, not a slot. Two saves can be in flight and both can be refused: a
  // bad extra flag is checked by RUNNING the engine binary and fails seconds
  // later, while a bad context length is refused at once. With one slot the
  // late refusal overwrites the early one, so the user is told about the flag
  // and never learns their context length was rejected — and which of the two
  // survives depends purely on which finished last. Ordering is the wrong tool
  // here: dropping the older failure would lose a refusal that really happened.
  // Both are shown; identical sentences fold together, because the same message
  // twice is noise rather than two facts.
  const [saveErrors, setSaveErrors] = useState<string[]>([]);
  const [readError, setReadError] = useState<string | null>(null);
  const [ctxDraft, setCtxDraft] = useState('');
  const [flagsDraft, setFlagsDraft] = useState('');
  const [advanced, setAdvanced] = useState(false);
  // How many saves are running right now — a COUNT, not a flag: two overlapping
  // saves would otherwise have the first one's cleanup announce that nothing is
  // saving while the second is still in the air.
  const savesInFlight = useRef(0);
  // Bumped when a save STARTS. A read that was asked before that carries
  // pre-save values, so its answer is dropped however late it arrives.
  const saveTick = useRef(0);
  // Every read is numbered, and an answer older than one already accepted is
  // dropped. Two reads are in the air whenever one takes longer than the poll
  // interval, and without this the slower of the two wins by finishing last.
  const readSeq = useRef(0);
  const acceptedRead = useRef(0);

  useEffect(() => {
    let alive = true;
    // Mounted only while open (the row gates it), so this fetch happens on demand —
    // an older bridge without the channel shows the error line instead of throwing.
    const api = window.claude.models as { settings?: (id: string) => Promise<StoredModelSettings> };
    const fetchSettings = api.settings;
    if (typeof fetchSettings !== 'function') { setReadError('This version cannot read per-model settings.'); return; }
    let first = true;
    const read = () => {
      if (savesInFlight.current > 0) return;
      const seq = ++readSeq.current;
      const askedAt = saveTick.current;
      fetchSettings(modelId)
        .then((st) => {
          if (!alive) return;
          // WHY the null check (from T20): over the remote link there is a window
          // at start-up where the host has no engine wired yet, and the honest
          // answer to "what are this model's settings" is nothing at all. Reading
          // `st.contextLength` off it throws, and what the user would read is raw
          // JavaScript — "Cannot read properties of null" — because plainMessage
          // passes through a message it did not wrap. Say the true thing instead.
          if (!st) { setReadError('This model\u2019s settings are not available yet. Try again in a moment.'); return; }
          // THE CHECKS THAT MATTER ARE HERE, INSIDE THE ANSWER — not only before
          // asking. Refusing to START a read during a save does nothing about a
          // read already in the air, which carries the values main held BEFORE
          // the save and lands after it. What the user saw: "Keep loaded" turned
          // on, flipped itself off a moment later, then back on at the next
          // poll — a setting that saved perfectly, with the screen saying
          // otherwise, which is the exact confusion the poll was added to end.
          if (seq <= acceptedRead.current) return;                              // a newer answer already landed
          if (savesInFlight.current > 0 || saveTick.current !== askedAt) return; // a save overtook this read
          acceptedRead.current = seq;
          setReadError(null);
          setSettings(st);
          // The two text drafts are seeded ONCE. Re-seeding them on every poll
          // would wipe whatever the user is halfway through typing.
          if (first) {
            first = false;
            setCtxDraft(st.contextLength == null ? '' : String(st.contextLength));
            setFlagsDraft(st.extraFlags);
            // Open Advanced when this model failed to load: the box that most
            // often causes it (extra engine flags) is inside Advanced, and a
            // user told "it did not load" should not have to go hunting. The
            // card above deliberately does NOT name the flags as the cause —
            // an unreadable file and a machine out of memory arrive in exactly
            // the same field.
            if (st.lastLoadError) setAdvanced(true);
          }
        })
        .catch((e) => { if (alive && first) setReadError(plainMessage(e, 'Could not read this model\u2019s settings.')); });
    };
    read();
    // WHY this polls at all: there is no push channel for per-model settings.
    // Both of the things main maintains here change WITHOUT the user doing
    // anything — a pending save lands the moment the model goes quiet, and a
    // load failure arrives whenever the model is next asked for. Fetched once,
    // the dialog would sit there saying "Applies after the current reply" for
    // as long as it is open, and the user would close it, reopen it and
    // conclude the setting never stuck.
    const timer = setInterval(read, POLL.ms);
    return () => { alive = false; clearInterval(timer); };
  }, [modelId]);

  const save = async (patch: ModelSettingsWrite) => {
    // A fresh attempt clears what the last one said; failures accumulate only
    // within one round of attempts.
    setSaveErrors([]);
    savesInFlight.current += 1;
    const myTick = ++saveTick.current;
    try {
      const next = await window.claude.models.setSettings(modelId, patch);
      // SAVES ARE ORDERED THE SAME WAY READS ARE, and for a reachable reason:
      // saving Extra engine flags makes main RUN the engine binary to check
      // them, which takes seconds, while saving a toggle comes back at once.
      // Type a flag, blur, then hit Keep loaded, and the slow flags answer lands
      // last carrying the value from before the toggle — and the switch turns
      // itself back off under the user's hand. Only the NEWEST save may repaint.
      // Same start-up window as the read above (from T20): storing a null answer
      // would blank the dialog back to "Loading settings…" for ever — the user
      // flips a switch and the panel becomes a spinner that never resolves.
      if (!next) throw new Error('That did not save \u2014 the engine is not ready yet. Try again in a moment.');
      if (saveTick.current === myTick) setSettings(next);
    }
    // A failure is shown whichever save it came from: the user pressed that,
    // and it did not work.
    catch (e) {
      const message = plainMessage(e, 'Could not save.');
      setSaveErrors((prev) => (prev.includes(message) ? prev : [...prev, message]));
    }
    // `finally`, so a save that THROWS still lets the poll run again. Left
    // suppressed, one failed save would freeze every live value in the dialog
    // for as long as it stayed open.
    finally { savesInFlight.current -= 1; }
  };

  const commitContext = () => {
    if (!settings) return;
    const raw = ctxDraft.trim();
    if (raw === '') { if (settings.contextLength != null) void save({ contextLength: null }); return; }
    const n = Math.floor(Number(raw));
    if (!Number.isFinite(n) || n < 1024) { setCtxDraft(settings.contextLength == null ? '' : String(settings.contextLength)); return; }
    if (n !== settings.contextLength) void save({ contextLength: n });
  };

  const gpuValue = settings ? (settings.gpuLayers === 'auto' ? 'auto' : String(settings.gpuLayers)) : 'auto';

  // Layer 3: this sits on top of the Model Providers dialog (layer 2). `panel`
  // width — the settings-screen width, so a row title, its hint and a Select fit
  // side by side (at `prompt` width the GPU-layers title wrapped one word per line).
  return (
    // WHY the conditional screen: the dialog opens on "Loading settings…"
    // until the poll's first answer lands — the mark must wait for it too.
    <Dialog open={open} onClose={onClose} title="Model settings" subtitle={name} size="panel" layer={3} screen={settings ? 'settings/assistant/local/model-settings' : undefined}>
      {readError && !settings && <FieldError as="p">{readError}</FieldError>}
      {!settings && !readError && <p className="text-3xs text-fg-muted">Loading settings…</p>}
      {settings && (
    <div className="space-y-1.5" data-testid="model-settings">
      {/* R26 / design §C2: why this model last failed to load, in the ENGINE'S
          OWN WORDS. Never a cause we worked out here — a mistyped extra flag,
          a file the engine cannot read and a machine out of memory all land in
          this one field, and a guess would send the user to fix the wrong
          thing. It sits at the top rather than beside the flags box because
          that box is behind Advanced, and a message nobody opens is a message
          nobody reads. Absent entirely when the model loaded fine. */}
      {settings.lastLoadError && (
        // "last time", not "did not load": main clears this only when the model
        // loads successfully, so it legitimately outlives the problem — a user
        // who fixed the flag an hour ago should not read a card that says the
        // model is broken right now. `break-words` because engine errors carry
        // long unbroken file paths that CSS will not break on its own.
        // WHY no red title (games-social round 5): one plain sentence, the engine's own words after it.
        <Callout tone="danger">
          <p className="break-words">This model failed to load last time: <span className="break-words">{settings.lastLoadError}</span></p>
        </Callout>
      )}
      <SettingRow
        variant="item"
        title="Context length"
        description="Blank uses the engine's setting."
        control={(
          <TextInput
            id={`ctx-${modelId}`}
            aria-label="Context length for this model"
            type="number"
            size="sm"
            min={1024}
            step={1024}
            placeholder="Same as engine"
            value={ctxDraft}
            onChange={(e) => setCtxDraft(e.target.value)}
            onBlur={commitContext}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) commitContext(); }}
            className="w-32"
          />
        )}
      />
      <SettingRow
        variant="item"
        title="Keep loaded"
        description="Never put this model to sleep. Instant replies, memory held."
        control={<Toggle checked={settings.keepLoaded} aria-label="Keep loaded" onChange={(next) => void save({ keepLoaded: next })} />}
      />
      {/* WHY the shared FoldRow (submit-ticket-5, proposal 1; guide "A folded box opens inside itself"): this was a hand-built fold whose content opened below its row and whose row tint ended in a hard line. */}
      <FoldRow
        title="Advanced"
        description={advanced ? undefined : 'Graphics-chip layers, extra engine flags'}
        open={advanced}
        onToggle={setAdvanced}
      >
        <div className="space-y-1.5">
          <SettingRow
            variant="item"
            title={(
              <span className="flex items-center gap-1">
                Layers on graphics chip
                <AnchorTip label="About GPU layers" title="Layers on graphics chip" widthClass="w-72">
                  A model is a stack of layers. Auto puts as many on the graphics chip as fit
                  and runs the rest on the processor. Set a number only when Auto guesses
                  wrong — for example to leave room for a second model.
                </AnchorTip>
              </span>
            )}
            description="Auto fits as many as the chip holds."
            control={(
              // The Select stretches to its container, so the container fixes the width —
              // without this the row's title column collapsed to one word per line.
              <span className="block w-24 shrink-0">
                <Select
                  size="sm"
                  value={gpuValue}
                  onChange={(v) => void save({ gpuLayers: v === 'auto' ? 'auto' : Number(v) })}
                  options={GPU_LAYER_CHOICES.map((c) => ({ value: c === 'all' ? '999' : c, label: c === 'auto' ? 'Auto' : c === 'all' ? 'All' : c }))}
                />
              </span>
            )}
          />
          {/* Card-levels sweep: this is a top-level field card on its own
              dialog page (like General's FieldRow), so LEVEL-1. */}
          <div className={`${CARD_LEVEL_1} px-3 py-2`}>
            <p className="text-xs text-fg font-medium flex items-center gap-1">
              Extra engine flags
              <AnchorTip label="About extra engine flags" title="Extra engine flags" widthClass="w-72">
                Anything else the llama.cpp engine accepts on its command line, passed
                through as written when this model loads. A mistyped flag stops the model
                from loading — the engine&rsquo;s own message then appears at the top of
                this dialog.
              </AnchorTip>
            </p>
            <TextInput
              id={`flags-${modelId}`}
              aria-label="Extra engine flags"
              size="sm"
              placeholder="e.g. --temp 0.6 --repeat-penalty 1.1"
              value={flagsDraft}
              onChange={(e) => setFlagsDraft(e.target.value)}
              onBlur={() => { if (flagsDraft !== settings.extraFlags) void save({ extraFlags: flagsDraft }); }}
              className="w-full mt-1.5 font-mono"
            />
          </div>
        </div>
      </FoldRow>
      {/* design §C2: a saved setting does NOT reach a model that is answering
          right now — rewriting the engine's settings file mid-reply would drop
          the model halfway through a sentence. So the save is held until this
          model goes quiet, and this line is the only thing that tells the user
          why the change they just made has not taken effect yet. */}
      {settings.pendingApply && (
        <p className="text-3xs text-fg-muted pt-1" data-testid="model-settings-pending">
          Applies after the current reply.
        </p>
      )}
      {saveErrors.map((message) => <FieldError as="p" key={message}>{message}</FieldError>)}
    </div>
      )}
    </Dialog>
  );
}

/** P-6: the modality mark beside an installed model's name — an eye when it sees
 *  images, a page when it is text-only — with the words in a hover bubble. */
function ModalityMark({ vision }: { vision: 'ready' | 'available' | 'none' }) {
  const sees = vision === 'ready';
  const icon = sees ? (
    <svg className="w-3.5 h-3.5 text-fg-muted" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12z" />
      <circle cx="12" cy="12" r="2.5" />
    </svg>
  ) : (
    <svg className="w-3.5 h-3.5 text-fg-muted" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d="M7 3h7l5 5v13H7z M14 3v5h5 M9.5 13h5 M9.5 16.5h5" />
    </svg>
  );
  return (
    <AnchorTip label={sees ? 'Sees images' : 'Text only'} title={sees ? 'Sees images' : 'Text only'} trigger="hover" widthClass="w-56" anchor={icon}>
      {sees
        ? 'You can attach pictures and screenshots; the model reads them.'
        : vision === 'available'
          ? 'Reads text only for now. Add its vision file below to let it see images.'
          : 'Reads text only. This model family has no vision file.'}
    </AnchorTip>
  );
}

function QuantDownloadRow({ repo, q, downloads }: { repo: string; q: QuantWithFit; downloads: Record<string, DownloadProgress> }) {
  const dl = activeDownload(downloads, repo, q);
  // WHY: same as the repo card — the disk-guard / already-downloading throws
  // must reach the user instead of vanishing into an unhandledrejection.
  const [dlError, setDlError] = useState<string | null>(null);

  // Card #45: a Gemma model asks first (Cancel / Download); everything else starts at once.
  const gemmaGate = useGemmaTermsGate(repo);
  const startDownload = () => gemmaGate.ask(() => void startDownloadNow());
  const startDownloadNow = async () => {
    setDlError(null); // clear any prior failure before retrying
    try {
      await window.claude.models.download(repo, q);
    } catch (e) {
      setDlError(plainMessage(e, 'Could not start the download.'));
    }
  };

  return (
    // Card-levels sweep: nested inside a RepoCard (level-2), so this reuses
    // level-2 too rather than the retired one-off `bg-well` look — a third
    // visual level isn't earned here, it's the same "nested box" job one
    // layer deeper.
    <div className={`${CARD_LEVEL_2} px-2 py-1.5`}>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          {/* The variant ('noMTP', 'AD') is what tells this row from another with the same quant name. */}
          <p className="text-2xs text-fg font-medium">{q.quant}{q.variant && <span className="text-fg-muted font-normal"> · {q.variant}</span>}</p>
          <p className="text-3xs text-fg-muted">{q.description}</p>
          <SizeAndFit q={q} />
        </div>
        {/* Hidden while its failure shows: that notice carries Try again (small-fixes-1). */}
        {!dl && !dlError && (
          <Button size="sm" onClick={() => void startDownload()} className="shrink-0">
            Download
          </Button>
        )}
      </div>
      {gemmaGate.dialog}
      {dl && <DownloadProgressRow dl={dl} />}
      {/* Same as the repo card's own failed start above (small-fixes-1): the notice carries
          Try again in place of the hidden Download button. */}
      {dlError && <ErrorState mode="recoverable" variant="inline" className="mt-1.5" message={dlError} onRetry={() => void startDownload()} />}
    </div>
  );
}

// ── Other local apps ──────────────────────────────────────────────────────────

const APP_NAME: Record<DetectedEndpoint['kind'], string> = {
  ollama: 'Ollama',
  lmstudio: 'LM Studio',
};

function OtherLocalApps() {
  const [hits, setHits] = useState<DetectedEndpoint[] | null>(null);
  const [detecting, setDetecting] = useState(false);
  const [added, setAdded] = useState<Record<string, boolean>>({});
  // WHY: an upsert failure used to be a silent no-op — surface it per hit.
  const [addError, setAddError] = useState<Record<string, string>>({});

  const detect = async () => {
    setDetecting(true);
    try { setHits(await window.claude.models.detectEndpoints() as DetectedEndpoint[]); }
    catch { setHits([]); }
    finally { setDetecting(false); }
  };

  const addEndpoint = async (hit: DetectedEndpoint) => {
    // Register the detected server as an openai-compatible provider — the user
    // then manages it in the Providers section above.
    setAddError((prev) => { const n = { ...prev }; delete n[hit.baseUrl]; return n; });
    try {
      await window.claude.providers.upsert({
        type: 'openai-compatible',
        label: hit.label,
        baseUrl: hit.baseUrl,
        enabled: true,
      });
      setAdded((prev) => ({ ...prev, [hit.baseUrl]: true }));
    } catch (e) {
      setAddError((prev) => ({ ...prev, [hit.baseUrl]: plainMessage(e, 'Could not add this endpoint.') }));
    }
  };

  return (
    // Change 25: in-panel row surface — see the "Models" card above.
    // Card-levels sweep: LEVEL-1, same as "Models".
    <div className={`${CARD_LEVEL_1} px-3 py-2.5`}>
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-fg font-medium">Other local apps</p>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => void detect()}
          disabled={detecting}
          className="shrink-0"
        >
          {detecting ? 'Detecting…' : 'Detect'}
        </Button>
      </div>

      {hits !== null && (
        hits.length === 0 ? (
          <p className="text-2xs text-fg-muted mt-2 px-1">No other local model apps found running.</p>
        ) : (
          <div className="space-y-2 mt-2">
            {hits.map((hit) => {
              const isAdded = hit.alreadyAdded || added[hit.baseUrl];
              return (
                // Card-levels sweep: nested inside "Other local apps" (level-1), so LEVEL-2.
                <div key={hit.baseUrl} className={`${CARD_LEVEL_2} px-3 py-2.5`}>
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <p className="text-xs text-fg">
                        {APP_NAME[hit.kind]} is running on this computer
                        {hit.modelCount != null ? ` (${hit.modelCount} models)` : ''}
                      </p>
                      {isAdded && (
                        <p className="text-3xs text-fg-muted mt-0.5">Added — manage it in Providers above.</p>
                      )}
                      {addError[hit.baseUrl] && (
                        <FieldError as="p" className="mt-0.5">{addError[hit.baseUrl]}</FieldError>
                      )}
                    </div>
                    {!isAdded && (
                      <Button size="sm" onClick={() => void addEndpoint(hit)} className="shrink-0">
                        Add as endpoint
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )
      )}
    </div>
  );
}
