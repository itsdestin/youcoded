import React, { useCallback, useEffect, useRef, useState } from 'react';
import { DownloadFolderNotice, onModelFoldersChanged } from './ModelFoldersCard';
import { Button, CARD_LEVEL_1, CARD_LEVEL_2, InputGroup, ErrorState, SectionLabel, Pill } from './ui';
import type { CuratedModel, DownloadProgress, InstalledLocalModel, HFSearchHit } from '../../shared/model-manager-types';
import { plainMessage } from '../utils/ipc-error';
import { matchesQuery } from '../../shared/text-match';
import { useGemmaTermsGate } from './GemmaTermsConfirm';
import { quantOptionKey } from '../../shared/model-manager-types';
import { useNetworkOnline } from '../hooks/useNetworkOnline';

import { SizeAndFit, activeDownload, DownloadProgressRow, type QuantWithFit, LocalBrandMark } from './local-model-fit';
import { LocalModelRow } from './LocalModelRow';

// The quants shown first; the rest sit behind "Show all N".
const RECOMMENDED_QUANTS = new Set(['UD-Q4_K_XL', 'Q4_K_M', 'Q8_0']);
// Case-folded: some publishers write quants in lowercase.
const isRecommendedQuant = (quant: string) => RECOMMENDED_QUANTS.has(quant.toUpperCase());

const OFFLINE = 'You’re not connected to the internet. Downloading a model needs it once.';

const key = (repo: string, quant: string) => `${repo}::${quant}`;

/** The computer's own row for this version. The model's id is its first file's name. */
function rowFor(rows: InstalledLocalModel[] | null | undefined, repo: string, q: QuantWithFit): InstalledLocalModel | undefined {
  const id = q.files[0]?.split('/').pop()?.replace(/\.gguf$/i, '');
  // An unplugged drive's remembered row is not on the computer.
  return rows?.find((m) => m.folder?.connected !== false && m.repo === repo && m.id === id);
}

/** Is this version already on the computer? Main skips a file that is there, so a Download button for it
 *  would visibly do nothing. */
const onThisComputer = (rows: InstalledLocalModel[] | null | undefined, repo: string, q: QuantWithFit): boolean =>
  rowFor(rows, repo, q)?.status === 'complete';

/** A version that stopped part-way: its button carries on from there, so it says Resume, not Download. */
function stoppedId(rows: InstalledLocalModel[] | null | undefined, repo: string, q: QuantWithFit): string | undefined {
  const row = rowFor(rows, repo, q);
  return row?.status === 'unfinished' ? row.id : undefined;
}

const InstalledMark = () => <Pill tone="ok" className="self-center">Installed</Pill>;

/** The Models card with its own data; first-run's "Choose a different model" renders it too.
 *  `setup` keeps Download on a model already here: pressing it is what finishes setup. */
export function LocalModelBrowser({ setup = false }: { setup?: boolean }) {
  const supported = window.claude?.native?.supported === true;

  const [downloads, setDownloads] = useState<Record<string, DownloadProgress>>({});
  // Full QuantOption objects keyed repo::quant: download() takes the object, and Discard needs
  // the part-1 basename from its files[].
  const quantOptsByKeyRef = useRef<Record<string, QuantWithFit>>({});

  const [curated, setCurated] = useState<CuratedModel[] | null>(null);
  const [installed, setInstalled] = useState<InstalledLocalModel[] | null>(null);

  // A failed read is shown, not emptied: an empty list would look like lost models.
  const [installedError, setInstalledError] = useState<string | null>(null);
  const [curatedError, setCuratedError] = useState<string | null>(null);

  const refreshInstalled = useCallback(async () => {
    try {
      const rows = await window.claude.models.installed() as InstalledLocalModel[];
      setInstalled(rows); setInstalledError(null);
      // A download that was already running when this opened. A pushed event is newer, so it wins.
      setDownloads((prev) => rows.reduce((all, { download: d }) => (d && !all[d.downloadId] ? { ...all, [d.downloadId]: d } : all), prev));
    }
    catch (e) { setInstalled((prev) => prev ?? []); setInstalledError(plainMessage(e, 'The list did not come back.')); }
  }, []);

  const loadCurated = useCallback(() => {
    window.claude.models.curated()
      .then((c: any) => { setCurated(c); setCuratedError(null); })
      .catch((e: unknown) => { setCurated((prev) => prev ?? []); setCuratedError(plainMessage(e, 'The list did not come back.')); });
  }, []);

  useEffect(() => {
    if (!supported) return;
    loadCurated();
    void refreshInstalled();
    const seen = new Set<string>();
    const off = window.claude.models.onDownloadProgress((p: DownloadProgress) => {
      setDownloads((prev) => ({ ...prev, [p.downloadId]: p }));
      // Refresh on a download's first event (no row yet) and on terminal states.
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
      setup={setup}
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



function ModelBrowser({
  setup, curated, installed, downloads, quantOptsByKeyRef, onRefreshInstalled, loadError, onRetryLoad,
}: {
  setup: boolean;
  curated: CuratedModel[] | null;
  installed: InstalledLocalModel[] | null;
  downloads: Record<string, DownloadProgress>;
  quantOptsByKeyRef: React.MutableRefObject<Record<string, QuantWithFit>>;
  onRefreshInstalled: () => Promise<void>;
  loadError?: string | null;
  onRetryLoad?: () => void;
}) {
  const [query, setQuery] = useState('');
  // null = this query not searched yet.
  const [hfHits, setHfHits] = useState<HFSearchHit[] | null>(null);
  const [hfState, setHfState] = useState<'idle' | 'loading' | 'error'>('idle');
  const online = useNetworkOnline();
  const [searchTry, setSearchTry] = useState(0); // Try again re-asks the same words
  const [expandedRepo, setExpandedRepo] = useState<string | null>(null);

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
  }, [query, searchTry]);

  const q = query.trim().toLowerCase();
  // Word-by-word, punctuation-insensitive: "qwen 30b" finds "qwen3-30b".
  const matches = (...fields: (string | null | undefined)[]) => matchesQuery(q, ...fields);

  const installedFiltered = (installed ?? []).filter((m) => matches(m.id, m.quant, m.quantDescription));
  // A download and its disk row are one row (repo + model; quant from a host that names no model). Complete
  // rows match too: a vision file downloads after the weights.
  const progressFor = (m: InstalledLocalModel): DownloadProgress | undefined =>
    m.repo
      ? Object.values(downloads)
        .filter((d) => d.repo === m.repo && (d.modelId ? d.modelId === m.id : d.quant === m.quant))
        .sort((a, b) => (a.downloadId < b.downloadId ? 1 : -1))[0]
      : undefined;

  const curatedFiltered = (curated ?? []).filter((m) => matches(m.label, m.hfRepo, m.notes));

  const curatedRepos = new Set((curated ?? []).map((c) => c.hfRepo.toLowerCase()));
  const hfFiltered = (hfHits ?? []).filter((h) => !curatedRepos.has(h.repo.toLowerCase()));

  const searching = q.length >= 2;
  const nothing =
    installedFiltered.length === 0 && curatedFiltered.length === 0 &&
    (!searching || (hfState === 'idle' && hfFiltered.length === 0));

  const toggle = (repo: string) => setExpandedRepo((cur) => (cur === repo ? null : repo));

  return (
    <div className={`${CARD_LEVEL_1} px-3 py-2.5`}>
      <p className="text-xs text-fg font-medium mb-2.5">Models</p>

      <DownloadFolderNotice />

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
          {installedFiltered.length > 0 && (
            <div className="space-y-2">
              {/* A paused or half-downloaded model is not installed. */}
              <SectionLabel>{installedFiltered.every((m) => m.status === 'complete') ? 'Installed' : 'Your models'}</SectionLabel>
              {installedFiltered.map((m) => (
                <LocalModelRow key={m.id} model={m} progress={progressFor(m)} onRefresh={onRefreshInstalled} />
              ))}
            </div>
          )}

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
                  installed={setup ? null : installed}
                  rows={installed}
                  quantOptsByKeyRef={quantOptsByKeyRef}
                  expanded={expandedRepo === m.hfRepo}
                  onToggle={() => toggle(m.hfRepo)}
                />
              ))}
            </div>
          )}

          {searching && (
            <div className="space-y-2">
              <SectionLabel>More on Hugging Face</SectionLabel>
              {hfState === 'loading' && <p className="text-2xs text-fg-muted px-1">Searching Hugging Face…</p>}
              {hfState === 'error' && <ErrorState variant="inline" message={online ? "Couldn't search Hugging Face." : OFFLINE} onRetry={() => setSearchTry((n) => n + 1)} />}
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
                  installed={setup ? null : installed}
                  rows={installed}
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

// One model repo, collapsed or expanded. Exported so a test can pin its structure.
export function RepoCard({
  repo, label, sub, preferredQuant, autoResolve, downloads, installed, rows, quantOptsByKeyRef, expanded, onToggle, offlineNotice,
}: {
  /** A card standing alone (setup's suggestion) says it is offline without being opened. */
  offlineNotice?: boolean;
  installed?: InstalledLocalModel[] | null;
  /** Every row on this computer, setup included: a stopped download is resumed, not started. */
  rows?: InstalledLocalModel[] | null;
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
  // download() throws (disk guard, already downloading): show it, or the click is silent. A download that
  // fails later has an Installed row, which carries the reason.
  const [dlError, setDlError] = useState<string | null>(null);

  const loadQuants = useCallback(async () => {
    setLoadState('loading');
    try {
      const opts = await window.claude.models.quants(repo) as QuantWithFit[];
      for (const o of opts) quantOptsByKeyRef.current[key(repo, quantOptionKey(o))] = o;
      setQuants(opts);
      setLoadState('idle');
    } catch {
      setLoadState('error');
    }
  }, [repo, quantOptsByKeyRef]);

  // Curated cards resolve size/fit up front, HF cards on first expand; a failed quants() shows a retry.
  useEffect(() => {
    if ((autoResolve || expanded) && quants === null && loadState === 'idle') void loadQuants();
  }, [autoResolve, expanded, quants, loadState, loadQuants]);

  const online = useNetworkOnline();
  const failed = loadState === 'error' && quants === null;
  const offline = failed && !online;
  const failedRef = useRef(failed);
  failedRef.current = failed;
  // Back online: ask again, rather than leaving a failure that no longer says why.
  useEffect(() => { if (online && failedRef.current) void loadQuants(); }, [online, loadQuants]);

  const chosen = quants
    ? ((preferredQuant && quants.find((o) => o.quant === preferredQuant))
        || quants.find((o) => isRecommendedQuant(o.quant))
        || quants[0])
    : undefined;
  const dl = chosen ? activeDownload(downloads, repo, chosen) : undefined;
  const stopped = chosen ? stoppedId(rows, repo, chosen) : undefined;

  const gemmaGate = useGemmaTermsGate(repo, true);
  const startDefault = () => gemmaGate.ask(() => void startDefaultNow());
  const startDefaultNow = async () => {
    if (!chosen) return;
    setDlError(null);
    try { await window.claude.models.download(repo, chosen); }
    catch (e) { setDlError(plainMessage(e, 'Could not start the download.')); }
  };
  // No terms question again: they were accepted when this download first started.
  const resume = async (id: string) => {
    setDlError(null);
    try { await window.claude.models.resume(id); }
    catch (e) { setDlError(plainMessage(e, 'Could not resume the download.')); }
  };

  const recommended = (quants ?? []).filter((x) => isRecommendedQuant(x.quant));
  const rest = (quants ?? []).filter((x) => !isRecommendedQuant(x.quant));
  const visible = showAll ? [...recommended, ...rest] : (recommended.length > 0 ? recommended : (quants ?? []).slice(0, 3));
  const hiddenCount = (quants ?? []).length - visible.length;

  return (
    <div className={`${CARD_LEVEL_2} px-3 py-2.5`}>
      <div className="flex items-start gap-2">
        {/* A div role="button": the size figure inside is a button, and buttons cannot nest. */}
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
              <SizeAndFit q={chosen} testId="repo-size-line" eta={!dl && !stopped && !onThisComputer(rows, repo, chosen)} />
            )}
            {failed && !(offline && offlineNotice) && (
              <p className="text-3xs text-fg-muted mt-0.5">{offline ? 'Not connected to the internet' : "Couldn't load from Hugging Face"} — expand to retry</p>
            )}
          </div>
          <svg className={`w-4 h-4 mt-0.5 text-fg-muted transition-transform shrink-0 ${expanded ? 'rotate-90' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
          </svg>
        </div>
        {/* Hidden while its failure shows: that notice carries Try again. */}
        {chosen && !dl && !dlError && (onThisComputer(installed, repo, chosen) ? <InstalledMark /> : stopped ? (
          <Button size="sm" onClick={() => void resume(stopped)} className="shrink-0">Resume</Button>
        ) : (
          // Still offered when too large (the estimate can be wrong), but never as the easy next step.
          <Button size="sm" variant={chosen.fit.fit === 'too-large' ? 'secondary' : 'primary'} onClick={() => void startDefault()} className="shrink-0">
            {chosen.fit.fit === 'too-large' ? 'Download anyway' : 'Download'}
          </Button>
        ))}
      </div>
      {gemmaGate.dialog}
      {dl && <DownloadProgressRow dl={dl} />}
      {dlError && <ErrorState mode="recoverable" variant="inline" className="mt-1.5" message={dlError} onRetry={() => void (stopped ? resume(stopped) : startDefault())} />}
      {offline && offlineNotice && <ErrorState variant="inline" className="mt-1.5" message={OFFLINE} onRetry={() => void loadQuants()} />}

      {expanded && (
        <div className="mt-2 pl-5">
          {loadState === 'loading' && <p className="text-3xs text-fg-muted px-1">Loading versions…</p>}
          {loadState === 'error' && !(offline && offlineNotice) && (
            <ErrorState
              variant="inline"
              message={offline ? OFFLINE : "Couldn't load this model's versions from Hugging Face."}
              onRetry={() => void loadQuants()}
            />
          )}
          {quants?.length === 0 && loadState !== 'loading' && (
            <p className="text-3xs text-fg-muted px-1">YouCoded can't download any file on this page.</p>
          )}
          {quants !== null && loadState !== 'loading' && (
            <div className="space-y-1.5">
              {visible.map((qq) => (
                <QuantDownloadRow key={quantOptionKey(qq)} repo={repo} q={qq} downloads={downloads} installed={installed} rows={rows} />
              ))}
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

function QuantDownloadRow({ repo, q, downloads, installed, rows }: { repo: string; q: QuantWithFit; downloads: Record<string, DownloadProgress>; installed?: InstalledLocalModel[] | null; rows?: InstalledLocalModel[] | null }) {
  const dl = activeDownload(downloads, repo, q);
  const stopped = stoppedId(rows, repo, q);
  // Same as the repo card: download() throws must reach the user.
  const [dlError, setDlError] = useState<string | null>(null);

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
  const resume = async (id: string) => {
    setDlError(null);
    try { await window.claude.models.resume(id); }
    catch (e) { setDlError(plainMessage(e, 'Could not resume the download.')); }
  };

  return (
    <div className={`${CARD_LEVEL_2} px-2 py-1.5`}>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-2xs text-fg font-medium">{q.quant}{q.variant && <span className="text-fg-muted font-normal"> · {q.variant}</span>}</p>
          <p className="text-3xs text-fg-muted">{q.description}</p>
          <SizeAndFit q={q} eta={!dl && !stopped && !onThisComputer(rows, repo, q)} />
        </div>
        {!dl && !dlError && (onThisComputer(installed, repo, q) ? <InstalledMark /> : stopped ? (
          <Button size="sm" onClick={() => void resume(stopped)} className="shrink-0">Resume</Button>
        ) : (
          <Button size="sm" variant={q.fit.fit === 'too-large' ? 'secondary' : 'primary'} onClick={() => void startDownload()} className="shrink-0">
            {q.fit.fit === 'too-large' ? 'Download anyway' : 'Download'}
          </Button>
        ))}
      </div>
      {gemmaGate.dialog}
      {dl && <DownloadProgressRow dl={dl} />}
      {dlError && <ErrorState mode="recoverable" variant="inline" className="mt-1.5" message={dlError} onRetry={() => void (stopped ? resume(stopped) : startDownload())} />}
    </div>
  );
}
