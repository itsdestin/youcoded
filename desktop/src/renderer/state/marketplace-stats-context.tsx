// Live /stats (unauthenticated), cached per module for 5 minutes. Fetched only when a
// consumer asks, not on mount, so launch pays nothing.

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  createMarketplaceApiClient,
  MARKETPLACE_API_HOST,
  type StatsResponse,
} from "./marketplace-api-client";

const CACHE_MS = 5 * 60 * 1000; // 5 minutes

// ── Context shape ─────────────────────────────────────────────────────────────

interface Ctx {
  loading: boolean;
  plugins: StatsResponse["plugins"];
  themes: StatsResponse["themes"];
  /** Why the last read failed: a failure must not show as "No votes yet". */
  error: string | null;
  refresh(): Promise<void>;
  /** Writes a vote's fresh totals straight in: /stats is cached for 5 minutes, so refresh() cannot show them. */
  applyThumbs(pluginId: string, thumbsUp: number, thumbsDown: number): void;
  /** Start the first fetch if no consumer has asked yet. */
  ensureLoaded(): void;
}

const MarketplaceStatsContext = createContext<Ctx | null>(null);

// Module-level cache: survives a provider re-mount.

let cachedStats: { fetchedAt: number; value: StatsResponse } | null = null;

// ── Provider ──────────────────────────────────────────────────────────────────

export function MarketplaceStatsProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const [loading, setLoading] = useState(
    () => cachedStats == null || Date.now() - cachedStats.fetchedAt > CACHE_MS
  );
  const [plugins, setPlugins] = useState<Ctx["plugins"]>(
    cachedStats?.value.plugins ?? {}
  );
  const [themes, setThemes] = useState<Ctx["themes"]>(
    cachedStats?.value.themes ?? {}
  );

  const [error, setError] = useState<string | null>(null);

  const cancelledRef = useRef(false);
  useEffect(() => {
    cancelledRef.current = false;
    return () => {
      cancelledRef.current = true;
    };
  }, []);

  const fetchStats = useCallback(async (bypassCache: boolean) => {
    // Serve from cache unless bypassed
    if (
      !bypassCache &&
      cachedStats &&
      Date.now() - cachedStats.fetchedAt < CACHE_MS
    ) {
      if (cancelledRef.current) return;
      setPlugins(cachedStats.value.plugins);
      setThemes(cachedStats.value.themes);
      setLoading(false);
      return;
    }

    setLoading(true);

    const client = createMarketplaceApiClient({
      host: MARKETPLACE_API_HOST,
      getToken: () => null,
    });

    try {
      const stats = await client.getStats();
      // A proxy or captive portal can answer 200 with a non-JSON page, which reads as {}: reject
      // it so it is not cached.
      if (!stats || typeof stats.plugins !== "object" || !stats.plugins ||
          typeof stats.themes !== "object" || !stats.themes) {
        throw new Error("the community totals did not answer");
      }
      cachedStats = { fetchedAt: Date.now(), value: stats };
      if (cancelledRef.current) return;
      setPlugins(stats.plugins);
      setThemes(stats.themes);
      setError(null);
    } catch (err) {
      console.warn(
        "[marketplace-stats] fetch failed, using empty aggregates:",
        err
      );
      if (cancelledRef.current) return;
      // Totals already on screen stay; the failure is reported through `error`.
      setError(err instanceof Error && err.message ? err.message : 'the community totals did not answer');
    } finally {
      if (!cancelledRef.current) setLoading(false);
    }
  }, []);

  // Fetch on the first consumer, not on mount.
  const demanded = useRef(false);
  const ensureLoaded = useCallback(() => {
    if (demanded.current) return;
    demanded.current = true;
    void fetchStats(false);
  }, [fetchStats]);

  const refresh = useCallback(() => fetchStats(true), [fetchStats]);

  // Write through to the cache too, or a remount restores the old number.
  const applyThumbs = useCallback((pluginId: string, thumbsUp: number, thumbsDown: number) => {
    setPlugins((prev) => {
      const current = prev[pluginId];
      if (current && current.thumbs_up === thumbsUp && current.thumbs_down === thumbsDown) return prev;
      // Defaults only when there is no row yet, or they would wipe the real installs.
      const base = current ?? { installs: 0, review_count: 0, rating: 0, thumbs_up: 0, thumbs_down: 0 };
      const entry = { ...base, thumbs_up: thumbsUp, thumbs_down: thumbsDown };
      const next = { ...prev, [pluginId]: entry };
      if (cachedStats) cachedStats = { ...cachedStats, value: { ...cachedStats.value, plugins: next } };
      return next;
    });
  }, []);

  const value = useMemo<Ctx>(
    () => ({ loading, plugins, themes, error, refresh, applyThumbs, ensureLoaded }),
    [loading, plugins, themes, error, refresh, applyThumbs, ensureLoaded]
  );

  return (
    <MarketplaceStatsContext.Provider value={value}>
      {children}
    </MarketplaceStatsContext.Provider>
  );
}

// ── Hook ──────────────────────────────────────────────────────────────────────

export function useMarketplaceStats(): Ctx {
  const ctx = useContext(MarketplaceStatsContext);
  if (!ctx) {
    throw new Error(
      "useMarketplaceStats must be used inside <MarketplaceStatsProvider>"
    );
  }
  const { ensureLoaded } = ctx;
  useEffect(() => { ensureLoaded(); }, [ensureLoaded]);
  return ctx;
}

// ── Test helpers ──────────────────────────────────────────────────────────────

/** Reset the module cache (tests). */
export function __resetStatsCacheForTests(): void {
  cachedStats = null;
}
