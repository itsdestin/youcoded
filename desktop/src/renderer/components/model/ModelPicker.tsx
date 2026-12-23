import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button, ErrorState, fieldClasses, SectionLabel, Tooltip } from '../ui';
import { FIELD_TRIGGER_STATES } from '../ui/field';
import { plainMessage } from '../../utils/ipc-error';
import { triggerTip } from '../guide/tips';
import { SearchFilterPill } from '../ui/SearchFilterPill';
import { POPOVER_Z } from '../overlays/Overlay';
import { useEscClose } from '../../hooks/use-esc-close';
import { useOnRemoteReconnect } from '../../hooks/useOnRemoteReconnect';
import { useOnWindowFocus } from '../../hooks/useOnWindowFocus';
import { prefersTouchInput } from '../../utils/touch-input';
import type { PortableModelRef } from '../../../shared/types';

// ONE model list, used everywhere a model gets chosen. The runtime is DERIVED from the
// pick, never chosen first: a Claude Code row gives a `claude` session, a provider row a
// `native` one. Fixed shape: the panel is anchored to its trigger and centred on it, the
// default view is favourites (the catalogue is a search result, never a wall), there are
// no provider sections (each row names its source inline) and no capability badges.

import { CLAUDE_ALIASES, type ClaudeAlias } from '../../../shared/model-ids';
import {
  RECOMMENDED_MODELS_HIDDEN_KEY,
  chatgptPlanFamily,
  gptFamilyRecommendationFor,
  isClaudeFamilyRecommendation,
  isGptFamilyRecommendation,
  isRecommendedOpenRouterModel,
} from '../../../shared/recommended-models';
import { matchesQuery } from '../../../shared/text-match';
import { isDirectProvider, isLocalEndpoint } from '../../../shared/provider-types';
// WHY: search can match 300+ rows, so the list draws through the shared reveal window.
import { useChunkedReveal } from '../../hooks/use-chunked-reveal';
import { useScrollFade } from '../../hooks/useScrollFade';
import { ANTIGRAVITY_BRAND, resolveModelBrand, type ProviderIconKey } from '../provider-brand';
import { ProviderIcon } from '../ProviderIcon';
import { TerminalIcon } from '../Icons';
import { nativeChoiceNeedsApiKey, unavailableReason, useClaudeStatus, type CatalogRow, type ProviderRow } from './availability';
import { useDownloadingModels } from './useDownloadingModels';
import { ChooseHowPowered, openModelSettings } from './ChooseHowPowered';

import { getCapabilities } from '../../platform';
import { KNOWN_LINKED_AGENTS } from '../../../shared/linked-agents';
import { showOtherAgents } from '../linked-agents-nav';
import { lastInputWasPointer } from '../../utils/input-modality';

export type ModelChoice =
  | { runtime: 'claude'; alias: string }
  | { runtime: 'native'; providerId: string; modelId: string }
  // Antigravity: `modelId` is agy's model FAMILY id; missing = agy's default.
  | { runtime: 'antigravity'; modelId?: string };

/** A list row: a model, or the new-chat forms' plain terminal. Kept out of ModelChoice, so it can never be saved as a
 *  default or switched to mid-chat. */
type RowChoice = ModelChoice | { runtime: 'shell' };

/** Display labels only; the aliases are canonical in shared/model-ids.ts. */
const CLAUDE_LABELS: Record<ClaudeAlias, string> = {
  haiku: 'Haiku', sonnet: 'Sonnet', 'opus[1m]': 'Opus', fable: 'Fable',
};
const CLAUDE_MODELS = CLAUDE_ALIASES.map((alias) => ({ alias, label: CLAUDE_LABELS[alias] }));

const CLAUDE_SOURCE = 'claude';
const ANTIGRAVITY_SOURCE = 'antigravity';
const ANTIGRAVITY_SOURCE_LABEL = 'Google';
const TERMINAL_SOURCE = 'terminal';
const TERMINAL_SOURCE_LABEL = 'No assistant';

/**
 * How far brand colour spreads into the text: 'mark' = marks only; 'current' = also the
 * chosen model's name on the closed button; 'all' = also every row's name.
 */

interface Entry {
  key: string;
  label: string;
  choice: RowChoice;
  sourceId: string;      // 'claude' or a providerId — the filter dimension
  sourceLabel: string;   // rendered inline after the divider dot
  local: boolean;        // local-engine models, for the "runs on this device" filter
  /** Brand-matcher fallback when the model id names no company (a direct key serving an unknown id). */
  providerType?: string;
  /**
   * Why this row cannot be picked ("Sign in to use", "Add an API key"). Set means listed,
   * greyed and inert: a model this install cannot run is still worth seeing.
   */
  unavailable?: string;
  /** "Add an API key" is clickable: it opens the Cloud providers page. */
  needsApiKey?: boolean;
  /** Which bottom band the row belongs to, in display order; unset = ordinary catalogue row. */
  band?: number;
}

const downloadedHere = (e: Entry) => e.local && !e.unavailable;

/**
 * Company mark + colour for a row. Claude Code rows are pinned to the mark the status-bar
 * chip uses, so a model keeps one identity. Null = caller shows ModelIcon, never a wrong mark.
 */
function brandForEntry(e: Entry): { icon?: ProviderIconKey; color: string } | null {
  if (e.choice.runtime === 'shell') return null;
  if (e.choice.runtime === 'claude') {
    return { icon: 'claudecode', color: 'var(--brand-claude)' };
  }
  // A claude family inside Antigravity is still an Antigravity row, never the Claude Code mark.
  if (e.choice.runtime === 'antigravity') return { icon: ANTIGRAVITY_BRAND.icon, color: ANTIGRAVITY_BRAND.color };
  const brand = resolveModelBrand(e.choice.modelId, e.providerType);
  return brand ? { icon: brand.icon, color: brand.color } : null;
}

function choiceKey(c: RowChoice): string {
  if (c.runtime === 'shell') return TERMINAL_SOURCE;
  if (c.runtime === 'antigravity') return `antigravity:${c.modelId ?? 'default'}`;
  return c.runtime === 'claude' ? `claude:${c.alias}` : `${c.providerId}:${c.modelId}`;
}

// Default view: favourites, then closed bands (never a scrollable catalogue): Claude Code
// aliases, ChatGPT plan families (matched by family, not pinned id), and curated OpenRouter
// picks that exist in the live catalog. A connected first-party plan replaces the
// recommendations it duplicates.

const BAND_CLAUDE = 1;
const BAND_PLAN = 2;
const BAND_RECOMMENDED = 3;
const BAND_ANTIGRAVITY = 4;
const BAND_TERMINAL = 5;

// A service the person added lists its models without a search, unless its catalogue is a marketplace-sized one.
const ADDED_SERVICE_LISTED_MAX = 100;

/** The band a catalog row belongs to, or undefined (including rows a connected plan replaced). */
function bandFor(
  modelId: string,
  providerType: string,
  claudeSignedIn: boolean,
  data: { catalog: CatalogRow[]; providers: ProviderRow[] },
): { band: number; wildcard?: boolean } | undefined {
  if (providerType === 'chatgpt') {
    const family = chatgptPlanFamily(modelId);
    if (family) return { band: BAND_PLAN };
    return undefined;
  }
  if (providerType !== 'openrouter') return undefined;
  if (isClaudeFamilyRecommendation(modelId)) {
    // A connected Claude Code replaces claude-family recommendations.
    if (claudeSignedIn || !isRecommendedOpenRouterModel(modelId)) return undefined;
    return { band: BAND_RECOMMENDED };
  }
  if (isGptFamilyRecommendation(modelId)) {
    // Stand down only the endpoint whose family the plan actually lists.
    const family = gptFamilyRecommendationFor(modelId);
    const planListed = family !== null && data.catalog.some(
      (c) => data.providers.find((p) => p.id === c.providerId)?.type === 'chatgpt'
        && chatgptPlanFamily(c.id) === family,
    );
    if (planListed) return undefined;
    return { band: BAND_RECOMMENDED };
  }
  if (isRecommendedOpenRouterModel(modelId)) return { band: BAND_RECOMMENDED };
  return undefined;
}

// Favourites have no backend: they live in this device's localStorage and do not sync.
const FAV_KEY = 'youcoded-model-favorites';

function loadFavorites(): Set<string> {
  try {
    const raw = localStorage.getItem(FAV_KEY);
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch { return new Set(); }
}

function saveFavorites(next: Set<string>): void {
  try { localStorage.setItem(FAV_KEY, JSON.stringify([...next])); } catch { /* storage blocked */ }
}

// The last few models picked, this device only: switching away from one must not mean searching for it again.
const RECENT_KEY = 'youcoded-model-recent';
const RECENT_KEPT = 3;

function loadRecent(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
    return Array.isArray(raw) ? raw : [];
  } catch { return []; }
}

/** Newest first; the model switched away from counts too, since it may have been chosen elsewhere. */
function rememberRecent(...keys: string[]): string[] {
  const next = [...new Set([...keys, ...loadRecent()])].slice(0, RECENT_KEPT);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(next)); } catch { /* benign: storage blocked, so the list only forgets */ }
  return next;
}

/** The outside agent a search names, when it names one: a model search shows only models, so someone looking for
 *  the Codex or OpenCode PROGRAM would take a model for it. A short fragment ("code", "gemini") is not a name. */
function agentSearched(q: string): string | null {
  const hit = KNOWN_LINKED_AGENTS.find(({ name }) => {
    const n = name.toLowerCase();
    return q === n || (q.length >= 5 && n.startsWith(q) && n !== 'gemini cli');
  });
  return hit?.name ?? null;
}

function StarGlyph({ filled }: { filled: boolean }) {
  return (
    <svg width={13} height={13} viewBox="0 0 24 24" aria-hidden="true"
      fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={2}
      strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 2.5l2.9 5.9 6.5.95-4.7 4.6 1.1 6.5L12 17.4l-5.8 3.05 1.1-6.5-4.7-4.6 6.5-.95z" />
    </svg>
  );
}

// Same stacked-layers shape as Settings → Model Providers, where "Manage models…" leads.
export function ModelIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 3l9 5-9 5-9-5 9-5z" />
      <path d="M3 13l9 5 9-5" />
    </svg>
  );
}

function Chip({ active, onClick, children }: {
  active: boolean; onClick(): void; children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={`px-2.5 py-1 rounded-full text-xs transition-colors ${
        active
          ? 'bg-accent text-on-accent'
          : 'bg-inset text-fg-2 hover:text-fg border border-edge hover:border-edge-dim'
      }`}
    >
      {children}
    </button>
  );
}

function Group({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <SectionLabel>{label}</SectionLabel>
      <div className="flex flex-wrap gap-1.5" role="group" aria-label={label}>{children}</div>
    </div>
  );
}

export default function ModelPicker({
  value,
  onSelect,
  includeClaude = true,
  includeAntigravity = false,
  terminal,
  includeNative: includeNativeWanted = true,
  runsOn = 'this-screen',
  onManageModels,
  prefill,
  onPrefillMissed,
  defaultOpen = false,
  layout = 'floating',
  hideSearch = false,
  emptyLabel = 'Choose a model…',
  triggerClassName,
  onClear,
  clearLabel = 'No selection',
}: {
  value: ModelChoice | null;
  /** Closed-button text when nothing is picked, for hosts where that is itself a setting. */
  emptyLabel?: string;
  /**
   * The second argument is the provider and model names as DISPLAYED, so a host never has to
   * show a raw model id.
   */
  onSelect: (choice: ModelChoice, label?: { provider: string; model: string }) => void;
  /** Narrow the list to one runtime: a resume cannot move a conversation across runtimes. */
  includeClaude?: boolean;
  includeNative?: boolean;
  /**
   * Offer Antigravity rows. Only the create-time forms pass it: a resume cannot move a
   * conversation onto another agent.
   */
  includeAntigravity?: boolean;
  /** Offer a plain terminal. Only the new-chat forms, and only on the computer's own window. */
  terminal?: { selected: boolean; onSelect: () => void };
  /**
   * WHERE the model will run. 'this-screen' hides native models on a screen that cannot run
   * them; 'host' (saved or run by the computer) lets a phone pick them too.
   */
  runsOn?: 'this-screen' | 'host';
  /** Opens Settings → Model Providers (or Local models); omit to drop the footer. */
  onManageModels?: (page?: 'local') => void;
  /**
   * Resume-time pre-fill. Matched by modelId + provider TYPE, because providerId is per-device.
   * No match leaves it unfilled: never an error or a substitute.
   */
  prefill?: PortableModelRef;
  /** The list loaded and holds no match for `prefill`. */
  onPrefillMissed?: () => void;
  /** Start expanded, for a host where the picker IS the surface. */
  defaultOpen?: boolean;
  /**
   * 'floating' portals the panel to document.body beside the trigger. 'inline' renders it in
   * flow with NO trigger (so pair it with `defaultOpen`). 'flat' is inline with no box of its own.
   */
  layout?: 'floating' | 'inline' | 'flat';
  /** No search field and every model listed, for a list that is always short. */
  hideSearch?: boolean;
  /** Overrides the trigger's `bg-well border-edge`; '' falls back to the shared FIELD default. */
  triggerClassName?: string;
  /** When set, a `clearLabel` row is pinned first; picking it calls `onClear` and closes. */
  onClear?: () => void;
  clearLabel?: string;
}) {
  // WHY: the app's own engine can only be offered where this screen says `nativeSessions`
  // (over remote access, the computer's version decides); otherwise a pick silently does nothing.
  const includeNative = includeNativeWanted && (runsOn === 'host' || getCapabilities().nativeSessions);
  const includeTerminal = !!terminal;
  // What is picked, the terminal included.
  const shown: RowChoice | null = terminal?.selected ? { runtime: 'shell' } : value;
  const nativeHiddenHere = includeNativeWanted && !includeNative;
  const [providers, setProviders] = useState<ProviderRow[]>([]);
  const [catalog, setCatalog] = useState<CatalogRow[]>([]);
  // Live sign-in. Unknown counts as yes: the list must never invent a problem.
  const { status: claudeStatus } = useClaudeStatus();
  const [loaded, setLoaded] = useState(false);
  const [open, setOpen] = useState(defaultOpen);
  const [search, setSearch] = useState('');
  const [filterOpen, setFilterOpen] = useState(false);
  const [sources, setSources] = useState<Set<string>>(new Set());
  const [localOnly, setLocalOnly] = useState(false);
  const [favorites, setFavorites] = useState<Set<string>>(loadFavorites);
  const [recent, setRecent] = useState<string[]>(loadRecent);
  // WHY re-read on open: a settings toggle can change this while the picker stays mounted.
  const readRecommendedHidden = () => {
    try { return localStorage.getItem(RECOMMENDED_MODELS_HIDDEN_KEY) === '1'; } catch { return false; }
  };
  const [recommendedHidden, setRecommendedHidden] = useState(readRecommendedHidden);
  const [freeformFor, setFreeformFor] = useState<string | null>(null);
  const [freeformText, setFreeformText] = useState('');

  // The prefill auto-select runs at most once per mount.
  const prefillAppliedRef = useRef(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLDivElement>(null);
  const filterPopRef = useRef<HTMLDivElement>(null);
  // The list div that scrolls (not the outer panel); the reveal window measures against it.
  const listRef = useRef<HTMLDivElement>(null);
  // Feeds the CSS edge fade on browsers without scroll-driven animations.
  useScrollFade(listRef);
  const flat = layout === 'flat';
  const embedded = layout === 'inline' || flat;
  const [panelPos, setPanelPos] = useState<{ top?: number; bottom?: number; left: number; width: number; maxHeight: number } | null>(null);
  const [filterPos, setFilterPos] = useState<{ top: number; left: number } | null>(null);

  const FILTER_W = 264;

  // Anchor beside the trigger (below if it fits, else above), centred, clamped to the viewport.
  const measure = useCallback(() => {
    // The filter popover is portaled because `.layer-surface` clips overflow. Positioned BEFORE
    // the trigger check: 'inline' has no trigger and still needs it.
    const pill = pillRef.current?.getBoundingClientRect();
    if (pill) {
      setFilterPos({
        top: pill.bottom + 8,
        left: Math.max(8, Math.min(pill.right - FILTER_W, window.innerWidth - FILTER_W - 8)),
      });
    }
    const el = triggerRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const gap = 4;
    const edge = 8;
    // WHY Math.min: a viewport narrower than 320px + gutters (the buddy chat window) must not clip the panel.
    const width = Math.min(Math.max(r.width, 320), window.innerWidth - edge * 2);
    const centred = r.left + r.width / 2 - width / 2;
    // WHY visualViewport: on a phone the keyboard does not resize the page, so innerHeight
    // would place the panel behind the keyboard.
    const vv = window.visualViewport;
    const visibleBottom = vv ? Math.min(window.innerHeight, vv.offsetTop + vv.height) : window.innerHeight;
    const spaceBelow = visibleBottom - r.bottom - edge;
    const spaceAbove = r.top - edge;
    const opensUpward = spaceBelow < 180 && spaceAbove > spaceBelow;
    setPanelPos({
      // WHY: near the bottom of a short window, open upward rather than clip the list.
      ...(opensUpward ? { bottom: window.innerHeight - r.top + gap } : { top: r.bottom + gap }),
      left: Math.max(edge, Math.min(centred, window.innerWidth - width - edge)),
      width,
      maxHeight: Math.max(180, (opensUpward ? spaceAbove : spaceBelow) - gap),
    });
  }, []);

  /**
   * The list is re-fetched on each open and when a local download finishes (`reload`), so a
   * model added while the menu stays open shows up. `engine.onModelsChanged` is not usable:
   * nothing sends it, and the engine is not running during a download.
   */
  const [reload, setReload] = useState(0);
  const everLoadedRef = useRef(false);

  // "Check for new models" is hidden where the call cannot work (no bridge method, or an older
  // paired computer): never a button that does nothing.
  const [refreshUnsupported, setRefreshUnsupported] = useState(false);
  const canRefresh = !refreshUnsupported && typeof window.claude?.providers?.refreshCatalog === 'function';
  type RefreshState = { kind: 'idle' } | { kind: 'running' } | { kind: 'done'; added: number } | { kind: 'failed'; failed: string[] };
  const [refreshState, setRefreshState] = useState<RefreshState>({ kind: 'idle' });
  const refreshModelList = useCallback(async () => {
    const run = window.claude?.providers?.refreshCatalog;
    if (typeof run !== 'function') return;
    setRefreshState({ kind: 'running' });
    try {
      const res = await run();
      // A failed source keeps its old list, so re-read either way and then say what failed.
      setReload((n) => n + 1);
      setRefreshState(res.failed.length ? { kind: 'failed', failed: res.failed } : { kind: 'done', added: res.added });
    } catch (e) {
      if ((e as { code?: unknown } | null)?.code === 'REMOTE_UNSUPPORTED') {
        setRefreshUnsupported(true);
        setRefreshState({ kind: 'idle' });
        setReload((n) => n + 1);
        return;
      }
      // Which source failed is unknown here: never invent one.
      setRefreshState({ kind: 'failed', failed: ['the model lists'] });
    }
  }, []);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    const off = window.claude?.models?.onDownloadProgress?.((p: { state?: string }) => {
      if (p?.state === 'done') setReload((n) => n + 1);
    });
    return () => { off?.(); };
  }, []);

  // A remote reconnect refetches even while closed: a request lost in a drop leaves the list empty.
  const reconnectReloadRef = useRef(false);
  const staleLoadRef = useRef(false);
  useOnRemoteReconnect(() => { reconnectReloadRef.current = true; setReload((n) => n + 1); });
  // A closed list re-reads when it next opens anyway.
  useOnWindowFocus(() => { if (open) setReload((n) => n + 1); });

  useEffect(() => {
    // The first fetch runs while closed (the trigger needs the model's name); after that only an
    // open, a finished download or a reconnect refetches. WHY staleLoadRef: a fetch cancelled by
    // closing the panel must be redone.
    if (everLoadedRef.current && !open && !reconnectReloadRef.current && !staleLoadRef.current) return;
    reconnectReloadRef.current = false;
    staleLoadRef.current = false;
    let settled = false;
    everLoadedRef.current = true;
    let cancelled = false;
    // WHY no per-call `.catch(() => [])`: a failed load would read as "no providers set up".
    // Rows from an earlier load stay.
    Promise.all([
      window.claude.providers.list(),
      // Only an open picker, or one already on an Antigravity model, is worth starting Antigravity for.
      window.claude.providers.catalog(includeAntigravity && (open || value?.runtime === 'antigravity') ? { antigravity: true } : undefined),
    ]).then(([list, cat]: [any, any]) => {
      if (cancelled) return;
      settled = true;
      const providerRows: ProviderRow[] = Array.isArray(list) ? list : [];
      const catalogRows: CatalogRow[] = Array.isArray(cat) ? cat : [];
      setProviders(providerRows);
      setCatalog(catalogRows);
      setLoadError(null);
      setLoaded(true);

      if (includeNative && prefill && !prefillAppliedRef.current && !value) {
        const match = catalogRows.find((m) => {
          const p = providerRows.find((row) => row.id === m.providerId);
          return !!p && p.type === prefill.providerType && m.id === prefill.modelId;
        });
        if (match) {
          prefillAppliedRef.current = true;
          const prov = providerRows.find((row) => row.id === match.providerId);
          onSelect(
            { runtime: 'native', providerId: match.providerId, modelId: match.id },
            { provider: prov?.label ?? match.providerId, model: match.label ?? match.id },
          );
        } else {
          onPrefillMissed?.();
        }
      }
    }).catch((e: unknown) => {
      if (!cancelled) { settled = true; setLoadError(plainMessage(e)); }
      setLoaded(true);
    });
    return () => { cancelled = true; if (!settled) staleLoadRef.current = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, reload]);

  // Each open starts on the favourites view, not a stale search.
  useEffect(() => {
    if (open) {
      setSearch(''); setFilterOpen(false); setFreeformFor(null);
      setRecommendedHidden(readRecommendedHidden());
      setRecent(loadRecent());
    }
  }, [open]);
  // A finished check belongs to the search it ran on; a new search offers it again.
  useEffect(() => {
    setRefreshState((s) => (s.kind === 'done' || s.kind === 'failed' ? { kind: 'idle' } : s));
  }, [search, open]);

  // ESC closes the filter first, then the panel. 'inline' has no closed state, so there ESC
  // otherwise reaches the host dialog.
  useEscClose(open && (!embedded || filterOpen), useCallback(() => {
    if (filterOpen) setFilterOpen(false); else { setOpen(false); triggerRef.current?.focus(); }
  }, [filterOpen]));

  // Opening the list puts the keyboard in its search box, once per open. Never where that would raise an
  // on-screen keyboard over the list (as CommandDrawer), nor in a picker that sits open inside a settings row.
  const searchFocused = useRef(false);
  const panelUp = open && (flat || (!embedded && !!panelPos));
  useEffect(() => {
    if (!panelUp) { searchFocused.current = false; return; }
    if (searchFocused.current || prefersTouchInput()) return;
    searchFocused.current = true;
    pillRef.current?.querySelector('input')?.focus({ preventScroll: true });
  }, [panelUp]);

  useLayoutEffect(() => { if (open) measure(); }, [open, measure]);
  useLayoutEffect(() => { if (open && filterOpen) measure(); }, [open, filterOpen, measure]);
  useEffect(() => {
    if (!open) return;
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    // The keyboard resizes only the visual viewport, and its height arrives late: measure twice.
    const vv = window.visualViewport;
    let later: ReturnType<typeof setTimeout>[] = [];
    const onVv = () => { measure(); later.forEach(clearTimeout); later = [setTimeout(measure, 150), setTimeout(measure, 450)]; };
    vv?.addEventListener('resize', onVv);
    return () => {
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
      vv?.removeEventListener('resize', onVv);
      later.forEach(clearTimeout);
    };
  }, [open, measure]);

  useEffect(() => {
    // WHY not in 'inline': closing on outside press collapses the dialog under the pointer and
    // swallows the click on its other controls.
    if (!open) return;
    const inline = embedded;
    const onDown = (e: Event) => {
      const t = e.target as Node;
      if (triggerRef.current?.contains(t)) return;
      if (panelRef.current?.contains(t)) return;
      // The filter popover is portaled, so panelRef does not contain it.
      if (filterPopRef.current?.contains(t)) return;
      if (!inline) setOpen(false);
      setFilterOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('touchstart', onDown);
    };
  }, [open, layout]);

  const entries: Entry[] = useMemo(() => {
    const out: Entry[] = [];
    const data = { providers, catalog, claudeStatus };
    const claudeConnected = claudeStatus?.state === 'signed-in';
    if (includeClaude) {
      for (const m of CLAUDE_MODELS) {
        const choice: ModelChoice = { runtime: 'claude', alias: m.alias };
        out.push({
          key: choiceKey(choice), label: m.label, choice,
          sourceId: CLAUDE_SOURCE, sourceLabel: 'Claude Code', local: false,
          unavailable: unavailableReason(choice, data) ?? undefined,
          // The Claude Code band: availability decides greyed vs pickable per row.
          band: BAND_CLAUDE,
        });
      }
    }
    // Every provider, not just ready ones: unready models are listed greyed, with what unlocks them.
    for (const p of includeNative ? providers : []) {
      for (const m of catalog.filter((c) => c.providerId === p.id)) {
        const choice: ModelChoice = { runtime: 'native', providerId: p.id, modelId: m.id };
        const banded = bandFor(m.id, p.type, claudeConnected, { catalog, providers });
        out.push({
          key: choiceKey(choice), label: m.label, choice,
          sourceId: p.id, sourceLabel: p.label, local: p.type === 'local-engine',
          providerType: p.type,
          unavailable: unavailableReason(choice, data) ?? undefined,
          needsApiKey: nativeChoiceNeedsApiKey(choice, data),
          ...(banded ? { band: banded.band } : {}),
        });
      }
    }
    if (includeAntigravity) {
      // One row per agy model FAMILY (effort is chosen in the chat), agy's names and order. With no
      // list yet, one stand-in row means agy's default. Unknown state is never greyed.
      const agyRows = catalog.filter((c) => c.providerId === 'antigravity');
      for (const m of agyRows.length ? agyRows : [{ id: '', providerId: 'antigravity', label: 'Antigravity' } as CatalogRow]) {
        const choice: ModelChoice = m.id ? { runtime: 'antigravity', modelId: m.id } : { runtime: 'antigravity' };
        out.push({
          key: choiceKey(choice), label: m.label, choice,
          sourceId: ANTIGRAVITY_SOURCE, sourceLabel: ANTIGRAVITY_SOURCE_LABEL, local: false, band: BAND_ANTIGRAVITY,
          unavailable: unavailableReason(choice, data) ?? undefined,
        });
      }
    }
    if (includeTerminal) {
      out.push({
        key: TERMINAL_SOURCE, label: 'Terminal', choice: { runtime: 'shell' },
        sourceId: TERMINAL_SOURCE, sourceLabel: TERMINAL_SOURCE_LABEL, local: false, band: BAND_TERMINAL,
      });
    }
    return out;
  }, [providers, catalog, includeClaude, includeNative, includeAntigravity, includeTerminal, claudeStatus]);

  // Not the terminal: it must not hide "Choose how answers are powered".
  const anyPickable = useMemo(() => entries.some((e) => !e.unavailable && e.choice.runtime !== 'shell'), [entries]);
  const downloading = useDownloadingModels(open && includeNative);
  /** A provider is ready but returned no models (offline setup). */
  const emptyProviders = useMemo(
    () => (includeNative ? providers.filter((p) => p.ready && p.type !== 'local-engine' && !catalog.some((c) => c.providerId === p.id)) : []),
    [providers, catalog, includeNative],
  );
  const keySavedNoModels = emptyProviders.length > 0;
  /** Set when every one of them is a model app on this computer: being online has nothing to do with it. */
  const emptyLocalApp = emptyProviders.every((p) => p.type === 'openai-compatible' && isLocalEndpoint(p.baseUrl)) ? emptyProviders[0] : undefined;

  // Only the computer's own connection check may blame the connection.
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    if (!open || anyPickable || !keySavedNoModels) return;
    let cancelled = false;
    void Promise.resolve(window.claude?.network?.check?.()).then(
      (r: { online?: boolean } | undefined) => { if (!cancelled) setOffline(r?.online === false); },
      () => { if (!cancelled) setOffline(false); },
    );
    return () => { cancelled = true; };
  }, [open, anyPickable, keySavedNoModels, reload]);

  /** Ready or not, so the filter chips can reach a greyed source. */
  const listedProviders = useMemo(
    () => (includeNative ? providers.filter((p) => catalog.some((c) => c.providerId === p.id)) : []),
    [providers, catalog, includeNative],
  );

  const readyProviders = useMemo(
    () => (includeNative ? providers.filter((p) => p.ready) : []),
    [providers, includeNative],
  );

  /** Providers with an empty catalog that accept a typed model id: they get a "type a name" row. */
  const freeformProviders = useMemo(
    () => readyProviders.filter((p) => p.type === 'openai-compatible'
      && !catalog.some((c) => c.providerId === p.id)),
    [readyProviders, catalog],
  );

  const q = search.trim().toLowerCase();
  const searching = q.length > 0 || hideSearch;

  // `loaded` so an empty catalog mid-fetch does not fire the no-local-model tip.
  const hasLocal = entries.some((e) => e.local);
  useEffect(() => { if (open && loaded && !hasLocal) triggerTip('local-models'); }, [open, loaded, hasLocal]);

  // WHY a filter chip widens the pool: filtering only favourites hid providers never starred.
  const activeFilter = localOnly || sources.size > 0;

  const rows = useMemo(() => {
    const added = new Set(providers.filter((p) => (p.type === 'openai-compatible' || isDirectProvider(p.type))
      && catalog.filter((c) => c.providerId === p.id).length <= ADDED_SERVICE_LISTED_MAX).map((p) => p.id));
    // The terminal is not a recommendation, so hiding those keeps it.
    const byDefault = (e: Entry) => favorites.has(e.key) || downloadedHere(e) || e.choice.runtime === 'shell'
      || (added.has(e.sourceId) && !e.unavailable)
      || (e.band !== undefined && !recommendedHidden) || (recent.includes(e.key) && !e.unavailable);
    // Where none of those can be used, the models that can are listed too: never only greyed rows, or none with
    // nothing picked, while one works. A list emptied by hiding recommendations stays as asked.
    const offered = entries.filter((e) => byDefault(e) && e.choice.runtime !== 'shell');
    const noneUsable = offered.every((e) => e.unavailable) && (offered.length > 0 || (!shown && !recommendedHidden));
    const pool = (searching || activeFilter)
      ? entries
      : entries.filter((e) => byDefault(e) || (noneUsable && !e.unavailable));
    const filtered = pool.filter((e) => {
      if (localOnly && !e.local) return false;
      if (sources.size && !sources.has(e.sourceId)) return false;
      if (!matchesQuery(q, e.label, e.sourceLabel)) return false;
      return true;
    });
    // Favourites, then models downloaded here or used lately, then bands in order. A row a band already shows
    // stays in its band.
    const usedLately = (e: Entry) => recent.includes(e.key) && !e.unavailable && (e.band === undefined || recommendedHidden);
    const rank = (e: Entry) => (favorites.has(e.key) ? 0 : downloadedHere(e) || usedLately(e) ? 1 : 2);
    const sorted = filtered.slice().sort((a, b) => {
      const byRank = rank(a) - rank(b);
      if (byRank !== 0) return byRank;
      // Models with no band sit above the terminal, never below it.
      return (a.band ?? BAND_TERMINAL - 0.5) - (b.band ?? BAND_TERMINAL - 0.5);
    });
    // The chosen model leads its own list, even one nothing else would put there. AFTER the band
    // sort so it leads the whole list; skipped while searching.
    let ordered = sorted;
    if (!searching && shown && shown.runtime !== 'shell') {
      const currentKey = choiceKey(shown);
      const hit = entries.find((e) => e.key === currentKey);
      if (hit && (!localOnly || hit.local) && (!sources.size || sources.has(hit.sourceId))) {
        ordered = [hit, ...sorted.filter((e) => e.key !== currentKey)];
      }
    }
    return [
      ...ordered.filter((e) => e.unavailable === undefined),
      ...ordered.filter((e) => e.unavailable !== undefined),
    ];
  }, [entries, providers, catalog, favorites, recent, searching, localOnly, sources, q, value, terminal?.selected, recommendedHidden]);

  // WHY: reset on the query VALUES, not `rows` identity, so starring a row mid-scroll does not
  // collapse the window.
  const resetKey = useMemo(
    () => JSON.stringify([q, [...sources].sort(), localOnly]),
    [q, sources, localOnly],
  );
  const { visible: visibleRows, hasMore, sentinelRef } =
    useChunkedReveal(rows, { resetKey, rootRef: listRef, active: open });

  const toggleFavorite = (key: string) => {
    setFavorites((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      saveFavorites(next);
      return next;
    });
  };

  const activeFilters = (sources.size ? 1 : 0) + (localOnly ? 1 : 0);

  const currentLabel = useMemo(() => {
    if (terminal?.selected) return `Terminal · ${TERMINAL_SOURCE_LABEL}`;
    if (!value) return emptyLabel;
    // No model chosen means Antigravity's default: name it rather than the bare "Antigravity".
    if (value.runtime === 'antigravity' && !value.modelId) {
      const own = catalog.find((m) => m.providerId === 'antigravity' && m.agy?.current);
      const listed = own && entries.find((e) => e.key === choiceKey({ runtime: 'antigravity', modelId: own.id }));
      if (listed) return `${listed.label} · ${listed.sourceLabel}`;
      // Where Antigravity is not offered (signed out), the saved list still names its default.
      if (own) return `${own.label} · ${ANTIGRAVITY_SOURCE_LABEL}`;
    }
    const hit = entries.find((e) => e.key === choiceKey(value));
    if (hit) return `${hit.label} · ${hit.sourceLabel}`;
    // A binding with no catalog row yet (or a typed id) still needs a truthful label.
    if (value.runtime === 'claude') return value.alias;
    // The catalog's name, never agy's raw id.
    if (value.runtime === 'antigravity') {
      const known = value.modelId ? catalog.find((m) => m.providerId === 'antigravity' && m.id === value.modelId) : undefined;
      return known ? `${known.label} · ${ANTIGRAVITY_SOURCE_LABEL}` : 'Antigravity';
    }
    // A provider saved with no model yet is no choice, not a blank one.
    if (!value.modelId) return emptyLabel;
    // A saved model this screen hides still shows its friendly name.
    const row = catalog.find((m) => m.id === value.modelId && m.providerId === value.providerId);
    const prov = providers.find((p) => p.id === value.providerId);
    return row ? `${row.label}${prov ? ` · ${prov.label}` : ''}` : value.modelId;
  }, [value, terminal?.selected, entries, emptyLabel, catalog, providers]);

  const pick = (c: RowChoice, label?: { provider: string; model: string }) => {
    if (c.runtime === 'shell') terminal?.onSelect();
    else {
      onSelect(c, label);
      setRecent(rememberRecent(choiceKey(c), ...(value ? [choiceKey(value)] : [])));
    }
    // The pressed row is about to vanish.
    if (!lastInputWasPointer()) triggerRef.current?.focus();
    setOpen(false); setFilterOpen(false);
  };

  /** From `value`, not `entries`: there is no row before the catalog loads or for a typed id. */
  const currentBrand = useMemo(() => {
    if (!value || terminal?.selected) return null;
    if (value.runtime === 'claude') return { icon: 'claudecode' as ProviderIconKey, color: 'var(--brand-claude)' };
    if (value.runtime === 'antigravity') return { icon: ANTIGRAVITY_BRAND.icon as ProviderIconKey, color: ANTIGRAVITY_BRAND.color };
    const providerType = providers.find((p) => p.id === value.providerId)?.type;
    const b = resolveModelBrand(value.modelId, providerType);
    return b ? { icon: b.icon, color: b.color } : null;
  }, [value, terminal?.selected, providers]);

  const row = (e: Entry) => {
    const selected = !!shown && choiceKey(shown) === e.key && !e.unavailable;
    const fav = favorites.has(e.key);
    const brand = brandForEntry(e);
    // On the accent fill the mark uses currentColor: brand colour can fail contrast on a
    // theme-authored accent. Only marks carry brand colour; names stay in the text colour.
    const markColor = selected && !flat ? undefined : brand?.color;
    return (
      // Outer div keeps the row margin; the inner one carries the fill, so it covers the star column.
      <div key={e.key} className={`group/model flex items-center ${flat ? '' : 'px-2'}`}>
        {/* Hover shades this same box, so hover and selected have one shape. */}
        <div className={`flex-1 min-w-0 flex items-center gap-1 rounded-md transition-colors ${selected ? (flat ? 'bg-accent/15' : 'bg-accent') : e.unavailable ? '' : 'hover:bg-inset'}`}>
          <Tooltip text={e.unavailable ? `${e.label} · ${e.sourceLabel} — ${e.unavailable}` : ''}>
          <button
            type="button"
            disabled={!!e.unavailable}
            onClick={() => pick(e.choice, { provider: e.sourceLabel, model: e.label })}
            aria-pressed={selected}
            className={`flex-1 min-w-0 text-left text-xs rounded px-2 py-2 transition-colors flex items-center gap-2 ${
              e.unavailable
                ? 'text-fg-faint cursor-default'
                : selected ? (flat ? 'text-fg font-medium' : 'text-on-accent font-medium') : 'text-fg-2'
            }`}
          >
            {/* Fixed width even with no mark, so names line up. */}
            <span
              className={`w-3.25 shrink-0 inline-flex items-center justify-center ${e.unavailable ? 'opacity-45' : ''}`}
              style={markColor ? { color: markColor } : undefined}
            >
              {brand?.icon
                ? <ProviderIcon icon={brand.icon} size={13} />
                : e.choice.runtime === 'shell' ? <TerminalIcon className="w-3 h-3" />
                : <ModelIcon className="w-3 h-3 opacity-40" />}
            </span>
            <span className="truncate block min-w-0">
              {e.label}
              <span className={selected && !flat ? 'opacity-70' : 'text-fg-muted'}> · {e.sourceLabel}</span>
            </span>
          </button>
          </Tooltip>
          {/* Outside the row button (buttons cannot nest), so a reason with a fix can be its own control. */}
          {e.unavailable && (() => {
            // Claude Code installs on demand: its greyed rows link to the Claude card that has Install.
            const install = !e.needsApiKey && e.sourceId === CLAUDE_SOURCE && claudeStatus?.state === 'not-installed';
            const label = e.needsApiKey ? `Add an API key for ${e.sourceLabel}`
              : install ? 'Install Claude Code'
              // Both are fixed on that provider's card in Cloud providers.
              : e.unavailable === 'Sign in to use' || e.unavailable === 'Antigravity not installed' ? `${e.sourceLabel}: ${e.unavailable}`
              : null;
            if (!label) return <span className="ml-auto shrink-0 pl-2 text-3xs text-fg-faint">{e.unavailable}</span>;
            return (
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  if (onManageModels) onManageModels();
                  else window.dispatchEvent(new CustomEvent('youcoded:open-model-providers'));
                }}
                aria-label={label}
                className="ml-auto shrink-0 pl-2 pr-1 text-3xs text-fg-faint hover:text-fg-2 hover:underline focus-visible:underline transition-colors coarse-hit"
              >
                {install ? 'Install Claude Code' : e.unavailable}
              </button>
            );
          })()}
          {/* touch-reveal + coarse-hit: hover does not exist on touch. On-accent colour when selected,
              for the same contrast reason as the mark. */}
          <Tooltip text={fav ? 'Remove from favourites' : 'Add to favourites'}>
          <button
            type="button"
            onClick={() => toggleFavorite(e.key)}
            aria-pressed={fav}
            aria-label={fav ? `Unfavourite ${e.label}` : `Favourite ${e.label}`}
            className={`shrink-0 w-6 h-6 mr-1 rounded inline-flex items-center justify-center transition-opacity coarse-hit touch-reveal ${
              selected && !flat
                ? 'text-on-accent opacity-100'
                : fav
                  ? 'text-accent opacity-100'
                  : 'text-fg-faint opacity-0 group-hover/model:opacity-100 hover:text-fg-2'
            }`}
          >
            <StarGlyph filled={fav} />
          </button>
          </Tooltip>
        </div>
      </div>
    );
  };

  return (
    <div className="relative">
      {/* No trigger in the embedded layouts: there is no closed state to collapse to. */}
      {!embedded && (
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="listbox"
        aria-expanded={open}
        // The host's <label> is not associated with this button, so name it here.
        aria-label={`Model: ${currentLabel}`}
        // `bg-well border-edge`: hosts put this on a `bg-inset` card, where the shared field fill is
        // invisible. `triggerClassName` opts back out.
        className={fieldClasses('sm', `w-full text-left truncate flex items-center gap-1.5 justify-between ${triggerClassName ?? 'bg-well border-edge'} ${FIELD_TRIGGER_STATES}`)}
      >
        {/* The same mark the status-bar chip shows. */}
        <span className="w-3 h-3 shrink-0 inline-flex items-center justify-center" style={currentBrand ? { color: currentBrand.color } : undefined}>
          {currentBrand?.icon
            ? <ProviderIcon icon={currentBrand.icon} size={12} />
            : terminal?.selected ? <TerminalIcon className="w-3 h-3 text-fg-muted" />
            : <ModelIcon className="w-3 h-3 text-fg-muted" />}
        </span>
        <span className={`flex-1 truncate ${shown ? '' : 'text-fg-muted'}`}>{currentLabel}</span>
        <svg className={`w-3 h-3 shrink-0 text-fg-faint transition-transform ${open ? 'rotate-180' : ''}`}
          fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
        </svg>
      </button>
      )}

      {open && (() => {
        const panelBody = (
          <>
            {!hideSearch && <div className={flat ? 'pb-2' : 'p-2 border-b border-edge-dim'}>
              <SearchFilterPill
                ref={pillRef}
                value={search}
                onChange={setSearch}
                placeholder="Search all models…"
                inputAriaLabel="Search all models"
                activeFilters={activeFilters}
                filterOpen={filterOpen}
                onToggleFilter={() => setFilterOpen((f) => !f)}
              />
            </div>}

            <div
              ref={listRef}
              // overflow-x-hidden + touch-pan-y: overflow-y alone still scrolls sideways on iOS.
              className={flat ? 'scroll-mask overflow-y-auto overflow-x-hidden touch-pan-y scrollbar-none min-h-0 overscroll-contain' : 'scroll-mask flex-1 min-h-0 overflow-y-auto overflow-x-hidden touch-pan-y py-1.5'}
              // Six and a half rows, so a cut-off row says "more below".
              style={flat ? { maxHeight: 238 } : undefined}
            >
              {!loaded ? (
                <p className="text-xs text-fg-muted text-center py-4">Loading…</p>
              ) : (
                <>
                  {/* Nothing here can run. A failed load is checked FIRST: only a load that worked may say no
                      providers are set up. */}
                  {!anyPickable && loadError && (
                    <div className="px-4 py-3">
                      <ErrorState variant="inline" message={`Couldn't load your models: ${loadError}`} onRetry={() => setReload((n) => n + 1)} />
                    </div>
                  )}
                  {!anyPickable && !loadError && nativeHiddenHere && !includeClaude && (
                    <div className="px-4 py-4 text-center">
                      <p className="text-xs text-fg-muted leading-relaxed">These models can only be chosen on your computer.</p>
                    </div>
                  )}
                  {/* A ready provider with no models: the key is saved, the list did not arrive. */}
                  {!anyPickable && !loadError && !(nativeHiddenHere && !includeClaude) && keySavedNoModels && (
                    <div className="px-4 py-4 text-center space-y-2.5">
                      <p className="text-xs text-fg-muted leading-relaxed">
                        {emptyLocalApp
                          ? `No models from ${emptyLocalApp.label}. Check that it is running and has a model downloaded.`
                          : `Your provider is saved, but its list of models could not be loaded.${offline ? ' Models load when you are back online.' : ''}`}
                      </p>
                      <Button variant="secondary" size="sm" disabled={refreshState.kind === 'running'}
                        onClick={() => { if (canRefresh) void refreshModelList(); else setReload((n) => n + 1); }}>Try again</Button>
                    </div>
                  )}
                  {!anyPickable && !loadError && !(nativeHiddenHere && !includeClaude) && !keySavedNoModels && downloading.length === 0 && (
                    <ChooseHowPowered onChoose={(page) => {
                      setOpen(false);
                      if (onManageModels) onManageModels(page);
                      else openModelSettings(page);
                    }} />
                  )}
                  {onClear && (
                    <div className="group/model flex items-center px-2">
                      <div className={`flex-1 min-w-0 flex items-center gap-1 rounded-md transition-colors ${!value ? 'bg-accent' : 'hover:bg-inset'}`}>
                        <button
                          type="button"
                          onClick={() => { onClear(); setOpen(false); setFilterOpen(false); }}
                          aria-pressed={!value}
                          className={`flex-1 min-w-0 text-left text-xs rounded px-2 py-2 transition-colors flex items-center gap-2 ${!value ? 'text-on-accent font-medium' : 'text-fg-2'}`}
                        >
                          <span className="w-3.25 shrink-0" />
                          <span className="truncate block min-w-0">{clearLabel}</span>
                        </button>
                      </div>
                    </div>
                  )}
                  {/* Not choosable yet, so plain rows, above the models that are. */}
                  {downloading.filter((d) => !q || d.name.toLowerCase().includes(q)).map((d) => (
                    <div key={d.id} className={`flex items-center gap-2 py-2 text-xs text-fg-faint ${flat ? 'px-2' : 'px-4'}`}>
                      <span className="w-3.25 shrink-0 inline-flex items-center justify-center"><ModelIcon className="w-3 h-3 opacity-40" /></span>
                      <span className="truncate min-w-0">{d.name}</span>
                      <span className="ml-auto shrink-0 pl-2 text-3xs text-fg-muted">Downloading {d.percent}%</span>
                    </div>
                  ))}
                  {/* Only where a chat's model is chosen, on the computer that runs those programs. */}
                  {onManageModels && includeNative && getCapabilities().openInOs && agentSearched(q) && (
                    <div className="px-4 py-2 flex items-center gap-2 text-xs text-fg-dim">
                      <span className="flex-1 min-w-0">Looking for the {agentSearched(q)} program? Your assistant can hand it tasks.</span>
                      <Button variant="secondary" size="sm" onClick={() => { setOpen(false); showOtherAgents(); }}>Set up</Button>
                    </div>
                  )}
                  {visibleRows.map(row)}
                  {/* Rendered only while rows remain, so the observer is torn down once the list is whole. */}
                  {hasMore && <div ref={sentinelRef} aria-hidden className="h-px" />}

                  {/* Freeform providers while searching, or when they are the only way to pick; they cannot be favourited. */}
                  {(searching || !anyPickable) && freeformProviders
                    .filter((p) => !sources.size || sources.has(p.id))
                    .filter((p) => matchesQuery(q, p.label) || !rows.length)
                    .map((p) => (
                      <div key={p.id} className="px-4 py-1.5">
                        {freeformFor === p.id ? (
                          <input
                            autoFocus
                            value={freeformText}
                            placeholder={`Model name for ${p.label}`}
                            aria-label={`Model name for ${p.label}`}
                            onChange={(e) => setFreeformText(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                const id2 = freeformText.trim();
                                if (id2) pick({ runtime: 'native', providerId: p.id, modelId: id2 }, { provider: p.label, model: id2 });
                                setFreeformFor(null);
                              }
                              if (e.key === 'Escape') { setFreeformFor(null); setFreeformText(''); }
                            }}
                            className="w-full bg-inset border border-edge rounded px-2 py-1.5 text-xs text-fg outline-none focus:border-accent"
                          />
                        ) : (
                          <button
                            type="button"
                            onClick={() => { setFreeformFor(p.id); setFreeformText(''); }}
                            className="w-full text-left text-xs rounded px-2 py-1.5 border border-dashed border-edge-dim text-fg-muted hover:text-fg hover:border-edge transition-colors"
                          >
                            Type a model name… · {p.label}
                          </button>
                        )}
                      </div>
                    ))}

                  {rows.length === 0 && anyPickable && (searching && !hideSearch && canRefresh ? (
                    // Lists are fetched once a day, so offer a refresh: a newly released model may be missing.
                    <div className="px-3 py-4 flex flex-col items-center gap-2.5 text-center">
                      <p className="text-sm text-fg leading-relaxed">
                        {refreshState.kind === 'done'
                          ? (refreshState.added > 0
                            ? `The model list is updated, but nothing matches “${search.trim()}”.`
                            : `The model list is up to date. Nothing matches “${search.trim()}”.`)
                          : `No models match “${search.trim()}”.`}
                      </p>
                      {refreshState.kind === 'failed' ? (
                        <ErrorState variant="inline"
                          message={`Couldn't reach ${refreshState.failed.join(' and ')} to check for new models. Your current list is unchanged.`}
                          onRetry={() => void refreshModelList()} />
                      ) : refreshState.kind !== 'done' && (
                        <Button variant="secondary" size="sm" disabled={refreshState.kind === 'running'}
                          onClick={() => void refreshModelList()}>
                          {refreshState.kind === 'running' ? 'Checking for new models…' : 'Check for new models'}
                        </Button>
                      )}
                    </div>
                  ) : (
                    <p className="text-xs text-fg-muted text-center py-4 px-4 leading-relaxed">
                      {/* With a chip active the pool is the whole catalogue, so empty means the filters matched nothing. */}
                      {searching || activeFilter
                        ? 'No models match.'
                        : 'No favorites yet. Search for a model, then star it to keep it here.'}
                    </p>
                  ))}
                </>
              )}
              {/* In 'flat' this is the last row of the scroll list, so it waits until every row is drawn. */}
              {onManageModels && flat && !hasMore && (
                <button
                  type="button"
                  onClick={() => { setOpen(false); onManageModels(); }}
                  className="w-full text-left text-xs rounded-md px-2 py-2 flex items-center gap-2 text-fg-muted hover:bg-inset hover:text-fg transition-colors"
                >
                  <span className="w-3.25 shrink-0 inline-flex items-center justify-center"><ModelIcon className="w-3 h-3" /></span>
                  Manage models and providers…
                </button>
              )}
            </div>

            {/* Pinned outside the scroll area. */}
            {onManageModels && !flat && (
              <div className="border-t border-edge shrink-0">
                <button
                  type="button"
                  onClick={() => { setOpen(false); onManageModels(); }}
                  className="w-full px-2.5 py-2 text-xs text-fg-dim hover:bg-inset hover:text-fg transition-colors flex items-center justify-center gap-1.5"
                >
                  Manage models and providers…
                </button>
              </div>
            )}
          </>
        );

        if (flat) return <div ref={panelRef} className="flex flex-col">{panelBody}</div>;
        return layout === 'inline' ? (
          // In flow: pushes the host's content down. No portal marker needed, it is a normal descendant.
          <div
            ref={panelRef}
            className="layer-surface mt-1.5 flex flex-col overflow-hidden rounded-md"
            style={{ maxHeight: 320 }}
          >
            {panelBody}
          </div>
        ) : panelPos && createPortal(
          <div
            ref={panelRef}
            // Host menus' outside-click checks look for this marker; contains() cannot see a portal.
            data-model-picker-portal=""
            className="layer-surface fixed flex flex-col overflow-hidden"
            style={{
              top: panelPos.top, bottom: panelPos.bottom, left: panelPos.left, width: panelPos.width,
              maxHeight: panelPos.maxHeight, zIndex: POPOVER_Z,
              animation: 'dropdown-in 120ms cubic-bezier(0.16, 1, 0.3, 1) both',
            }}
          >
            {panelBody}
          </div>,
          document.body,
        );
      })()}
      {open && filterOpen && filterPos && createPortal(
        <div
          ref={filterPopRef}
          // Second portal, same marker.
          data-model-picker-portal=""
          // Portaled out of the panel (`.layer-surface` clips overflow), one z-step above it.
          className="layer-surface fixed p-3 flex flex-col gap-3"
          style={{ top: filterPos.top, left: filterPos.left, width: FILTER_W, zIndex: POPOVER_Z + 1 }}
        >
          <Group label="Source">
            {includeClaude && (
              <Chip
                active={sources.has(CLAUDE_SOURCE)}
                onClick={() => setSources((prev) => {
                  const n = new Set(prev);
                  if (n.has(CLAUDE_SOURCE)) n.delete(CLAUDE_SOURCE); else n.add(CLAUDE_SOURCE);
                  return n;
                })}
              >Claude Code</Chip>
            )}
            {includeAntigravity && (
              <Chip
                active={sources.has(ANTIGRAVITY_SOURCE)}
                onClick={() => setSources((prev) => {
                  const n = new Set(prev);
                  if (n.has(ANTIGRAVITY_SOURCE)) n.delete(ANTIGRAVITY_SOURCE); else n.add(ANTIGRAVITY_SOURCE);
                  return n;
                })}
              >Antigravity</Chip>
            )}
            {listedProviders.map((p) => (
              <Chip
                key={p.id}
                active={sources.has(p.id)}
                onClick={() => setSources((prev) => {
                  const n = new Set(prev);
                  if (n.has(p.id)) n.delete(p.id); else n.add(p.id);
                  return n;
                })}
              >{p.label}</Chip>
            ))}
          </Group>
          <Group label="Show">
            <Chip active={localOnly} onClick={() => setLocalOnly((v) => !v)}>
              Runs on this device
            </Chip>
          </Group>
          {activeFilters > 0 && (
            <Button
              variant="secondary"
              size="sm"
              className="self-start"
              onClick={() => { setSources(new Set()); setLocalOnly(false); }}
            >
              Clear filters
            </Button>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}
