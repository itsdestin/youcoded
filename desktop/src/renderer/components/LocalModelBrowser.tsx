// Local models → the Models card: search, installed and recommended, and downloading.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { DownloadFolderNotice, onModelFoldersChanged } from './ModelFoldersCard';
import { Button, CARD_LEVEL_1, CARD_LEVEL_2, FieldError, InputGroup, ErrorState, SectionLabel } from './ui';
import type { CuratedModel, DownloadProgress, InstalledLocalModel, HFSearchHit } from '../../shared/model-manager-types';
import { plainMessage } from '../utils/ipc-error';
import { matchesQuery } from '../../shared/text-match';
import { useGemmaTermsGate } from './GemmaTermsConfirm';
import { quantOptionKey } from '../../shared/model-manager-types';

import { SizeAndFit, activeDownload, DownloadProgressRow, type QuantWithFit, LocalBrandMark } from './local-model-fit';
import { LocalModelRow } from './LocalModelRow';

// The few quants a non-technical user should see first (spec §4 — a raw 15–24
// row list is hostile). Everything else hides behind "Show all N".
const RECOMMENDED_QUANTS = new Set(['UD-Q4_K_XL', 'Q4_K_M', 'Q8_0']);
// WHY case-folded: some publishers (Mungert, Google's QAT repos) write quants in
// lowercase (`q4_k_m`), which the parser now keeps verbatim. Without folding,
// those repos would never show a recommended quant and the one-click download
// would pick the smallest file instead.
const isRecommendedQuant = (quant: string) => RECOMMENDED_QUANTS.has(quant.toUpperCase());

const key = (repo: string, quant: string) => `${repo}::${quant}`;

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
