import React, { useEffect, useRef, useState } from 'react';
import type { ContextPreferences } from '../../../shared/context-preferences';
import ContextSettings from './ContextSettings';
import { ErrorState, LoadingState } from '../ui';
import { plainMessage } from '../../utils/ipc-error';

type Patch = Partial<ContextPreferences>;
const providers = ['openrouter', 'chatgpt'] as const;
// Module-scoped: a new mount must wait for a closed panel's saves before reading, or it paints
// a stale choice.
let outstandingSaves: Promise<void> = Promise.resolve();

export default function SavedContextSettings() {
  const [value, setValue] = useState<ContextPreferences | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const lifetime = useRef({ active: false });
  const pending = useRef<Patch>({});
  const failed = useRef<Patch>({});
  const writing = useRef(false);

  useEffect(() => {
    const current = { active: true };
    lifetime.current = current;
    setError(null);
    void (async () => {
      await outstandingSaves;
      if (!current.active) return;
      const result = await window.claude.native.getContextPreferences();
      if (current.active) setValue(result);
    })().catch((err: unknown) => {
      if (current.active) setError(`Could not load context preferences: ${plainMessage(err)}`);
    });
    return () => { current.active = false; };
  }, [loadAttempt]);

  async function drain() {
    if (writing.current || !lifetime.current.active) return;
    const current = lifetime.current;
    writing.current = true;
    try {
      // One serialized writer with per-provider patches, so a late reply cannot erase a newer click.
      // Closing the panel does not drop queued saves.
      while (Object.keys(pending.current).length) {
        const patch = pending.current;
        pending.current = {};
        try {
          const committed = await window.claude.native.setContextPreferences(patch);
          for (const provider of providers) {
            if (provider in patch) delete failed.current[provider];
          }
          if (current.active) {
            setValue({ ...committed, ...failed.current, ...pending.current });
            if (!Object.keys(failed.current).length) setError(null);
          }
        } catch (err: unknown) {
          // Kept separately: a later success for the other provider must not hide this failure.
          for (const provider of providers) {
            if (provider in patch && !(provider in pending.current)) failed.current[provider] = patch[provider];
          }
          if (current.active && Object.keys(failed.current).length) setError(`Could not save context preferences: ${plainMessage(err)}`);
        }
      }
    } finally {
      writing.current = false;
    }
  }

  function savePending() {
    // Include a previous mount's queue.
    outstandingSaves = Promise.all([outstandingSaves, drain()]).then(() => undefined);
  }

  function change(next: ContextPreferences) {
    if (!value || !lifetime.current.active) return;
    const patch: Patch = {};
    for (const provider of providers) {
      if (next[provider] !== value[provider]) {
        patch[provider] = next[provider];
        delete failed.current[provider];
      }
    }
    pending.current = { ...pending.current, ...patch };
    setValue(previous => previous && ({ ...previous, ...patch }));
    if (!Object.keys(failed.current).length) setError(null);
    savePending();
  }

  function retry() {
    if (!value) { setLoadAttempt(attempt => attempt + 1); return; }
    pending.current = { ...failed.current, ...pending.current };
    savePending();
  }

  return <>
    {value ? <ContextSettings value={value} onChange={change} /> : !error && <LoadingState what="context preferences" variant="inline" />}
    {error && <ErrorState message={error} onRetry={retry} variant="inline" />}
  </>;
}
