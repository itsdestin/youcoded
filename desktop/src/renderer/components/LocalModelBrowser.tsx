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

// The few quants shown first; the raw list is long. The rest is behind "Show all N".
const RECOMMENDED_QUANTS = new Set(['UD-Q4_K_XL', 'Q4_K_M', 'Q8_0']);
// Case-folded: some publishers write quants in lowercase, which the parser keeps.
const isRecommendedQuant = (quant: string) => RECOMMENDED_QUANTS.has(quant.toUpperCase());

const key = (repo: string, quant: string) => `${repo}::${quant}`;

/** The Models card with its own data. Its own export because first-run's "Choose a different model" renders it, so
 * the two lists cannot drift apart. */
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

  // A failed read is kept and shown above the lists already on screen; an empty list would look like lost models.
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
      // Refresh on a download's first event (it has no row yet) and on every terminal state. The manifest is written
      // before any event, so there is no race.
      const first = !seen.has(p.downloadId);
      seen.add(p.downloadId);
      if (first || p.state === 'done' || p.state === 'error' || p.state === 'cancelled') {
        void refreshInstalled();
      }
    });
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
  // A download and its disk row are one row, matched on repo + quant; the newest event wins. Complete rows match too:
  // a vision file downloads after the weights.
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
    // A level-1 card, matching EngineCard and "Other local apps".
    <div className={`${CARD_LEVEL_1} px-3 py-2.5`}>
      <p className="text-xs text-fg font-medium mb-2.5">Models</p>

      {/* Says when the download drive is unplugged, by name. */}
      <DownloadFolderNotice />

      {/* Search — filters recommended/installed locally, searches Hugging Face. */}
      {/* The clear ✕ is a real inline child of the field, so its space cannot drift from the icon. */}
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

// One model repo, recommended or from Hugging Face: collapsed with a quick Download, expanded with every quant.
// Exported so a test can pin its structure.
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

  // A Gemma model asks first; everything else starts at once.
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
    // Nested inside the "Models" card, so level 2.
    <div className={`${CARD_LEVEL_2} px-3 py-2.5`}>
      <div className="flex items-start gap-2">
        {/* A chevron turned down while open. */}
        {/* A div role="button", not a button: the size figure inside is a button, and buttons cannot nest. The key
            handler checks the event came from this row. */}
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
            {/* Grey text; the Retry box opens when the row is expanded. */}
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
      {/* The failure takes Download's place and carries Try again. */}
      {dlError && <ErrorState mode="recoverable" variant="inline" className="mt-1.5" message={dlError} onRetry={() => void startDefault()} />}

      {/* Expanded: the full quant list. */}
      {expanded && (
        <div className="mt-2 pl-5">
          {loadState === 'loading' && <p className="text-3xs text-fg-muted px-1">Loading versions…</p>}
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
              {/* A secondary action is an outlined button, never bare text. */}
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

  // A Gemma model asks first; everything else starts at once.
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
    // Nested in a RepoCard, at the same level 2.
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
