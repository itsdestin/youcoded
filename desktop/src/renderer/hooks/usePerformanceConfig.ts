import { useCallback, useEffect, useRef, useState } from 'react';
import type { PerformanceConfigSnapshot } from '../../shared/types';

interface UsePerformanceConfigResult {
  loaded: boolean;
  saved: boolean;            // current persisted value
  appliedAtLaunch: boolean;  // value the running process actually used
  multiGpuDetected: boolean;
  gpuList: string[];
  needsRestart: boolean;     // saved !== appliedAtLaunch
  setPreferPowerSaving: (value: boolean) => Promise<void>;
  restart: () => Promise<void>;
}

const DEFAULT_SNAPSHOT: PerformanceConfigSnapshot = {
  preferPowerSaving: false,
  appliedAtLaunch: false,
  multiGpuDetected: false,
  gpuList: [],
};

export function usePerformanceConfig(): UsePerformanceConfigResult {
  const [loaded, setLoaded] = useState(false);
  const [snapshot, setSnapshot] = useState<PerformanceConfigSnapshot>(DEFAULT_SNAPSHOT);
  // Last value known on disk and newest request number: two quick failures must not toggle wrongly.
  const savedPref = useRef(false);
  const newestRequest = useRef(0);
  const running = useRef(0);

  useEffect(() => {
    let cancelled = false;
    window.claude.performance.get().then((s) => {
      if (cancelled) return;
      savedPref.current = s.preferPowerSaving;
      setSnapshot(s);
      setLoaded(true);
    }).catch(() => {
      if (cancelled) return;
      setLoaded(true); // surface defaults — section will hide due to multiGpuDetected:false
    });
    return () => { cancelled = true; };
  }, []);

  const setPreferPowerSaving = useCallback(async (value: boolean) => {
    // Optimistic; revert AND re-throw (the re-throw is how PerformanceSection learns it failed).
    const mine = ++newestRequest.current;
    running.current += 1;
    setSnapshot((prev) => ({ ...prev, preferPowerSaving: value }));
    try {
      await window.claude.performance.set(value);
      savedPref.current = value;
    } catch (err) {
      // Only the newest request reverts at once.
      if (mine === newestRequest.current) setSnapshot((prev) => ({ ...prev, preferPowerSaving: savedPref.current }));
      throw err;
    } finally {
      // When the last save settles, show the last value known saved.
      running.current -= 1;
      if (running.current === 0) setSnapshot((prev) => (prev.preferPowerSaving === savedPref.current ? prev : { ...prev, preferPowerSaving: savedPref.current }));
    }
  }, []);

  const restart = useCallback(async () => {
    await window.claude.app.restart();
  }, []);

  return {
    loaded,
    saved: snapshot.preferPowerSaving,
    appliedAtLaunch: snapshot.appliedAtLaunch,
    multiGpuDetected: snapshot.multiGpuDetected,
    gpuList: snapshot.gpuList,
    needsRestart: snapshot.preferPowerSaving !== snapshot.appliedAtLaunch,
    setPreferPowerSaving,
    restart,
  };
}
